//! Legs of different layers that lie on one another are EXACTLY parallel.
//!
//! The generator works in single precision, so a coordinate reached two ways
//! differs in its last bit (14.7249994 vs 14.7250004 mm) and a leg of one
//! layer used to lie on a leg of the next tilted by ~1e-7 rad (grid) or
//! ~1e-4 rad (diamond).  This kernel, Parasolid and ACIS read such a pair as
//! parallel.  Open CASCADE 8.0 does not: it loses one of the two intersection
//! lines of the tubes and returns an invalid union — also on tubes it swept
//! itself from the same axes.  `share_carrier_lines` puts stacked legs on one
//! carrier line; this test keeps it that way for the three benchmark lattices.

use brep::{extract_toolpaths, scaffold_lattice, BrepParams};
use scaffold_gen::params::{PShapeScaffoldParams, ScaffoldPattern};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

const R: f64 = 0.275;

/// (touching parallel leg pairs, of those tilted by more than 1e-12 rad)
fn stacked(pattern: ScaffoldPattern) -> (usize, usize) {
    let sp = PShapeScaffoldParams {
        pattern,
        structure_length: 15.0,
        structure_width: 15.0,
        filament_diameter: 0.55,
        layer_spacing: 0.45,
        layer_count: 4,
        line_path_radius: 0.29,
        ..PShapeScaffoldParams::default()
    };
    let parse = generate_p_shape_scaffold(&sp).expect("scaffold gen");
    let bp = BrepParams {
        radius: R,
        simplify_eps: 0.005,
        line_path_radius: sp.line_path_radius as f64,
        structure_length: sp.structure_length as f64,
        structure_width: sp.structure_width as f64,
        fuse_layers: true,
        layer_spacing: sp.layer_spacing as f64,
        ..BrepParams::default()
    };
    let tps = extract_toolpaths(&parse.segments, 0, 100_000, bp.simplify_eps, bp.max_segments, None);
    let lat = scaffold_lattice(&tps, &bp).expect("native filaments");
    let legs: Vec<_> = lat.filaments.iter().flat_map(|f| f.legs.iter()).collect();
    let (mut touching, mut tilted) = (0, 0);
    for (a, la) in legs.iter().enumerate() {
        let (oa, ua) = (la.surf.frame.origin, la.surf.axis());
        for lb in &legs[a + 1..] {
            let (ob, ub) = (lb.surf.frame.origin, lb.surf.axis());
            let sin = ua.as_vec().cross(ub.as_vec()).length();
            if sin > 1.0e-2 {
                continue;
            }
            let w = ob - oa;
            let t0 = w.dot(ua.as_vec());
            let gap = (w - ua.as_vec() * t0).length();
            let t1 = t0 + lb.length * ua.dot_vec(ub.as_vec());
            if gap < 1.0e-9 || gap > 2.0 * R || t0.max(t1) < 0.0 || t0.min(t1) > la.length {
                continue;
            }
            touching += 1;
            if sin > 1.0e-12 {
                tilted += 1;
            }
        }
    }
    (touching, tilted)
}

#[test]
fn stacked_legs_are_exactly_parallel() {
    for pattern in [ScaffoldPattern::Orthogonal, ScaffoldPattern::Diamond, ScaffoldPattern::Honeycomb] {
        let (touching, tilted) = stacked(pattern);
        assert!(touching > 0, "{pattern:?}: the lattice has stacked legs");
        assert_eq!(tilted, 0, "{pattern:?}: {tilted} of {touching} stacked leg pairs are not parallel");
    }
}
