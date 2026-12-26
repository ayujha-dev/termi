use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, State};

use crate::config::{AppConfig, ConfigManager, ConfigResponse};
use crate::error::AppResult;
use crate::pty::{PtyManager, SpawnPtyResponse};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformInfo {
    pub os: &'static str,
    pub is_dev: bool,
    pub config_path: String,
}

#[tauri::command]
pub fn get_platform_info(config: State<'_, ConfigManager>) -> PlatformInfo {
    let os = if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    };

    PlatformInfo {
        os,
        is_dev: cfg!(debug_assertions),
        config_path: config.path().display().to_string(),
    }
}

#[tauri::command]
pub fn get_config(config: State<'_, ConfigManager>) -> ConfigResponse {
    config.get()
}

#[tauri::command]
pub fn update_config(
    manager: State<'_, ConfigManager>,
    config: AppConfig,
    expected_revision: Option<String>,
) -> AppResult<ConfigResponse> {
    manager.update(config, expected_revision.as_deref())
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn spawn_pty(
    app: AppHandle,
    manager: State<'_, PtyManager>,
    pty_id: String,
    tab_id: String,
    pane_id: String,
    shell_id: Option<String>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    on_data: Channel<InvokeResponseBody>,
) -> AppResult<SpawnPtyResponse> {
    let _ = (tab_id, pane_id);
    manager.spawn(app, pty_id, shell_id, cwd, cols, rows, on_data)
}

#[tauri::command]
pub fn write_pty(manager: State<'_, PtyManager>, pty_id: String, data: Vec<u8>) -> AppResult<()> {
    manager.write(&pty_id, data)
}

#[tauri::command]
pub fn resize_pty(
    manager: State<'_, PtyManager>,
    pty_id: String,
    cols: u16,
    rows: u16,
) -> AppResult<()> {
    manager.resize(&pty_id, cols, rows)
}

#[tauri::command]
pub fn kill_pty(manager: State<'_, PtyManager>, pty_id: String) -> AppResult<()> {
    manager.kill(&pty_id)
}
