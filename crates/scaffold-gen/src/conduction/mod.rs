//! Conduction advisor — what makes a printed lattice conduct, and how to make
//! it conduct better.
//!
//! # Model
//!
//! The lattice is solved as a resistor network laid on the bead centre lines
//! (see [`network`]): bead stretches between contacts, and a junction at every
//! place two beads of neighbouring levels share material.  A junction is a
//! Holm constriction through the neck (the mid-plane cut of the shared body)
//! plus the stretch of bead body the current crosses to reach it.  Beads fused
//! to a neighbour conduct as if slightly thicker — the "overlap bonus" paper 1
//! measured as a constant effective filament section.
//!
//! # The formula
//!
//! For the solved field the effective conductivity splits *exactly* into three
//! factors, one per design rule the papers found:
//!
//! ```text
//!   σ_eff / σ_s  =  φ  ·  S  ·  Ψ
//!
//!   φ  density        solid (union) volume / box between the electrodes
//!   S  straightness   U / τ²         U = (∫|j|)² / (V ∫j²)     ≤ 1
//!                                    τ = ∫|j| / ∫ j·ê          ≥ 1
//!   Ψ  inter-layer    K_f · β        K_f = fused conducting volume / union
//!                                    β   = 1 − P_junction / P  ≤ 1
//! ```
//!
//! `S ≤ 1` and `β ≤ 1` are proved, not assumed: Cauchy–Schwarz on the flux
//! identity `∫ j·ê dV = I·L / σ` bounds σ_eff by `φ·K_f·β·σ_s`, and the slack is
//! exactly `U / τ²`.  So a lattice loses conductivity in three ways only:
//! material that carries nothing or carries it unevenly (U), paths that wander
//! (τ), and power burnt squeezing between layers (β); fusion (K_f) wins some of
//! it back.
//!
//! # Calibration
//!
//! Two constants, both from the published FEM (ANSYS Maxwell, d = 0.55 mm):
//!
//! * `fusion_gain = 0.18` — paper 1 found the aligned filaments of a cross-ply
//!   conduct as a constant section `a_f = 0.279 mm²` (1.17 × π d²/4) at
//!   hℓ/d ≈ 0.79, and the dissertation series hℓ = 0.35…0.50 follows
//!   `a_f/a₀ = 1 + c·√(1 − (hℓ/d)²)`.  `c = 0.18` puts the nine published
//!   cross-ply FEM points within −1…+5 % and the project's voxel FEM within
//!   a few per cent.
//! * `neck_gain = 1.0` — Holm's constriction resistance unscaled.
//!
//! `examples/conduction_paper2.rs` prints the comparison with the published
//! FEM, `examples/conduction_vs_fem.rs` with the voxel solver of `fem-solver`.
//! One finding worth keeping: the paper 2 honeycomb that Maxwell solved
//! (`Honey-cumb-test.stp`) carries its current **along the zigzag rows** — the
//! plates sit on the ends of the rows — not along the bonds its Table 1
//! suggests.

mod contact;
pub mod network;
mod report;
mod solve;
pub mod advisor;

#[cfg(test)]
mod tests;

pub use network::{analyze, Lattice};
pub use report::*;

use gcode_parser::{ParseResult, SectionType};

use crate::params::PShapeScaffoldParams;
use crate::toolpaths::build_p_shape_toolpaths;

/// The lattice a parameter set generates — fillets included, so the score
/// matches the geometry `generate_scaffold` puts on screen (a filleted U-turn
/// touches the plate along its straight part only).  The path simplifier keeps
/// the arcs cheap.  Trimming is honoured when it is applied, which is how the
/// paper lattices were prepared.
pub fn lattice_from_params(p: &PShapeScaffoldParams) -> Lattice {
    let paths = build_p_shape_toolpaths(p)
        .into_iter()
        .map(|tp| tp.points.iter().map(|v| [v[0] as f64, v[1] as f64, v[2] as f64]).collect())
        .collect();
    Lattice { paths, diameter: p.filament_diameter as f64 }
}

/// The lattice drawn by a parsed toolpath: consecutive extrusion segments of
/// the printed part joined into paths.  Skirts, brims, rafts, supports and
/// travel are not part of the conductor.
pub fn lattice_from_parse(parsed: &ParseResult, diameter: f64) -> Lattice {
    let mut paths: Vec<Vec<[f64; 3]>> = Vec::new();
    let mut cur: Vec<[f64; 3]> = Vec::new();
    let mut cur_layer = u32::MAX;
    let to64 = |v: [f32; 3]| [v[0] as f64, v[1] as f64, v[2] as f64];
    for seg in &parsed.segments {
        let part = seg.is_extrusion
            && !matches!(
                seg.section,
                SectionType::Skirt | SectionType::Brim | SectionType::Travel | SectionType::Raft | SectionType::Support
            );
        if !part {
            if cur.len() >= 2 {
                paths.push(std::mem::take(&mut cur));
            }
            cur.clear();
            continue;
        }
        let (a, b) = (to64(seg.start), to64(seg.end));
        let joined = seg.layer == cur_layer
            && cur.last().map_or(false, |&l| network::dist(l, a) <= 1e-4);
        if !joined {
            if cur.len() >= 2 {
                paths.push(std::mem::take(&mut cur));
            }
            cur.clear();
            cur.push(a);
            cur_layer = seg.layer;
        }
        cur.push(b);
    }
    if cur.len() >= 2 {
        paths.push(cur);
    }
    Lattice { paths, diameter }
}
