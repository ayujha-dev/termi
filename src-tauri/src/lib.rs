pub mod ai;
pub mod commands;
pub mod config;
pub mod dialect;
pub mod error;
pub mod git;
pub mod launchers;
pub mod pty;
pub mod shells;

use tauri::{Manager, RunEvent};

use ai::AiManager;
use config::ConfigManager;
use dialect::DialectManager;
use git::watcher::GitWatcherPool;
use git::GitManager;
use pty::PtyManager;
use shells::shims::gc_stale_shims;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    gc_stale_shims();
    let config_manager = ConfigManager::load_default();
    let initial_dialect = config_manager.get().config.dialect;
    let pty_manager = PtyManager::new();
    let git_manager = GitManager::new();
    let git_watcher_pool = GitWatcherPool::new();
    let dialect_manager = DialectManager::new(initial_dialect);
    let ai_manager = AiManager::new();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(config_manager)
        .manage(pty_manager)
        .manage(git_manager)
        .manage(git_watcher_pool)
        .manage(dialect_manager)
        .manage(ai_manager)
        .setup(|app| {
            let cfg_rx = app.state::<ConfigManager>().subscribe();
            let dialect = app.state::<DialectManager>();
            dialect.attach_app(app.handle().clone());
            dialect.start_config_subscriber(cfg_rx);
            app.state::<ConfigManager>()
                .start_watcher(app.handle().clone());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_platform_info,
            commands::get_config,
            commands::update_config,
            commands::open_config_in_editor,
            commands::spawn_pty,
            commands::write_pty,
            commands::resize_pty,
            commands::kill_pty,
            commands::detect_shells,
            commands::list_directories,
            commands::cd_to_directory,
            commands::watch_repo,
            commands::git_check_remote_drift,
            commands::git_fetch,
            commands::git_pull,
            commands::git_push,
            commands::git_list_branches,
            commands::git_switch_branch,
            commands::git_remote_web_info,
            commands::open_conflicts_in_editor,
            commands::detect_launchers,
            commands::set_dialect_mode,
            commands::confirm_pending_command,
            commands::summarize_session,
            commands::cancel_summary,
            commands::suggest_command,
            commands::explain_block,
            commands::cancel_ai_request,
            commands::set_ai_api_key,
            commands::has_ai_api_key,
        ])
        .build(tauri::generate_context!())
        .expect("error while building termi application");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit) {
            // Ordered shutdown: cancel AI streams -> stop config watcher ->
            // stop git watchers -> close dialect IPC -> kill all PTY trees.
            app_handle.state::<AiManager>().cancel_all();
            app_handle.state::<ConfigManager>().stop_watcher();
            app_handle.state::<GitWatcherPool>().stop_all();
            app_handle.state::<DialectManager>().close_all();
            app_handle.state::<PtyManager>().kill_all();
        }
    });
}
