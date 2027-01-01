mod auth;
mod db;
mod error;
mod files;
mod markdown;
mod nodes;
mod vaults;

use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            app.manage(db::Db::open(&dir.join("vostok.db"))?);
            app.manage(auth::Session::default());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            auth::auth_status,
            auth::register,
            auth::login,
            auth::logout,
            vaults::pick_vault_folder,
            vaults::list_vaults,
            vaults::create_vault,
            vaults::open_vault,
            nodes::sync_vault,
            nodes::read_node,
            nodes::save_node,
            nodes::create_node,
            nodes::rename_node,
            nodes::delete_node,
            nodes::vault_graph,
            nodes::node_backlinks,
            nodes::render_node,
            nodes::attach_files,
            nodes::paste_image,
            nodes::open_attachment
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
