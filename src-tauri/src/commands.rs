use serde::Serialize;
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::config::{AppConfig, ConfigManager, ConfigResponse};
use crate::error::{AppError, AppResult};
use crate::git::watcher::GitWatcherPool;
use crate::git::{
    git_fetch as run_git_fetch, git_pull as run_git_pull,
    open_conflicts_in_editor as run_open_conflicts_in_editor, resolve_editor_command,
    GitActionResult, GitDriftResult, GitManager, GitStatus,
};
use crate::launchers::{detect_launchers as detect_os_launchers, LauncherInfo};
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
pub async fn update_config(
    app: AppHandle,
    config: AppConfig,
    expected_revision: Option<String>,
) -> AppResult<ConfigResponse> {
    tokio::task::spawn_blocking(move || {
        app.state::<ConfigManager>()
            .update(config, expected_revision.as_deref())
    })
    .await
    .map_err(|e| AppError::new("task_join_error", e.to_string()))?
}

#[tauri::command]
pub async fn open_config_in_editor(app: AppHandle) -> AppResult<()> {
    tokio::task::spawn_blocking(move || {
        let mgr = app.state::<ConfigManager>();
        mgr.ensure_exists()?;
        let preferred = mgr.get().config.git.preferred_editor;
        let path = mgr.path().to_path_buf();
        let (editor_path, mut args) = resolve_editor_command(None, &preferred)?;
        args.push("--".to_string());
        args.push(path.to_string_lossy().to_string());

        let mut cmd = std::process::Command::new(editor_path);
        cmd.args(args)
            .env("PATH", crate::shells::augmented_path())
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        cmd.spawn()
            .map_err(|e| AppError::new("editor_spawn_failed", e.to_string()))?;
        Ok(())
    })
    .await
    .map_err(|e| AppError::new("task_join_error", e.to_string()))?
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn spawn_pty(
    app: AppHandle,
    pty_id: String,
    tab_id: String,
    pane_id: String,
    shell_id: Option<String>,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    on_data: Channel<InvokeResponseBody>,
) -> AppResult<SpawnPtyResponse> {
    let _ = tab_id;
    tokio::task::spawn_blocking(move || {
        let app_for_spawn = app.clone();
        app.state::<PtyManager>().spawn(
            app_for_spawn,
            pty_id,
            pane_id,
            shell_id,
            cwd,
            cols,
            rows,
            on_data,
        )
    })
    .await
    .map_err(|e| AppError::new("task_join_error", e.to_string()))?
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
pub async fn kill_pty(app: AppHandle, pty_id: String) -> AppResult<()> {
    tokio::task::spawn_blocking(move || {
        if let Some(pane_id) = app.state::<PtyManager>().kill(&pty_id)? {
            app.state::<GitWatcherPool>().detach_pane(&pane_id);
        }
        Ok(())
    })
    .await
    .map_err(|e| AppError::new("task_join_error", e.to_string()))?
}

#[tauri::command]
pub async fn detect_shells() -> AppResult<Vec<ShellInfo>> {
    tokio::task::spawn_blocking(detect_os_shells)
        .await
        .map_err(|e| AppError::new("task_join_error", e.to_string()))
}

#[tauri::command]
pub async fn list_directories(
    cwd: String,
    filter: Option<String>,
    show_hidden: Option<bool>,
) -> AppResult<ListDirectoriesResult> {
    tokio::task::spawn_blocking(move || {
        list_os_directories(&cwd, filter.as_deref(), show_hidden.unwrap_or(false))
    })
    .await
    .map_err(|e| AppError::new("task_join_error", e.to_string()))?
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

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GitDriftEvent {
    pane_id: String,
    cwd: String,
    drift: GitDriftResult,
}

#[tauri::command]
pub async fn watch_repo(
    app: AppHandle,
    pane_id: String,
    cwd: Option<String>,
) -> AppResult<Option<GitStatus>> {
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let timeout_secs = app_clone.state::<ConfigManager>().get().config.git.status_timeout_secs;
        app_clone
            .state::<GitWatcherPool>()
            .watch_repo(app_clone.clone(), pane_id, cwd, timeout_secs)
    })
    .await
    .map_err(|e| AppError::new("task_join_error", e.to_string()))?
}

#[tauri::command]
pub async fn git_check_remote_drift(
    app: AppHandle,
    cwd: String,
    force: Option<bool>,
    pane_id: Option<String>,
) -> AppResult<GitDriftResult> {
    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let cfg = app_clone.state::<ConfigManager>().get().config.git;
        let drift = app_clone.state::<GitManager>().check_remote_drift(
            std::path::Path::new(&cwd),
            &cfg,
            force.unwrap_or(false),
        )?;
        if let Some(pid) = pane_id {
            let _ = app_clone.emit(
                "git://drift",
                GitDriftEvent {
                    pane_id: pid,
                    cwd,
                    drift: drift.clone(),
                },
            );
        }
        Ok(drift)
    })
    .await
    .map_err(|e| AppError::new("task_join_error", e.to_string()))?
}

#[tauri::command]
pub async fn git_fetch(app: AppHandle, cwd: String) -> AppResult<GitActionResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let cfg = app.state::<ConfigManager>().get().config.git;
        run_git_fetch(std::path::Path::new(&cwd), &cfg)
    })
    .await
    .map_err(|e| AppError::new("task_join_error", e.to_string()))?
}

#[tauri::command]
pub async fn git_pull(
    app: AppHandle,
    cwd: String,
    strategy: Option<String>,
) -> AppResult<GitActionResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let cfg = app.state::<ConfigManager>().get().config.git;
        run_git_pull(std::path::Path::new(&cwd), &cfg, strategy.as_deref())
    })
    .await
    .map_err(|e| AppError::new("task_join_error", e.to_string()))?
}

#[tauri::command]
pub async fn git_push(app: AppHandle, cwd: String) -> AppResult<GitActionResult> {
    tauri::async_runtime::spawn_blocking(move || {
        let cfg = app.state::<ConfigManager>().get().config.git;
        app.state::<GitManager>()
            .git_push(std::path::Path::new(&cwd), &cfg)
    })
    .await
    .map_err(|e| AppError::new("task_join_error", e.to_string()))?
}

#[tauri::command]
pub async fn open_conflicts_in_editor(
    app: AppHandle,
    cwd: String,
    editor_id: Option<String>,
) -> AppResult<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let cfg = app.state::<ConfigManager>().get().config.git;
        run_open_conflicts_in_editor(std::path::Path::new(&cwd), &cfg, editor_id.as_deref())
    })
    .await
    .map_err(|e| AppError::new("task_join_error", e.to_string()))?
}

#[tauri::command]
pub async fn detect_launchers() -> AppResult<Vec<LauncherInfo>> {
    tauri::async_runtime::spawn_blocking(detect_os_launchers)
        .await
        .map_err(|e| AppError::new("task_join_error", e.to_string()))
}
