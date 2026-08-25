//! Tauri command surface for the structured-lattice ANSYS viewer.
//!
//! Import loads a file once into the process registry at full resolution; every
//! later call names it by `id` and gets back only the payload it asked for.
//! Nothing here ever ships the whole field to the WebView.
//!
//! Payloads that carry bulk floats (glyphs, streamlines, slices) come back as a
//! single binary response with a JSON header packed in front:
//!
//! ```text
//! u32 json_len | json_len bytes of metadata | binary body
//! ```
//!
//! so a density change is one round trip and the numbers never pass through
//! `JSON.stringify` on a million-element array.

use std::sync::atomic::{AtomicU64, Ordering};

use serde::Serialize;
use tauri::Emitter;

use crate::ansys_analysis as an;
use crate::ansys_grid::{get_field, registry, GridSummary};
use crate::ansys_load::{grid_spec_of, load_grid, peek_header};
use crate::ansys_trace::trace;

fn next_id() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

/// Pack a JSON header plus a binary body into one IPC response.
fn packed<T: Serialize>(meta: &T, body: Vec<u8>) -> Result<tauri::ipc::Response, String> {
    let json = serde_json::to_vec(meta).map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(4 + json.len() + body.len());
    out.extend_from_slice(&(json.len() as u32).to_le_bytes());
    out.extend_from_slice(&json);
    out.extend_from_slice(&body);
    Ok(tauri::ipc::Response::new(out))
}

#[derive(Clone, Serialize)]
struct AnsysProgress {
    stage: String,
    fraction: f32,
}

// -- Folder linking ----------------------------------------------------------

/// One candidate field export found under a linked folder.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanEntry {
    pub path: String,
    pub file_name: String,
    pub size: u64,
    pub mtime: u64,
    /// `true` when the preamble declares a regular lattice we can load fully.
    pub is_grid: bool,
    pub dims: Option<[usize; 3]>,
    pub step: Option<[f64; 3]>,
    /// First header line, shown verbatim so the user can see what AEDT wrote.
    pub header: String,
    pub columns: String,
}

const FIELD_EXT: [&str; 5] = ["fld", "csv", "txt", "dat", "reg"];

/// Bounds on a folder sweep.
///
/// The user picks the folder, so the walk can land on a home directory or a
/// whole drive. Opening every candidate file to read its header is cheap once
/// and ruinous ten thousand times over. When a cap bites the scan says so
/// rather than quietly returning a partial list that looks complete.
const MAX_DIRS: usize = 4000;
const MAX_CANDIDATES: usize = 3000;

/// What a scan found, including why it found nothing.
///
/// Returning a bare list made an empty folder indistinguishable from a broken
/// button: the panel simply showed nothing. The counts below let the UI say
/// which directories it walked, how many candidate files it opened, and --
/// the case that actually bites -- that the folder holds AEDT *projects* but no
/// exported fields, which means the export step was never run.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub entries: Vec<ScanEntry>,
    pub dirs_scanned: usize,
    /// Files whose extension made them worth opening.
    pub examined: usize,
    /// Candidates whose header is not a field export after all.
    pub rejected: usize,
    /// `.aedt` projects seen anywhere in the sweep.
    pub projects: Vec<String>,
    /// A cap stopped the sweep before it finished; the listing is partial.
    pub truncated: bool,
    /// The linked folder is an `.aedtresults` directory -- AEDT's solver state,
    /// which never contains field exports. Easy folder to pick by mistake, so
    /// it is worth naming rather than leaving the user to guess.
    pub root_is_results_folder: bool,
}

/// Scan a folder for ANSYS field exports.
///
/// This is the "link the folder where the ANSYS files live" entry point: point
/// it at an AEDT project directory and it reports every export it can read,
/// with the grid geometry already parsed, so importing is one click and
/// re-importing after a re-solve is a rescan rather than a file dialog.
///
/// Recurses one level into subdirectories (AEDT scatters exports beside
/// `.aedtresults`), skips anything that does not parse as a field export, and
/// never reads more than the first few KB of a candidate.
#[tauri::command]
pub async fn ansys_scan_folder(path: String, recursive: bool) -> Result<ScanResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        trace("scan", &format!("begin {path} recursive={recursive}"));
        let root = std::path::PathBuf::from(&path);
        if !root.is_dir() {
            return Err(format!("{path} is not a folder"));
        }
        let mut out: Vec<ScanEntry> = Vec::new();
        let mut projects: Vec<String> = Vec::new();
        let mut dirs_scanned = 0usize;
        let mut examined = 0usize;
        let mut rejected = 0usize;
        let root_is_results_folder = root
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.to_ascii_lowercase().ends_with(".aedtresults"))
            .unwrap_or(false);
        let mut truncated = false;
        let mut dirs = vec![root];
        // Three levels: a study folder often holds one directory per variant,
        // each with its own project directory underneath.
        let mut depth_left = if recursive { 3usize } else { 1 };

        while depth_left > 0 && !dirs.is_empty() {
            let mut next: Vec<std::path::PathBuf> = Vec::new();
            for d in dirs.drain(..) {
                if dirs_scanned >= MAX_DIRS || examined >= MAX_CANDIDATES {
                    truncated = true;
                    break;
                }
                let Ok(rd) = std::fs::read_dir(&d) else {
                    continue;
                };
                dirs_scanned += 1;
                for entry in rd.flatten() {
                    let p = entry.path();
                    let Ok(md) = entry.metadata() else { continue };
                    if md.is_dir() {
                        next.push(p);
                        continue;
                    }
                    let ext = p
                        .extension()
                        .and_then(|e| e.to_str())
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    if ext == "aedt" {
                        projects.push(
                            p.file_name()
                                .map(|f| f.to_string_lossy().to_string())
                                .unwrap_or_default(),
                        );
                        continue;
                    }
                    if !FIELD_EXT.contains(&ext.as_str()) || md.len() == 0 {
                        continue;
                    }
                    if examined >= MAX_CANDIDATES {
                        truncated = true;
                        break;
                    }
                    examined += 1;
                    let ps = p.to_string_lossy().to_string();
                    let Ok((h1, h2)) = peek_header(&ps) else {
                        rejected += 1;
                        continue;
                    };
                    let spec = crate::ansys_grid::parse_grid_spec(&h1);
                    let low = format!("{h1} {h2}").to_ascii_lowercase();
                    // A field export either declares a grid or at least names
                    // x/y/z columns; anything else is some other CSV.
                    let looks_like_field = spec.is_some()
                        || (low.contains('x') && low.contains('y') && low.contains('z'));
                    if !looks_like_field {
                        rejected += 1;
                        continue;
                    }
                    out.push(ScanEntry {
                        file_name: p
                            .file_name()
                            .map(|f| f.to_string_lossy().to_string())
                            .unwrap_or_default(),
                        path: ps,
                        size: md.len(),
                        mtime: md
                            .modified()
                            .ok()
                            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                            .map(|d| d.as_secs())
                            .unwrap_or(0),
                        is_grid: spec.is_some(),
                        dims: spec.map(|s| s.dims),
                        step: spec.map(|s| s.step),
                        header: h1,
                        columns: h2,
                    });
                }
            }
            dirs = next;
            depth_left -= 1;
        }

        trace(
            "scan",
            &format!(
                "done dirs={dirs_scanned} examined={examined} found={} truncated={truncated}",
                out.len()
            ),
        );
        // Newest first: after a re-solve the fresh export is what you want.
        out.sort_by(|a, b| b.mtime.cmp(&a.mtime));
        projects.sort();
        projects.dedup();
        Ok(ScanResult {
            entries: out,
            dirs_scanned,
            examined,
            rejected,
            projects,
            truncated,
            root_is_results_folder,
        })
    })
    .await
    .map_err(|e| format!("scan task failed: {e}"))?
}

/// Is this file loadable as a full lattice?
#[tauri::command]
pub fn ansys_is_grid(path: String) -> bool {
    grid_spec_of(&path).is_some()
}

// -- Import / lifecycle ------------------------------------------------------

/// Load a grid export at full resolution into the process registry.
#[tauri::command]
pub async fn ansys_load_grid(
    window: tauri::Window,
    path: String,
) -> Result<GridSummary, String> {
    let size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
    trace("load", &format!("begin {path} ({size} bytes)"));
    let p = path.clone();
    let loaded = tauri::async_runtime::spawn_blocking(move || {
        let w = window;
        load_grid(&p, |frac| {
            let _ = w.emit(
                "ansys-progress",
                AnsysProgress {
                    stage: "reading".into(),
                    fraction: frac,
                },
            );
        })
    })
    .await
    .map_err(|e| format!("import task failed: {e}"))??;

    let f = loaded.field;
    let (bmin, bmax) = f.conductor_bounds();
    let id = next_id();
    let summary = GridSummary {
        id,
        file_name: std::path::Path::new(&path)
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_else(|| path.clone()),
        path: path.clone(),
        field_type: f.field_type,
        has_vectors: f.has_vectors,
        dims: f.dims,
        origin: f.origin,
        step: f.step,
        bounds_min: bmin,
        bounds_max: bmax,
        lattice_cells: f.dims[0] * f.dims[1] * f.dims[2],
        valid_cells: f.valid_count,
        conductor_volume_mm3: f.conductor_volume(),
        scalar_min: f.scalar_min,
        scalar_max: f.scalar_max,
        cells_across_feature: f.cells_across_feature(),
        mtime: f.mtime,
        file_len: f.file_len,
    };

    if loaded.off_lattice > 0 || loaded.out_of_box > 0 {
        // Not fatal, but the user must know the file was not fully consumed.
        log::warn!(
            "ANSYS grid {path}: {} rows off-lattice, {} outside the declared box (of {} rows)",
            loaded.off_lattice,
            loaded.out_of_box,
            loaded.rows
        );
    }

    trace(
        "load",
        &format!(
            "done id={id} dims={:?} valid={} rows={}",
            summary.dims, summary.valid_cells, loaded.rows
        ),
    );
    registry().lock().unwrap().insert(id, std::sync::Arc::new(f));
    Ok(summary)
}

/// Drop a loaded field and free its memory.
#[tauri::command]
pub fn ansys_release(id: u64) {
    registry().lock().unwrap().remove(&id);
    // Derived fields are cached per (field, kind, axis) and are worth tens of
    // megabytes each; they have to go with the field they belong to.
    crate::ansys_derive::forget(id);
}

/// Summarise a derived field -- range, percentiles, and how much of the
/// conductor it is even defined on.
///
/// The UI needs this before it can offer a sensible colour range: curvature and
/// |J| differ by orders of magnitude and neither shares a scale with the other.
#[tauri::command]
pub async fn ansys_derived_summary(
    id: u64,
    kind: crate::ansys_derive::Derived,
    axis: usize,
) -> Result<crate::ansys_derive::DerivedSummary, String> {
    tauri::async_runtime::spawn_blocking(move || {
        trace("derived", &format!("begin id={id} kind={kind:?}"));
        let f = get_field(id)?;
        let d = crate::ansys_derive::get(id, &f, kind, axis);
        trace("derived", "done");
        Ok(crate::ansys_derive::summarise(&d))
    })
    .await
    .map_err(|e| format!("derived-field task failed: {e}"))?
}

/// Has the source file changed since it was imported? Drives "re-import" in the
/// linked-folder panel after a fresh AEDT solve.
#[tauri::command]
pub fn ansys_is_stale(id: u64) -> Result<bool, String> {
    let f = get_field(id)?;
    let Ok(md) = std::fs::metadata(&f.path) else {
        return Ok(false);
    };
    let mtime = md
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    Ok(md.len() != f.file_len || mtime != f.mtime)
}

// -- Analysis ----------------------------------------------------------------

#[tauri::command]
pub async fn ansys_stats(id: u64, bins: usize) -> Result<an::FieldStats, String> {
    tauri::async_runtime::spawn_blocking(move || {
        trace("stats", &format!("begin id={id}"));
        let f = get_field(id)?;
        let r = an::field_stats(&f, bins);
        trace("stats", "done");
        Ok(r)
    })
    .await
    .map_err(|e| format!("stats task failed: {e}"))?
}

#[tauri::command]
pub async fn ansys_plane_currents(
    id: u64,
    axis: usize,
    refine: usize,
) -> Result<an::PlaneCurrentCurve, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let f = get_field(id)?;
        Ok(an::plane_currents(&f, axis, refine))
    })
    .await
    .map_err(|e| format!("plane-current task failed: {e}"))?
}

/// Which way does the current flow, how much of it, and how well does the
/// export conserve it? One call, three plane sweeps.
#[tauri::command]
pub async fn ansys_current_summary(id: u64, refine: usize) -> Result<an::CurrentSummary, String> {
    tauri::async_runtime::spawn_blocking(move || {
        trace("current_summary", &format!("begin id={id}"));
        let f = get_field(id)?;
        let r = an::current_summary(&f, refine);
        trace("current_summary", &format!("done axis={}", r.axis));
        Ok(r)
    })
    .await
    .map_err(|e| format!("current-summary task failed: {e}"))?
}

#[tauri::command]
pub async fn ansys_glyphs(id: u64, options: an::GlyphOptions) -> Result<tauri::ipc::Response, String> {
    let (meta, body) = tauri::async_runtime::spawn_blocking(move || {
        trace(
            "glyphs",
            &format!("begin id={id} budget={} placement", options.budget),
        );
        let f = get_field(id)?;
        let r = an::glyphs(id, &f, &options);
        trace("glyphs", &format!("done count={}", r.0.count));
        Ok::<_, String>(r)
    })
    .await
    .map_err(|e| format!("glyph task failed: {e}"))??;
    packed(&meta, body)
}

#[tauri::command]
pub async fn ansys_streamlines(
    id: u64,
    options: an::StreamlineOptions,
) -> Result<tauri::ipc::Response, String> {
    let (meta, body) = tauri::async_runtime::spawn_blocking(move || {
        trace("streamlines", &format!("begin id={id} count={}", options.count));
        let f = get_field(id)?;
        let r = an::streamlines(&f, &options);
        trace(
            "streamlines",
            &format!("done ok={}", r.as_ref().map(|x| x.0.line_count).unwrap_or(0)),
        );
        r
    })
    .await
    .map_err(|e| format!("streamline task failed: {e}"))??;
    packed(&meta, body)
}

#[tauri::command]
pub async fn ansys_hotspots(
    id: u64,
    options: an::HotspotOptions,
) -> Result<an::HotspotReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        trace("hotspots", &format!("begin id={id} pct={}", options.percentile));
        let f = get_field(id)?;
        let r = an::hotspots(&f, &options);
        trace("hotspots", &format!("done clusters={}", r.cluster_count));
        Ok(r)
    })
    .await
    .map_err(|e| format!("hotspot task failed: {e}"))?
}

#[tauri::command]
pub async fn ansys_slice(
    id: u64,
    axis: usize,
    position: f32,
    refine: usize,
) -> Result<tauri::ipc::Response, String> {
    let (meta, body) = tauri::async_runtime::spawn_blocking(move || {
        trace("slice", &format!("begin id={id} axis={axis} pos={position}"));
        let f = get_field(id)?;
        let r = an::slice(&f, axis, position, refine);
        trace("slice", "done");
        Ok::<_, String>(r)
    })
    .await
    .map_err(|e| format!("slice task failed: {e}"))??;
    packed(&meta, body)
}

/// The solved body as a mesh, extracted from the export's own mask.
#[tauri::command]
pub async fn ansys_surface(
    id: u64,
    options: crate::ansys_surface::SurfaceOptions,
) -> Result<tauri::ipc::Response, String> {
    let (meta, body) = tauri::async_runtime::spawn_blocking(move || {
        trace("surface", &format!("begin id={id} budget={}", options.budget_tris));
        let f = get_field(id)?;
        let r = crate::ansys_surface::conductor_surface(&f, &options);
        trace("surface", &format!("done tris={}", r.0.triangle_count));
        Ok::<_, String>(r)
    })
    .await
    .map_err(|e| format!("surface task failed: {e}"))??;

    // The mask shell stands in for the CAD when there is none, so sections are
    // cut from it the same way. It only claims the slot if no STEP has been
    // accepted: an imported body is the better outline and should not be
    // silently replaced by rebuilding the shell.
    if crate::ansys_body::get(id).map_or(true, |b| b.source != "step") {
        if let Some((positions, indices)) = unpack_surface_mesh(&body) {
            crate::ansys_body::set(
                id,
                Some(crate::ansys_body::Body {
                    positions,
                    indices,
                    source: "mask",
                }),
            );
        }
    }
    packed(&meta, body)
}

/// Pull the positions and indices back out of the surface blob.
///
/// Layout, from `ansys_surface`:
/// `u32 v | u32 t | f32[v*3] pos | f32[v*3] normal | f32[v] scalar | u32[t*3] idx`
fn unpack_surface_mesh(blob: &[u8]) -> Option<(Vec<f32>, Vec<u32>)> {
    if blob.len() < 8 {
        return None;
    }
    let v = u32::from_le_bytes(blob[0..4].try_into().ok()?) as usize;
    let t = u32::from_le_bytes(blob[4..8].try_into().ok()?) as usize;
    let pos_at = 8;
    let idx_at = 8 + v * 28;
    if blob.len() < idx_at + t * 12 {
        return None;
    }
    let positions = blob[pos_at..pos_at + v * 12]
        .chunks_exact(4)
        .map(|c| f32::from_le_bytes(c.try_into().unwrap()))
        .collect();
    let indices = blob[idx_at..idx_at + t * 12]
        .chunks_exact(4)
        .map(|c| u32::from_le_bytes(c.try_into().unwrap()))
        .collect();
    Some((positions, indices))
}

/// Load a STEP body and check it against the field's own mask.
///
/// Returns the geometry only when the two agree; the report always comes back,
/// so a refusal explains itself in millimetres instead of just failing.
#[tauri::command]
pub async fn ansys_load_step(
    id: u64,
    path: String,
    options: crate::ansys_step::StepOptions,
) -> Result<tauri::ipc::Response, String> {
    let loaded = tauri::async_runtime::spawn_blocking(move || {
        trace("step", &format!("begin id={id} {path}"));
        let f = get_field(id)?;
        let r = crate::ansys_step::load_and_check(&path, &f, &options);
        trace(
            "step",
            &match &r {
                Ok(l) => format!(
                    "done accepted={} on_surface={:.3} tris={} faces={}/{} open={}",
                    l.report.accepted,
                    l.report.on_surface,
                    l.report.triangles,
                    l.import.faces_meshed,
                    l.import.faces_total,
                    l.import.open_edges
                ),
                Err(e) => format!("failed: {e}"),
            },
        );
        r
    })
    .await
    .map_err(|e| format!("step task failed: {e}"))??;

    // Keep the triangles here too: the figure's section outline is cut from
    // them, and shipping them back over the IPC for every plane move is what
    // made that slow enough to matter.
    crate::ansys_body::set(
        id,
        if loaded.report.accepted && !loaded.indices.is_empty() {
            Some(crate::ansys_body::Body {
                positions: loaded.positions.clone(),
                indices: loaded.indices.clone(),
                source: "step",
            })
        } else {
            None
        },
    );

    // u32 vcount | u32 tcount | f32[v*3] pos | f32[v*3] normal | u32[t*3] index
    let v = loaded.positions.len() / 3;
    let t = loaded.indices.len() / 3;
    let mut body = Vec::with_capacity(8 + v * 24 + t * 12);
    body.extend_from_slice(&(v as u32).to_le_bytes());
    body.extend_from_slice(&(t as u32).to_le_bytes());
    for x in &loaded.positions {
        body.extend_from_slice(&x.to_le_bytes());
    }
    for x in &loaded.normals {
        body.extend_from_slice(&x.to_le_bytes());
    }
    for i in &loaded.indices {
        body.extend_from_slice(&i.to_le_bytes());
    }
    let meta = crate::ansys_step::StepReport {
        alignment: loaded.report,
        import: loaded.import,
    };
    packed(&meta, body)
}

/// The outline the plane cuts out of the loaded body.
///
/// Not a slice of the mask and not a chain of the raw cut: the boundary of the
/// material, with the filament crossings resolved. See [`crate::ansys_body`].
#[tauri::command]
pub async fn ansys_body_section(
    id: u64,
    axis: usize,
    position: f64,
    options: crate::ansys_body::SectionRequest,
) -> Result<tauri::ipc::Response, String> {
    let (meta, body) = tauri::async_runtime::spawn_blocking(move || {
        trace("section", &format!("begin id={id} axis={axis} pos={position}"));
        let r = crate::ansys_body::section(id, axis, position, &options);
        trace(
            "section",
            &match &r {
                Ok((m, _)) => format!(
                    "done loops={} open={} dropped={} segs={}",
                    m.loops.len(),
                    m.open_chains,
                    m.interior_dropped,
                    m.segments
                ),
                Err(e) => format!("failed: {e}"),
            },
        );
        r
    })
    .await
    .map_err(|e| format!("section task failed: {e}"))??;
    packed(&meta, body)
}

/// Forget the body kept for sectioning, when the user clears the CAD.
#[tauri::command]
pub fn ansys_clear_body(id: u64) {
    crate::ansys_body::set(id, None);
}

#[tauri::command]
pub fn ansys_probe(id: u64, point: [f32; 3]) -> Result<an::Probe, String> {
    let f = get_field(id)?;
    Ok(an::probe(&f, point))
}
