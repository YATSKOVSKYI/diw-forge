//! DIW Forge — Tauri backend.
//!
//! All heavy lifting lives in `crates/*` and is exposed to the React frontend
//! via `#[tauri::command]` thin wrappers in `commands.rs`.

mod ansys;
pub mod ansys_analysis;
mod ansys_body;
mod ansys_cmd;
pub mod ansys_derive;
mod ansys_export;
pub mod ansys_grid;
pub mod ansys_load;
mod ansys_step;
pub mod ansys_surface;
mod ansys_trace;
#[cfg(test)]
mod ansys_tests;
mod commands;
mod splash;
mod conduction_cmd;
mod fem;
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
    ansys_trace::install_panic_hook();
    ansys_trace::trace(
        "session",
        &format!("diw-forge starting, pid {}", std::process::id()),
    );

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            splash::init(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::ping,
            commands::app_version,
            splash::splash_done,
            commands::parse_gcode_file,
            commands::parse_gcode_text,
            commands::generate_scaffold,
            commands::compute_scaffold_layout,
            commands::measure_scaffold,
            commands::measure_scaffolds,
            commands::snap_scaffold_pitch,
            conduction_cmd::conduction_advise,
            conduction_cmd::conduction_field,
            commands::build_mesh,
            commands::build_brep_preview,
            commands::export_stl,
            commands::export_obj,
            commands::export_step,
            commands::export_brep_step,
            commands::figure_brep_faces,
            commands::export_gcode,
            commands::prepare_print_gcode,
            commands::export_scaffold_gcode,
            commands::get_trim_diagnostics,
            commands::save_project,
            commands::open_project,
            commands::save_text_file,
            commands::save_binary_file,
            commands::save_base64_file,
            fem::fem_generate_mesh,
            fem::fem_mesh_geometry,
            fem::fem_run_simulation,
            fem::fem_get_visualization_data,
            fem::fem_update_cut_plane,
            fem::fem_compute_streamlines,
            fem::fem_sample_field,
            fem::fem_export_cache,
            fem::fem_import_cache,
            fem::fem_cancel_simulation,
            fem::fem_export_results,
            fem::fem_import_step_file,
            fem::fem_run_brep_simulation,
            ansys::import_ansys_field,
            ansys_cmd::ansys_scan_folder,
            ansys_cmd::ansys_is_grid,
            ansys_cmd::ansys_load_grid,
            ansys_cmd::ansys_release,
            ansys_cmd::ansys_is_stale,
            ansys_cmd::ansys_stats,
            ansys_cmd::ansys_plane_currents,
            ansys_cmd::ansys_current_summary,
            ansys_cmd::ansys_glyphs,
            ansys_cmd::ansys_streamlines,
            ansys_cmd::ansys_hotspots,
            ansys_cmd::ansys_slice,
            ansys_cmd::ansys_surface,
            ansys_cmd::ansys_load_step,
            ansys_cmd::ansys_body_section,
            ansys_cmd::ansys_clear_body,
            ansys_cmd::ansys_probe,
            ansys_cmd::ansys_derived_summary,
            ansys_export::ansys_export_available,
            ansys_export::ansys_batch_export,
        ])
        .run(tauri::generate_context!())
        .expect("error while running DIW Forge");
}
