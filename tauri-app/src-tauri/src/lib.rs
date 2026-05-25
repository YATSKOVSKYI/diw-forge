//! G-code Studio — Tauri backend.
//!
//! All heavy lifting lives in `crates/*` and is exposed to the React frontend
//! via `#[tauri::command]` thin wrappers in `commands.rs`.

mod commands;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .invoke_handler(tauri::generate_handler![
            commands::ping,
            commands::app_version,
            commands::parse_gcode_file,
            commands::parse_gcode_text,
            commands::generate_scaffold,
            commands::compute_scaffold_layout,
            commands::snap_scaffold_pitch,
            commands::build_mesh,
            commands::build_brep_preview,
            commands::export_stl,
            commands::export_obj,
            commands::export_step,
            commands::export_brep_step,
        ])
        .run(tauri::generate_context!())
        .expect("error while running G-code Studio");
}
