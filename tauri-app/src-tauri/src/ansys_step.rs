//! Showing the field on the real CAD body instead of on a level set of the mask.
//!
//! The shell the viewer builds from the export mask is exact to within half a
//! cell, which at 0.05 mm is fine for reading but still visibly faceted in a
//! figure. The STEP the model was built from has no such limit.
//!
//! What this does **not** change is where the data lives. AEDT exported the
//! field onto a regular grid; loading the CAD does not move a single sample.
//! The STEP replaces the *skin*, and the arrows, streamlines and slices keep
//! stopping at the mask's `occupancy >= 0.5` surface, because that is the only
//! place the solver actually reported values. Anything else would be drawing
//! field where none was computed.
//!
//! **Alignment is measured, never assumed.** A STEP file carries its own
//! coordinate frame and its own units, and it may simply be a different
//! revision of the part than the one that was solved. Any of those puts correct
//! field data on a body standing in the wrong place — a picture that looks more
//! authoritative than the mask shell while being less true. So the import
//! samples the mask occupancy at every STEP vertex: a vertex on the real
//! boundary reads ~0.5, one deep inside reads 1, one out in air reads 0. If the
//! two bodies coincide, nearly every vertex lands in the transition band; if
//! they are shifted, scaled or simply different, the fraction collapses and the
//! caller is told by how much rather than being handed a confident-looking lie.

use serde::{Deserialize, Serialize};

use crate::ansys_grid::GridField;

/// A STEP vertex is treated as "on the mask boundary" when the trilinear
/// occupancy there lies in this band.
///
/// Occupancy runs 0 in open air to 1 deep in metal and passes 0.5 on the
/// surface, changing over roughly one cell. The band is wide enough to forgive
/// the half-cell the level set is uncertain by, and narrow enough that a body
/// offset by a millimetre — twenty cells — cannot pass.
const ON_SURFACE: (f32, f32) = (0.12, 0.88);

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepOptions {
    /// Scale applied to the STEP coordinates before comparing, e.g. 1000 when
    /// the file is in metres and the lattice in millimetres.
    #[serde(default = "one")]
    pub scale: f32,
    /// Translation applied after scaling, in lattice units.
    #[serde(default)]
    pub offset: [f32; 3],
    /// Load the mesh even when it does not line up with the field.
    #[serde(default)]
    pub force: bool,
    /// Chord tolerance in millimetres — how far the mesh may sit from the true
    /// surface. `None` derives it from the field's own cell.
    ///
    /// Worth having as a knob rather than a constant because the two files a
    /// scaffold usually comes in cost wildly different amounts at the same
    /// tolerance. The generator's own export is a dozen overlapping shells of
    /// analytic cylinders and meshes at 0.0125 mm in about a second; the same
    /// part after a modeller has fused it is one solid whose filament crossings
    /// are trimmed intersection curves, and that took a measured 59 s and 12.7
    /// million triangles at the same number. A figure of one junction wants the
    /// fine end; a first look at the whole part does not.
    #[serde(default)]
    pub chord_tol: Option<f64>,
}

fn one() -> f32 {
    1.0
}

/// How well the CAD body and the solved mask agree.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AlignmentReport {
    pub vertices: usize,
    pub triangles: usize,
    /// Fraction of STEP vertices sitting in the mask's surface band. Near 1
    /// means the same body in the same frame.
    pub on_surface: f32,
    /// Fraction landing in open air (occupancy ~0) — the body is too big, or
    /// shifted, or in different units.
    pub outside: f32,
    /// Fraction landing deep in metal (occupancy ~1) — the body is too small.
    pub inside: f32,
    pub step_bounds_min: [f32; 3],
    pub step_bounds_max: [f32; 3],
    pub field_bounds_min: [f32; 3],
    pub field_bounds_max: [f32; 3],
    /// Per-axis difference of the two bounding-box centres, in lattice units.
    pub centre_offset: [f32; 3],
    /// Ratio of the two bounding-box diagonals. Far from 1 usually means units.
    pub size_ratio: f32,
    /// A scale that would make the sizes agree, when one obviously would.
    /// Only ever a suggestion: rescaling silently to pass the check would
    /// defeat the check.
    pub suggested_scale: Option<f32>,
    /// `true` when the geometry may be shown as the body.
    pub accepted: bool,
    /// Plain-language reason when it is not.
    pub verdict: String,
    /// Chord tolerance the mesh was actually built at, in millimetres. Reported
    /// rather than assumed: the panel offers "auto", and auto is a different
    /// number for every export resolution.
    pub chord_tol_mm: f64,
    /// Wall-clock cost of the tessellation. A file that takes a minute should
    /// say so, or the next person reads the wait as a hang.
    pub import_ms: u64,
}

/// What the panel is told: how the CAD was read, and whether it lines up.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StepReport {
    #[serde(flatten)]
    pub alignment: AlignmentReport,
    /// What the importer made of the file — faces meshed, faces refused, and
    /// whether the result closes. A body that only partly read is worth seeing
    /// before it is trusted as the shape the solver ran on.
    pub import: brep::ImportReport,
}

pub struct LoadedStep {
    pub report: AlignmentReport,
    pub import: brep::ImportReport,
    /// Interleaved-free arrays, ready for the frontend.
    pub positions: Vec<f32>,
    pub normals: Vec<f32>,
    pub indices: Vec<u32>,
}

/// Read a STEP, tessellate it, and check it against the field's own mask.
pub fn load_and_check(path: &str, f: &GridField, o: &StepOptions) -> Result<LoadedStep, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("cannot read {path}: {e}"))?;

    // Match the mesh to the grid it will be drawn against: a quarter of a cell
    // is finer than anything the field can resolve, so the CAD never looks
    // coarser than the data, and never costs more than that is worth. A caller
    // that has a reason to spend more (or less) says so.
    let cell = f.step[0].min(f.step[1]).min(f.step[2]) as f64;
    let chord_tol = match o.chord_tol {
        Some(t) if t > 0.0 => t.clamp(0.001, 0.2),
        _ => (cell * 0.25).clamp(0.002, 0.05),
    };
    let opts = brep::ImportOptions {
        chord_tol,
        ..Default::default()
    };
    let t0 = std::time::Instant::now();
    let (faces, ir) = brep::import_step(&text, &opts)?;
    let import_ms = t0.elapsed().as_millis() as u64;
    if faces.is_empty() {
        return Err("the STEP parsed but produced no surfaces".into());
    }

    // Flatten the per-face meshes into one buffer, applying the placement.
    let mut positions: Vec<f32> = Vec::new();
    let mut normals: Vec<f32> = Vec::new();
    let mut indices: Vec<u32> = Vec::new();
    let mut lo = [f32::INFINITY; 3];
    let mut hi = [f32::NEG_INFINITY; 3];

    for face in &faces {
        let base = (positions.len() / 3) as u32;
        for v in face.positions.chunks_exact(3) {
            let p = [
                v[0] * o.scale + o.offset[0],
                v[1] * o.scale + o.offset[1],
                v[2] * o.scale + o.offset[2],
            ];
            for a in 0..3 {
                lo[a] = lo[a].min(p[a]);
                hi[a] = hi[a].max(p[a]);
            }
            positions.extend_from_slice(&p);
        }
        normals.extend_from_slice(&face.normals);
        indices.extend(face.indices.iter().map(|i| i + base));
    }

    let vertices = positions.len() / 3;
    if vertices == 0 {
        return Err("the STEP tessellated to nothing".into());
    }

    // Sample the mask occupancy at every vertex.
    let mut on = 0usize;
    let mut out = 0usize;
    let mut deep = 0usize;
    for p in positions.chunks_exact(3) {
        let occ = f
            .sample([p[0], p[1], p[2]])
            .map(|(_, _, o)| o)
            .unwrap_or(0.0);
        if occ < ON_SURFACE.0 {
            out += 1;
        } else if occ > ON_SURFACE.1 {
            deep += 1;
        } else {
            on += 1;
        }
    }
    let n = vertices as f32;
    let on_surface = on as f32 / n;

    let (flo, fhi) = f.conductor_bounds();
    let diag = |a: [f32; 3], b: [f32; 3]| {
        ((b[0] - a[0]).powi(2) + (b[1] - a[1]).powi(2) + (b[2] - a[2]).powi(2)).sqrt()
    };
    let size_ratio = {
        let d = diag(flo, fhi);
        if d > 1e-6 {
            diag(lo, hi) / d
        } else {
            0.0
        }
    };
    let centre_offset = [
        (lo[0] + hi[0]) * 0.5 - (flo[0] + fhi[0]) * 0.5,
        (lo[1] + hi[1]) * 0.5 - (flo[1] + fhi[1]) * 0.5,
        (lo[2] + hi[2]) * 0.5 - (flo[2] + fhi[2]) * 0.5,
    ];

    // A tessellated solid has vertices along every edge and across every face,
    // so on a matching body the great majority land in the band; the rest are
    // corners and slivers where the half-cell tolerance runs out.
    let good = on_surface >= 0.80;
    let verdict = if good {
        format!(
            "{:.0} % of the CAD surface sits on the solved boundary — same body, same frame.",
            on_surface * 100.0
        )
    } else if size_ratio > 5.0 || size_ratio < 0.2 {
        format!(
            "The CAD is {:.0}x the size of the solved body. This is almost always a unit \
             mismatch — try a scale of 1000 (metres to millimetres) or 0.001.",
            size_ratio
        )
    } else if out as f32 / n > 0.5 {
        format!(
            "{:.0} % of the CAD surface falls in open air, {:.2} mm off centre. The two are \
             not in the same coordinate frame, or this is a different revision of the part.",
            out as f32 / n * 100.0,
            diag([0.0; 3], centre_offset)
        )
    } else {
        format!(
            "Only {:.0} % of the CAD surface lands on the solved boundary. The bodies do not \
             match well enough to trust the picture.",
            on_surface * 100.0
        )
    };

    let suggested_scale = if good {
        None
    } else {
        suggest_scale(diag(lo, hi) / o.scale.max(1e-9), diag(flo, fhi))
    };
    let accepted = good || o.force;
    if !accepted {
        return Ok(LoadedStep {
            report: AlignmentReport {
                vertices,
                triangles: indices.len() / 3,
                on_surface,
                outside: out as f32 / n,
                inside: deep as f32 / n,
                step_bounds_min: lo,
                step_bounds_max: hi,
                field_bounds_min: flo,
                field_bounds_max: fhi,
                centre_offset,
                size_ratio,
                suggested_scale,
                accepted: false,
                verdict,
                chord_tol_mm: chord_tol,
                import_ms,
            },
            import: ir,
            // Nothing to draw: handing back geometry that failed its own check
            // is how it ends up on screen anyway.
            positions: Vec::new(),
            normals: Vec::new(),
            indices: Vec::new(),
        });
    }

    Ok(LoadedStep {
        report: AlignmentReport {
            vertices,
            triangles: indices.len() / 3,
            on_surface,
            outside: out as f32 / n,
            inside: deep as f32 / n,
            step_bounds_min: lo,
            step_bounds_max: hi,
            field_bounds_min: flo,
            field_bounds_max: fhi,
            centre_offset,
            size_ratio,
            suggested_scale,
            accepted: true,
            verdict,
            chord_tol_mm: chord_tol,
            import_ms,
        },
        import: ir,
        positions,
        normals,
        indices,
    })
}

/// Guess the scale that would make the CAD match the lattice.
///
/// Only ever a *suggestion* shown to the user: silently rescaling geometry to
/// make a check pass would defeat the point of running the check.
pub fn suggest_scale(step_diag: f32, field_diag: f32) -> Option<f32> {
    if step_diag <= 0.0 || field_diag <= 0.0 {
        return None;
    }
    let r = field_diag / step_diag;
    for cand in [1000.0f32, 100.0, 10.0, 1.0, 0.1, 0.01, 0.001] {
        if (r / cand - 1.0).abs() < 0.05 {
            return Some(cand);
        }
    }
    None
}
