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
//! φ and σ_eff are taken over the envelope the swept solid fills
//! ([`network::solid_envelope`]), the `W × H` by which the dissertation reduces
//! every measured and simulated resistance.
//!
//! # Junction dependence
//!
//! The model joins the layers with ideal (fully bonded) necks.  How much a
//! printed lattice depends on them is `χ`, the share of σ_eff left when every
//! interlayer contact is removed — the conductance of the continuous in-layer
//! paths that join the electrodes (reported with the junction sensitivity).
//! A cross-ply measured along one family keeps χ ≈ 0.96, the paper 2
//! honeycomb along its rows 0.75, the ±45° diamond grid 0.14: the one printed
//! lattice that kept only about half of its ideal conductance is the one that
//! cannot bypass its junctions.
//!
//! # Fusion
//!
//! A bead crossed by a bead of the next level conducts as if thicker near the
//! crossing — the crossing bead's material widens the path over about one
//! diameter, and the current needs a few more to spread into it.  The gain
//! `k_f = 1 + c_f·√(1 − (s/d)²)·sin²θ` (`s` the axis distance, `θ` the crossing
//! angle) is applied within [`network::FUSION_REACH`] = 2 d of every crossing,
//! so the legs of every cross-ply up to a pitch of 4 d carry it end to end, and
//! a leg crossed only at its turns does not.  Only the part of the crossing
//! bead that is idle with respect to the current in this one can widen it —
//! all of it at 90°, where the gain was calibrated, none of it at 0°.  The rest
//! of the lens, cos²θ of it, is material the two beads share: each keeps half
//! of it, and beads laid *along* each other (stacked walls, a turn under the
//! outer leg of the next layer) share their whole lens.  A wall therefore
//! conducts through its union section, and no lay-up passes the Wiener bound
//! η = 1.
//!
//! # Calibration
//!
//! Two constants, both from the Maxwell solutions of the dissertation
//! (d = 0.55 mm):
//!
//! * `fusion_gain = 0.21` — the aligned filaments of a cross-ply conduct as a
//!   section `a_f` that grows with the overlap of the layers (1.065…1.164 π d²/4
//!   for hℓ = 0.50…0.35 mm).  0.21 is the least-squares value over the nine
//!   cross-ply solutions (spacing series as rebuilt, layer-height series,
//!   orthogonal grid): they come out within −2.2…+5.0 % on the lattice
//!   conductance, rms 2.0 %.
//! * `neck_gain = 1.0` — Holm's constriction resistance unscaled.
//!
//! The two solutions not used in the fit, the ±45° diamond grid and the zigzag
//! honeycomb, come out at −1.8 % and −4.1 %.  `examples/conduction_paper2.rs`
//! prints the comparison; `examples/conduction_vs_fem.rs` the one with the
//! voxel solver of `fem-solver` (10 mm lattices, hℓ = 0.40 mm, 0.07 mm voxels:
//! −9.4…+3.2 %, the same order of the in-plane cases; the least accurate is
//! the honeycomb with its bonds along the current, the most junction-bound of them).  Two findings worth keeping: the paper 2
//! honeycomb that Maxwell solved (`Honey-cumb-test.stp`) carries its current
//! **along the zigzag rows** — the plates sit on the ends of the rows — not
//! along the bonds its Table 1 suggests; and the second manuscript interchanges
//! the currents of its diamond grid and honeycomb (0.325 and 0.350 A; the
//! solver records give 0.3534 and 0.3248 A), which had made the network look
//! 7 % off on both.

mod contact;
pub mod network;
mod report;
mod solve;
pub mod advisor;

#[cfg(test)]
mod tests;

pub use network::{analyze, solid_envelope, Lattice};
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
