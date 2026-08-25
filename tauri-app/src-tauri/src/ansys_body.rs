//! The body a figure is drawn from, kept on this side of the IPC.
//!
//! The frontend already receives the triangles — it needs them to render the
//! three-dimensional panel — but cutting them is a different job. A section is
//! not a set of lines, it is the boundary of the material the plane meets, and
//! working that out means splitting every cut segment against every other and
//! counting windings. On a fused scaffold that is a hundred thousand segments
//! per section and it has to be redone whenever the plane moves.
//!
//! So the mesh is kept here as well, and the section is computed here. What
//! crosses the IPC is a few thousand points instead of a few million, and the
//! answer arrives in tens of milliseconds rather than seconds.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};

/// A triangle mesh, and where it came from.
pub struct Body {
    pub positions: Vec<f32>,
    pub indices: Vec<u32>,
    /// `step` for imported CAD, `mask` for the shell taken from the export's
    /// own validity mask. The figure says which one it drew.
    pub source: &'static str,
}

fn registry() -> &'static Mutex<HashMap<u64, Arc<Body>>> {
    static REG: OnceLock<Mutex<HashMap<u64, Arc<Body>>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Keep this body as the one sections are cut from. `None` forgets it.
pub fn set(id: u64, body: Option<Body>) {
    let mut reg = registry().lock().unwrap();
    match body {
        Some(b) => {
            reg.insert(id, Arc::new(b));
        }
        None => {
            reg.remove(&id);
        }
    }
}

pub fn get(id: u64) -> Option<Arc<Body>> {
    registry().lock().unwrap().get(&id).cloned()
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SectionRequest {
    /// Millimetres two cut points may differ by and still be one point.
    #[serde(default)]
    pub weld: Option<f64>,
    /// Millimetres the outline may be moved by dropping redundant points.
    #[serde(default)]
    pub simplify: Option<f64>,
    /// Draw the raw cut instead of the union. Diagnostic only — it is what the
    /// figure looked like before the union existed.
    #[serde(default)]
    pub raw: bool,
}

/// What came back, alongside the coordinates.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SectionMeta {
    pub source: String,
    pub axis: usize,
    pub position: f64,
    /// Points in each curve, in order. The binary body holds `sum(loops) * 2`
    /// `f32`s: the curves' points, laid end to end.
    pub loops: Vec<u32>,
    /// Whether each curve came back to its own start. One that did not is where
    /// the body has a gap; joining its ends would draw a wall across the
    /// picture that the model does not have.
    pub closed: Vec<bool>,
    /// Triangle-plane segments before chaining — a measure of the work.
    pub segments: usize,
    /// Curves that did not close. Zero unless the mesh has a hole in it.
    pub open_chains: usize,
    /// Cut pieces that turned out to be inside the material and were dropped:
    /// the filament crossings that used to be drawn straight through.
    pub interior_dropped: usize,
    /// The two model axes the coordinates are in.
    pub plane_axes: [usize; 2],
}

/// Cut the stored body and return the outline of the material.
pub fn section(id: u64, axis: usize, position: f64, req: &SectionRequest) -> Result<(SectionMeta, Vec<u8>), String> {
    let body = get(id).ok_or_else(|| {
        format!("no body loaded for grid {id} — load a STEP or build the mask surface first")
    })?;
    let axis = axis.min(2);
    let o = brep::SectionOptions {
        weld: req.weld.unwrap_or(1e-7).max(1e-9),
        simplify: req.simplify.unwrap_or(2e-3).max(0.0),
        union: !req.raw,
    };
    let out = brep::section_outline(&body.positions, &body.indices, axis, position, &o);
    let (a1, a2) = brep::plane_axes(axis);

    let mut blob: Vec<u8> = Vec::with_capacity(out.loops.iter().map(|l| l.len() * 8).sum());
    let mut counts: Vec<u32> = Vec::with_capacity(out.loops.len());
    for l in &out.loops {
        counts.push(l.len() as u32);
        for p in l {
            blob.extend_from_slice(&(p[0] as f32).to_le_bytes());
            blob.extend_from_slice(&(p[1] as f32).to_le_bytes());
        }
    }
    Ok((
        SectionMeta {
            source: body.source.to_string(),
            axis,
            position,
            loops: counts,
            closed: out.closed.clone(),
            segments: out.segments,
            open_chains: out.open_chains,
            interior_dropped: out.interior_dropped,
            plane_axes: [a1, a2],
        },
        blob,
    ))
}
