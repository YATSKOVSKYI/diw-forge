//! `#[tauri::command]` IPC entry-points.
//!
//! Each command is a thin wrapper around an existing crate — no algorithmic
//! logic lives here.  Errors are flattened to `String` because Tauri's JSON
//! bridge can't carry arbitrary Rust enums cleanly across the wire; the
//! frontend renders them as plain toast messages.

use std::fs;
use std::io::BufWriter;
use std::path::PathBuf;
use std::sync::atomic::AtomicUsize;

use brep::{write_brep_step, BrepParams, ExportStats};
use gcode_parser::{ParseResult, SectionType};
use mesh_export::{write_obj, write_step, write_stl};
use mesh_gen::{build_brep_preview_mesh, build_tube_mesh, TubeParams};
use scaffold_gen::{
    compute_layout, generate_p_shape_scaffold, snap_to_clean_tile,
    LayoutSummary, PShapeScaffoldParams,
};
use serde::Serialize;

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

// ── Mesh building ───────────────────────────────────────────────────────────

/// SoA mesh representation sent to the Three.js viewport.  Each array holds
/// raw f32/u32 values; the JS side wraps them in Float32Array/Uint32Array
/// and feeds them into a `THREE.BufferGeometry` directly.
#[derive(Serialize)]
pub struct MeshData {
    pub positions: Vec<f32>,    // x,y,z per vertex
    pub normals:   Vec<f32>,    // x,y,z per vertex
    pub colors:    Vec<f32>,    // r,g,b,a per vertex
    pub indices:   Vec<u32>,
    pub vertex_count: u32,
    pub index_count:  u32,
}

/// Convert mesh-gen output (interleaved [`Vertex`]) into SoA arrays — much
/// cheaper to consume on the JS side and matches Three.js' BufferAttribute
/// expectations.
fn pack(verts: Vec<mesh_gen::Vertex>, indices: Vec<u32>) -> MeshData {
    let n = verts.len();
    let mut positions = Vec::with_capacity(n * 3);
    let mut normals   = Vec::with_capacity(n * 3);
    let mut colors    = Vec::with_capacity(n * 4);
    for v in &verts {
        positions.extend_from_slice(&v.position);
        normals.extend_from_slice(&v.normal);
        colors.extend_from_slice(&v.color);
    }
    let index_count  = indices.len() as u32;
    MeshData {
        positions, normals, colors, indices,
        vertex_count: n as u32,
        index_count,
    }
}

fn make_section_mask(visible: &[bool]) -> [bool; SectionType::COUNT] {
    let mut mask = [true; SectionType::COUNT];
    for (i, &b) in visible.iter().take(SectionType::COUNT).enumerate() {
        mask[i] = b;
    }
    mask
}

/// Build the tube mesh for the supplied parse-result.  Heavy command — only
/// call when geometry-affecting params actually changed.
#[tauri::command]
pub fn build_mesh(
    parsed:          ParseResult,
    params:          TubeParams,
    show_travel:     bool,
    section_visible: Vec<bool>,
    layer_min:       u32,
    layer_max:       u32,
) -> MeshData {
    let mask = make_section_mask(&section_visible);
    let (verts, idxs) = build_tube_mesh(
        &parsed.segments, &params, show_travel, &mask, layer_min, layer_max,
    );
    pack(verts, idxs)
}

/// Capsule-union "B-Rep preview" mesh — sphere joints + cylinders, identical
/// to the geometry of the B-Rep STEP export.
#[tauri::command]
pub fn build_brep_preview(
    parsed:          ParseResult,
    params:          TubeParams,
    show_travel:     bool,
    section_visible: Vec<bool>,
    layer_min:       u32,
    layer_max:       u32,
) -> MeshData {
    let mask = make_section_mask(&section_visible);
    let (verts, idxs) = build_brep_preview_mesh(
        &parsed.segments, &params, show_travel, &mask, layer_min, layer_max,
    );
    pack(verts, idxs)
}

// ── Mesh exports (STL / OBJ / faceted STEP) ─────────────────────────────────

#[derive(Serialize)]
pub struct ExportResult {
    pub path:      String,
    pub triangles: u32,
    pub vertices:  u32,
}

fn build_mesh_for_export(
    parsed:          &ParseResult,
    params:          &TubeParams,
    show_travel:     bool,
    section_visible: Vec<bool>,
    layer_min:       u32,
    layer_max:       u32,
    brep_preview:    bool,
) -> (Vec<mesh_gen::Vertex>, Vec<u32>) {
    let mask = make_section_mask(&section_visible);
    if brep_preview {
        build_brep_preview_mesh(&parsed.segments, params, show_travel, &mask, layer_min, layer_max)
    } else {
        build_tube_mesh(&parsed.segments, params, show_travel, &mask, layer_min, layer_max)
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn export_stl(
    parsed:          ParseResult,
    params:          TubeParams,
    show_travel:     bool,
    section_visible: Vec<bool>,
    layer_min:       u32,
    layer_max:       u32,
    brep_preview:    bool,
    path:            String,
) -> Result<ExportResult, String> {
    let (verts, idxs) = build_mesh_for_export(
        &parsed, &params, show_travel, section_visible,
        layer_min, layer_max, brep_preview,
    );
    let file = fs::File::create(&path).map_err(|e| e.to_string())?;
    let mut w = BufWriter::new(file);
    write_stl(&mut w, &verts, &idxs).map_err(|e| e.to_string())?;
    Ok(ExportResult {
        path,
        triangles: (idxs.len() / 3) as u32,
        vertices:  verts.len() as u32,
    })
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn export_obj(
    parsed:          ParseResult,
    params:          TubeParams,
    show_travel:     bool,
    section_visible: Vec<bool>,
    layer_min:       u32,
    layer_max:       u32,
    brep_preview:    bool,
    path:            String,
) -> Result<ExportResult, String> {
    let (verts, idxs) = build_mesh_for_export(
        &parsed, &params, show_travel, section_visible,
        layer_min, layer_max, brep_preview,
    );
    let file = fs::File::create(&path).map_err(|e| e.to_string())?;
    let mut w = BufWriter::new(file);
    write_obj(&mut w, &verts, &idxs).map_err(|e| e.to_string())?;
    Ok(ExportResult {
        path,
        triangles: (idxs.len() / 3) as u32,
        vertices:  verts.len() as u32,
    })
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn export_step(
    parsed:          ParseResult,
    params:          TubeParams,
    show_travel:     bool,
    section_visible: Vec<bool>,
    layer_min:       u32,
    layer_max:       u32,
    brep_preview:    bool,
    path:            String,
) -> Result<ExportResult, String> {
    let (verts, idxs) = build_mesh_for_export(
        &parsed, &params, show_travel, section_visible,
        layer_min, layer_max, brep_preview,
    );
    let file = fs::File::create(&path).map_err(|e| e.to_string())?;
    let mut w = BufWriter::new(file);
    write_step(&mut w, &verts, &idxs).map_err(|e| e.to_string())?;
    Ok(ExportResult {
        path,
        triangles: (idxs.len() / 3) as u32,
        vertices:  verts.len() as u32,
    })
}

// ── B-Rep STEP (real CAD solid via OpenCascade) ─────────────────────────────

#[derive(Serialize)]
pub struct BrepExportResult {
    pub path:      String,
    pub stats:     BrepStats,
}

#[derive(Serialize)]
pub struct BrepStats {
    pub toolpaths: u32,
    pub solids:    u32,
    pub segments:  u32,
}

impl From<ExportStats> for BrepStats {
    fn from(s: ExportStats) -> Self {
        Self {
            toolpaths: s.toolpaths as u32,
            solids:    s.solids    as u32,
            segments:  s.segments  as u32,
        }
    }
}

/// Real CAD B-Rep STEP export via OpenCascade.  Heavy: builds solid sweeps,
/// fuses them, optionally fillets, and writes a STEP file consumable by
/// SpaceClaim / Fusion / FreeCAD as a proper topology (not a tessellation).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn export_brep_step(
    parsed:          ParseResult,
    brep_params:     BrepParams,
    section_visible: Vec<bool>,
    layer_min:       u32,
    layer_max:       u32,
    path:            String,
) -> Result<BrepExportResult, String> {
    let toolpaths = brep::extract_toolpaths(
        &parsed.segments,
        layer_min,
        layer_max,
        brep_params.simplify_eps,
        brep_params.max_segments,
        Some(&section_visible),
    );
    let file = fs::File::create(&path).map_err(|e| e.to_string())?;
    let mut w = BufWriter::new(file);
    // Progress events not wired yet — pass a dummy counter.
    let progress = AtomicUsize::new(0);
    let stats = write_brep_step(&mut w, &toolpaths, &brep_params, &progress)
        .map_err(|e| e.to_string())?;
    Ok(BrepExportResult { path, stats: stats.into() })
}
