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
    build_brep_preview_mesh, build_brep_preview_mesh_with_progress, build_tube_mesh,
    build_tube_mesh_with_progress, TubeParams,
};
use scaffold_gen::{
    compute_layout, generate_p_shape_scaffold, generate_scaffold_gcode_for_machine,
    snap_to_clean_tile, LayoutSummary, MachineProfile, PShapeScaffoldParams,
};
use serde::Serialize;

use crate::fem_prep::{trim_segments, ScaffoldBounds, TrimPlanes, TrimSide};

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
pub fn parse_gcode_file(path: String, detect_overlap: Option<bool>) -> Result<ParseResult, String> {
    let text = fs::read_to_string(PathBuf::from(&path)).map_err(|e| format!("read failed: {e}"))?;
    Ok(gcode_parser::parse_with(
        &text,
        detect_overlap.unwrap_or(false),
    ))
}

/// Parse G-code from an in-memory string (used when the file was picked via
/// the @tauri-apps/plugin-dialog drag-and-drop or open dialog).
///
/// `detect_overlap` is opt-in seam-overlap highlighting (default off) — see
/// `gcode_parser::parse_with`.
#[tauri::command]
pub fn parse_gcode_text(text: String, detect_overlap: Option<bool>) -> ParseResult {
    gcode_parser::parse_with(&text, detect_overlap.unwrap_or(false))
}

// ── Scaffold generator ──────────────────────────────────────────────────────

/// Run the parametric scaffold generator.  Returns a `ParseResult` so the
/// frontend can render it through the same mesh pipeline as imported G-code.
///
/// The generator always produces the **full untrimmed scaffold** — trim is a
/// post-processing operation applied in `build_mesh` / `build_brep_preview`
/// (mesh preview) or inside `write_brep_step` (cadcore BRep pipeline).
/// Generating with `trim_applied=false` ensures `parsed` always represents
/// the complete geometry so the FEM tab can freely enable / disable trim and
/// change the offset without requiring a scaffold rebuild.
#[tauri::command]
pub fn generate_scaffold(params: PShapeScaffoldParams) -> Result<ParseResult, String> {
    // Strip trim so the generator never clips the polylines.
    // FEM trim happens exclusively in apply_trim / write_brep_step.
    let mut p = params;
    p.trim_applied = false;
    generate_p_shape_scaffold(&p).map_err(|e| e.to_string())
}

/// Pure inspector — returns layout numbers without running the generator.
/// Cheap enough to call on every slider tick for live preview.
#[tauri::command]
pub fn compute_scaffold_layout(params: PShapeScaffoldParams) -> LayoutSummary {
    compute_layout(&params)
}

/// Path length, volume and surface of the part these parameters build,
/// measured on the generated toolpath (every topology, no skirt).
#[tauri::command]
pub fn measure_scaffold(params: PShapeScaffoldParams) -> Result<scaffold_gen::measure::ScaffoldMeasure, String> {
    scaffold_gen::measure::measure_scaffold(&params).map_err(|e| e.to_string())
}

/// `measure_scaffold` for many candidates in one call (volume-target solver);
/// `None` where a candidate is not buildable.
#[tauri::command]
pub fn measure_scaffolds(params: Vec<PShapeScaffoldParams>) -> Vec<Option<scaffold_gen::measure::ScaffoldMeasure>> {
    params.iter().map(|p| scaffold_gen::measure::measure_scaffold(p).ok()).collect()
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
    printer_profile: MachineProfile,
    path: String,
) -> Result<GcodeExportResult, String> {
    let gcode = generate_scaffold_gcode_for_machine(&params, &printer_profile)
        .map_err(|e| e.to_string())?;

    let extrude_moves = gcode
        .lines()
        .filter(|l| l.starts_with("G1 ") && l.contains(" E"))
        .count() as u32;
    let travel_moves = gcode
        .lines()
        .filter(|l| l.starts_with("G1 ") && !l.contains(" E"))
        .count() as u32;
    let total_segments = extrude_moves + travel_moves;

    fs::write(&path, &gcode).map_err(|e| e.to_string())?;

    Ok(GcodeExportResult {
        path,
        extrude_moves,
        travel_moves,
        total_segments,
    })
}

// ── Project file I/O ──────────────────────────────────────────────────────────
//
// A project is just a JSON document produced by the frontend store
// (`ProjectFileV1`).  We keep file I/O in Rust — matching the rest of this app —
// so the frontend never needs broad `fs` scope permissions: the user picks the
// path via the dialog plugin, then we read/write it here.

/// Persist a project JSON document to `path`.
#[tauri::command]
pub fn save_project(path: String, contents: String) -> Result<(), String> {
    fs::write(&path, contents).map_err(|e| format!("save failed: {e}"))
}

/// Read a project JSON document from `path`.
#[tauri::command]
pub fn open_project(path: String) -> Result<String, String> {
    fs::read_to_string(&path).map_err(|e| format!("open failed: {e}"))
}

/// Write a UTF-8 text file (used for SVG figure export).
#[tauri::command]
pub fn save_text_file(path: String, contents: String) -> Result<(), String> {
    fs::write(&path, contents).map_err(|e| format!("save failed: {e}"))
}

/// Write a binary file from raw bytes (used for PNG figure export).
#[tauri::command]
pub fn save_binary_file(path: String, bytes: Vec<u8>) -> Result<(), String> {
    fs::write(&path, bytes).map_err(|e| format!("save failed: {e}"))
}

/// Save a file the frontend hands over as base64.
///
/// The plain byte-array command turns every byte into a JSON number on the way
/// across, which is fine for a few kilobytes and stalls the WebView on a
/// twenty-megabyte deck. One base64 string is a third larger on the wire and
/// hundreds of times cheaper to serialise.
#[tauri::command]
pub fn save_base64_file(path: String, data: String) -> Result<(), String> {
    let bytes = decode_base64(&data)?;
    fs::write(&path, bytes).map_err(|e| format!("save failed: {e}"))
}

fn decode_base64(s: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity(s.len() / 4 * 3);
    let mut acc: u32 = 0;
    let mut bits = 0u32;
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            // Padding and any wrapping the encoder inserted carry no bits.
            b'=' | b'\n' | b'\r' | b' ' | b'\t' => continue,
            _ => return Err(format!("not base64: byte {c:#x}")),
        } as u32;
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Ok(out)
}

// ── Mesh building ───────────────────────────────────────────────────────────

/// SoA mesh representation sent to the Three.js viewport.  Each array holds
/// raw f32/u32 values; the JS side wraps them in Float32Array/Uint32Array
/// and feeds them into a `THREE.BufferGeometry` directly.
#[derive(Serialize)]
pub struct MeshData {
    pub positions: Vec<f32>, // x,y,z per vertex
    pub normals: Vec<f32>,   // x,y,z per vertex
    pub colors: Vec<f32>,    // r,g,b,a per vertex
    pub indices: Vec<u32>,
    pub vertex_count: u32,
    pub index_count: u32,
    pub progress: Vec<f32>, // cumulative distance per vertex in mm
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
    let mut normals = Vec::with_capacity(n * 3);
    let mut colors = Vec::with_capacity(n * 4);
    for v in &verts {
        positions.extend_from_slice(&v.position);
        normals.extend_from_slice(&v.normal);
        colors.extend_from_slice(&v.color);
    }
    let index_count = indices.len() as u32;
    MeshData {
        positions,
        normals,
        colors,
        indices,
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

/// Result of running the trim + bounds pipeline for the FEM preparation stage.
/// Returned by [`apply_trim`] so every IPC can produce the same numbers and
/// keep the same `clean_*_bounds` reference for the front-end overlay planes.
struct TrimOutcome {
    segments: Vec<gcode_parser::Segment>,
    physical_y_start: f32,
    physical_y_end: f32,
    physical_x_start: f32,
    physical_x_end: f32,
}

/// Compute centreline bounds, derive trim planes, run the kernel trim and
/// emit diagnostic logging.  Shared by `build_mesh`, `build_brep_preview`
/// and the B-Rep STEP export so all three observe the *same* boundary.
///
/// `structure_width` / `structure_length`: scaffold Y and X extents from
/// the generator params.  When supplied the trim planes are anchored to the
/// structural face (`[0, structure_width]`), NOT to the segment arc tips.
/// This is required because U-turn arcs extend slightly past the straight-leg
/// terminal, so anchoring to segment bounds places the cut plane INSIDE the
/// arc — the flat cap is then created mid-arc and the scaffold still looks
/// rounded from outside.
fn apply_trim(
    segments: Vec<gcode_parser::Segment>,
    params: &TubeParams,
    trim_enabled: bool,
    trim_offset: f32,
    trim_side: Option<&str>,
    fuse_layers: bool,
    structure_width: Option<f32>,
    structure_length: Option<f32>,
    arc_radius: f32, // scaffold line_path_radius
    tag: &str,
) -> TrimOutcome {
    let bounds = ScaffoldBounds::from_segments(&segments);
    let filament_radius = params.diameter / 2.0;

    // ── Physical faces reported to the frontend as `clean_*_bounds` ──────────
    //
    // With the scaffold dimensions known the faces are the **structural box**,
    // widened only if the printed centre-line genuinely runs past it.  Reading
    // the box off the centre-line (not off the swept surface) is deliberate: a
    // serpentine's two free ends carry round caps that stick out one filament
    // radius past the boundary when `extend_leg_ends` is on, and with an even
    // leg count *both* of those ends sit on the same side.  A face that follows
    // the raw surface bbox would then be dragged outward on one side only, and
    // an electrode centred on it lands half a radius off the grid — the reason
    // a 1.6 mm pitch misbehaved on a 14.88 mm scaffold while 1.0 / 1.2 / 1.4,
    // whose leg counts are odd, looked fine.
    //
    // Without them (imported G-code) there is no box to anchor to, so the faces
    // fall back to the swept-tube surface.
    //
    // These must stay the reference `TrimPlanes::from_params` cuts against: the
    // viewport draws the red overlay (and the GPU clip plane) as
    // `clean ± trim_offset`, so the two drift apart the moment they disagree.
    let ref_y_lo = structure_width.map_or(bounds.y_start - filament_radius, |_| {
        bounds.y_start.min(0.0)
    });
    let ref_y_hi = structure_width
        .unwrap_or(bounds.y_end + filament_radius)
        .max(bounds.y_end);
    let ref_x_lo = structure_length.map_or(bounds.x_start - filament_radius, |_| {
        bounds.x_start.min(0.0)
    });
    let ref_x_hi = structure_length
        .unwrap_or(bounds.x_end + filament_radius)
        .max(bounds.x_end);

    if !trim_enabled {
        println!(
            "[{tag}] trim disabled  ref y=[{:.3},{:.3}] x=[{:.3},{:.3}]  segs={}  fuse_layers={fuse_layers}",
            ref_y_lo, ref_y_hi, ref_x_lo, ref_x_hi, segments.len(),
        );
        return TrimOutcome {
            segments,
            physical_y_start: ref_y_lo,
            physical_y_end: ref_y_hi,
            physical_x_start: ref_x_lo,
            physical_x_end: ref_x_hi,
        };
    }

    let side = TrimSide::parse(trim_side);
    let planes = TrimPlanes::from_params(
        bounds,
        filament_radius,
        trim_offset,
        side,
        structure_width,
        structure_length,
        arc_radius,
    );
    let before = segments.len();
    let report = trim_segments(&segments, planes, filament_radius);

    println!(
        "[{tag}] trim ON  offset={trim_offset:.3} side={side:?} fuse_layers={fuse_layers} \
         ref y=[{:.3},{:.3}] x=[{:.3},{:.3}] \
         planes y=[{:.3},{:.3}] x=[{:.3},{:.3}] \
         segs before={before} kept={} dropped={} clipped={}",
        ref_y_lo,
        ref_y_hi,
        ref_x_lo,
        ref_x_hi,
        planes.y_min,
        planes.y_max,
        planes.x_min,
        planes.x_max,
        report.kept.len(),
        report.dropped,
        report.clipped,
    );

    TrimOutcome {
        segments: report.kept,
        physical_y_start: ref_y_lo,
        physical_y_end: ref_y_hi,
        physical_x_start: ref_x_lo,
        physical_x_end: ref_x_hi,
    }
}

/// Build the tube mesh for the supplied parse-result.  Heavy command — only
/// call when geometry-affecting params actually changed.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn build_mesh(
    parsed: ParseResult,
    params: TubeParams,
    show_travel: bool,
    section_visible: Vec<bool>,
    layer_min: u32,
    layer_max: u32,
    trim_enabled: Option<bool>,
    trim_offset: Option<f32>,
    trim_side: Option<String>,
    structure_width: Option<f32>,  // scaffold Y extent
    structure_length: Option<f32>, // scaffold X extent
    line_path_radius: Option<f32>, // scaffold arc radius — guards against mid-arc cut
    fuse_layers: Option<bool>,
) -> MeshData {
    let mask = make_section_mask(&section_visible);
    let trim_outcome = apply_trim(
        parsed.segments,
        &params,
        trim_enabled.unwrap_or(false),
        trim_offset.unwrap_or(0.0),
        trim_side.as_deref(),
        fuse_layers.unwrap_or(false),
        structure_width,
        structure_length,
        line_path_radius.unwrap_or(0.0),
        "build_mesh",
    );

    let (verts, idxs, progress) = build_tube_mesh_with_progress(
        &trim_outcome.segments,
        &params,
        show_travel,
        &mask,
        layer_min,
        layer_max,
    );
    pack(
        verts,
        idxs,
        progress,
        [trim_outcome.physical_y_start, trim_outcome.physical_y_end],
        [trim_outcome.physical_x_start, trim_outcome.physical_x_end],
    )
}

/// Capsule-union "B-Rep preview" mesh — sphere joints + cylinders, identical
/// to the geometry of the B-Rep STEP export.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn build_brep_preview(
    parsed: ParseResult,
    params: TubeParams,
    show_travel: bool,
    section_visible: Vec<bool>,
    layer_min: u32,
    layer_max: u32,
    trim_enabled: Option<bool>,
    trim_offset: Option<f32>,
    trim_side: Option<String>,
    structure_width: Option<f32>,
    structure_length: Option<f32>,
    line_path_radius: Option<f32>,
    fuse_layers: Option<bool>,
) -> MeshData {
    let mask = make_section_mask(&section_visible);
    let trim_outcome = apply_trim(
        parsed.segments,
        &params,
        trim_enabled.unwrap_or(false),
        trim_offset.unwrap_or(0.0),
        trim_side.as_deref(),
        fuse_layers.unwrap_or(false),
        structure_width,
        structure_length,
        line_path_radius.unwrap_or(0.0),
        "build_brep_preview",
    );

    let (verts, idxs, progress) = build_brep_preview_mesh_with_progress(
        &trim_outcome.segments,
        &params,
        show_travel,
        &mask,
        layer_min,
        layer_max,
    );
    pack(
        verts,
        idxs,
        progress,
        [trim_outcome.physical_y_start, trim_outcome.physical_y_end],
        [trim_outcome.physical_x_start, trim_outcome.physical_x_end],
    )
}

// ── Mesh exports (STL / OBJ / faceted STEP) ─────────────────────────────────

#[derive(Serialize)]
pub struct ExportResult {
    pub path: String,
    pub triangles: u32,
    pub vertices: u32,
}

fn build_mesh_for_export(
    parsed: &ParseResult,
    params: &TubeParams,
    show_travel: bool,
    section_visible: Vec<bool>,
    layer_min: u32,
    layer_max: u32,
    brep_preview: bool,
) -> (Vec<mesh_gen::Vertex>, Vec<u32>) {
    let mask = make_section_mask(&section_visible);
    if brep_preview {
        build_brep_preview_mesh(
            &parsed.segments,
            params,
            show_travel,
            &mask,
            layer_min,
            layer_max,
        )
    } else {
        build_tube_mesh(
            &parsed.segments,
            params,
            show_travel,
            &mask,
            layer_min,
            layer_max,
        )
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn export_stl(
    parsed: ParseResult,
    params: TubeParams,
    show_travel: bool,
    section_visible: Vec<bool>,
    layer_min: u32,
    layer_max: u32,
    brep_preview: bool,
    path: String,
) -> Result<ExportResult, String> {
    let (verts, idxs) = build_mesh_for_export(
        &parsed,
        &params,
        show_travel,
        section_visible,
        layer_min,
        layer_max,
        brep_preview,
    );
    let file = fs::File::create(&path).map_err(|e| e.to_string())?;
    let mut w = BufWriter::new(file);
    write_stl(&mut w, &verts, &idxs).map_err(|e| e.to_string())?;
    Ok(ExportResult {
        path,
        triangles: (idxs.len() / 3) as u32,
        vertices: verts.len() as u32,
    })
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn export_obj(
    parsed: ParseResult,
    params: TubeParams,
    show_travel: bool,
    section_visible: Vec<bool>,
    layer_min: u32,
    layer_max: u32,
    brep_preview: bool,
    path: String,
) -> Result<ExportResult, String> {
    let (verts, idxs) = build_mesh_for_export(
        &parsed,
        &params,
        show_travel,
        section_visible,
        layer_min,
        layer_max,
        brep_preview,
    );
    let file = fs::File::create(&path).map_err(|e| e.to_string())?;
    let mut w = BufWriter::new(file);
    write_obj(&mut w, &verts, &idxs).map_err(|e| e.to_string())?;
    Ok(ExportResult {
        path,
        triangles: (idxs.len() / 3) as u32,
        vertices: verts.len() as u32,
    })
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn export_step(
    parsed: ParseResult,
    params: TubeParams,
    show_travel: bool,
    section_visible: Vec<bool>,
    layer_min: u32,
    layer_max: u32,
    brep_preview: bool,
    path: String,
) -> Result<ExportResult, String> {
    let (verts, idxs) = build_mesh_for_export(
        &parsed,
        &params,
        show_travel,
        section_visible,
        layer_min,
        layer_max,
        brep_preview,
    );
    let file = fs::File::create(&path).map_err(|e| e.to_string())?;
    let mut w = BufWriter::new(file);
    write_step(&mut w, &verts, &idxs).map_err(|e| e.to_string())?;
    Ok(ExportResult {
        path,
        triangles: (idxs.len() / 3) as u32,
        vertices: verts.len() as u32,
    })
}

// ── B-Rep STEP (real CAD solid via OpenCascade) ─────────────────────────────

#[derive(Serialize)]
pub struct BrepExportResult {
    pub path: String,
    pub stats: BrepStats,
}

/// Progress event payload emitted on the `brep-progress` channel during export.
#[derive(Clone, Serialize)]
pub struct BrepProgress {
    pub stage: String,
    pub fraction: f32,
}

fn brep_stage(pct: usize) -> &'static str {
    match pct {
        0..=4 => "Preparing",
        5..=80 => "Sweeping filaments",
        81..=85 => "Fusing lattice (union)",
        86..=89 => "Validating fused solid",
        90..=95 => "Trimming terminals",
        96..=99 => "Writing STEP",
        _ => "Done",
    }
}

#[derive(Serialize)]
pub struct BrepStepStats {
    pub cylindrical_faces: u32,
    pub toroidal_faces: u32,
    pub generic_swept_faces: u32,
    pub polyline_trim_curves: u32,
    pub shared_edge_curves: u32,
}

#[derive(Serialize)]
pub struct BrepStats {
    pub toolpaths: u32,
    pub solids: u32,
    pub segments: u32,
    pub union: Option<BrepUnionStats>,
    pub step: Option<BrepStepStats>,
    /// Open or over-used edges the kernel's gates found in the export (0 = every
    /// solid is a closed shell).  The Export tab reports "watertight" off this
    /// number; it used to be dropped here, so the tab read `undefined` as 0 and
    /// reported a watertight part whatever the kernel had found.
    pub manifold_violations: u32,
    /// Contact patches imprinted onto the plates and their area (mm²).
    pub contact_patches: u32,
    pub contact_area: f64,
}

#[derive(Serialize)]
pub struct BrepUnionStats {
    pub elbow_broad_phase: u32,
    pub elbow_real_overlaps: u32,
    pub elbow_overlap_found: u32,
    pub elbow_curves: u32,
    pub elbow_open_curves: u32,
    pub elbow_open_trims: u32,
    pub elbow_closed_trims: u32,
    pub cylinder_cross_trims: u32,
    pub marching_fallbacks: u32,
    pub partial_open_trims: bool,
}

impl From<ExportStats> for BrepStats {
    fn from(s: ExportStats) -> Self {
        Self {
            toolpaths: s.toolpaths as u32,
            solids: s.solids as u32,
            segments: s.segments as u32,
            union: s.union.map(|u| BrepUnionStats {
                elbow_broad_phase: u.elbow_broad_phase as u32,
                elbow_real_overlaps: u.elbow_real_overlaps as u32,
                elbow_overlap_found: u.elbow_overlap_found as u32,
                elbow_curves: u.elbow_curves as u32,
                elbow_open_curves: u.elbow_open_curves as u32,
                elbow_open_trims: u.elbow_open_trims as u32,
                elbow_closed_trims: u.elbow_closed_trims as u32,
                cylinder_cross_trims: u.cylinder_cross_trims as u32,
                marching_fallbacks: u.marching_fallbacks as u32,
                partial_open_trims: u.partial_open_trims,
            }),
            step: s.step.map(|st| BrepStepStats {
                cylindrical_faces: st.cylindrical_faces as u32,
                toroidal_faces: st.toroidal_faces as u32,
                generic_swept_faces: st.generic_swept_faces as u32,
                polyline_trim_curves: st.polyline_trim_curves as u32,
                shared_edge_curves: st.shared_edge_curves as u32,
            }),
            manifold_violations: s.manifold_violations.min(u32::MAX as usize) as u32,
            contact_patches: s.contact_patches as u32,
            contact_area: s.contact_area,
        }
    }
}

/// Real CAD B-Rep STEP export via cadcore analytic surfaces.
///
/// Trim is handled natively inside `write_brep_step` using
/// `cadcore::ops::clip_polyline` — no segment-level pre-clipping needed here.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn export_brep_step(
    window: tauri::Window,
    parsed: ParseResult,
    brep_params: BrepParams,
    section_visible: Vec<bool>,
    layer_min: u32,
    layer_max: u32,
    path: String,
) -> Result<BrepExportResult, String> {
    use std::sync::atomic::Ordering;
    use std::sync::Arc;
    use tauri::Emitter;

    // An async command: a plain `fn` command runs on the MAIN thread in Tauri 2,
    // and the window stops answering the OS for the whole export ("Not
    // responding").  The work itself is blocking, so it goes to the blocking
    // pool; the window keeps painting the progress bar.
    tauri::async_runtime::spawn_blocking(move || -> Result<BrepExportResult, String> {
        // Extract full (unclipped) toolpaths — cadcore clips them via clip_polyline.
        let toolpaths = brep::extract_toolpaths(
            &parsed.segments,
            layer_min,
            layer_max,
            brep_params.simplify_eps,
            brep_params.max_segments,
            Some(&section_visible),
        );

        // Run the build/union/serialise on a worker thread so we can poll the
        // shared progress counter and stream `brep-progress` events to the UI
        // (the union of large models is fast, but the user gets live feedback and
        // never sees a frozen window).
        let progress = Arc::new(AtomicUsize::new(0));
        let pc = progress.clone();
        let path_c = path.clone();
        let worker = std::thread::spawn(move || -> Result<ExportStats, String> {
            let file = fs::File::create(&path_c).map_err(|e| e.to_string())?;
            let mut w = BufWriter::new(file);
            let stats =
                write_brep_step(&mut w, &toolpaths, &brep_params, &pc).map_err(|e| e.to_string())?;
            w.flush().map_err(|e| e.to_string())?;
            Ok(stats)
        });

        let emit = |pct: usize| {
            let _ = window.emit(
                "brep-progress",
                BrepProgress {
                    stage: brep_stage(pct).to_string(),
                    fraction: (pct as f32 / 100.0).clamp(0.0, 1.0),
                },
            );
        };
        emit(0);
        while !worker.is_finished() {
            emit(progress.load(Ordering::Relaxed));
            std::thread::sleep(std::time::Duration::from_millis(60));
        }
        let stats = worker
            .join()
            .map_err(|_| "export thread panicked".to_string())??;
        emit(100);

        Ok(BrepExportResult {
            path,
            stats: stats.into(),
        })
    })
    .await
    .map_err(|e| format!("export task failed: {e}"))?
}

/// Tessellated B-rep solids for publication figures.
///
/// The viewport's tube mesh is an approximation - swept tubes that overlap at
/// every crossing and stay open at their ends - and a figure that cuts it open
/// shows that approximation instead of the model. This builds the same solids
/// the STEP export writes (one closed body per filament path) and returns
/// them tessellated at `chord_tol` (mm): closed bodies can be cut and capped
/// cleanly, and in an opaque render they look exactly like their union.
/// The STEP is written to memory and read back with the kernel's own importer,
/// so the figure shows what the export would contain, face for face.
#[tauri::command]
pub fn figure_brep_faces(
    parsed: ParseResult,
    brep_params: BrepParams,
    section_visible: Vec<bool>,
    layer_min: u32,
    layer_max: u32,
    chord_tol: Option<f64>,
) -> Result<Vec<brep::FaceMesh>, String> {
    let toolpaths = brep::extract_toolpaths(
        &parsed.segments,
        layer_min,
        layer_max,
        brep_params.simplify_eps,
        brep_params.max_segments,
        Some(&section_visible),
    );
    let progress = AtomicUsize::new(0);
    let mut buf: Vec<u8> = Vec::new();
    write_brep_step(&mut buf, &toolpaths, &brep_params, &progress).map_err(|e| e.to_string())?;
    let text = String::from_utf8(buf).map_err(|e| e.to_string())?;
    let opts = brep::ImportOptions {
        chord_tol: chord_tol.unwrap_or(0.003).max(1.0e-4),
        ..brep::ImportOptions::default()
    };
    let (meshes, _report) = brep::import_step(&text, &opts).map_err(|e| format!("tessellation failed: {e}"))?;
    Ok(meshes)
}

/// Compute diagnostics for trimming.
#[tauri::command]
pub fn get_trim_diagnostics(
    parsed: ParseResult,
    brep_params: brep::BrepParams,
    section_visible: Vec<bool>,
    layer_min: u32,
    layer_max: u32,
) -> Result<brep::TrimDiagnostics, String> {
    let toolpaths = brep::extract_toolpaths(
        &parsed.segments,
        layer_min,
        layer_max,
        brep_params.simplify_eps,
        brep_params.max_segments,
        Some(&section_visible),
    );
    Ok(brep::run_trim_diagnostics(&toolpaths, &brep_params))
}

// ── G-code export (ParseResult → .gcode) ────────────────────────────────────

#[derive(Serialize)]
pub struct GcodeExportResult {
    pub path: String,
    pub extrude_moves: u32,
    pub travel_moves: u32,
    pub total_segments: u32,
}

/// Prepare once for inspection. The frontend saves this exact string without regenerating.
#[tauri::command]
pub fn prepare_print_gcode(
    params: PShapeScaffoldParams,
    printer_profile: MachineProfile,
    parsed: Option<ParseResult>,
) -> Result<String, String> {
    match parsed {
        Some(path) => scaffold_gen::print_program::generate_print_program(&path, &params, &printer_profile),
        None => generate_scaffold_gcode_for_machine(&params, &printer_profile).map_err(|e| e.to_string()),
    }
}

/// Rebuild a placed path using explicit DIW process parameters, never FDM guesses.
#[tauri::command]
pub fn export_gcode(
    parsed: ParseResult,
    printer_profile: MachineProfile,
    path: String,
    params: Option<PShapeScaffoldParams>,
) -> Result<GcodeExportResult, String> {
    let params = params.ok_or("Print parameters are required. Open Prepare G-code before exporting.")?;
    let text = prepare_print_gcode(params, printer_profile, Some(parsed))?;
    let extrude_moves = text.lines().filter(|l| l.starts_with("G1 ") && l.contains(" E")).count() as u32;
    let travel_moves = text.lines().filter(|l| l.starts_with("G1 ") && !l.contains(" E")).count() as u32;
    fs::write(&path, text).map_err(|e| e.to_string())?;
    Ok(GcodeExportResult { path, extrude_moves, travel_moves, total_segments: extrude_moves + travel_moves })
}
// All trim / bounds helpers now live in `fem_prep`.

#[cfg(test)]
mod tests {
    use super::*;
    use gcode_parser::Segment;

    fn ex_seg(start: [f32; 3], end: [f32; 3]) -> Segment {
        Segment { start, end, section: SectionType::Infill, layer: 0, is_extrusion: true }
    }

    /// A serpentine whose free ends were pushed out by `extend_leg_ends`: the
    /// centre-line reaches y = 0 on the low side (cap surface at −r) while the
    /// high side stops one radius short of `structure_width` (cap surface at
    /// exactly `structure_width`).  This is what an EVEN leg count produces —
    /// both free ends land on the same side.
    fn extended_low_end_segments(width: f32, r: f32) -> Vec<Segment> {
        vec![
            ex_seg([0.0, 0.0, 0.0], [10.0, 0.0, 0.0]),
            ex_seg([0.0, width - r, 0.0], [10.0, width - r, 0.0]),
        ]
    }

    /// Given the scaffold's structural box, the faces are its terminal planes —
    /// the protruding cap does not drag the low face out to `−r`.  That is what
    /// keeps a `W`-wide electrode on the grid instead of half a radius off it.
    #[test]
    fn structural_box_ignores_a_protruding_end_cap() {
        let width = 14.88_f32;
        let params = TubeParams { diameter: 0.546, ..TubeParams::default() };
        let r = params.diameter / 2.0;
        let out = apply_trim(
            extended_low_end_segments(width, r),
            &params,
            false,
            0.0,
            Some("both"),
            false,
            Some(width),
            Some(10.0),
            0.0,
            "test",
        );

        assert!(
            out.physical_y_start.abs() < 1e-5,
            "low face must be the terminal plane 0, got {}",
            out.physical_y_start,
        );
        assert!(
            (out.physical_y_end - width).abs() < 1e-5,
            "high face must be the terminal plane {width}, got {}",
            out.physical_y_end,
        );

        // A plate as wide as `W`, centred, therefore lands exactly on the grid.
        let centre = (out.physical_y_start + out.physical_y_end) / 2.0;
        assert!((centre - width / 2.0).abs() < 1e-5, "plate centre at {centre}");
    }

    /// Imported G-code has no structural box, so the faces fall back to the
    /// swept-tube surface rather than snapping to a phantom origin.
    #[test]
    fn without_a_structural_box_faces_follow_the_swept_surface() {
        let params = TubeParams { diameter: 0.546, ..TubeParams::default() };
        let r = params.diameter / 2.0;
        let out = apply_trim(
            vec![ex_seg([2.0, 3.0, 0.0], [12.0, 3.0, 0.0])],
            &params,
            false,
            0.0,
            None,
            false,
            None,
            None,
            0.0,
            "test",
        );

        assert!((out.physical_y_start - (3.0 - r)).abs() < 1e-5, "got {}", out.physical_y_start);
        assert!((out.physical_y_end - (3.0 + r)).abs() < 1e-5, "got {}", out.physical_y_end);
        assert!((out.physical_x_start - (2.0 - r)).abs() < 1e-5, "got {}", out.physical_x_start);
        assert!((out.physical_x_end - (12.0 + r)).abs() < 1e-5, "got {}", out.physical_x_end);
    }
}
