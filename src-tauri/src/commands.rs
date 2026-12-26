use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, State};

use crate::config::{AppConfig, ConfigManager, ConfigResponse};
use crate::error::AppResult;
use crate::pty::vt_parser::PromptState;
use crate::pty::{PtyManager, SpawnPtyResponse};
use crate::shells::{
    detect_shells as detect_os_shells, format_cd_command, list_directories as list_os_directories,
    CdResult, ListDirectoriesResult, ShellInfo,
};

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

#[tauri::command]
pub fn detect_shells() -> Vec<ShellInfo> {
    detect_os_shells()
}

#[tauri::command]
pub fn list_directories(
    cwd: String,
    filter: Option<String>,
    show_hidden: Option<bool>,
) -> AppResult<ListDirectoriesResult> {
    list_os_directories(&cwd, filter.as_deref(), show_hidden.unwrap_or(false))
}

#[tauri::command]
pub fn cd_to_directory(
    manager: State<'_, PtyManager>,
    pty_id: String,
    target_path: String,
) -> AppResult<CdResult> {
    let (state, kind) = manager.state_and_kind(&pty_id)?;
    if state.is_remote {
        return Ok(CdResult {
            executed: false,
            copied_path: Some(target_path),
            reason: Some("remote_session".to_string()),
        });
    }
    if state.in_alt_screen {
        return Ok(CdResult {
            executed: false,
            copied_path: Some(target_path),
            reason: Some("alt_screen_active".to_string()),
        });
    }
    if state.prompt_state == PromptState::Running {
        return Ok(CdResult {
            executed: false,
            copied_path: Some(target_path),
            reason: Some("command_running".to_string()),
        });
    }

    let cmd = format_cd_command(kind, &target_path);
    manager.write(&pty_id, cmd.into_bytes())?;
    Ok(CdResult {
        executed: true,
        copied_path: None,
        reason: None,
    })
}
