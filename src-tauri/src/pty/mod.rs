pub mod process_tree;

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter};

use crate::error::{AppError, AppResult};
use process_tree::ProcessTreeGuard;

const BATCH_FLUSH_BYTES: usize = 16 * 1024;
const BATCH_FLUSH_INTERVAL: Duration = Duration::from_millis(10);
const READ_BUF_BYTES: usize = 8 * 1024;
const READER_QUEUE_CAP: usize = 64;
const WRITER_QUEUE_CAP: usize = 256;

pub const MIN_COLS: u16 = 2;
pub const MAX_COLS: u16 = 500;
pub const MIN_ROWS: u16 = 1;
pub const MAX_ROWS: u16 = 300;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnPtyResponse {
    pub pty_id: String,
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

struct PtySession {
    master: Box<dyn MasterPty + Send>,
    writer_tx: SyncSender<Vec<u8>>,
    stop: Arc<AtomicBool>,
    process_tree: ProcessTreeGuard,
    last_size: (u16, u16),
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
        let (resolved_shell_id, shell_path) = resolve_default_shell(shell_id.as_deref());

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
        #[cfg(unix)]
        cmd.arg("-l");

        let start_cwd = resolve_start_cwd(cwd.as_deref());
        cmd.cwd(start_cwd);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");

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
        let (writer_tx, writer_rx) = mpsc::sync_channel::<Vec<u8>>(WRITER_QUEUE_CAP);

        // 1. Dedicated blocking PTY reader thread.
        {
            let stop = Arc::clone(&stop);
            thread::Builder::new()
                .name(format!("termi-pty-read-{pty_id}"))
                .spawn(move || {
                    let mut buf = vec![0u8; READ_BUF_BYTES];
                    while !stop.load(Ordering::Relaxed) {
                        match reader.read(&mut buf) {
                            Ok(0) => break,
                            Ok(n) => {
                                if read_tx.send(buf[..n].to_vec()).is_err() {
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
            thread::Builder::new()
                .name(format!("termi-pty-batch-{pty_id}"))
                .spawn(move || {
                    let mut batch = Vec::<u8>::with_capacity(BATCH_FLUSH_BYTES);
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

                                // Drain any immediately available chunks without sleeping.
                                while batch.len() < BATCH_FLUSH_BYTES {
                                    match read_rx.try_recv() {
                                        Ok(more) => batch.extend_from_slice(&more),
                                        Err(_) => break,
                                    }
                                }

                                let should_flush = batch.len() >= BATCH_FLUSH_BYTES
                                    || batch_started
                                        .map(|t| t.elapsed() >= BATCH_FLUSH_INTERVAL)
                                        .unwrap_or(false)
                                    || read_rx.try_recv().is_err();

                                if should_flush && !batch.is_empty() {
                                    let frame = std::mem::replace(
                                        &mut batch,
                                        Vec::with_capacity(BATCH_FLUSH_BYTES),
                                    );
                                    batch_started = None;
                                    if on_data.send(InvokeResponseBody::Raw(frame)).is_err() {
                                        stop.store(true, Ordering::Relaxed);
                                        if let Ok(mut map) = sessions.lock() {
                                            if let Some(mut s) = map.remove(&pty_id_batch) {
                                                s.process_tree.terminate();
                                            }
                                        }
                                        break;
                                    }
                                }
                            }
                            Err(RecvTimeoutError::Timeout) => {
                                if !batch.is_empty() {
                                    let frame = std::mem::replace(
                                        &mut batch,
                                        Vec::with_capacity(BATCH_FLUSH_BYTES),
                                    );
                                    batch_started = None;
                                    if on_data.send(InvokeResponseBody::Raw(frame)).is_err() {
                                        stop.store(true, Ordering::Relaxed);
                                        if let Ok(mut map) = sessions.lock() {
                                            if let Some(mut s) = map.remove(&pty_id_batch) {
                                                s.process_tree.terminate();
                                            }
                                        }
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

        // 3. Dedicated blocking writer thread (prevents stalled child from blocking tokio).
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

        // 4. Child exit monitor thread.
        {
            let stop = Arc::clone(&stop);
            let sessions = Arc::clone(&self.sessions);
            let pty_id_exit = pty_id.clone();
            thread::Builder::new()
                .name(format!("termi-pty-wait-{pty_id}"))
                .spawn(move || {
                    let exit_code = child.wait().ok().map(|s| s.exit_code());
                    stop.store(true, Ordering::Relaxed);
                    if let Ok(mut map) = sessions.lock() {
                        map.remove(&pty_id_exit);
                    }
                    let _ = app.emit(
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
            master: pair.master,
            writer_tx,
            stop,
            process_tree,
            last_size: (cols, rows),
        };

        let mut map = self
            .sessions
            .lock()
            .map_err(|_| AppError::new("pty_lock_poisoned", "PTY manager lock poisoned"))?;
        if let Some(mut old) = map.insert(pty_id.clone(), session) {
            old.stop.store(true, Ordering::Relaxed);
            old.process_tree.terminate();
        }

        Ok(SpawnPtyResponse {
            pty_id,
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

    pub fn kill(&self, pty_id: &str) -> AppResult<()> {
        let mut map = self
            .sessions
            .lock()
            .map_err(|_| AppError::new("pty_lock_poisoned", "PTY manager lock poisoned"))?;
        if let Some(mut session) = map.remove(pty_id) {
            session.stop.store(true, Ordering::Relaxed);
            session.process_tree.terminate();
        }
        Ok(())
    }

    pub fn kill_all(&self) {
        if let Ok(mut map) = self.sessions.lock() {
            for (_, mut session) in map.drain() {
                session.stop.store(true, Ordering::Relaxed);
                session.process_tree.terminate();
            }
        }
    }
}

pub fn clamp_dimensions(cols: u16, rows: u16) -> (u16, u16) {
    (cols.clamp(MIN_COLS, MAX_COLS), rows.clamp(MIN_ROWS, MAX_ROWS))
}

fn resolve_start_cwd(cwd: Option<&str>) -> PathBuf {
    if let Some(raw) = cwd {
        let candidate = PathBuf::from(raw);
        if candidate.is_dir() {
            return candidate;
        }
    }
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

fn resolve_default_shell(requested: Option<&str>) -> (String, String) {
    if let Some(req) = requested {
        if !req.is_empty() && req != "auto" && PathBuf::from(req).exists() {
            return (req.to_string(), req.to_string());
        }
    }

    #[cfg(unix)]
    {
        if let Ok(shell) = std::env::var("SHELL") {
            if !shell.is_empty() && PathBuf::from(&shell).exists() {
                let id = PathBuf::from(&shell)
                    .file_name()
                    .and_then(|s| s.to_str())
                    .unwrap_or("sh")
                    .to_string();
                return (id, shell);
            }
        }
        if PathBuf::from("/bin/zsh").exists() {
            return ("zsh".to_string(), "/bin/zsh".to_string());
        }
        ("sh".to_string(), "/bin/sh".to_string())
    }

    #[cfg(windows)]
    {
        if let Ok(comspec) = std::env::var("COMSPEC") {
            return ("cmd".to_string(), comspec);
        }
        ("powershell".to_string(), "powershell.exe".to_string())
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
}
