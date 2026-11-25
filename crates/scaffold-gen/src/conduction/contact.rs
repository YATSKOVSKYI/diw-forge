//! Geometry of the contact between two round beads.
//!
//! Every filament is a cylinder of radius `r = d/2` around its centre line.
//! Two beads touch when their axes come closer than `d`; how much they share
//! decides how easily current crosses from one to the other.
//!
//! ```text
//!   crossing (θ > 12°)                       parallel (stacked or side by side)
//!        ╲   Q                                ════════════ Q
//!   ──────╳────── P      neck = rhombus         ▒▒▒▒▒▒▒▒▒▒    neck = chord strip
//!        ╱                (d² − s²) / sin θ   ════════════ P  √(d² − D²) · Λ
//! ```
//!
//! Three numbers per contact:
//!
//! * **neck area** — the narrowest section the current has to squeeze through:
//!   the mid-plane cut of the shared body.  This is what the constriction
//!   resistance sees.
//! * **footprint** — the shared body projected on the build plate.  It is the
//!   quantity paper 2 tabulates as `A_int,local` (0.0844 mm² for its grids), so
//!   it is reported for comparison, not used by the solver.
//! * **lens volume** — material counted twice when volumes are summed per bead;
//!   subtracting it turns the swept volume into the CAD (union) volume.

use std::f64::consts::PI;
use std::sync::OnceLock;

/// Below this angle two segments are treated as parallel: the rhombus of a
/// crossing grows as `1 / sin θ` and stops describing a finite contact.
pub(crate) const PARALLEL_SIN: f64 = 0.2079; // sin 12°

/// Samples of `s / r` in the shape table.
const TABLE_N: usize = 801;
/// Quadrature points per axis over the unit quarter square.
const QUAD_N: usize = 96;

/// Footprint and volume of the body two crossing beads share, per unit
/// `1 / sin θ`, tabulated against `s / r` on `[0, 2]`.
struct ShapeTable {
    /// `F(ŝ)`: footprint = `r² · F / sin θ`.
    footprint: Vec<f64>,
    /// `G(ŝ)`: volume = `r³ · G / sin θ`.
    volume: Vec<f64>,
}

fn shape_table() -> &'static ShapeTable {
    static TABLE: OnceLock<ShapeTable> = OnceLock::new();
    TABLE.get_or_init(|| {
        // Bead P spans z ∈ [−h₁, h₁] at distance p from its axis, bead Q spans
        // [ŝ − h₂, ŝ + h₂] at distance q from its own.  In the (p, q) frame the
        // area element is dp·dq / sin θ, so the sin θ factors out entirely.
        let du = 1.0 / QUAD_N as f64;
        let h: Vec<f64> = (0..QUAD_N)
            .map(|i| {
                let u = (i as f64 + 0.5) * du;
                (1.0 - u * u).max(0.0).sqrt()
            })
            .collect();
        let mut footprint = Vec::with_capacity(TABLE_N);
        let mut volume = Vec::with_capacity(TABLE_N);
        for k in 0..TABLE_N {
            let s = 2.0 * k as f64 / (TABLE_N - 1) as f64;
            let (mut area, mut vol) = (0.0, 0.0);
            for &h1 in &h {
                for &h2 in &h {
                    let overlap = h1.min(s + h2) - (-h1).max(s - h2);
                    if overlap > 0.0 {
                        area += 1.0;
                        vol += overlap;
                    }
                }
            }
            // Four quadrants of the (p, q) square.
            footprint.push(4.0 * area * du * du);
            volume.push(4.0 * vol * du * du);
        }
        ShapeTable { footprint, volume }
    })
}

fn lookup(table: &[f64], s_hat: f64) -> f64 {
    let x = (s_hat.clamp(0.0, 2.0) / 2.0) * (TABLE_N - 1) as f64;
    let i = (x.floor() as usize).min(TABLE_N - 2);
    let t = x - i as f64;
    table[i] * (1.0 - t) + table[i + 1] * t
}

/// Neck, footprint and doubled volume of two beads crossing at `sin_t`, their
/// axes `s` apart vertically (`0 ≤ s < d`).
pub(crate) struct CrossingShape {
    pub neck: f64,
    pub footprint: f64,
    pub lens_volume: f64,
    /// How far the shared body reaches along either bead from the crossing
    /// point, one side — what the vertical current spreads over.
    pub reach: f64,
}

pub(crate) fn crossing_shape(d: f64, s: f64, sin_t: f64) -> CrossingShape {
    let r = 0.5 * d;
    let sin_t = sin_t.max(PARALLEL_SIN);
    let s_hat = s / r;
    let table = shape_table();
    CrossingShape {
        // Mid-plane cut: two strips of half-width √(r² − s²/4) crossing at θ.
        neck: ((d * d - s * s).max(0.0)) / sin_t,
        footprint: r * r * lookup(&table.footprint, s_hat) / sin_t,
        lens_volume: r * r * r * lookup(&table.volume, s_hat) / sin_t,
        // Farthest point of the shared body from the other bead's axis is p
        // with h₁(p) = ŝ − 1 when ŝ > 1, the full radius otherwise.
        reach: if s_hat > 1.0 {
            r * (1.0 - (s_hat - 1.0).powi(2)).max(0.0).sqrt()
        } else {
            r
        } / sin_t,
    }
}

/// Parallel beads with axes `dist` apart (any direction in the plane normal to
/// them): the chord their circles share, and the lens between the circles.
pub(crate) struct ParallelShape {
    /// Width of the shared chord — the neck per unit length.
    pub chord: f64,
    /// Doubled cross-section per unit length.
    pub lens_area: f64,
}

pub(crate) fn parallel_shape(d: f64, dist: f64) -> ParallelShape {
    let r = 0.5 * d;
    if dist >= d {
        return ParallelShape { chord: 0.0, lens_area: 0.0 };
    }
    let half = 0.5 * dist;
    ParallelShape {
        chord: (d * d - dist * dist).max(0.0).sqrt(),
        lens_area: 2.0 * r * r * (half / r).clamp(-1.0, 1.0).acos()
            - half * (4.0 * r * r - dist * dist).max(0.0).sqrt(),
    }
}

/// Constriction (spreading) resistance of a neck of area `area` between two
/// beads of diameter `d`, for unit conductivity.
///
/// Holm's `1 / (2σa)` for a circular spot of radius `a` between two half
/// spaces, reduced by `(1 − a/r)^1.5` because the beads are only `r` wide: the
/// current has less room to converge in, and a neck as wide as the bead is no
/// constriction at all.
///
/// `width` — the neck's extent across the beads.  When given, the narrowing
/// term sees a spot no wider than that: a long neck (a shallow crossing, a
/// side-by-side seam) is not a constriction as wide as the bead.
pub(crate) fn constriction_resistance(d: f64, area: f64, width: Option<f64>) -> f64 {
    let r = 0.5 * d;
    let a = (area.max(1e-12) / PI).sqrt();
    let spot = match width {
        Some(w) => (area.min(w * w).max(1e-12) / PI).sqrt(),
        None => a,
    };
    let eps = (spot / r).min(0.95);
    (1.0 - eps).powf(1.5) / (2.0 * a)
}

/// Resistance of the bead bodies between the two axes and the neck: the
/// current covers the axis distance `dist` through a section at least as wide
/// as the bead, and as long as the shared body reaches along it.
pub(crate) fn body_resistance(d: f64, dist: f64, reach_len: f64) -> f64 {
    let a0 = 0.25 * PI * d * d;
    let area = a0.max(d * reach_len);
    dist / area
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bicylinder_volume_and_footprint_at_zero_offset() {
        // Two equal perpendicular cylinders through one axis: Steinmetz solid,
        // 16 r³ / 3, standing on a d × d square.
        let d = 0.55;
        let r = d / 2.0;
        let c = crossing_shape(d, 0.0, 1.0);
        let steinmetz = 16.0 * r * r * r / 3.0;
        assert!((c.lens_volume / steinmetz - 1.0).abs() < 0.01, "{} vs {}", c.lens_volume, steinmetz);
        assert!((c.footprint / (d * d) - 1.0).abs() < 0.01, "{}", c.footprint);
        assert!((c.neck / (d * d) - 1.0).abs() < 1e-12);
    }

    #[test]
    fn footprint_matches_paper_two_grid_junction() {
        // Paper 2, Table 1: A_int,local = 0.0844 mm² for d 0.55, hℓ 0.50, 90°.
        let c = crossing_shape(0.55, 0.50, 1.0);
        assert!((c.footprint - 0.0844).abs() < 0.004, "footprint {}", c.footprint);
        // The neck is the mid-plane rhombus, smaller than the footprint.
        assert!((c.neck - (0.55f64.powi(2) - 0.25)).abs() < 1e-12);
        assert!(c.neck < c.footprint);
    }

    #[test]
    fn beads_that_do_not_reach_share_nothing() {
        let c = crossing_shape(0.55, 0.5499999, 1.0);
        assert!(c.lens_volume < 1e-9 && c.footprint < 1e-4 && c.neck < 1e-4);
        let p = parallel_shape(0.55, 0.56);
        assert_eq!(p.chord, 0.0);
    }

    #[test]
    fn constriction_vanishes_as_the_neck_opens() {
        let d = 0.55;
        let tight = constriction_resistance(d, 0.005, None);
        let loose = constriction_resistance(d, 0.2, None);
        assert!(tight > 5.0 * loose, "{tight} vs {loose}");
    }

    #[test]
    fn parallel_lens_is_whole_disc_when_coaxial() {
        let d = 0.55;
        let p = parallel_shape(d, 0.0);
        assert!((p.lens_area - 0.25 * PI * d * d).abs() < 1e-12);
        assert!((p.chord - d).abs() < 1e-12);
    }
}
