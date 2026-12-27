use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};

use crate::error::{AppError, AppResult};

pub const CURRENT_SCHEMA_VERSION: u32 = 1;

static WRITE_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppConfig {
    pub schema_version: u32,
    pub appearance: AppearanceConfig,
    pub terminal: TerminalConfig,
    pub sidebar: SidebarConfig,
    pub git: GitConfig,
    pub dialect: DialectConfig,
    pub ai: AiConfig,
    pub pinned_commands: Vec<PinnedCommand>,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            schema_version: CURRENT_SCHEMA_VERSION,
            appearance: AppearanceConfig::default(),
            terminal: TerminalConfig::default(),
            sidebar: SidebarConfig::default(),
            git: GitConfig::default(),
            dialect: DialectConfig::default(),
            ai: AiConfig::default(),
            pinned_commands: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct SidebarConfig {
    pub mode: String,
}

impl Default for SidebarConfig {
    fn default() -> Self {
        Self {
            mode: "hover".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppearanceConfig {
    pub theme: String,
    pub vibrancy: bool,
    pub material: String,
    pub opacity: f32,
    pub font_family: String,
    pub font_size: f32,
    pub line_height: f32,
    pub ligatures: bool,
}

impl Default for AppearanceConfig {
    fn default() -> Self {
        Self {
            theme: "system".to_string(),
            vibrancy: true,
            material: "auto".to_string(),
            opacity: 0.92,
            font_family: "JetBrains Mono".to_string(),
            font_size: 13.0,
            line_height: 1.25,
            ligatures: true,
        }
    }
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct TerminalConfig {
    pub default_shell: String,
    pub scrollback: u32,
    pub cursor_style: String,
    pub cursor_blink: bool,
    pub new_tab_cwd: String,
    #[serde(default = "default_true")]
    pub block_dividers: bool,
}

impl Default for TerminalConfig {
    fn default() -> Self {
        Self {
            default_shell: "auto".to_string(),
            scrollback: 10_000,
            cursor_style: "bar".to_string(),
            cursor_blink: false,
            new_tab_cwd: "home".to_string(),
            block_dividers: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct GitConfig {
    pub enabled: bool,
    pub remote_drift_on_focus: bool,
    pub remote_drift_cooldown_secs: u64,
    pub status_timeout_secs: u64,
    pub remote_timeout_secs: u64,
    pub pull_strategy: String,
    pub preferred_editor: String,
}

impl Default for GitConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            remote_drift_on_focus: true,
            remote_drift_cooldown_secs: 30,
            status_timeout_secs: 3,
            remote_timeout_secs: 5,
            pull_strategy: "ff-only".to_string(),
            preferred_editor: "auto".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct DialectCustomRule {
    pub id: String,
    pub direction: String,
    #[serde(rename = "match")]
    pub match_expr: String,
    pub replace: String,
    pub safety: String,
}

impl Default for DialectCustomRule {
    fn default() -> Self {
        Self {
            id: String::new(),
            direction: "ps_to_posix".to_string(),
            match_expr: String::new(),
            replace: String::new(),
            safety: "safe".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct DialectConfig {
    pub enabled: bool,
    pub input_dialect: String,
    pub target_shell: String,
    pub raw_prefix: String,
    pub confirm_destructive: bool,
    pub show_inline_hint: bool,
    pub custom_rules: Vec<DialectCustomRule>,
}

impl Default for DialectConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            input_dialect: "powershell".to_string(),
            target_shell: "auto".to_string(),
            raw_prefix: "::".to_string(),
            confirm_destructive: true,
            show_inline_hint: true,
            custom_rules: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AiConfig {
    pub provider: String,
    pub base_url: String,
    pub model: String,
    pub max_osc_blocks: usize,
    pub max_input_bytes: usize,
    pub max_output_tokens: u32,
    pub timeout_secs: u64,
    pub redact_secrets: bool,
}

impl Default for AiConfig {
    fn default() -> Self {
        Self {
            provider: "openai_compat".to_string(),
            base_url: "http://localhost:11434/v1".to_string(),
            model: "llama3.2".to_string(),
            max_osc_blocks: 8,
            max_input_bytes: 24_000,
            max_output_tokens: 400,
            timeout_secs: 30,
            redact_secrets: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct PinnedCommand {
    pub id: String,
    pub label: String,
    pub command: String,
    pub context: String,
    pub confirm: bool,
    pub bypass_dialect: bool,
}

impl Default for PinnedCommand {
    fn default() -> Self {
        Self {
            id: String::new(),
            label: String::new(),
            command: String::new(),
            context: "always".to_string(),
            confirm: false,
            bypass_dialect: true,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigResponse {
    pub config: AppConfig,
    pub revision: String,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ConfigErrorPayload {
    message: String,
}

pub struct ConfigManager {
    path: PathBuf,
    state: Arc<Mutex<ConfigResponse>>,
    watch_tx: tokio::sync::watch::Sender<ConfigResponse>,
    watcher: Mutex<Option<RecommendedWatcher>>,
    watcher_stop: Arc<AtomicBool>,
}

impl ConfigManager {
    pub fn load_default() -> Self {
        let path = resolve_config_path();
        let state = load_from_path(&path).unwrap_or_else(|err| ConfigResponse {
            config: AppConfig::default(),
            revision: hash_bytes(b""),
            warnings: vec![format!("Failed to load config: {}", err.message)],
        });
        let (watch_tx, _) = tokio::sync::watch::channel(state.clone());
        Self {
            path,
            state: Arc::new(Mutex::new(state)),
            watch_tx,
            watcher: Mutex::new(None),
            watcher_stop: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn subscribe(&self) -> tokio::sync::watch::Receiver<ConfigResponse> {
        self.watch_tx.subscribe()
    }

    /// Watches the parent directory of `config.toml` non-recursively so atomic
    /// renames are detected cleanly. Debounces events by 200 ms and suppresses
    /// self-triggered reloads using SHA-256 content hash comparison.
    pub fn start_watcher(&self, app: AppHandle) {
        let Some(parent) = self.path.parent().map(Path::to_path_buf) else {
            return;
        };
        if !parent.exists() && fs::create_dir_all(&parent).is_err() {
            return;
        }
        let target_name = self
            .path
            .file_name()
            .map(|n| n.to_os_string())
            .unwrap_or_default();
        let target_path = self.path.clone();
        let shared_state = Arc::clone(&self.state);
        let stop = Arc::clone(&self.watcher_stop);
        let dirty = Arc::new(AtomicBool::new(false));
        let worker_running = Arc::new(AtomicBool::new(false));

        let dirty_cb = Arc::clone(&dirty);
        let running_cb = Arc::clone(&worker_running);
        let watch_tx_cb = self.watch_tx.clone();
        let watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
            if stop.load(Ordering::Acquire) {
                return;
            }
            let Ok(event) = res else {
                return;
            };
            let touches_config = event
                .paths
                .iter()
                .any(|p| p.file_name().map(|n| n == target_name).unwrap_or(false));
            if !touches_config {
                return;
            }
            spawn_config_reload_worker(
                app.clone(),
                target_path.clone(),
                Arc::clone(&shared_state),
                watch_tx_cb.clone(),
                Arc::clone(&stop),
                Arc::clone(&dirty_cb),
                Arc::clone(&running_cb),
            );
        });

        if let Ok(mut w) = watcher {
            if w.watch(&parent, RecursiveMode::NonRecursive).is_ok() {
                if let Ok(mut slot) = self.watcher.lock() {
                    *slot = Some(w);
                }
            }
        }
    }

    pub fn stop_watcher(&self) {
        self.watcher_stop.store(true, Ordering::Release);
        if let Ok(mut slot) = self.watcher.lock() {
            slot.take();
        }
    }

    pub fn ensure_exists(&self) -> AppResult<()> {
        let mut guard = self.state.lock().expect("config mutex poisoned");
        if !self.path.exists() {
            let defaults = toml::to_string_pretty(&AppConfig::default())
                .map_err(|e| AppError::new("config_serialize_error", e.to_string()))?;
            atomic_write(&self.path, defaults.as_bytes())?;
            guard.revision = hash_bytes(defaults.as_bytes());
        }
        Ok(())
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn get(&self) -> ConfigResponse {
        self.state
            .lock()
            .expect("config mutex poisoned")
            .clone()
    }

    pub fn update(
        &self,
        mut next: AppConfig,
        expected_revision: Option<&str>,
    ) -> AppResult<ConfigResponse> {
        if next.schema_version > CURRENT_SCHEMA_VERSION {
            return Err(AppError::new(
                "unsupported_schema",
                format!(
                    "Refusing to overwrite config with schema_version {} (supported: {})",
                    next.schema_version, CURRENT_SCHEMA_VERSION
                ),
            ));
        }

        let mut warnings = Vec::new();
        validate_sidebar_config(&mut next.sidebar, &mut warnings);
        validate_dialect_config(&mut next.dialect, &mut warnings);

        let mut guard = self.state.lock().expect("config mutex poisoned");
        if guard.config.schema_version > CURRENT_SCHEMA_VERSION {
            return Err(AppError::new(
                "unsupported_schema",
                "Existing config.toml uses a newer schema version; edit it manually",
            ));
        }
        if let Some(expected) = expected_revision {
            if expected != guard.revision {
                return Err(AppError::new(
                    "config_conflict",
                    "config.toml changed on disk since last load",
                )
                .retryable(true));
            }
        }

        let serialized = toml::to_string_pretty(&next)
            .map_err(|e| AppError::new("config_serialize_error", e.to_string()))?;
        atomic_write(&self.path, serialized.as_bytes())?;

        let response = ConfigResponse {
            config: next,
            revision: hash_bytes(serialized.as_bytes()),
            warnings,
        };
        *guard = response.clone();
        self.watch_tx.send_replace(response.clone());
        Ok(response)
    }
}

/// Resolves `~/.config/termi/config.toml`, honoring an absolute `$XDG_CONFIG_HOME`
/// when set. Deliberately avoids `dirs::config_dir()` (which points to
/// `~/Library/Application Support` on macOS and `%APPDATA%` on Windows).
pub fn resolve_config_path() -> PathBuf {
    let xdg = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from);
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    resolve_config_path_with(xdg.as_deref(), &home)
}

pub fn resolve_config_path_with(xdg_config_home: Option<&Path>, home_dir: &Path) -> PathBuf {
    if let Some(xdg) = xdg_config_home {
        if xdg.is_absolute() {
            return xdg.join("termi").join("config.toml");
        }
    }
    home_dir.join(".config").join("termi").join("config.toml")
}

fn spawn_config_reload_worker(
    app: AppHandle,
    target_path: PathBuf,
    shared_state: Arc<Mutex<ConfigResponse>>,
    watch_tx: tokio::sync::watch::Sender<ConfigResponse>,
    stop: Arc<AtomicBool>,
    dirty: Arc<AtomicBool>,
    worker_running: Arc<AtomicBool>,
) {
    dirty.store(true, Ordering::Release);
    if worker_running
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }

    let running_thread = Arc::clone(&worker_running);
    let spawn_res = thread::Builder::new()
        .name("termi-config-watch".to_string())
        .spawn(move || {
            loop {
                dirty.store(false, Ordering::Release);
                thread::sleep(Duration::from_millis(200));
                if stop.load(Ordering::Acquire) {
                    break;
                }
                if target_path.exists() {
                    match fs::read(&target_path) {
                        Ok(bytes) if bytes.is_empty() => {
                            // Ignore transient empty file mid-save.
                        }
                        Ok(bytes) => {
                            let rev = hash_bytes(&bytes);
                            let unchanged = shared_state
                                .lock()
                                .map(|g| g.revision == rev)
                                .unwrap_or(false);
                            if !unchanged {
                                match load_from_bytes(&bytes) {
                                    Ok(next) => {
                                        if let Ok(mut g) = shared_state.lock() {
                                            *g = next.clone();
                                        }
                                        watch_tx.send_replace(next.clone());
                                        let _ = app.emit("config://updated", next);
                                    }
                                    Err(err) => {
                                        let _ = app.emit(
                                            "config://error",
                                            ConfigErrorPayload {
                                                message: err.message,
                                            },
                                        );
                                    }
                                }
                            }
                        }
                        Err(err) => {
                            let _ = app.emit(
                                "config://error",
                                ConfigErrorPayload {
                                    message: err.to_string(),
                                },
                            );
                        }
                    }
                }
                if !dirty.load(Ordering::Acquire) || stop.load(Ordering::Acquire) {
                    break;
                }
            }
            running_thread.store(false, Ordering::Release);
            // Re-check after clearing worker_running to prevent missed wakeups.
            if dirty.load(Ordering::Acquire) && !stop.load(Ordering::Acquire) {
                spawn_config_reload_worker(
                    app,
                    target_path,
                    shared_state,
                    watch_tx,
                    stop,
                    dirty,
                    running_thread,
                );
            }
        });

    if spawn_res.is_err() {
        worker_running.store(false, Ordering::Release);
    }
}

pub fn load_from_path(path: &Path) -> AppResult<ConfigResponse> {
    if !path.exists() {
        return Ok(ConfigResponse {
            config: AppConfig::default(),
            revision: hash_bytes(b""),
            warnings: Vec::new(),
        });
    }

    let bytes = fs::read(path)
        .map_err(|e| AppError::new("config_read_error", format!("{}: {}", path.display(), e)))?;
    load_from_bytes(&bytes)
}

pub fn load_from_bytes(bytes: &[u8]) -> AppResult<ConfigResponse> {
    let text = String::from_utf8(bytes.to_vec())
        .map_err(|e| AppError::new("config_utf8_error", e.to_string()))?;

    let mut warnings = Vec::new();
    let deserializer = toml::Deserializer::new(&text);
    let mut config: AppConfig = serde_ignored::deserialize(deserializer, |ignored| {
        warnings.push(format!("Unknown config key ignored: {ignored}"));
    })
    .map_err(|e| AppError::new("config_parse_error", e.to_string()))?;

    validate_sidebar_config(&mut config.sidebar, &mut warnings);
    validate_appearance_config(&config.appearance, &mut warnings);
    validate_dialect_config(&mut config.dialect, &mut warnings);

    if config.schema_version > CURRENT_SCHEMA_VERSION {
        warnings.push(format!(
            "config.toml schema_version {} is newer than supported {}; UI saves are disabled",
            config.schema_version, CURRENT_SCHEMA_VERSION
        ));
    }

    Ok(ConfigResponse {
        config,
        revision: hash_bytes(bytes),
        warnings,
    })
}

pub fn validate_sidebar_config(sidebar: &mut SidebarConfig, warnings: &mut Vec<String>) {
    if !matches!(sidebar.mode.as_str(), "hover" | "pinned" | "toggle") {
        warnings.push(format!(
            "Invalid sidebar.mode {:?}; expected hover|pinned|toggle, falling back to \"hover\"",
            sidebar.mode
        ));
        sidebar.mode = "hover".to_string();
    }
}

pub fn validate_appearance_config(appearance: &AppearanceConfig, warnings: &mut Vec<String>) {
    if appearance.material != "auto" {
        warnings.push(format!(
            "appearance.material {:?} is deferred in v2 while static platform window effects are active; value preserved",
            appearance.material
        ));
    }
}

pub fn validate_dialect_config(dialect: &mut DialectConfig, warnings: &mut Vec<String>) {
    if dialect.raw_prefix.trim().is_empty() {
        warnings.push(
            "dialect.raw_prefix cannot be empty (would disable translation globally); falling back to \"::\""
                .to_string(),
        );
        dialect.raw_prefix = "::".to_string();
    }

    if !matches!(
        dialect.input_dialect.as_str(),
        "powershell" | "bash" | "zsh"
    ) {
        warnings.push(format!(
            "Invalid dialect.input_dialect {:?}; expected powershell|bash|zsh, falling back to \"powershell\"",
            dialect.input_dialect
        ));
        dialect.input_dialect = "powershell".to_string();
    }

    if !matches!(
        dialect.target_shell.as_str(),
        "auto" | "zsh" | "pwsh" | "powershell"
    ) {
        warnings.push(format!(
            "Invalid dialect.target_shell {:?}; expected auto|zsh|pwsh|powershell, falling back to \"auto\"",
            dialect.target_shell
        ));
        dialect.target_shell = "auto".to_string();
    }

    let mut kept_rules = Vec::with_capacity(dialect.custom_rules.len());
    for (idx, mut rule) in dialect.custom_rules.drain(..).enumerate() {
        let label = if rule.id.trim().is_empty() {
            format!("#{idx}")
        } else {
            rule.id.clone()
        };
        if rule.match_expr.trim().is_empty() {
            warnings.push(format!(
                "Ignoring dialect.custom_rules[{label}] with empty match expression"
            ));
            continue;
        }
        if !matches!(
            rule.direction.as_str(),
            "ps_to_posix" | "posix_to_ps" | "both"
        ) {
            warnings.push(format!(
                "Invalid dialect.custom_rules[{label}].direction {:?}; expected ps_to_posix|posix_to_ps|both, ignoring rule",
                rule.direction
            ));
            continue;
        }
        if !matches!(rule.safety.as_str(), "safe" | "mutating" | "destructive") {
            warnings.push(format!(
                "Invalid dialect.custom_rules[{label}].safety {:?}; expected safe|mutating|destructive, defaulting to \"mutating\"",
                rule.safety
            ));
            rule.safety = "mutating".to_string();
        }
        kept_rules.push(rule);
    }
    dialect.custom_rules = kept_rules;
}

pub fn atomic_write(path: &Path, bytes: &[u8]) -> AppResult<()> {
    let parent = path
        .parent()
        .ok_or_else(|| AppError::new("config_path_error", "Config path has no parent directory"))?;
    fs::create_dir_all(parent)
        .map_err(|e| AppError::new("config_mkdir_error", format!("{}: {}", parent.display(), e)))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));
    }

    let seq = WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(".config.toml.tmp.{}.{}", std::process::id(), seq));

    let write_res = (|| -> std::io::Result<()> {
        let mut file = File::create(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(AppError::new("config_write_error", err.to_string()));
    }

    fs::rename(&tmp_path, path).map_err(|e| {
        let _ = fs::remove_file(&tmp_path);
        AppError::new("config_rename_error", e.to_string())
    })
}

pub fn hash_bytes(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_tmp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("termi-test-{label}-{}-{nanos}", std::process::id()))
    }

    #[test]
    fn config_path_honors_absolute_xdg_and_falls_back_to_dot_config() {
        let home = Path::new("/Users/dev");
        assert_eq!(
            resolve_config_path_with(None, home),
            PathBuf::from("/Users/dev/.config/termi/config.toml")
        );
        assert_eq!(
            resolve_config_path_with(Some(Path::new("relative/xdg")), home),
            PathBuf::from("/Users/dev/.config/termi/config.toml")
        );
        assert_eq!(
            resolve_config_path_with(Some(Path::new("/tmp/custom-xdg")), home),
            PathBuf::from("/tmp/custom-xdg/termi/config.toml")
        );
    }

    #[test]
    fn defaults_load_and_unknown_keys_emit_warnings() {
        let dir = unique_tmp_dir("unknown");
        let path = dir.join("config.toml");
        atomic_write(
            &path,
            br#"
[appearance]
font_size = 14.5
typo_key = true
"#,
        )
        .unwrap();

        let loaded = load_from_path(&path).unwrap();
        assert_eq!(loaded.config.appearance.font_size, 14.5);
        assert!(!loaded.config.dialect.enabled);
        assert_eq!(loaded.config.dialect.raw_prefix, "::");
        assert_eq!(loaded.warnings.len(), 1);
        assert!(loaded.warnings[0].contains("appearance.typo_key"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_update_checks_revision_and_blocks_future_schema() {
        let dir = unique_tmp_dir("update");
        let path = dir.join("config.toml");
        let initial_state = load_from_path(&path).unwrap();
        let (watch_tx, _) = tokio::sync::watch::channel(initial_state.clone());
        let mgr = ConfigManager {
            path: path.clone(),
            state: Arc::new(Mutex::new(initial_state)),
            watch_tx,
            watcher: Mutex::new(None),
            watcher_stop: Arc::new(AtomicBool::new(false)),
        };

        let initial = mgr.get();
        let mut next = initial.config.clone();
        next.appearance.font_size = 15.0;

        let saved = mgr.update(next.clone(), Some(&initial.revision)).unwrap();
        assert_ne!(saved.revision, initial.revision);

        let err = mgr.update(next.clone(), Some(&initial.revision)).unwrap_err();
        assert_eq!(err.code, "config_conflict");

        let mut future = next;
        future.schema_version = CURRENT_SCHEMA_VERSION + 1;
        let err = mgr.update(future, Some(&saved.revision)).unwrap_err();
        assert_eq!(err.code, "unsupported_schema");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn validates_dialect_raw_prefix_empty_rules_and_enums() {
        let loaded = load_from_bytes(
            br#"
[dialect]
raw_prefix = ""
input_dialect = "cmd"
target_shell = "fish"
custom_rules = [
  { id = "empty", direction = "ps_to_posix", match = "   ", replace = "ls", safety = "safe" },
  { id = "bad-dir", direction = "sideways", match = "foo", replace = "bar", safety = "safe" },
  { id = "bad-safety", direction = "ps_to_posix", match = "My-Cmd", replace = "my-cmd", safety = "unknown" },
  { id = "ok", direction = "both", match = "ll", replace = "ls -la", safety = "safe" },
]
"#,
        )
        .unwrap();

        assert_eq!(loaded.config.dialect.raw_prefix, "::");
        assert_eq!(loaded.config.dialect.input_dialect, "powershell");
        assert_eq!(loaded.config.dialect.target_shell, "auto");
        assert_eq!(loaded.config.dialect.custom_rules.len(), 2);
        assert_eq!(loaded.config.dialect.custom_rules[0].id, "bad-safety");
        assert_eq!(loaded.config.dialect.custom_rules[0].safety, "mutating");
        assert_eq!(loaded.config.dialect.custom_rules[1].id, "ok");
        assert!(loaded.warnings.len() >= 6);
    }

    #[test]
    fn v1_toml_loads_with_v2_defaults() {
        let loaded = load_from_bytes(
            br#"
schema_version = 1

[appearance]
theme = "dark"

[terminal]
scrollback = 5000
"#,
        )
        .unwrap();

        assert_eq!(loaded.config.sidebar.mode, "hover");
        assert!(loaded.config.terminal.block_dividers);
        assert_eq!(loaded.config.appearance.material, "auto");
        assert!(loaded.warnings.is_empty(), "unexpected warnings: {:?}", loaded.warnings);
    }

    #[test]
    fn invalid_sidebar_mode_warns_and_falls_back_to_hover() {
        let loaded = load_from_bytes(
            br#"
[sidebar]
mode = "floating"
unknown_sidebar_key = 42
"#,
        )
        .unwrap();

        assert_eq!(loaded.config.sidebar.mode, "hover");
        assert!(loaded.warnings.iter().any(|w| w.contains("sidebar.mode")));
        assert!(loaded.warnings.iter().any(|w| w.contains("sidebar.unknown_sidebar_key")));
    }

    #[test]
    fn non_default_material_warns_and_preserves_value() {
        let loaded = load_from_bytes(
            br#"
[appearance]
material = "acrylic"
"#,
        )
        .unwrap();

        assert_eq!(loaded.config.appearance.material, "acrylic");
        assert!(
            loaded.warnings.iter().any(|w| w.contains("appearance.material")),
            "expected material warning, got: {:?}",
            loaded.warnings
        );
    }

    #[test]
    fn sidebar_valid_modes_and_block_dividers_false_round_trip() {
        for mode in ["hover", "pinned", "toggle"] {
            let input = format!(
                "[sidebar]\nmode = \"{mode}\"\n\n[terminal]\nblock_dividers = false\n"
            );
            let loaded = load_from_bytes(input.as_bytes()).unwrap();
            assert_eq!(loaded.config.sidebar.mode, mode);
            assert!(!loaded.config.terminal.block_dividers);
            assert!(loaded.warnings.is_empty(), "mode {mode} warned: {:?}", loaded.warnings);
        }
    }
}
