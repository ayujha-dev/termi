pub mod commands;
pub mod config;
pub mod error;
pub mod pty;
pub mod shells;

use tauri::{Manager, RunEvent};

use config::ConfigManager;
use pty::PtyManager;
use shells::shims::gc_stale_shims;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    gc_stale_shims();
    let config_manager = ConfigManager::load_default();
    let pty_manager = PtyManager::new();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(config_manager)
        .manage(pty_manager)
        .invoke_handler(tauri::generate_handler![
            commands::get_platform_info,
            commands::get_config,
            commands::update_config,
            commands::spawn_pty,
            commands::write_pty,
            commands::resize_pty,
            commands::kill_pty,
            commands::detect_shells,
            commands::list_directories,
            commands::cd_to_directory,
        ])
        .build(tauri::generate_context!())
        .expect("error while building termi application");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit) {
            app_handle.state::<PtyManager>().kill_all();
        }
    });
}
