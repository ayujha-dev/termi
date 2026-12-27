pub mod process_tree;
pub mod vt_parser;

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager};

use crate::config::ConfigManager;
use crate::dialect::{generate_session_token, DialectManager};
use crate::error::{AppError, AppResult};
use crate::git::watcher::GitWatcherPool;
use crate::shells::shims::{apply_shell_shim, DialectSpawnEnv, SessionShim};
use crate::shells::{detect_shells, ShellKind};
use process_tree::ProcessTreeGuard;
use vt_parser::{canonicalize_cwd, PtyStateSnapshot, VtParser};

const BATCH_FLUSH_BYTES: usize = 16 * 1024;
const SMALL_BATCH_BYTES: usize = 1024;
const BATCH_BURST_THRESHOLD: usize = 4 * 1024;
const BATCH_FLUSH_INTERVAL: Duration = Duration::from_millis(10);
const READ_BUF_BYTES: usize = 8 * 1024;
const MAX_RECYCLED_BUF_BYTES: usize = 64 * 1024;
const READER_QUEUE_CAP: usize = 64;
const READER_POOL_CAP: usize = 16;
const WRITER_QUEUE_CAP: usize = 256;

fn adaptive_batch_capacity(last_flush_len: usize) -> usize {
    if last_flush_len >= BATCH_BURST_THRESHOLD {
        BATCH_FLUSH_BYTES
    } else {
        SMALL_BATCH_BYTES
    }
}

fn should_recycle_buffer(capacity: usize) -> bool {
    capacity <= MAX_RECYCLED_BUF_BYTES
}

pub const MIN_COLS: u16 = 2;
pub const MAX_COLS: u16 = 500;
pub const MIN_ROWS: u16 = 1;
pub const MAX_ROWS: u16 = 300;

static PTY_INSTANCE_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnPtyResponse {
    pub pty_id: String,
    pub pty_instance_id: String,
    pub shell_id: String,
    pub shell_path: String,
    pub pid: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PtyExitPayload {
    pty_id: String,
    exit_code: Option<u32>,
}

pub struct PtySession {
    pub pane_id: String,
    pub pty_instance_id: String,
    master: Box<dyn MasterPty + Send>,
    writer_tx: SyncSender<Vec<u8>>,
    stop: Arc<AtomicBool>,
    process_tree: ProcessTreeGuard,
    last_size: (u16, u16),
    shell_kind: ShellKind,
    state: Arc<Mutex<PtyStateSnapshot>>,
    _shim: Option<SessionShim>,
}

impl PtySession {
    /// Terminates child process tree and signals reader/writer threads to exit.
    /// Does NOT drop `_shim` until the caller finishes joining dialect workers.
    pub fn stop_process(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        self.process_tree.terminate();
    }
}

pub struct PtyManager {
    sessions: Arc<Mutex<HashMap<String, PtySession>>>,
}

impl Default for PtyManager {
    fn default() -> Self {
        Self::new()
    }
}

impl PtyManager {
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn spawn(
        &self,
        app: AppHandle,
        pty_id: String,
        pane_id: String,
        shell_id: Option<String>,
        cwd: Option<String>,
        cols: u16,
        rows: u16,
        on_data: Channel<InvokeResponseBody>,
    ) -> AppResult<SpawnPtyResponse> {
        if pty_id.trim().is_empty() {
            return Err(AppError::new("invalid_pty_id", "ptyId must not be empty"));
        }

        let (cols, rows) = clamp_dimensions(cols, rows);
        let (resolved_shell_id, shell_path, shell_kind) = resolve_shell(shell_id.as_deref());

        let inst_seq = PTY_INSTANCE_SEQ.fetch_add(1, Ordering::Relaxed);
        let pty_instance_id = format!("pi-{}-{inst_seq}", std::process::id());
        let dialect_token = generate_session_token()?;
        let input_dialect = app
            .state::<ConfigManager>()
            .get()
            .config
            .dialect
            .input_dialect;

        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| AppError::new("pty_open_failed", e.to_string()))?;

        let mut cmd = CommandBuilder::new(&shell_path);
        if shell_kind == ShellKind::Wsl {
            if let Some(distro) = resolved_shell_id.strip_prefix("wsl:") {
                cmd.args(["-d", distro]);
            }
        } else {
            #[cfg(unix)]
            cmd.arg("-l");
        }

        let start_cwd = resolve_start_cwd(cwd.as_deref());
        let initial_cwd_str = canonicalize_cwd(&start_cwd.to_string_lossy());
        cmd.cwd(&start_cwd);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");

        let shim = apply_shell_shim(
            &mut cmd,
            &pty_id,
            shell_kind,
            Some(DialectSpawnEnv {
                pty_instance_id: &pty_instance_id,
                token: &dialect_token,
                input_dialect: &input_dialect,
            }),
        );
        let shim_dir = shim.as_ref().map(|s| s.dir().to_path_buf());

        let mut child = pair
            .slave
            .spawn_command(cmd)
            .map_err(|e| AppError::new("pty_spawn_failed", format!("{shell_path}: {e}")))?;
        drop(pair.slave);

        let pid = child.process_id();
        let process_tree = ProcessTreeGuard::attach(pid);

        let mut reader = pair
            .master
            .try_clone_reader()
            .map_err(|e| AppError::new("pty_reader_failed", e.to_string()))?;
        let mut writer = pair
            .master
            .take_writer()
            .map_err(|e| AppError::new("pty_writer_failed", e.to_string()))?;

        let stop = Arc::new(AtomicBool::new(false));
        let (read_tx, read_rx) = mpsc::sync_channel::<Vec<u8>>(READER_QUEUE_CAP);
        let (pool_tx, pool_rx) = mpsc::sync_channel::<Vec<u8>>(READER_POOL_CAP);
        let (writer_tx, writer_rx) = mpsc::sync_channel::<Vec<u8>>(WRITER_QUEUE_CAP);

        let initial_parser = VtParser::new(pty_id.clone(), initial_cwd_str);
        let shared_state = Arc::new(Mutex::new(initial_parser.snapshot()));

        // Retire any existing session sharing this pty_id BEFORE registering the new one,
        // stopping its dialect worker before dropping its SessionShim.
        let replaced = {
            let mut map = self
                .sessions
                .lock()
                .map_err(|_| AppError::new("pty_lock_poisoned", "PTY manager lock poisoned"))?;
            map.remove(&pty_id)
        };
        if let Some(mut old) = replaced {
            app.state::<DialectManager>()
                .close_session(&pty_id, "superseded");
            app.state::<GitWatcherPool>().detach_pane(&old.pane_id);
            old.stop_process();
            drop(old);
        }

        // Register with DialectManager (zero I/O and no worker threads when Off).
        app.state::<DialectManager>().register_session(
            pty_id.clone(),
            pty_instance_id.clone(),
            shell_kind,
            shim_dir,
            dialect_token,
            Arc::clone(&shared_state),
        );

        // 1. Dedicated blocking PTY reader thread (also parses OSC 7/133 + alt-screen + ?2004h).
        {
            let stop = Arc::clone(&stop);
            let shared_state = Arc::clone(&shared_state);
            let app_state = app.clone();
            thread::Builder::new()
                .name(format!("termi-pty-read-{pty_id}"))
                .spawn(move || {
                    let mut parser = initial_parser;
                    let mut buf = vec![0u8; READ_BUF_BYTES];
                    while !stop.load(Ordering::Relaxed) {
                        match reader.read(&mut buf) {
                            Ok(0) => break,
                            Ok(n) => {
                                let chunk = &buf[..n];
                                if let Some(snapshot) = parser.feed(chunk) {
                                    if let Ok(mut guard) = shared_state.lock() {
                                        *guard = snapshot.clone();
                                    }
                                    let _ = app_state.emit("pty://state", snapshot);
                                }
                                let mut out = pool_rx
                                    .try_recv()
                                    .unwrap_or_else(|_| Vec::with_capacity(n));
                                out.clear();
                                out.extend_from_slice(chunk);
                                if read_tx.send(out).is_err() {
                                    break;
                                }
                            }
                            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                            Err(_) => break,
                        }
                    }
                })
                .map_err(|e| AppError::new("thread_spawn_failed", e.to_string()))?;
        }

        // 2. Batcher thread: flushes raw binary frames at 16 KB, idle queue drain, or 10 ms.
        {
            let stop = Arc::clone(&stop);
            let sessions = Arc::clone(&self.sessions);
            let pty_id_batch = pty_id.clone();
            let inst_batch = pty_instance_id.clone();
            let app_batch = app.clone();
            thread::Builder::new()
                .name(format!("termi-pty-batch-{pty_id}"))
                .spawn(move || {
                    let mut batch = Vec::<u8>::with_capacity(SMALL_BATCH_BYTES);
                    let mut batch_started: Option<Instant> = None;

                    loop {
                        if stop.load(Ordering::Relaxed) {
                            break;
                        }

                        let timeout = match batch_started {
                            Some(t) => BATCH_FLUSH_INTERVAL.saturating_sub(t.elapsed()),
                            None => Duration::from_millis(50),
                        };

                        match read_rx.recv_timeout(timeout) {
                            Ok(chunk) => {
                                if batch_started.is_none() {
                                    batch_started = Some(Instant::now());
                                }
                                batch.extend_from_slice(&chunk);
                                // Non-blocking recycle prevents deadlock on exit; drop oversized buffers.
                                if should_recycle_buffer(chunk.capacity()) {
                                    let _ = pool_tx.try_send(chunk);
                                }

                                let mut drained = false;
                                while batch.len() < BATCH_FLUSH_BYTES {
                                    match read_rx.try_recv() {
                                        Ok(more) => {
                                            batch.extend_from_slice(&more);
                                            if should_recycle_buffer(more.capacity()) {
                                                let _ = pool_tx.try_send(more);
                                            }
                                        }
                                        Err(_) => {
                                            drained = true;
                                            break;
                                        }
                                    }
                                }

                                let should_flush = batch.len() >= BATCH_FLUSH_BYTES
                                    || batch_started
                                        .map(|t| t.elapsed() >= BATCH_FLUSH_INTERVAL)
                                        .unwrap_or(false)
                                    || drained;

                                if should_flush && !batch.is_empty() {
                                    let next_cap = adaptive_batch_capacity(batch.len());
                                    let frame = std::mem::replace(
                                        &mut batch,
                                        Vec::with_capacity(next_cap),
                                    );
                                    batch_started = None;
                                    if on_data.send(InvokeResponseBody::Raw(frame)).is_err() {
                                        cleanup_on_channel_error(
                                            &app_batch,
                                            &sessions,
                                            &pty_id_batch,
                                            &inst_batch,
                                            &stop,
                                        );
                                        break;
                                    }
                                }
                            }
                            Err(RecvTimeoutError::Timeout) => {
                                if !batch.is_empty() {
                                    let next_cap = adaptive_batch_capacity(batch.len());
                                    let frame = std::mem::replace(
                                        &mut batch,
                                        Vec::with_capacity(next_cap),
                                    );
                                    batch_started = None;
                                    if on_data.send(InvokeResponseBody::Raw(frame)).is_err() {
                                        cleanup_on_channel_error(
                                            &app_batch,
                                            &sessions,
                                            &pty_id_batch,
                                            &inst_batch,
                                            &stop,
                                        );
                                        break;
                                    }
                                }
                            }
                            Err(RecvTimeoutError::Disconnected) => {
                                if !batch.is_empty() {
                                    let _ = on_data.send(InvokeResponseBody::Raw(batch));
                                }
                                break;
                            }
                        }
                    }
                })
                .map_err(|e| AppError::new("thread_spawn_failed", e.to_string()))?;
        }

        // 3. Dedicated blocking writer thread.
        {
            let stop = Arc::clone(&stop);
            thread::Builder::new()
                .name(format!("termi-pty-write-{pty_id}"))
                .spawn(move || {
                    while let Ok(data) = writer_rx.recv() {
                        if stop.load(Ordering::Relaxed) {
                            break;
                        }
                        if writer.write_all(&data).is_err() || writer.flush().is_err() {
                            break;
                        }
                    }
                })
                .map_err(|e| AppError::new("thread_spawn_failed", e.to_string()))?;
        }

        // 4. Child exit monitor thread: stops/joins dialect worker BEFORE dropping SessionShim.
        {
            let stop = Arc::clone(&stop);
            let sessions = Arc::clone(&self.sessions);
            let pty_id_exit = pty_id.clone();
            let inst_exit = pty_instance_id.clone();
            let app_exit = app.clone();
            thread::Builder::new()
                .name(format!("termi-pty-wait-{pty_id}"))
                .spawn(move || {
                    let exit_code = child.wait().ok().map(|s| s.exit_code());
                    stop.store(true, Ordering::Relaxed);
                    let removed = sessions.lock().ok().and_then(|mut map| {
                        let matches = map
                            .get(&pty_id_exit)
                            .map(|s| s.pty_instance_id == inst_exit)
                            .unwrap_or(false);
                        if matches {
                            map.remove(&pty_id_exit)
                        } else {
                            None
                        }
                    });
                    if let Some(session) = removed {
                        app_exit
                            .state::<DialectManager>()
                            .close_session(&pty_id_exit, "pty_exit");
                        app_exit
                            .state::<GitWatcherPool>()
                            .detach_pane(&session.pane_id);
                        drop(session);
                    }
                    let _ = app_exit.emit(
                        "pty://exit",
                        PtyExitPayload {
                            pty_id: pty_id_exit,
                            exit_code,
                        },
                    );
                })
                .map_err(|e| AppError::new("thread_spawn_failed", e.to_string()))?;
        }

        let session = PtySession {
            pane_id,
            pty_instance_id: pty_instance_id.clone(),
            master: pair.master,
            writer_tx,
            stop,
            process_tree,
            last_size: (cols, rows),
            shell_kind,
            state: shared_state,
            _shim: shim,
        };

        let mut map = self
            .sessions
            .lock()
            .map_err(|_| AppError::new("pty_lock_poisoned", "PTY manager lock poisoned"))?;
        if let Some(mut old) = map.insert(pty_id.clone(), session) {
            drop(map);
            app.state::<DialectManager>()
                .close_session(&pty_id, "superseded");
            app.state::<GitWatcherPool>().detach_pane(&old.pane_id);
            old.stop_process();
            drop(old);
        }

        Ok(SpawnPtyResponse {
            pty_id,
            pty_instance_id,
            shell_id: resolved_shell_id,
            shell_path,
            pid,
        })
    }

    pub fn write(&self, pty_id: &str, data: Vec<u8>) -> AppResult<()> {
        let map = self
            .sessions
            .lock()
            .map_err(|_| AppError::new("pty_lock_poisoned", "PTY manager lock poisoned"))?;
        let session = map
            .get(pty_id)
            .ok_or_else(|| AppError::new("pty_not_found", format!("Unknown PTY: {pty_id}")))?;
        session
            .writer_tx
            .try_send(data)
            .map_err(|e| AppError::new("pty_write_failed", e.to_string()).retryable(true))
    }

    /// Atomically locks `session.state`, verifies `pty_instance_id` and `predicate`,
    /// and enqueues `data` on `writer_tx` while holding the state lock.
    pub fn write_if_state_matches<F>(
        &self,
        pty_id: &str,
        expected_instance_id: &str,
        data: Vec<u8>,
        predicate: F,
    ) -> AppResult<()>
    where
        F: FnOnce(&PtyStateSnapshot) -> bool,
    {
        let map = self
            .sessions
            .lock()
            .map_err(|_| AppError::new("pty_lock_poisoned", "PTY manager lock poisoned"))?;
        let session = map
            .get(pty_id)
            .ok_or_else(|| AppError::new("confirmation_superseded", format!("Unknown PTY: {pty_id}")))?;
        if session.pty_instance_id != expected_instance_id {
            return Err(AppError::new(
                "confirmation_superseded",
                "PTY session was replaced",
            ));
        }
        let guard = session
            .state
            .lock()
            .map_err(|_| AppError::new("pty_lock_poisoned", "PTY state lock poisoned"))?;
        if !predicate(&guard) {
            return Err(AppError::new(
                "prompt_changed",
                "PTY state changed before write could execute",
            ));
        }
        session
            .writer_tx
            .try_send(data)
            .map_err(|e| AppError::new("pty_write_failed", e.to_string()).retryable(true))
    }

    pub fn state_and_kind(&self, pty_id: &str) -> AppResult<(PtyStateSnapshot, ShellKind)> {
        let map = self
            .sessions
            .lock()
            .map_err(|_| AppError::new("pty_lock_poisoned", "PTY manager lock poisoned"))?;
        let session = map
            .get(pty_id)
            .ok_or_else(|| AppError::new("pty_not_found", format!("Unknown PTY: {pty_id}")))?;
        let snap = session
            .state
            .lock()
            .map_err(|_| AppError::new("pty_lock_poisoned", "PTY state lock poisoned"))?
            .clone();
        Ok((snap, session.shell_kind))
    }

    pub fn state_and_instance(&self, pty_id: &str) -> AppResult<(PtyStateSnapshot, String)> {
        let map = self
            .sessions
            .lock()
            .map_err(|_| AppError::new("pty_lock_poisoned", "PTY manager lock poisoned"))?;
        let session = map
            .get(pty_id)
            .ok_or_else(|| AppError::new("pty_not_found", format!("Unknown PTY: {pty_id}")))?;
        let snap = session
            .state
            .lock()
            .map_err(|_| AppError::new("pty_lock_poisoned", "PTY state lock poisoned"))?
            .clone();
        Ok((snap, session.pty_instance_id.clone()))
    }

    pub fn resize(&self, pty_id: &str, cols: u16, rows: u16) -> AppResult<()> {
        let (cols, rows) = clamp_dimensions(cols, rows);
        let mut map = self
            .sessions
            .lock()
            .map_err(|_| AppError::new("pty_lock_poisoned", "PTY manager lock poisoned"))?;
        let session = map
            .get_mut(pty_id)
            .ok_or_else(|| AppError::new("pty_not_found", format!("Unknown PTY: {pty_id}")))?;

        if session.last_size == (cols, rows) {
            return Ok(());
        }

        session
            .master
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|e| AppError::new("pty_resize_failed", e.to_string()))?;
        session.last_size = (cols, rows);
        Ok(())
    }

    /// Removes and returns the `PtySession` without dropping it so callers can
    /// stop/join dialect worker threads BEFORE dropping `SessionShim`.
    pub fn take(&self, pty_id: &str) -> AppResult<Option<PtySession>> {
        let mut map = self
            .sessions
            .lock()
            .map_err(|_| AppError::new("pty_lock_poisoned", "PTY manager lock poisoned"))?;
        Ok(map.remove(pty_id))
    }

    /// Kills the PTY session and returns its associated `pane_id` (if any).
    pub fn kill(&self, pty_id: &str) -> AppResult<Option<String>> {
        if let Some(mut session) = self.take(pty_id)? {
            let pane_id = session.pane_id.clone();
            session.stop_process();
            return Ok(Some(pane_id));
        }
        Ok(None)
    }

    pub fn kill_all(&self) {
        if let Ok(mut map) = self.sessions.lock() {
            for (_, mut session) in map.drain() {
                session.stop_process();
            }
        }
    }
}

fn cleanup_on_channel_error(
    app: &AppHandle,
    sessions: &Arc<Mutex<HashMap<String, PtySession>>>,
    pty_id: &str,
    expected_instance_id: &str,
    stop: &Arc<AtomicBool>,
) {
    stop.store(true, Ordering::Relaxed);
    let removed = sessions.lock().ok().and_then(|mut map| {
        let matches = map
            .get(pty_id)
            .map(|s| s.pty_instance_id == expected_instance_id)
            .unwrap_or(false);
        if matches {
            map.remove(pty_id)
        } else {
            None
        }
    });
    if let Some(mut session) = removed {
        app.state::<DialectManager>()
            .close_session(pty_id, "pty_exit");
        app.state::<GitWatcherPool>().detach_pane(&session.pane_id);
        session.stop_process();
        drop(session);
    }
}

pub fn clamp_dimensions(cols: u16, rows: u16) -> (u16, u16) {
    (cols.clamp(MIN_COLS, MAX_COLS), rows.clamp(MIN_ROWS, MAX_ROWS))
}

fn resolve_start_cwd(cwd: Option<&str>) -> PathBuf {
    if let Some(raw) = cwd {
        let canonical = canonicalize_cwd(raw);
        let candidate = PathBuf::from(canonical);
        if candidate.is_dir() {
            return candidate;
        }
    }
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    PathBuf::from(canonicalize_cwd(&home.to_string_lossy()))
}

fn resolve_shell(requested: Option<&str>) -> (String, String, ShellKind) {
    let available = detect_shells();

    if let Some(req) = requested {
        if !req.is_empty() && req != "auto" {
            if let Some(matched) = available.iter().find(|s| s.id == req || s.path == req) {
                return (matched.id.clone(), matched.path.clone(), matched.kind);
            }
            if PathBuf::from(req).exists() {
                let kind = ShellKind::from_path(req);
                return (req.to_string(), req.to_string(), kind);
            }
        }
    }

    if let Some(def) = available
        .iter()
        .find(|s| s.is_default)
        .or_else(|| available.first())
    {
        return (def.id.clone(), def.path.clone(), def.kind);
    }

    #[cfg(unix)]
    {
        ("zsh".to_string(), "/bin/zsh".to_string(), ShellKind::Zsh)
    }
    #[cfg(windows)]
    {
        (
            "powershell".to_string(),
            "powershell.exe".to_string(),
            ShellKind::Powershell,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamp_dimensions_bounds_zero_and_oversized() {
        assert_eq!(clamp_dimensions(0, 0), (MIN_COLS, MIN_ROWS));
        assert_eq!(clamp_dimensions(1, 0), (MIN_COLS, MIN_ROWS));
        assert_eq!(clamp_dimensions(80, 24), (80, 24));
        assert_eq!(clamp_dimensions(2000, 1000), (MAX_COLS, MAX_ROWS));
    }

    #[test]
    fn resolve_start_cwd_canonicalizes_existing_dir() {
        let tmp = std::env::temp_dir();
        let with_slash = format!("{}/", tmp.to_string_lossy().trim_end_matches('/'));
        let resolved = resolve_start_cwd(Some(&with_slash));
        assert!(!resolved.to_string_lossy().ends_with('/') || resolved == PathBuf::from("/"));
    }

    #[test]
    fn adaptive_batch_capacity_scales_with_last_flush() {
        assert_eq!(adaptive_batch_capacity(1), SMALL_BATCH_BYTES);
        assert_eq!(adaptive_batch_capacity(512), SMALL_BATCH_BYTES);
        assert_eq!(adaptive_batch_capacity(4096), BATCH_FLUSH_BYTES);
        assert_eq!(adaptive_batch_capacity(BATCH_FLUSH_BYTES), BATCH_FLUSH_BYTES);
    }

    #[test]
    fn should_recycle_buffer_drops_oversized_allocations() {
        assert!(should_recycle_buffer(READ_BUF_BYTES));
        assert!(should_recycle_buffer(MAX_RECYCLED_BUF_BYTES));
        assert!(!should_recycle_buffer(MAX_RECYCLED_BUF_BYTES + 1));
    }
}
