pub mod confirm;
pub mod hooks;
pub mod lexer;
pub mod safety;
pub mod translator;
pub mod transport;

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::config::{ConfigResponse, DialectConfig};
use crate::error::{AppError, AppResult};
use crate::pty::vt_parser::{canonicalize_cwd, PtyStateSnapshot};
use crate::pty::PtyManager;
use crate::shells::ShellKind;

use confirm::{ConfirmError, ConfirmState, DismissNotice, PendingConfirmation};
use safety::SafetyLevel;
use translator::{translate_line, Direction};
use transport::{FrameHandler, TransportHandle};

static CONFIRM_SEQ: AtomicU64 = AtomicU64::new(1);
static PIPE_GEN: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DialectAction {
    Pass,
    Replace,
    Confirm,
    Disable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConfirmDecision {
    RunTranslated,
    RunRaw,
    Cancel,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationRequest {
    #[serde(default)]
    pub v: u32,
    #[serde(default)]
    pub req_id: u64,
    #[serde(default)]
    pub event: Option<String>,
    pub token: String,
    pub pty_instance_id: String,
    #[serde(default)]
    pub dialect: String,
    #[serde(default)]
    pub target: String,
    #[serde(default)]
    pub line: String,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub prompt_seq: u64,
    #[serde(default)]
    pub buf_revision: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationResponse {
    pub req_id: u64,
    pub action: DialectAction,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rewritten: Option<String>,
    pub safety: SafetyLevel,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub explanation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirmation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_seq: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DialectConfirmEvent {
    pub confirmation_id: String,
    pub pty_id: String,
    pub prompt_seq: u64,
    pub cwd: String,
    pub original: String,
    pub rewritten: String,
    pub safety: SafetyLevel,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub explanation: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DialectConfirmDismissedEvent {
    pub confirmation_id: String,
    pub pty_id: String,
    pub reason: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DialectHintEvent {
    pub pty_id: String,
    pub original: String,
    pub rewritten: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DialectErrorEvent {
    pub pty_id: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paused: Option<bool>,
}

struct RegisteredSession {
    pty_id: String,
    pty_instance_id: String,
    shell_kind: ShellKind,
    shim_dir: Option<PathBuf>,
    token: String,
    state: Arc<Mutex<PtyStateSnapshot>>,
    transport: Option<TransportHandle>,
}

struct DialectInner {
    app: Option<AppHandle>,
    config: DialectConfig,
    sessions: HashMap<String, RegisteredSession>,
    confirms: ConfirmState,
}

pub struct DialectManager {
    inner: Arc<Mutex<DialectInner>>,
}

impl Default for DialectManager {
    fn default() -> Self {
        Self::new(DialectConfig::default())
    }
}

impl DialectManager {
    pub fn new(initial_config: DialectConfig) -> Self {
        Self {
            inner: Arc::new(Mutex::new(DialectInner {
                app: None,
                config: initial_config,
                sessions: HashMap::new(),
                confirms: ConfirmState::default(),
            })),
        }
    }

    pub fn attach_app(&self, app: AppHandle) {
        if let Ok(mut inner) = self.inner.lock() {
            inner.app = Some(app);
        }
    }

    /// Subscribes to `ConfigManager::subscribe()` so both `set_dialect_mode` and
    /// `config.toml` hot-reload drive listener lifecycle from a single owner.
    pub fn start_config_subscriber(&self, mut rx: tokio::sync::watch::Receiver<ConfigResponse>) {
        let inner = Arc::clone(&self.inner);
        tauri::async_runtime::spawn(async move {
            while rx.changed().await.is_ok() {
                let next_cfg = rx.borrow().config.dialect.clone();
                Self::apply_config_inner(&inner, next_cfg);
            }
        });
    }

    pub fn apply_config(&self, next_cfg: DialectConfig) {
        Self::apply_config_inner(&self.inner, next_cfg);
    }

    fn apply_config_inner(inner_arc: &Arc<Mutex<DialectInner>>, next_cfg: DialectConfig) {
        let (app, handles_to_stop, dirs_to_clean, to_start) = {
            let Ok(mut inner) = inner_arc.lock() else {
                return;
            };
            let now_enabled = next_cfg.enabled;
            inner.config = next_cfg.clone();

            let mut handles_to_stop = Vec::new();
            let mut dirs_to_clean = Vec::new();
            let mut to_start = Vec::new();

            if !now_enabled {
                for s in inner.sessions.values_mut() {
                    if let Some(dir) = &s.shim_dir {
                        dirs_to_clean.push(dir.clone());
                    }
                    if let Some(h) = s.transport.take() {
                        handles_to_stop.push(h);
                    }
                }
            } else {
                // Ensure compatible sessions are running and incompatible ones are stopped.
                for s in inner.sessions.values_mut() {
                    let compatible = is_compatible_pair(&next_cfg.input_dialect, s.shell_kind);
                    if !compatible {
                        if let Some(dir) = &s.shim_dir {
                            dirs_to_clean.push(dir.clone());
                        }
                        if let Some(h) = s.transport.take() {
                            handles_to_stop.push(h);
                        }
                        continue;
                    }
                    if let Some(dir) = &s.shim_dir {
                        if s.transport.is_none() {
                            to_start.push((
                                s.pty_id.clone(),
                                s.pty_instance_id.clone(),
                                s.shell_kind,
                                dir.clone(),
                                s.token.clone(),
                            ));
                        }
                    }
                }
            }

            (inner.app.clone(), handles_to_stop, dirs_to_clean, to_start)
        };

        // Remove sentinels first before stopping workers so hooks exit cleanly.
        for dir in &dirs_to_clean {
            let _ = fs::remove_file(dir.join("dialect.on"));
        }
        for mut h in handles_to_stop {
            h.stop_and_join();
        }
        for dir in &dirs_to_clean {
            let _ = fs::remove_file(dir.join("dialect.zsh"));
            let _ = fs::remove_file(dir.join("dialect.ps1"));
        }

        // Start newly enabled listeners, writing dialect.on ONLY AFTER listener is ready.
        for (pty_id, pty_instance_id, shell_kind, shim_dir, token) in to_start {
            Self::activate_session_transport(
                inner_arc,
                app.clone(),
                pty_id,
                pty_instance_id,
                shell_kind,
                shim_dir,
                token,
                &next_cfg,
            );
        }
    }

    pub fn register_session(
        &self,
        pty_id: String,
        pty_instance_id: String,
        shell_kind: ShellKind,
        shim_dir: Option<PathBuf>,
        token: String,
        state: Arc<Mutex<PtyStateSnapshot>>,
    ) {
        let (should_start, cfg, app, old_transport, old_dir, dismissed) = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            let old = inner.sessions.remove(&pty_id);
            let dismissed = inner
                .confirms
                .dismiss_for_pty(&pty_id, "superseded", Instant::now());
            let should_start = inner.config.enabled
                && shim_dir.is_some()
                && is_compatible_pair(&inner.config.input_dialect, shell_kind);
            let cfg = inner.config.clone();
            let app = inner.app.clone();

            inner.sessions.insert(
                pty_id.clone(),
                RegisteredSession {
                    pty_id: pty_id.clone(),
                    pty_instance_id: pty_instance_id.clone(),
                    shell_kind,
                    shim_dir: shim_dir.clone(),
                    token: token.clone(),
                    state,
                    transport: None,
                },
            );
            (
                should_start,
                cfg,
                app,
                old.and_then(|o| o.transport),
                None::<PathBuf>,
                dismissed,
            )
        };

        if let Some(mut h) = old_transport {
            h.stop_and_join();
        }
        if let Some(dir) = old_dir {
            let _ = fs::remove_file(dir.join("dialect.on"));
        }
        if let (Some(app_h), Some(d)) = (&app, dismissed) {
            emit_dismiss(app_h, d);
        }

        if should_start {
            if let Some(dir) = shim_dir {
                Self::activate_session_transport(
                    &self.inner,
                    app,
                    pty_id,
                    pty_instance_id,
                    shell_kind,
                    dir,
                    token,
                    &cfg,
                );
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn activate_session_transport(
        inner_arc: &Arc<Mutex<DialectInner>>,
        app: Option<AppHandle>,
        pty_id: String,
        pty_instance_id: String,
        shell_kind: ShellKind,
        shim_dir: PathBuf,
        token: String,
        cfg: &DialectConfig,
    ) {
        let handler_inner = Arc::clone(inner_arc);
        let handler_app = app.clone();
        let handler_pty_id = pty_id.clone();
        let handler_expected_token = token;
        let handler_expected_inst = pty_instance_id.clone();
        let handler: FrameHandler = Arc::new(move |raw_json: &str| {
            Self::handle_raw_frame(
                &handler_inner,
                handler_app.as_ref(),
                &handler_pty_id,
                &handler_expected_inst,
                &handler_expected_token,
                shell_kind,
                raw_json,
            )
        });

        let transport_res = match shell_kind {
            ShellKind::Zsh => {
                #[cfg(unix)]
                {
                    transport::start_fifo_transport(&pty_id, &shim_dir, handler)
                }
                #[cfg(not(unix))]
                {
                    Err("Zsh FIFO transport is Unix-only".to_string())
                }
            }
            ShellKind::Pwsh | ShellKind::Powershell => {
                #[cfg(windows)]
                {
                    let gen = PIPE_GEN.fetch_add(1, Ordering::Relaxed);
                    let rand_hex = generate_session_token()
                        .unwrap_or_else(|_| format!("{gen:016x}"));
                    let short_rand = &rand_hex[..rand_hex.len().min(8)];
                    transport::start_named_pipe_transport(&pty_id, gen, short_rand, handler)
                }
                #[cfg(not(windows))]
                {
                    let _ = PIPE_GEN.load(Ordering::Relaxed);
                    Err("PowerShell Named Pipe transport is Windows-only".to_string())
                }
            }
            _ => return,
        };

        let Ok(mut handle) = transport_res else {
            return;
        };

        // Stage lazy hook script first; write `dialect.on` sentinel ONLY AFTER listener is ready.
        let hook_ok = match shell_kind {
            ShellKind::Zsh => {
                let script = hooks::build_zsh_dialect_script(&cfg.raw_prefix);
                fs::write(shim_dir.join("dialect.zsh"), script).is_ok()
            }
            ShellKind::Pwsh | ShellKind::Powershell => {
                let pipe = handle.pipe_name().unwrap_or_default();
                let script = hooks::build_powershell_dialect_script(&cfg.raw_prefix, pipe);
                fs::write(shim_dir.join("dialect.ps1"), script).is_ok()
            }
            _ => false,
        };

        if !hook_ok {
            handle.stop_and_join();
            return;
        }

        // Write `dialect.on` sentinel only after transport is ready and script is staged.
        let sentinel = format!(
            "dialect={}\ntarget={}\n",
            cfg.input_dialect,
            shell_target_name(shell_kind)
        );
        if fs::write(shim_dir.join("dialect.on"), sentinel).is_err() {
            handle.stop_and_join();
            return;
        }

        // Store handle if session is still registered and matches pty_instance_id.
        let mut drop_handle = None;
        if let Ok(mut inner) = inner_arc.lock() {
            let still_enabled = inner.config.enabled;
            if let Some(sess) = inner.sessions.get_mut(&pty_id) {
                if sess.pty_instance_id == pty_instance_id && still_enabled {
                    sess.transport = Some(handle);
                } else {
                    drop_handle = Some(handle);
                }
            } else {
                drop_handle = Some(handle);
            }
        } else {
            drop_handle = Some(handle);
        }

        if let Some(mut h) = drop_handle {
            let _ = fs::remove_file(shim_dir.join("dialect.on"));
            h.stop_and_join();
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn handle_raw_frame(
        inner_arc: &Arc<Mutex<DialectInner>>,
        app: Option<&AppHandle>,
        pty_id: &str,
        expected_inst: &str,
        expected_token: &str,
        shell_kind: ShellKind,
        raw_json: &str,
    ) -> Option<String> {
        let req: TranslationRequest = match serde_json::from_str(raw_json) {
            Ok(r) => r,
            Err(_) => return None,
        };

        // Constant-time branchless XOR verification of the 128-bit CSPRNG token.
        if !constant_time_eq(expected_token.as_bytes(), req.token.as_bytes()) {
            return None;
        }
        if req.pty_instance_id != expected_inst {
            return None;
        }

        // Handle shell control events (prompt_changed / conflict_paused).
        if let Some(ev) = req.event.as_deref() {
            match ev {
                "prompt_changed" => {
                    let dismissed = inner_arc.lock().ok().and_then(|mut inner| {
                        inner
                            .confirms
                            .dismiss_for_pty(pty_id, "prompt_changed", Instant::now())
                    });
                    if let (Some(app_h), Some(d)) = (app, dismissed) {
                        emit_dismiss(app_h, d);
                    }
                }
                "conflict_paused" => {
                    if let Some(app_h) = app {
                        let _ = app_h.emit(
                            "dialect://error",
                            DialectErrorEvent {
                                pty_id: pty_id.to_string(),
                                message: "Dialect paused for this pane".to_string(),
                                paused: Some(true),
                            },
                        );
                    }
                }
                _ => {}
            }
            return None;
        }

        let resp = Self::evaluate_request(inner_arc, app, pty_id, shell_kind, &req);
        serde_json::to_string(&resp).ok()
    }

    fn evaluate_request(
        inner_arc: &Arc<Mutex<DialectInner>>,
        app: Option<&AppHandle>,
        pty_id: &str,
        shell_kind: ShellKind,
        req: &TranslationRequest,
    ) -> TranslationResponse {
        let (cfg, snap_opt) = {
            let Ok(inner) = inner_arc.lock() else {
                return pass_response(req.req_id, SafetyLevel::Safe);
            };
            let snap = inner
                .sessions
                .get(pty_id)
                .and_then(|s| s.state.lock().ok().map(|g| g.clone()));
            (inner.config.clone(), snap)
        };

        if !cfg.enabled {
            return TranslationResponse {
                req_id: req.req_id,
                action: DialectAction::Disable,
                rewritten: None,
                safety: SafetyLevel::Safe,
                explanation: None,
                hint: None,
                confirmation_id: None,
                prompt_seq: Some(req.prompt_seq),
            };
        }

        // Skip raw prefix (suppress dialect://hint).
        if !cfg.raw_prefix.is_empty() && req.line.starts_with(&cfg.raw_prefix) {
            return pass_response(req.req_id, SafetyLevel::Safe);
        }

        // Skip if in alt-screen or running.
        if let Some(snap) = &snap_opt {
            if snap.in_alt_screen || snap.prompt_state == crate::pty::vt_parser::PromptState::Running
            {
                return pass_response(req.req_id, SafetyLevel::Safe);
            }
        }

        let target_name = shell_target_name(shell_kind);
        let input_dialect = if req.dialect.is_empty() {
            cfg.input_dialect.as_str()
        } else {
            req.dialect.as_str()
        };
        let Some(direction) = Direction::from_pair(input_dialect, target_name) else {
            return pass_response(req.req_id, SafetyLevel::Safe);
        };

        let output = translate_line(&req.line, direction, &cfg.custom_rules);
        let canonical_cwd = canonicalize_cwd(&req.cwd);

        if cfg.confirm_destructive && output.safety == SafetyLevel::Destructive {
            let conf_id = format!("cfm-{}", CONFIRM_SEQ.fetch_add(1, Ordering::Relaxed));
            let pending = PendingConfirmation {
                confirmation_id: conf_id.clone(),
                pty_id: pty_id.to_string(),
                pty_instance_id: req.pty_instance_id.clone(),
                prompt_seq: snap_opt.as_ref().map(|s| s.prompt_seq).unwrap_or(req.prompt_seq),
                buf_revision: req.buf_revision,
                cwd: canonical_cwd.clone(),
                exact_line: req.line.clone(),
                original: req.line.clone(),
                rewritten: output.rewritten.clone(),
                safety: output.safety,
                explanation: output.explanation.clone(),
                raw_prefix: cfg.raw_prefix.clone(),
                created_at: Instant::now(),
            };
            let superseded = inner_arc
                .lock()
                .ok()
                .and_then(|mut inner| inner.confirms.insert(pending, Instant::now()));
            if let Some(app_h) = app {
                if let Some(d) = superseded {
                    emit_dismiss(app_h, d);
                }
                let _ = app_h.emit(
                    "dialect://confirm",
                    DialectConfirmEvent {
                        confirmation_id: conf_id.clone(),
                        pty_id: pty_id.to_string(),
                        prompt_seq: snap_opt.as_ref().map(|s| s.prompt_seq).unwrap_or(req.prompt_seq),
                        cwd: canonical_cwd,
                        original: req.line.clone(),
                        rewritten: output.rewritten.clone(),
                        safety: output.safety,
                        explanation: output.explanation.clone(),
                    },
                );
            }
            return TranslationResponse {
                req_id: req.req_id,
                action: DialectAction::Confirm,
                rewritten: Some(output.rewritten),
                safety: output.safety,
                explanation: output.explanation,
                hint: None,
                confirmation_id: Some(conf_id),
                prompt_seq: Some(req.prompt_seq),
            };
        }

        if output.changed {
            if cfg.show_inline_hint {
                if let Some(app_h) = app {
                    let _ = app_h.emit(
                        "dialect://hint",
                        DialectHintEvent {
                            pty_id: pty_id.to_string(),
                            original: req.line.clone(),
                            rewritten: output.rewritten.clone(),
                        },
                    );
                }
            }
            TranslationResponse {
                req_id: req.req_id,
                action: DialectAction::Replace,
                hint: Some(format!("{} -> {}", req.line, output.rewritten)),
                rewritten: Some(output.rewritten),
                safety: output.safety,
                explanation: output.explanation,
                confirmation_id: None,
                prompt_seq: Some(req.prompt_seq),
            }
        } else {
            TranslationResponse {
                req_id: req.req_id,
                action: DialectAction::Pass,
                rewritten: None,
                safety: output.safety,
                explanation: output.explanation,
                hint: None,
                confirmation_id: None,
                prompt_seq: Some(req.prompt_seq),
            }
        }
    }

    pub fn confirm_pending_command(
        &self,
        pty_manager: &PtyManager,
        confirmation_id: &str,
        decision: ConfirmDecision,
    ) -> AppResult<()> {
        let now = Instant::now();
        let (app, pty_id, dialect_enabled) = {
            let inner = self
                .inner
                .lock()
                .map_err(|_| AppError::new("dialect_lock_poisoned", "Dialect lock poisoned"))?;
            let pty_id = inner.confirms.get_pty_id(confirmation_id);
            (inner.app.clone(), pty_id, inner.config.enabled)
        };

        let Some(pty_id) = pty_id else {
            let mut inner = self
                .inner
                .lock()
                .map_err(|_| AppError::new("dialect_lock_poisoned", "Dialect lock poisoned"))?;
            let err = inner
                .confirms
                .take_validated(confirmation_id, "", 0, "", now)
                .unwrap_err()
                .0;
            return Err(AppError::new(err.code(), err.message()));
        };

        let (snap, current_instance_id) = pty_manager.state_and_instance(&pty_id).map_err(|_| {
            AppError::new(
                ConfirmError::Superseded.code(),
                ConfirmError::Superseded.message(),
            )
        })?;

        let result = {
            let mut inner = self
                .inner
                .lock()
                .map_err(|_| AppError::new("dialect_lock_poisoned", "Dialect lock poisoned"))?;
            inner.confirms.take_validated(
                confirmation_id,
                &current_instance_id,
                snap.prompt_seq,
                &snap.cwd,
                now,
            )
        };

        let pending = match result {
            Ok(p) => p,
            Err((err, notice)) => {
                if let (Some(app_h), Some(d)) = (&app, notice) {
                    emit_dismiss(app_h, d);
                }
                return Err(AppError::new(err.code(), err.message()));
            }
        };

        let exec_prefix = if dialect_enabled {
            pending.raw_prefix.as_str()
        } else {
            ""
        };
        let payload = match decision {
            ConfirmDecision::Cancel => {
                // Restore original command into buffer without trailing Enter.
                let restore = if snap.bracketed_paste && pending.original.contains('\n') {
                    format!("\x1b[200~{}\x1b[201~", pending.original)
                } else {
                    pending.original.clone()
                };
                Some(restore.into_bytes())
            }
            ConfirmDecision::RunTranslated => Some(format_exec_bytes(
                exec_prefix,
                &pending.rewritten,
                snap.bracketed_paste,
            )),
            ConfirmDecision::RunRaw => Some(format_exec_bytes(
                exec_prefix,
                &pending.original,
                snap.bracketed_paste,
            )),
        };

        if let Some(bytes) = payload {
            let expected_cwd = pending.cwd.clone();
            let expected_seq = pending.prompt_seq;
            let expected_inst = pending.pty_instance_id.clone();
            let write_res = pty_manager.write_if_state_matches(
                &pty_id,
                &expected_inst,
                bytes,
                |s| {
                    !s.in_alt_screen
                        && s.prompt_state != crate::pty::vt_parser::PromptState::Running
                        && s.prompt_seq == expected_seq
                        && canonicalize_cwd(&s.cwd) == expected_cwd
                },
            );
            if let Err(err) = write_res {
                if let Some(app_h) = &app {
                    emit_dismiss(
                        app_h,
                        DismissNotice {
                            confirmation_id: pending.confirmation_id,
                            pty_id: pending.pty_id,
                            reason: "prompt_changed",
                        },
                    );
                }
                return Err(err);
            }
        }

        if let Some(app_h) = &app {
            emit_dismiss(
                app_h,
                DismissNotice {
                    confirmation_id: pending.confirmation_id,
                    pty_id: pending.pty_id,
                    reason: "resolved",
                },
            );
        }
        Ok(())
    }

    pub fn dismiss_for_pty(&self, pty_id: &str, reason: &'static str) {
        let (app, notice) = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            let notice = inner
                .confirms
                .dismiss_for_pty(pty_id, reason, Instant::now());
            (inner.app.clone(), notice)
        };
        if let (Some(app_h), Some(d)) = (app, notice) {
            emit_dismiss(&app_h, d);
        }
    }

    /// Stops and joins the session's dialect worker thread and removes sentinel/hooks.
    /// Must be called BEFORE dropping `SessionShim` so FIFO paths remain valid during teardown.
    pub fn close_session(&self, pty_id: &str, reason: &'static str) {
        let (app, transport, shim_dir, notice) = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            let notice = inner
                .confirms
                .dismiss_for_pty(pty_id, reason, Instant::now());
            let removed = inner.sessions.remove(pty_id);
            let (transport, shim_dir) = match removed {
                Some(s) => (s.transport, s.shim_dir),
                None => (None, None),
            };
            (inner.app.clone(), transport, shim_dir, notice)
        };

        if let Some(dir) = &shim_dir {
            let _ = fs::remove_file(dir.join("dialect.on"));
        }
        if let Some(mut h) = transport {
            h.stop_and_join();
        }
        if let Some(dir) = &shim_dir {
            let _ = fs::remove_file(dir.join("dialect.zsh"));
            let _ = fs::remove_file(dir.join("dialect.ps1"));
        }
        if let (Some(app_h), Some(d)) = (app, notice) {
            emit_dismiss(&app_h, d);
        }
    }

    pub fn close_all(&self) {
        let (app, transports, dirs, notices) = {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            let mut transports = Vec::new();
            let mut dirs = Vec::new();
            let mut notices = Vec::new();
            let pty_ids: Vec<String> = inner.sessions.keys().cloned().collect();
            for pty_id in pty_ids {
                if let Some(d) = inner
                    .confirms
                    .dismiss_for_pty(&pty_id, "pty_exit", Instant::now())
                {
                    notices.push(d);
                }
            }
            for (_, s) in inner.sessions.drain() {
                if let Some(dir) = s.shim_dir {
                    dirs.push(dir);
                }
                if let Some(h) = s.transport {
                    transports.push(h);
                }
            }
            (inner.app.clone(), transports, dirs, notices)
        };

        for dir in &dirs {
            let _ = fs::remove_file(dir.join("dialect.on"));
        }
        for mut h in transports {
            h.stop_and_join();
        }
        for dir in &dirs {
            let _ = fs::remove_file(dir.join("dialect.zsh"));
            let _ = fs::remove_file(dir.join("dialect.ps1"));
        }
        if let Some(app_h) = app {
            for d in notices {
                emit_dismiss(&app_h, d);
            }
        }
    }
}

fn emit_dismiss(app: &AppHandle, notice: DismissNotice) {
    let _ = app.emit(
        "dialect://confirm_dismissed",
        DialectConfirmDismissedEvent {
            confirmation_id: notice.confirmation_id,
            pty_id: notice.pty_id,
            reason: notice.reason,
        },
    );
}

fn pass_response(req_id: u64, safety: SafetyLevel) -> TranslationResponse {
    TranslationResponse {
        req_id,
        action: DialectAction::Pass,
        rewritten: None,
        safety,
        explanation: None,
        hint: None,
        confirmation_id: None,
        prompt_seq: None,
    }
}

fn format_exec_bytes(raw_prefix: &str, cmd: &str, bracketed_paste: bool) -> Vec<u8> {
    let prefixed = format!("{raw_prefix}{cmd}");
    if bracketed_paste && cmd.contains('\n') {
        format!("\x1b[200~{prefixed}\x1b[201~\r").into_bytes()
    } else {
        format!("{prefixed}\r").into_bytes()
    }
}

pub fn shell_target_name(kind: ShellKind) -> &'static str {
    match kind {
        ShellKind::Zsh => "zsh",
        ShellKind::Pwsh => "pwsh",
        ShellKind::Powershell => "powershell",
        ShellKind::Bash => "bash",
        ShellKind::Fish => "fish",
        ShellKind::GitBash => "git_bash",
        ShellKind::Wsl => "wsl",
    }
}

/// Explicit v1 `(input_dialect, pane.shell_kind)` compatibility matrix.
pub fn is_compatible_pair(input_dialect: &str, shell_kind: ShellKind) -> bool {
    Direction::from_pair(input_dialect, shell_target_name(shell_kind)).is_some()
}

/// Constant-time manual branchless XOR comparison for 128-bit session tokens.
pub fn constant_time_eq(expected: &[u8], provided: &[u8]) -> bool {
    let mut diff: usize = expected.len() ^ provided.len();
    let max = if expected.len() > provided.len() {
        expected.len()
    } else {
        provided.len()
    };
    let mut i = 0;
    while i < max {
        let e = expected.get(i).copied().unwrap_or(0);
        let p = provided.get(i).copied().unwrap_or(0);
        diff |= (e ^ p) as usize;
        i += 1;
    }
    diff == 0
}

/// Generates a 128-bit CSPRNG session token using the OS CSPRNG:
/// `/dev/urandom` on Unix, `BCryptGenRandom` on Windows.
pub fn generate_session_token() -> AppResult<String> {
    let mut buf = [0u8; 16];
    fill_os_random(&mut buf)?;
    let mut hex = String::with_capacity(32);
    for b in buf {
        hex.push_str(&format!("{b:02x}"));
    }
    Ok(hex)
}

#[cfg(unix)]
fn fill_os_random(buf: &mut [u8]) -> AppResult<()> {
    use std::io::Read;
    let mut file = fs::File::open("/dev/urandom")
        .map_err(|e| AppError::new("csprng_failed", format!("/dev/urandom: {e}")))?;
    file.read_exact(buf)
        .map_err(|e| AppError::new("csprng_failed", format!("/dev/urandom read: {e}")))
}

#[cfg(windows)]
fn fill_os_random(buf: &mut [u8]) -> AppResult<()> {
    use windows_sys::Win32::Security::Cryptography::{
        BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
    };
    // SAFETY: valid mutable buffer with exact length passed to BCryptGenRandom.
    let status = unsafe {
        BCryptGenRandom(
            std::ptr::null_mut(),
            buf.as_mut_ptr(),
            buf.len() as u32,
            BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        )
    };
    if status == 0 {
        Ok(())
    } else {
        Err(AppError::new(
            "csprng_failed",
            format!("BCryptGenRandom failed with NTSTATUS 0x{status:08x}"),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constant_time_eq_compares_accurately() {
        assert!(constant_time_eq(b"0123456789abcdef", b"0123456789abcdef"));
        assert!(!constant_time_eq(b"0123456789abcdef", b"0123456789abcdee"));
        assert!(!constant_time_eq(b"short", b"longer"));
        assert!(!constant_time_eq(b"", b"a"));
        assert!(constant_time_eq(b"", b""));
    }

    #[test]
    fn compatibility_matrix_matches_spec() {
        assert!(is_compatible_pair("powershell", ShellKind::Zsh));
        assert!(is_compatible_pair("zsh", ShellKind::Pwsh));
        assert!(is_compatible_pair("zsh", ShellKind::Powershell));
        assert!(is_compatible_pair("bash", ShellKind::Pwsh));
        assert!(is_compatible_pair("bash", ShellKind::Powershell));
        assert!(!is_compatible_pair("zsh", ShellKind::Zsh));
        assert!(!is_compatible_pair("powershell", ShellKind::Pwsh));
        assert!(!is_compatible_pair("powershell", ShellKind::Bash));
        assert!(!is_compatible_pair("bash", ShellKind::Fish));
    }

    #[test]
    fn generates_128bit_hex_tokens() {
        let a = generate_session_token().unwrap();
        let b = generate_session_token().unwrap();
        assert_eq!(a.len(), 32);
        assert_eq!(b.len(), 32);
        assert_ne!(a, b);
    }

    #[test]
    fn req_id_framing_and_token_verification_work() {
        let mgr = DialectManager::new(DialectConfig {
            enabled: true,
            input_dialect: "powershell".to_string(),
            target_shell: "zsh".to_string(),
            raw_prefix: "::".to_string(),
            confirm_destructive: true,
            show_inline_hint: true,
            custom_rules: Vec::new(),
        });
        let tok = generate_session_token().unwrap();
        let snap = Arc::new(Mutex::new(PtyStateSnapshot {
            pty_id: "p1".to_string(),
            cwd: "/tmp".to_string(),
            host: None,
            is_remote: false,
            prompt_state: crate::pty::vt_parser::PromptState::Input,
            in_alt_screen: false,
            bracketed_paste: false,
            prompt_seq: 3,
            last_exit_code: None,
        }));
        mgr.register_session(
            "p1".to_string(),
            "inst-1".to_string(),
            ShellKind::Zsh,
            None,
            tok.clone(),
            snap,
        );

        // Wrong token returns None (silently dropped).
        let bad_req = serde_json::json!({
            "v": 1, "reqId": 1, "token": "wrong", "ptyInstanceId": "inst-1",
            "dialect": "powershell", "target": "zsh", "line": "Get-ChildItem", "cwd": "/tmp", "promptSeq": 3, "bufRevision": 1
        })
        .to_string();
        assert!(DialectManager::handle_raw_frame(
            &mgr.inner, None, "p1", "inst-1", &tok, ShellKind::Zsh, &bad_req
        )
        .is_none());

        // Valid request echoes monotonic reqId.
        let good_req = serde_json::json!({
            "v": 1, "reqId": 42, "token": tok, "ptyInstanceId": "inst-1",
            "dialect": "powershell", "target": "zsh", "line": "Get-ChildItem -Force", "cwd": "/tmp", "promptSeq": 3, "bufRevision": 1
        })
        .to_string();
        let resp_str = DialectManager::handle_raw_frame(
            &mgr.inner, None, "p1", "inst-1", &tok, ShellKind::Zsh, &good_req
        )
        .unwrap();
        let resp: TranslationResponse = serde_json::from_str(&resp_str).unwrap();
        assert_eq!(resp.req_id, 42);
        assert_eq!(resp.action, DialectAction::Replace);
        assert_eq!(resp.rewritten.as_deref(), Some("ls -la"));

        // Raw prefix passes through without rewriting.
        let raw_req = serde_json::json!({
            "v": 1, "reqId": 43, "token": tok, "ptyInstanceId": "inst-1",
            "dialect": "powershell", "target": "zsh", "line": "::Get-ChildItem", "cwd": "/tmp", "promptSeq": 3, "bufRevision": 2
        })
        .to_string();
        let raw_resp: TranslationResponse = serde_json::from_str(
            &DialectManager::handle_raw_frame(
                &mgr.inner, None, "p1", "inst-1", &tok, ShellKind::Zsh, &raw_req
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(raw_resp.req_id, 43);
        assert_eq!(raw_resp.action, DialectAction::Pass);
    }
}
