//! FEM (steady-state DC conduction) Tauri command surface.
//!
//! Thin IPC wrappers around the `fem-solver` crate plus an in-memory **result
//! registry** so the frontend can run a simulation once and then lazily pull
//! visualization / cut-plane payloads by `result_id` without re-solving.
//!
//! Heavy commands (`fem_run_simulation`) are `async` and run the solve on a
//! blocking worker via `spawn_blocking`, so the WebView UI never freezes.

use std::collections::HashMap;
use std::io::Write;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use fem_solver::types::{
    CutPlaneOptions, CutPlanePayload, FemResultSummary, MeshInfo, SimulationInput,
    StreamlineOptions, StreamlinePayload, VisualizationPayload,
};
use fem_solver::{
    generate_mesh_with_progress, solve_on_mesh_with_progress, CachedSimulation, FemMesh,
};
use gcode_parser::{ParseResult, Segment, SectionType};
use serde::{Deserialize, Serialize};
use tauri::Emitter;

/// Progress event payload emitted on the `fem-progress` channel.
#[derive(Clone, Serialize)]
struct FemProgress {
    stage: String,
    fraction: f32,
}

/// Build a progress callback that emits throttled `fem-progress` events.  The
/// `base`/`span` map a command's local 0..1 into a global bar range.
fn emitter(window: tauri::Window) -> impl Fn(&str, f32) {
    move |stage: &str, fraction: f32| {
        let _ = window.emit(
            "fem-progress",
            FemProgress {
                stage: stage.to_string(),
                fraction: fraction.clamp(0.0, 1.0),
            },
        );
    }
}

use crate::fem_prep::{trim_segments, ScaffoldBounds, TrimPlanes, TrimSide};

// ── Result registry ───────────────────────────────────────────────────────────

/// Process-wide store of solved simulations, keyed by `result_id`.
fn registry() -> &'static Mutex<HashMap<u64, Arc<CachedSimulation>>> {
    static REG: OnceLock<Mutex<HashMap<u64, Arc<CachedSimulation>>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

struct CancelState {
    streamlines: Option<Arc<AtomicBool>>,
    sample_field: Option<Arc<AtomicBool>>,
}

fn cancel_registry() -> &'static Mutex<HashMap<u64, CancelState>> {
    static REG: OnceLock<Mutex<HashMap<u64, CancelState>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

fn get_streamline_token(result_id: u64) -> Arc<AtomicBool> {
    let mut reg = cancel_registry().lock().unwrap();
    let entry = reg.entry(result_id).or_insert_with(|| CancelState {
        streamlines: None,
        sample_field: None,
    });
    if let Some(old) = &entry.streamlines {
        old.store(true, Ordering::Relaxed);
    }
    let token = Arc::new(AtomicBool::new(false));
    entry.streamlines = Some(token.clone());
    token
}

fn get_sample_field_token(result_id: u64) -> Arc<AtomicBool> {
    let mut reg = cancel_registry().lock().unwrap();
    let entry = reg.entry(result_id).or_insert_with(|| CancelState {
        streamlines: None,
        sample_field: None,
    });
    if let Some(old) = &entry.sample_field {
        old.store(true, Ordering::Relaxed);
    }
    let token = Arc::new(AtomicBool::new(false));
    entry.sample_field = Some(token.clone());
    token
}

fn next_id() -> u64 {
    static COUNTER: AtomicU64 = AtomicU64::new(1);
    COUNTER.fetch_add(1, Ordering::Relaxed)
}

/// Most-recently generated mesh, kept so "Run" can reuse it instead of
/// re-voxelizing when nothing mesh-affecting changed since "Generate mesh".
fn draft_mesh() -> &'static Mutex<Option<(u64, FemMesh)>> {
    static DRAFT: OnceLock<Mutex<Option<(u64, FemMesh)>>> = OnceLock::new();
    DRAFT.get_or_init(|| Mutex::new(None))
}

/// Hash of everything that affects mesh *geometry* (not σ, which is re-applied
/// cheaply on reuse).  Computed over the prepared segments + mesh parameters.
fn mesh_signature(segments: &[Segment], input: &SimulationInput) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    input.filament_diameter.to_bits().hash(&mut h);
    input.mesh.target_element_size.to_bits().hash(&mut h);
    input.mesh.weld_contacts.hash(&mut h);
    (input.mesh.mesh_type as u8).hash(&mut h);
    input.current_axis.index().hash(&mut h);
    input.source_at_max.hash(&mut h);
    input.contact_depth.map(|c| c.to_bits()).unwrap_or(0).hash(&mut h);
    for s in segments {
        for p in [s.start, s.end] {
            for c in p {
                c.to_bits().hash(&mut h);
            }
        }
        s.is_extrusion.hash(&mut h);
        (s.section as u8).hash(&mut h);
    }
    h.finish()
}

// ── Geometry preparation (visibility filter + terminal trim) ───────────────────

/// Optional trim/visibility parameters mirroring `build_mesh`, so the FEM domain
/// matches exactly what the user sees in the viewport.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct FemGeometryOptions {
    #[serde(default)]
    pub section_visible: Option<Vec<bool>>,
    #[serde(default)]
    pub layer_min: Option<u32>,
    #[serde(default)]
    pub layer_max: Option<u32>,
    #[serde(default)]
    pub trim_enabled: Option<bool>,
    #[serde(default)]
    pub trim_offset: Option<f32>,
    #[serde(default)]
    pub trim_side: Option<String>,
    #[serde(default)]
    pub structure_width: Option<f32>,
    #[serde(default)]
    pub structure_length: Option<f32>,
    #[serde(default)]
    pub line_path_radius: Option<f32>,
}

/// Apply the same layer/section visibility filter + terminal trim used by the
/// mesh preview, returning the conductive segment set the FEM domain is built
/// from.
fn prepare_segments(
    parsed: &ParseResult,
    filament_diameter: f32,
    opts: &FemGeometryOptions,
) -> Vec<Segment> {
    let lmin = opts.layer_min.unwrap_or(0);
    let lmax = opts.layer_max.unwrap_or(u32::MAX);
    let visible = opts.section_visible.as_ref();

    let filtered: Vec<Segment> = parsed
        .segments
        .iter()
        .filter(|s| {
            s.is_extrusion
                && s.layer >= lmin
                && s.layer <= lmax
                && visible
                    .map(|v| {
                        let idx = s.section as usize;
                        v.get(idx).copied().unwrap_or(true)
                    })
                    .unwrap_or(true)
                && !matches!(
                    s.section,
                    SectionType::Skirt | SectionType::Brim | SectionType::Raft
                )
        })
        .cloned()
        .collect();

    if !opts.trim_enabled.unwrap_or(false) {
        return filtered;
    }

    let bounds = ScaffoldBounds::from_segments(&filtered);
    let filament_radius = filament_diameter * 0.5;
    let planes = TrimPlanes::from_params(
        bounds,
        filament_radius,
        opts.trim_offset.unwrap_or(0.0),
        TrimSide::parse(opts.trim_side.as_deref()),
        opts.structure_width,
        opts.structure_length,
        opts.line_path_radius.unwrap_or(0.0),
    );
    trim_segments(&filtered, planes, filament_radius).kept
}

/// The kernel lattice for the same selection `prepare_segments` makes, or
/// `None` when the paths are not a generated serpentine scaffold.
fn prepare_lattice(
    parsed: &ParseResult,
    filament_diameter: f32,
    opts: &FemGeometryOptions,
) -> Option<brep::ScaffoldLattice> {
    let line_path_radius = opts.line_path_radius.unwrap_or(0.0) as f64;
    if line_path_radius <= 0.0 {
        return None;
    }
    let toolpaths = brep::extract_toolpaths(
        &parsed.segments,
        opts.layer_min.unwrap_or(0),
        opts.layer_max.unwrap_or(u32::MAX),
        0.0,
        0,
        opts.section_visible.as_deref(),
    );
    let params = brep::BrepParams {
        radius: filament_diameter as f64 * 0.5,
        line_path_radius,
        structure_length: opts.structure_length.unwrap_or(0.0) as f64,
        structure_width: opts.structure_width.unwrap_or(0.0) as f64,
        trim_enabled: opts.trim_enabled.unwrap_or(false),
        trim_offset: opts.trim_offset.unwrap_or(0.0) as f64,
        trim_side: opts.trim_side.clone(),
        ..brep::BrepParams::default()
    };
    brep::scaffold_lattice(&toolpaths, &params)
}

/// Generate the FEM mesh.  A generated scaffold meshed with voxels is
/// rasterised from the kernel's exact solid model (`cadcore::union::LatticeModel`:
/// the fused tubes with FLAT trimmed terminals — the solid the B-Rep export
/// writes); anything else (imported G-code, the tetrahedral family) keeps the
/// capsule-per-segment geometry.
fn generate_fem_mesh(
    parsed: &ParseResult,
    segments: &[Segment],
    input: &SimulationInput,
    opts: &FemGeometryOptions,
    report: &dyn Fn(&str, f32),
) -> Result<FemMesh, String> {
    if let Some(lattice) = prepare_lattice(parsed, input.filament_diameter, opts) {
        let (lo, hi) = lattice.model(0.0).bounds();
        // clip the box to the kept half-spaces where they are axis-aligned
        let (mut lo, mut hi) = ([lo.x as f32, lo.y as f32, lo.z as f32], [hi.x as f32, hi.y as f32, hi.z as f32]);
        for pl in &lattice.keep {
            let n = pl.normal().as_vec();
            let o = pl.frame.origin;
            for (k, (nk, ok)) in [(n.x, o.x), (n.y, o.y), (n.z, o.z)].into_iter().enumerate() {
                if nk > 0.999_999 {
                    lo[k] = lo[k].max(ok as f32);
                } else if nk < -0.999_999 {
                    hi[k] = hi[k].min(ok as f32);
                }
            }
        }
        let make = |extra: f32| -> Box<dyn Fn([f32; 3]) -> bool + Send + Sync> {
            let model = lattice.model(extra as f64);
            Box::new(move |p: [f32; 3]| {
                model.contains(cadcore_point(p))
            })
        };
        let solid = fem_solver::mesh::SolidOracle { lo, hi, make: &make };
        if let Some(res) = fem_solver::generate_mesh_from_solid_with_progress(&solid, input, report) {
            eprintln!(
                "[fem] voxel mesh from the kernel model: {} filaments, {} trim planes",
                lattice.filaments.len(),
                lattice.keep.len()
            );
            return res.map_err(|e| e.to_string());
        }
    }
    generate_mesh_with_progress(segments, input, report).map_err(|e| e.to_string())
}

fn cadcore_point(p: [f32; 3]) -> brep::KernelPoint {
    brep::KernelPoint::new(p[0] as f64, p[1] as f64, p[2] as f64)
}

// ── Commands ───────────────────────────────────────────────────────────────────

/// Mesh size summary + the boundary geometry needed to draw the FEM mesh as a
/// wireframe overlay (so the user can toggle the generated voxel mesh on/off).
#[derive(Serialize)]
pub struct MeshGeometry {
    pub info: MeshInfo,
    /// `"voxel"` or `"tetrahedral"`.
    pub kind: String,
    /// Node coordinates, mm — `[x,y,z,…]`.
    pub node_positions: Vec<f32>,
    /// Boundary faces as flat quads `[a,b,c,d, …]` (voxel mesh; empty for tets).
    pub boundary_quads: Vec<u32>,
    /// Boundary surface triangles `[a,b,c,…]` (both families; used for tets).
    pub surface_tris: Vec<u32>,
}

fn mesh_geometry(mesh: &FemMesh) -> MeshGeometry {
    let mut node_positions = Vec::with_capacity(mesh.nodes.len() * 3);
    for n in &mesh.nodes {
        node_positions.extend_from_slice(n);
    }
    let mut boundary_quads = Vec::with_capacity(mesh.boundary_faces.len() * 4);
    for q in &mesh.boundary_faces {
        boundary_quads.extend_from_slice(q);
    }
    let mut surface_tris = Vec::with_capacity(mesh.surface_tris.len() * 3);
    for t in &mesh.surface_tris {
        surface_tris.extend_from_slice(t);
    }
    let kind = match mesh.kind {
        fem_solver::types::MeshType::Voxel => "voxel",
        fem_solver::types::MeshType::Tetrahedral => "tetrahedral",
    }
    .to_string();
    MeshGeometry {
        info: mesh.info(),
        kind,
        node_positions,
        boundary_quads,
        surface_tris,
    }
}

/// Generate (only) the FEM mesh and return its summary + boundary geometry —
/// used for the "Generate mesh" button and progressive visualization (show
/// mesh first, before the solve).
#[tauri::command]
pub async fn fem_generate_mesh(
    window: tauri::Window,
    parsed: ParseResult,
    input: SimulationInput,
    geometry: Option<FemGeometryOptions>,
) -> Result<MeshGeometry, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let report = emitter(window);
        let opts = geometry.unwrap_or_default();
        let segments = prepare_segments(&parsed, input.filament_diameter, &opts);
        let mesh = generate_fem_mesh(&parsed, &segments, &input, &opts, &report)?;
        let geo = mesh_geometry(&mesh);
        // Cache the mesh so a following "Run" reuses it instead of re-meshing.
        let sig = mesh_signature(&segments, &input);
        if let Ok(mut d) = draft_mesh().lock() {
            *d = Some((sig, mesh));
        }
        report("Done", 1.0);
        Ok(geo)
    })
    .await
    .map_err(|e| format!("mesh task failed: {e}"))?
}

/// Fetch the boundary geometry of an already-solved result's mesh (for the
/// "Show mesh" toggle after a simulation has run).
#[tauri::command]
pub fn fem_mesh_geometry(result_id: u64) -> Result<MeshGeometry, String> {
    let reg = registry().lock().map_err(|_| "registry poisoned".to_string())?;
    let sim = reg
        .get(&result_id)
        .ok_or_else(|| format!("unknown result_id {result_id}"))?;
    Ok(mesh_geometry(&sim.mesh))
}

/// Run a full steady-state conduction simulation.  Stores the solved state in
/// the registry and returns the scalar summary.  Async + blocking worker so the
/// UI stays responsive during the solve.
#[tauri::command]
pub async fn fem_run_simulation(
    window: tauri::Window,
    parsed: ParseResult,
    input: SimulationInput,
    geometry: Option<FemGeometryOptions>,
) -> Result<FemResultSummary, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !input.enabled {
            return Err("FEM simulation is disabled".to_string());
        }
        let report = emitter(window);
        let opts = geometry.unwrap_or_default();
        let segments = prepare_segments(&parsed, input.filament_diameter, &opts);
        let sig = mesh_signature(&segments, &input);

        // Reuse the mesh from a prior "Generate mesh" when nothing
        // mesh-affecting changed — only σ is re-applied (it's cheap and doesn't
        // change geometry).  Otherwise voxelize fresh.
        let mesh = {
            let reuse = draft_mesh()
                .lock()
                .ok()
                .and_then(|d| d.as_ref().filter(|(s, _)| *s == sig).map(|(_, m)| m.clone()));
            match reuse {
                Some(mut m) => {
                    for s in m.element_sigma.iter_mut() {
                        *s = input.sigma_scaffold;
                    }
                    report("Reusing mesh", 0.4);
                    m
                }
                None => generate_fem_mesh(&parsed, &segments, &input, &opts, &|st, f| report(st, f * 0.4))?,
            }
        };

        let id = next_id();
        let sim = solve_on_mesh_with_progress(id, mesh, &input, &|st, f| report(st, 0.4 + f * 0.6))
            .map_err(|e| e.to_string())?;
        report("Done", 1.0);
        let cached = sim.into_cached();
        let summary = cached.summary.clone();
        registry()
            .lock()
            .map_err(|_| "result registry poisoned".to_string())?
            .insert(id, Arc::new(cached));
        Ok(summary)
    })
    .await
    .map_err(|e| format!("solve task failed: {e}"))?
}

/// Fetch the surface + glyph visualization payload for a solved result.
#[tauri::command]
pub async fn fem_get_visualization_data(result_id: u64) -> Result<VisualizationPayload, String> {
    let sim = {
        let reg = registry().lock().map_err(|_| "registry poisoned".to_string())?;
        reg.get(&result_id)
            .cloned()
            .ok_or_else(|| format!("unknown result_id {result_id}"))?
    };
    tauri::async_runtime::spawn_blocking(move || {
        Ok(sim.visualization())
    })
    .await
    .map_err(|e| format!("visualization task failed: {e}"))?
}

/// Sample the field on an interactive cut plane.
#[tauri::command]
pub async fn fem_update_cut_plane(
    result_id: u64,
    options: CutPlaneOptions,
) -> Result<CutPlanePayload, String> {
    let sim = {
        let reg = registry().lock().map_err(|_| "registry poisoned".to_string())?;
        reg.get(&result_id)
            .cloned()
            .ok_or_else(|| format!("unknown result_id {result_id}"))?
    };
    tauri::async_runtime::spawn_blocking(move || {
        Ok(sim.cut_plane(options))
    })
    .await
    .map_err(|e| format!("cut plane task failed: {e}"))?
}

/// Compute current-flow streamlines that stay strictly inside the scaffold body.
#[tauri::command]
pub async fn fem_compute_streamlines(
    result_id: u64,
    options: StreamlineOptions,
) -> Result<StreamlinePayload, String> {
    let sim = {
        let reg = registry().lock().map_err(|_| "registry poisoned".to_string())?;
        reg.get(&result_id)
            .cloned()
            .ok_or_else(|| format!("unknown result_id {result_id}"))?
    };
    let cancel = get_streamline_token(result_id);
    tauri::async_runtime::spawn_blocking(move || {
        sim.streamlines(options, Some(&cancel))
    })
    .await
    .map_err(|e| format!("streamlines task failed: {e}"))?
}

/// Sampled field at arbitrary query points (for colouring the real scaffold
/// mesh with a contour-accurate rainbow).  `points` is a flat `[x,y,z,…]` array.
#[derive(Serialize)]
pub struct SampledField {
    /// Potential at each point (NaN where the point is outside the body).
    pub potential: Vec<f32>,
    /// |J| at each point (NaN outside the body).
    pub j_mag: Vec<f32>,
    pub potential_range: [f32; 2],
    pub j_magnitude_range: [f32; 2],
}

#[tauri::command]
pub async fn fem_sample_field(result_id: u64, points: Vec<f32>) -> Result<SampledField, String> {
    let sim = {
        let reg = registry().lock().map_err(|_| "registry poisoned".to_string())?;
        reg.get(&result_id)
            .cloned()
            .ok_or_else(|| format!("unknown result_id {result_id}"))?
    };
    let cancel = get_sample_field_token(result_id);
    tauri::async_runtime::spawn_blocking(move || {
        let pts: Vec<[f32; 3]> = points
            .chunks_exact(3)
            .map(|c| [c[0], c[1], c[2]])
            .collect();
        let (potential, j_mag) = sim.sample_field(&pts, Some(&cancel))?;

        let finite_range = |v: &[f32]| {
            let mut lo = f32::INFINITY;
            let mut hi = f32::NEG_INFINITY;
            for &x in v {
                if x.is_finite() {
                    lo = lo.min(x);
                    hi = hi.max(x);
                }
            }
            if lo.is_finite() {
                [lo, hi]
            } else {
                [0.0, 0.0]
            }
        };
        let potential_range = finite_range(&potential);
        let j_magnitude_range = finite_range(&j_mag);
        Ok(SampledField {
            potential,
            j_mag,
            potential_range,
            j_magnitude_range,
        })
    })
    .await
    .map_err(|e| format!("field sampling task failed: {e}"))?
}


/// Export the full solved simulation as a serializable cache blob so the
/// frontend can persist it in the project file and restore it later without
/// re-meshing / re-solving.
#[tauri::command]
pub fn fem_export_cache(result_id: u64) -> Result<CachedSimulation, String> {
    let reg = registry().lock().map_err(|_| "registry poisoned".to_string())?;
    let sim = reg.get(&result_id)
        .ok_or_else(|| format!("unknown result_id {result_id}"))?;
    Ok((**sim).clone())
}

/// Re-import a previously exported cache blob, registering it under a fresh
/// `result_id` (returned) so all the visualization commands work against it.
#[tauri::command]
pub fn fem_import_cache(mut cache: CachedSimulation) -> Result<FemResultSummary, String> {
    let id = next_id();
    cache.ensure_nodal_field_cache();
    let cached = cache.with_id(id);
    let summary = cached.summary.clone();
    registry()
        .lock()
        .map_err(|_| "registry poisoned".to_string())?
        .insert(id, Arc::new(cached));
    Ok(summary)
}

/// Cancel / drop a simulation result.
///
/// The CG solve is short and runs on a blocking worker, so cancellation in the
/// MVP simply drops the stored result (freeing memory and invalidating its id).
/// The cooperative in-solver cancel hook is a Phase-3 addition behind the same
/// command.
#[tauri::command]
pub fn fem_cancel_simulation(result_id: u64) -> Result<(), String> {
    registry()
        .lock()
        .map_err(|_| "registry poisoned".to_string())?
        .remove(&result_id);
    Ok(())
}

/// Export results to disk.  `format` ∈ {"json", "csv"}.
///
/// * `json` → the scalar summary.
/// * `csv`  → per-element centroid + |J| + J components (for external plotting).
#[tauri::command]
pub fn fem_export_results(result_id: u64, format: String, path: String) -> Result<String, String> {
    let sim = {
        let reg = registry().lock().map_err(|_| "registry poisoned".to_string())?;
        reg.get(&result_id)
            .cloned()
            .ok_or_else(|| format!("unknown result_id {result_id}"))?
    };

    match format.as_str() {
        "json" => {
            let s = serde_json::to_string_pretty(&sim.summary).map_err(|e| e.to_string())?;
            std::fs::write(&path, s).map_err(|e| e.to_string())?;
        }
        "csv" => {
            let file = std::fs::File::create(&path).map_err(|e| e.to_string())?;
            let mut w = std::io::BufWriter::new(file);
            writeln!(w, "cx_mm,cy_mm,cz_mm,Jx,Jy,Jz,Jmag,Emag").map_err(|e| e.to_string())?;
            for f in &sim.fields {
                writeln!(
                    w,
                    "{:.6},{:.6},{:.6},{:.6e},{:.6e},{:.6e},{:.6e},{:.6e}",
                    f.center[0], f.center[1], f.center[2], f.j[0], f.j[1], f.j[2], f.j_mag, f.e_mag
                )
                .map_err(|e| e.to_string())?;
            }
        }
        other => return Err(format!("unsupported export format: {other}")),
    }
    Ok(path)
}

/// Import a STEP B-Rep CAD model, parse it, and return its tessellated faces for 3D selection.
#[tauri::command]
pub fn fem_import_step_file(path: String) -> Result<Vec<brep::FaceMesh>, String> {
    let contents = std::fs::read_to_string(&path)
        .map_err(|e| format!("failed to read STEP file: {}", e))?;
    // Trimmed-surface import: the faces come back as the file describes them
    // rather than as the nearest primitive the old reader recognised.
    let (meshes, _report) = brep::import_step(&contents, &brep::ImportOptions::default())
        .map_err(|e| format!("failed to parse STEP: {}", e))?;
    Ok(meshes)
}

/// Mesh and solve steady-state electrical conduction on a custom STEP B-Rep CAD model.
#[tauri::command]
pub async fn fem_run_brep_simulation(
    window: tauri::Window,
    path: String,
    target_element_size: f64,
    source_faces: Vec<u32>,
    sink_faces: Vec<u32>,
    sigma: f64,
    mesh_type: fem_solver::types::MeshType,
) -> Result<FemResultSummary, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let report = emitter(window);
        report("Loading STEP file", 0.05);
        let contents = std::fs::read_to_string(&path)
            .map_err(|e| format!("failed to read STEP file: {}", e))?;
        
        report("Parsing B-Rep", 0.1);
        let brep = brep::read_step_to_brep(&contents)
            .map_err(|e| format!("failed to parse STEP: {}", e))?;

        report("Meshing geometry", 0.2);
        let mesh = match mesh_type {
            fem_solver::types::MeshType::Voxel => {
                brep::build_voxel_mesh_from_brep(
                    &brep,
                    target_element_size,
                    &source_faces,
                    &sink_faces,
                    sigma,
                )?
            }
            fem_solver::types::MeshType::Tetrahedral => {
                brep::build_tet_mesh_from_brep(
                    &brep,
                    target_element_size,
                    &source_faces,
                    &sink_faces,
                    sigma,
                )?
            }
        };

        report("Solving Conduction Problem", 0.4);
        
        // Construct a SimulationInput matching this run
        let input = SimulationInput {
            enabled: true,
            input_mode: fem_solver::types::InputMode::Voltage,
            voltage: 1.0,
            input_current: 0.01,
            sigma_scaffold: sigma,
            sigma_silver: 6.3e4,
            electrode_mode: fem_solver::types::ElectrodeMode::DirichletContact,
            current_axis: fem_solver::types::CurrentAxis::Z, // fallback axis
            source_at_max: false,
            effective_length: fem_solver::types::EffectiveLengthMode::AutoTrimmed,
            cross_section: fem_solver::types::CrossSectionMode::BoundingBox,
            filament_diameter: target_element_size as f32, // fallback
            contact_depth: None,
            mesh: fem_solver::types::MeshSettings {
                target_element_size: target_element_size as f32,
                refine_electrodes: false,
                mesh_type,
                weld_contacts: false,
            },
            solver: fem_solver::types::SolverSettings {
                prefer_gpu: false,
                tolerance: 1e-7,
                max_iterations: 30000,
                preconditioner: fem_solver::types::Preconditioner::Jacobi,
                max_threads: None,
                max_ram_mb: Some(16384),
            },
            max_glyphs: 20000,
        };

        let id = next_id();
        let sim = solve_on_mesh_with_progress(id, mesh, &input, &|st, f| report(st, 0.4 + f * 0.6))
            .map_err(|e| e.to_string())?;
        report("Done", 1.0);
        let cached = sim.into_cached();
        let summary = cached.summary.clone();
        registry()
            .lock()
            .map_err(|_| "result registry poisoned".to_string())?
            .insert(id, Arc::new(cached));
        Ok(summary)
    })
    .await
    .map_err(|e| format!("solve task failed: {e}"))?
}
