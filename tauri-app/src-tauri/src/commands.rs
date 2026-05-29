//! `#[tauri::command]` IPC entry-points.
//!
//! Each command is a thin wrapper around an existing crate — no algorithmic
//! logic lives here.  Errors are flattened to `String` because Tauri's JSON
//! bridge can't carry arbitrary Rust enums cleanly across the wire; the
//! frontend renders them as plain toast messages.

use std::fs;
use std::io::{BufWriter, Write};
use std::path::PathBuf;
use std::sync::atomic::AtomicUsize;

use brep::{write_brep_step, BrepParams, ExportStats};
use gcode_parser::{ParseResult, SectionType};
use mesh_export::{write_obj, write_step, write_stl};
use mesh_gen::{
    build_brep_preview_mesh, build_tube_mesh,
    build_tube_mesh_with_progress, build_brep_preview_mesh_with_progress,
    TubeParams,
};
use scaffold_gen::{
    compute_layout, generate_p_shape_scaffold, generate_scaffold_gcode,
    snap_to_clean_tile, LayoutSummary, PShapeScaffoldParams,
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

/// Generate G-code for a scaffold and write it to `path`.
///
/// Uses the print-speed and extrusion parameters embedded in `params` to
/// produce Simplify3D-compatible G-code with M101/M103 extruder control and
/// proper E-axis values for ceramic paste (syringe) or FDM printing.
#[tauri::command]
pub fn export_scaffold_gcode(
    params: PShapeScaffoldParams,
    path:   String,
) -> Result<GcodeExportResult, String> {
    let gcode = generate_scaffold_gcode(&params).map_err(|e| e.to_string())?;

    let extrude_moves = gcode.lines()
        .filter(|l| l.starts_with("G1 ") && l.contains(" E"))
        .count() as u32;
    let travel_moves = gcode.lines()
        .filter(|l| l.starts_with("G1 ") && !l.contains(" E"))
        .count() as u32;
    let total_segments = extrude_moves + travel_moves;

    fs::write(&path, &gcode).map_err(|e| e.to_string())?;

    Ok(GcodeExportResult { path, extrude_moves, travel_moves, total_segments })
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
    pub progress:  Vec<f32>,    // cumulative distance per vertex in mm
    pub clean_y_bounds: [f32; 2],
    pub clean_x_bounds: [f32; 2],
}

/// Convert mesh-gen output (interleaved [`Vertex`]) into SoA arrays — much
/// cheaper to consume on the JS side and matches Three.js' BufferAttribute
/// expectations.
fn pack(
    verts: Vec<mesh_gen::Vertex>,
    indices: Vec<u32>,
    progress: Vec<f32>,
    clean_y_bounds: [f32; 2],
    clean_x_bounds: [f32; 2],
) -> MeshData {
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
        progress,
        clean_y_bounds,
        clean_x_bounds,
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
    trim_enabled:    Option<bool>,
    trim_offset:     Option<f32>,
    trim_side:       Option<String>,
    structure_width: Option<f32>,
) -> MeshData {
    let mask = make_section_mask(&section_visible);
    let mut segments = parsed.segments;
    let (y_start, y_end) = get_scaffold_y_bounds(&segments);
    let (x_start, x_end) = get_scaffold_x_bounds(&segments);
    let filament_radius = params.diameter / 2.0;
    let physical_y_start = y_start - filament_radius;
    let physical_y_end = y_end + filament_radius;
    let physical_x_start = x_start - filament_radius;
    let physical_x_end = x_end + filament_radius;
    println!("[build_mesh] trim_enabled={:?} trim_offset={:?} trim_side={:?} structure_width={:?}",
             trim_enabled, trim_offset, trim_side, structure_width);
    if trim_enabled.unwrap_or(false) {
        let offset = trim_offset.unwrap_or(0.0);
        let side = trim_side.as_deref().unwrap_or("both");
        
        // Y-axis clipping
        if side == "both" || side == "left" || side == "right" || side == "all" {
            let cut_left = side == "both" || side == "left" || side == "all";
            let cut_right = side == "both" || side == "right" || side == "all";
            let y_min = if cut_left { physical_y_start + offset } else { -100000.0 };
            let y_max = if cut_right { physical_y_end - offset } else { 100000.0 };
            println!("[build_mesh] clipping by y_min={} y_max={}", y_min, y_max);
            segments = clip_segments_by_y(&segments, y_min, y_max);
        }
        // X-axis clipping
        if side == "both_x" || side == "front" || side == "back" || side == "all" {
            let cut_front = side == "both_x" || side == "front" || side == "all";
            let cut_back = side == "both_x" || side == "back" || side == "all";
            let x_min = if cut_front { physical_x_start + offset } else { -100000.0 };
            let x_max = if cut_back { physical_x_end - offset } else { 100000.0 };
            println!("[build_mesh] clipping by x_min={} x_max={}", x_min, x_max);
            segments = clip_segments_by_x(&segments, x_min, x_max);
        }
    }
    let (verts, idxs, progress) = build_tube_mesh_with_progress(
        &segments, &params, show_travel, &mask, layer_min, layer_max,
    );
    pack(verts, idxs, progress, [physical_y_start, physical_y_end], [physical_x_start, physical_x_end])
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
    trim_enabled:    Option<bool>,
    trim_offset:     Option<f32>,
    trim_side:       Option<String>,
    structure_width: Option<f32>,
) -> MeshData {
    let mask = make_section_mask(&section_visible);
    let mut segments = parsed.segments;
    let (y_start, y_end) = get_scaffold_y_bounds(&segments);
    let (x_start, x_end) = get_scaffold_x_bounds(&segments);
    let filament_radius = params.diameter / 2.0;
    let physical_y_start = y_start - filament_radius;
    let physical_y_end = y_end + filament_radius;
    let physical_x_start = x_start - filament_radius;
    let physical_x_end = x_end + filament_radius;
    println!("[build_brep_preview] trim_enabled={:?} trim_offset={:?} trim_side={:?} structure_width={:?}",
             trim_enabled, trim_offset, trim_side, structure_width);
    if trim_enabled.unwrap_or(false) {
        let offset = trim_offset.unwrap_or(0.0);
        let side = trim_side.as_deref().unwrap_or("both");
        
        // Y-axis clipping
        if side == "both" || side == "left" || side == "right" || side == "all" {
            let cut_left = side == "both" || side == "left" || side == "all";
            let cut_right = side == "both" || side == "right" || side == "all";
            let y_min = if cut_left { physical_y_start + offset } else { -100000.0 };
            let y_max = if cut_right { physical_y_end - offset } else { 100000.0 };
            println!("[build_brep_preview] clipping by y_min={} y_max={}", y_min, y_max);
            segments = clip_segments_by_y(&segments, y_min, y_max);
        }
        // X-axis clipping
        if side == "both_x" || side == "front" || side == "back" || side == "all" {
            let cut_front = side == "both_x" || side == "front" || side == "all";
            let cut_back = side == "both_x" || side == "back" || side == "all";
            let x_min = if cut_front { physical_x_start + offset } else { -100000.0 };
            let x_max = if cut_back { physical_x_end - offset } else { 100000.0 };
            println!("[build_brep_preview] clipping by x_min={} x_max={}", x_min, x_max);
            segments = clip_segments_by_x(&segments, x_min, x_max);
        }
    }
    let (verts, idxs, progress) = build_brep_preview_mesh_with_progress(
        &segments, &params, show_travel, &mask, layer_min, layer_max,
    );
    pack(verts, idxs, progress, [physical_y_start, physical_y_end], [physical_x_start, physical_x_end])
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

/// Real CAD B-Rep STEP export via cadcore analytic surfaces.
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
    let mut segments = parsed.segments;
    if brep_params.trim_enabled {
        let offset = brep_params.trim_offset as f32;
        let (y_start, y_end) = get_scaffold_y_bounds(&segments);
        let (x_start, x_end) = get_scaffold_x_bounds(&segments);
        let filament_radius = brep_params.radius as f32;
        let physical_y_start = y_start - filament_radius;
        let physical_y_end = y_end + filament_radius;
        let physical_x_start = x_start - filament_radius;
        let physical_x_end = x_end + filament_radius;
        
        let side = brep_params.trim_side.as_deref().unwrap_or("both");
        
        // Y-axis clipping
        if side == "both" || side == "left" || side == "right" || side == "all" {
            let cut_left = side == "both" || side == "left" || side == "all";
            let cut_right = side == "both" || side == "right" || side == "all";
            let y_min = if cut_left { physical_y_start + offset } else { -100000.0 };
            let y_max = if cut_right { physical_y_end - offset } else { 100000.0 };
            segments = clip_segments_by_y(&segments, y_min, y_max);
        }
        // X-axis clipping
        if side == "both_x" || side == "front" || side == "back" || side == "all" {
            let cut_front = side == "both_x" || side == "front" || side == "all";
            let cut_back = side == "both_x" || side == "back" || side == "all";
            let x_min = if cut_front { physical_x_start + offset } else { -100000.0 };
            let x_max = if cut_back { physical_x_end - offset } else { 100000.0 };
            segments = clip_segments_by_x(&segments, x_min, x_max);
        }
    }
    let toolpaths = brep::extract_toolpaths(
        &segments,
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

// ── G-code export (ParseResult → .gcode) ────────────────────────────────────

#[derive(Serialize)]
pub struct GcodeExportResult {
    pub path:           String,
    pub extrude_moves:  u32,
    pub travel_moves:   u32,
    pub total_segments: u32,
}

/// Approximate extrusion amount (mm of filament) per mm of toolpath.
///
/// Formula: E/mm = (nozzle_w × layer_h) / (π × (filament_d/2)²)
/// Defaults: nozzle=0.4 mm, layer=0.2 mm, filament=1.75 mm → ≈ 0.0333
const DEFAULT_E_PER_MM: f32 = 0.0333;

/// Convert a `ParseResult` back to a printable G-code file.
///
/// The resulting G-code uses absolute XYZ + absolute E positioning.
/// Extrusion amounts are *approximate* (based on 0.4 mm nozzle / 1.75 mm
/// filament / 0.2 mm layer height); they work fine for re-printing scaffolds
/// and are close enough for visualisation of imported files.
#[tauri::command]
pub fn export_gcode(
    parsed: ParseResult,
    path:   String,
) -> Result<GcodeExportResult, String> {
    let file = fs::File::create(&path).map_err(|e| e.to_string())?;
    let mut w = BufWriter::new(file);

    let (extrude_moves, travel_moves) =
        write_gcode_impl(&mut w, &parsed).map_err(|e| e.to_string())?;

    Ok(GcodeExportResult {
        path,
        extrude_moves,
        travel_moves,
        total_segments: parsed.segments.len() as u32,
    })
}

fn write_gcode_impl(
    w:      &mut impl Write,
    parsed: &ParseResult,
) -> std::io::Result<(u32, u32)> {
    writeln!(w, "; G-code exported by G-code Studio")?;
    writeln!(w, "; Layers  : {}", parsed.layer_count)?;
    writeln!(w, "; Segments: {}", parsed.segments.len())?;
    writeln!(w, ";")?;
    writeln!(w, "G90        ; absolute XYZ")?;
    writeln!(w, "G21        ; millimetres")?;
    writeln!(w, "M82        ; absolute E")?;
    writeln!(w, "G92 E0     ; reset extruder")?;
    writeln!(w)?;

    let mut current_layer: i64 = -1;
    let mut e: f32 = 0.0;
    let mut extrude_moves: u32 = 0;
    let mut travel_moves:  u32 = 0;

    // Track the last emitted position to suppress redundant G0 moves.
    let mut last_x = f32::NAN;
    let mut last_y = f32::NAN;
    let mut last_z = f32::NAN;

    for seg in &parsed.segments {
        let layer = seg.layer as i64;
        if layer != current_layer {
            current_layer = layer;
            writeln!(w)?;
            writeln!(w, "; ── Layer {layer} ──────────────────────────────")?;
        }

        // Move to segment start if we're not already there.
        let [sx, sy, sz] = seg.start;
        let needs_reposition = (sx - last_x).abs() > 1e-4
            || (sy - last_y).abs() > 1e-4
            || (sz - last_z).abs() > 1e-4;
        if needs_reposition {
            writeln!(w, "G0 X{sx:.3} Y{sy:.3} Z{sz:.3} F6000")?;
            travel_moves += 1;
        }

        let [ex, ey, ez] = seg.end;
        let dx = ex - sx;
        let dy = ey - sy;
        let dz = ez - sz;
        let len = (dx * dx + dy * dy + dz * dz).sqrt();

        if seg.is_extrusion {
            e += len * DEFAULT_E_PER_MM;
            writeln!(w, "G1 X{ex:.3} Y{ey:.3} Z{ez:.3} E{e:.4} F3000")?;
            extrude_moves += 1;
        } else {
            writeln!(w, "G0 X{ex:.3} Y{ey:.3} Z{ez:.3} F6000")?;
            travel_moves += 1;
        }

        last_x = ex;
        last_y = ey;
        last_z = ez;
    }

    writeln!(w)?;
    writeln!(w, "; ── End of print ──────────────────────────────────")?;
    writeln!(w, "G0 Z{:.3} F3000  ; lift nozzle", parsed.bounds_max[2] + 10.0)?;
    writeln!(w, "M84               ; motors off")?;

    Ok((extrude_moves, travel_moves))
}

fn get_scaffold_y_bounds(segments: &[gcode_parser::Segment]) -> (f32, f32) {
    let mut y_min = f32::MAX;
    let mut y_max = f32::MIN;
    for seg in segments {
        if !seg.is_extrusion { continue; }
        match seg.section {
            gcode_parser::SectionType::Skirt |
            gcode_parser::SectionType::Brim |
            gcode_parser::SectionType::Raft => continue,
            _ => {}
        }
        for p in [seg.start, seg.end] {
            y_min = y_min.min(p[1]);
            y_max = y_max.max(p[1]);
        }
    }
    if y_min == f32::MAX {
        (0.0, 20.0) // safe fallback
    } else {
        (y_min, y_max)
    }
}

fn clip_segments_by_y(segments: &[gcode_parser::Segment], y_min: f32, y_max: f32) -> Vec<gcode_parser::Segment> {
    let mut out = Vec::new();
    for seg in segments {
        if !seg.is_extrusion {
            out.push(seg.clone());
            continue;
        }

        let p1 = seg.start;
        let p2 = seg.end;

        if let Some((c1, c2)) = clip_line_y(p1, p2, y_min, y_max) {
            let mut new_seg = seg.clone();
            new_seg.start = c1;
            new_seg.end = c2;
            out.push(new_seg);
        }
    }
    out
}

fn clip_line_y(p1: [f32; 3], p2: [f32; 3], y_min: f32, y_max: f32) -> Option<([f32; 3], [f32; 3])> {
    let mut t0 = 0.0f32;
    let mut t1 = 1.0f32;
    let dy = p2[1] - p1[1];

    if dy.abs() < 1e-5 {
        if p1[1] >= y_min - 1e-4 && p1[1] <= y_max + 1e-4 {
            return Some((p1, p2));
        } else {
            return None;
        }
    }

    if dy > 0.0 {
        let r0 = (y_min - p1[1]) / dy;
        if r0 > t0 { t0 = r0; }
        let r1 = (y_max - p1[1]) / dy;
        if r1 < t1 { t1 = r1; }
    } else {
        let r0 = (y_max - p1[1]) / dy;
        if r0 > t0 { t0 = r0; }
        let r1 = (y_min - p1[1]) / dy;
        if r1 < t1 { t1 = r1; }
    }

    if t0 <= t1 && t0 <= 1.0 && t1 >= 0.0 {
        let t0 = t0.clamp(0.0, 1.0);
        let t1 = t1.clamp(0.0, 1.0);
        let c1 = [
            p1[0] + (p2[0] - p1[0]) * t0,
            p1[1] + (p2[1] - p1[1]) * t0,
            p1[2] + (p2[2] - p1[2]) * t0,
        ];
        let c2 = [
            p1[0] + (p2[0] - p1[0]) * t1,
            p1[1] + (p2[1] - p1[1]) * t1,
            p1[2] + (p2[2] - p1[2]) * t1,
        ];
        Some((c1, c2))
    } else {
        None
    }
}

fn get_scaffold_x_bounds(segments: &[gcode_parser::Segment]) -> (f32, f32) {
    let mut x_min = f32::MAX;
    let mut x_max = f32::MIN;
    for seg in segments {
        if !seg.is_extrusion { continue; }
        match seg.section {
            gcode_parser::SectionType::Skirt |
            gcode_parser::SectionType::Brim |
            gcode_parser::SectionType::Raft => continue,
            _ => {}
        }
        for p in [seg.start, seg.end] {
            x_min = x_min.min(p[0]);
            x_max = x_max.max(p[0]);
        }
    }
    if x_min == f32::MAX {
        (0.0, 20.0) // safe fallback
    } else {
        (x_min, x_max)
    }
}

fn clip_segments_by_x(segments: &[gcode_parser::Segment], x_min: f32, x_max: f32) -> Vec<gcode_parser::Segment> {
    let mut out = Vec::new();
    for seg in segments {
        if !seg.is_extrusion {
            out.push(seg.clone());
            continue;
        }

        let p1 = seg.start;
        let p2 = seg.end;

        if let Some((c1, c2)) = clip_line_x_coord(p1, p2, x_min, x_max) {
            let mut new_seg = seg.clone();
            new_seg.start = c1;
            new_seg.end = c2;
            out.push(new_seg);
        }
    }
    out
}

fn clip_line_x_coord(p1: [f32; 3], p2: [f32; 3], x_min: f32, x_max: f32) -> Option<([f32; 3], [f32; 3])> {
    let mut t0 = 0.0f32;
    let mut t1 = 1.0f32;
    let dx = p2[0] - p1[0];

    if dx.abs() < 1e-5 {
        if p1[0] >= x_min - 1e-4 && p1[0] <= x_max + 1e-4 {
            return Some((p1, p2));
        } else {
            return None;
        }
    }

    if dx > 0.0 {
        let r0 = (x_min - p1[0]) / dx;
        if r0 > t0 { t0 = r0; }
        let r1 = (x_max - p1[0]) / dx;
        if r1 < t1 { t1 = r1; }
    } else {
        let r0 = (x_max - p1[0]) / dx;
        if r0 > t0 { t0 = r0; }
        let r1 = (x_min - p1[0]) / dx;
        if r1 < t1 { t1 = r1; }
    }

    if t0 <= t1 && t0 <= 1.0 && t1 >= 0.0 {
        let t0 = t0.clamp(0.0, 1.0);
        let t1 = t1.clamp(0.0, 1.0);
        let c1 = [
            p1[0] + (p2[0] - p1[0]) * t0,
            p1[1] + (p2[1] - p1[1]) * t0,
            p1[2] + (p2[2] - p1[2]) * t0,
        ];
        let c2 = [
            p1[0] + (p2[0] - p1[0]) * t1,
            p1[1] + (p2[1] - p1[1]) * t1,
            p1[2] + (p2[2] - p1[2]) * t1,
        ];
        Some((c1, c2))
    } else {
        None
    }
}

