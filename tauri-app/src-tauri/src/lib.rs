//! G-code Studio — Tauri backend.
//!
//! All heavy lifting lives in `crates/*` and is exposed to the React frontend
//! via `#[tauri::command]` thin wrappers in `commands.rs`.

mod commands;
mod fem_prep;

#[cfg(target_os = "windows")]
fn prefer_high_performance_gpu() {
    const GPU_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection \
        --force_high_performance_gpu \
        --ignore-gpu-blocklist \
        --use-angle=d3d11 \
        --enable-gpu-rasterization \
        --enable-oop-rasterization \
        --enable-zero-copy";

    match std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") {
        Ok(existing) if existing.contains("--force_high_performance_gpu") => {}
        Ok(existing) if !existing.trim().is_empty() => {
            std::env::set_var(
                "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
                format!("{existing} {GPU_ARGS}"),
            );
        }
        _ => std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", GPU_ARGS),
    }
}

#[cfg(not(target_os = "windows"))]
fn prefer_high_performance_gpu() {}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    prefer_high_performance_gpu();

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
            commands::export_gcode,
            commands::export_scaffold_gcode,
            commands::get_trim_diagnostics,
            commands::save_project,
            commands::open_project,
            commands::save_text_file,
            commands::save_binary_file,
        ])
        .run(tauri::generate_context!())
        .expect("error while running G-code Studio");
}
