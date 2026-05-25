//! `#[tauri::command]` IPC entry-points.
//!
//! Each command is a thin wrapper around an existing crate — no algorithmic
//! logic lives here.  Errors are flattened to `String` because Tauri's JSON
//! bridge can't carry arbitrary Rust enums cleanly across the wire; the
//! frontend renders them as plain toast messages.

use std::fs;
use std::path::PathBuf;

use gcode_parser::ParseResult;
use scaffold_gen::{
    compute_layout, generate_p_shape_scaffold, snap_to_clean_tile,
    LayoutSummary, PShapeScaffoldParams,
};

// ── Health check ────────────────────────────────────────────────────────────

#[tauri::command]
pub fn ping(message: String) -> String {
    format!("pong: {message}")
}

#[tauri::command]
pub fn app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

// ── G-code parsing ──────────────────────────────────────────────────────────

/// Read a G-code file from disk and parse it.  Returns the structured result
/// so the frontend can show stats, slice by layer, drive the mesh builder,
/// etc.  Errors are flattened to `String` for easy display.
#[tauri::command]
pub fn parse_gcode_file(path: String) -> Result<ParseResult, String> {
    let text = fs::read_to_string(PathBuf::from(&path))
        .map_err(|e| format!("read failed: {e}"))?;
    Ok(gcode_parser::parse(&text))
}

/// Parse G-code from an in-memory string (used when the file was picked via
/// the @tauri-apps/plugin-dialog drag-and-drop or open dialog).
#[tauri::command]
pub fn parse_gcode_text(text: String) -> ParseResult {
    gcode_parser::parse(&text)
}

// ── Scaffold generator ──────────────────────────────────────────────────────

/// Run the parametric scaffold generator.  Returns a `ParseResult` so the
/// frontend can render it through the same mesh pipeline as imported G-code.
#[tauri::command]
pub fn generate_scaffold(params: PShapeScaffoldParams) -> Result<ParseResult, String> {
    generate_p_shape_scaffold(&params).map_err(|e| e.to_string())
}

/// Pure inspector — returns layout numbers without running the generator.
/// Cheap enough to call on every slider tick for live preview.
#[tauri::command]
pub fn compute_scaffold_layout(params: PShapeScaffoldParams) -> LayoutSummary {
    compute_layout(&params)
}

/// Snap U-shape pitch and filament spacing to values that tile the structure
/// exactly.  Returns the modified params (so the frontend can write them
/// back into its form state).
#[tauri::command]
pub fn snap_scaffold_pitch(params: PShapeScaffoldParams) -> PShapeScaffoldParams {
    let mut p = params;
    snap_to_clean_tile(&mut p);
    p
}
