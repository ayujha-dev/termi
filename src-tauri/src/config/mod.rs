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
            git: GitConfig::default(),
            dialect: DialectConfig::default(),
            ai: AiConfig::default(),
            pinned_commands: Vec::new(),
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct TerminalConfig {
    pub default_shell: String,
    pub scrollback: u32,
    pub cursor_style: String,
    pub cursor_blink: bool,
    pub new_tab_cwd: String,
}

impl Default for TerminalConfig {
    fn default() -> Self {
        Self {
            default_shell: "auto".to_string(),
            scrollback: 10_000,
            cursor_style: "bar".to_string(),
            cursor_blink: false,
            new_tab_cwd: "home".to_string(),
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
            raw_prefix: "\\".to_string(),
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
        Self {
            path,
            state: Arc::new(Mutex::new(state)),
            watcher: Mutex::new(None),
            watcher_stop: Arc::new(AtomicBool::new(false)),
        }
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
        let watcher = notify::recommended_watcher(move |res: notify::Result<Event>| {
            if stop.load(Ordering::Relaxed) {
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
            dirty_cb.store(true, Ordering::Relaxed);
            if running_cb
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Relaxed)
                .is_err()
            {
                return;
            }

            let target_path = target_path.clone();
            let shared_state = Arc::clone(&shared_state);
            let app = app.clone();
            let stop = Arc::clone(&stop);
            let dirty_w = Arc::clone(&dirty_cb);
            let running_w = Arc::clone(&running_cb);
            let _ = thread::Builder::new()
                .name("termi-config-watch".to_string())
                .spawn(move || {
                    loop {
                        thread::sleep(Duration::from_millis(200));
                        dirty_w.store(false, Ordering::Relaxed);
                        if stop.load(Ordering::Relaxed) {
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
                                        match load_from_path(&target_path) {
                                            Ok(next) => {
                                                if let Ok(mut g) = shared_state.lock() {
                                                    *g = next.clone();
                                                }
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
                        if !dirty_w.load(Ordering::Relaxed) {
                            break;
                        }
                    }
                    running_w.store(false, Ordering::Release);
                });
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
        self.watcher_stop.store(true, Ordering::Relaxed);
        if let Ok(mut slot) = self.watcher.lock() {
            slot.take();
        }
    }

    pub fn ensure_exists(&self) -> AppResult<()> {
        if !self.path.exists() {
            let defaults = toml::to_string_pretty(&AppConfig::default())
                .map_err(|e| AppError::new("config_serialize_error", e.to_string()))?;
            atomic_write(&self.path, defaults.as_bytes())?;
            if let Ok(mut g) = self.state.lock() {
                g.revision = hash_bytes(defaults.as_bytes());
            }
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
        next: AppConfig,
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
            warnings: Vec::new(),
        };
        *guard = response.clone();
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
    let text = String::from_utf8(bytes.clone())
        .map_err(|e| AppError::new("config_utf8_error", e.to_string()))?;

    let mut warnings = Vec::new();
    let deserializer = toml::Deserializer::new(&text);
    let config: AppConfig = serde_ignored::deserialize(deserializer, |ignored| {
        warnings.push(format!("Unknown config key ignored: {ignored}"));
    })
    .map_err(|e| AppError::new("config_parse_error", e.to_string()))?;

    if config.schema_version > CURRENT_SCHEMA_VERSION {
        warnings.push(format!(
            "config.toml schema_version {} is newer than supported {}; UI saves are disabled",
            config.schema_version, CURRENT_SCHEMA_VERSION
        ));
    }

    Ok(ConfigResponse {
        config,
        revision: hash_bytes(&bytes),
        warnings,
    })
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
        assert_eq!(loaded.config.dialect.raw_prefix, "\\");
        assert_eq!(loaded.warnings.len(), 1);
        assert!(loaded.warnings[0].contains("appearance.typo_key"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_update_checks_revision_and_blocks_future_schema() {
        let dir = unique_tmp_dir("update");
        let path = dir.join("config.toml");
        let mgr = ConfigManager {
            path: path.clone(),
            state: Arc::new(Mutex::new(load_from_path(&path).unwrap())),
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
}
