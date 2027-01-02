mod auth;
mod callouts;
mod canvas;
mod comments;
mod context;
mod db;
mod error;
mod files;
mod history;
mod links;
mod markdown;
mod nodes;
mod properties;
mod render;
mod search;
mod tags;
mod tree;
mod unlinked;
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
            vaults::vault_state,
            vaults::save_vault_state,
            nodes::sync_vault,
            nodes::read_node,
            nodes::save_node,
            nodes::create_node,
            nodes::delete_node,
            nodes::vault_graph,
            context::node_context,
            context::outline,
            context::linked_outline,
            context::find_section,
            history::node_versions,
            history::compare_version,
            history::keep_version,
            nodes::render_node,
            nodes::render_parts,
            nodes::toggle_task,
            canvas::render_cards,
            nodes::attach_files,
            nodes::paste_image,
            nodes::open_attachment,
            search::search_nodes,
            tags::vault_tags,
            tags::tagged_nodes,
            unlinked::vault_aliases,
            unlinked::unlinked_mentions,
            unlinked::link_mention,
            tree::rename_node,
            tree::move_node,
            tree::create_folder,
            tree::rename_folder,
            tree::move_folder,
            tree::folder_contents,
            tree::delete_folder
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
