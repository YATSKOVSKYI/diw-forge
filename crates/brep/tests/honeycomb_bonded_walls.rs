//! Honeycomb with bonded walls, as DIW Forge builds it for the conduction
//! specimens (d = 0.55, hℓ = 0.45 < d, path radius 0.29, flush edges, leg ends
//! extended): every wall of one layer lies on the wall of the layer below, so
//! the fuse meets
//!
//! * a row's 0.34 mm lead-in before a 60° turn — once clamped every elbow of
//!   the row to a spindle torus (bend radius 0.267 < r);
//! * two stacked walls ending flush in ONE plane — coplanar end caps whose
//!   disks overlap (the tracer used to abandon the loop there);
//! * stacked corners the generator places up to 0.3 µm apart — sub-micron
//!   edges between two near-coincident junction circles.
//!
//! The export must pass the full SpaceClaim gate (wires, edge deviation,
//! manifold) and the STEP-text manifold check: `stats.manifold_violations`
//! sums all of them.

use std::sync::atomic::AtomicUsize;

use brep::{extract_toolpaths, write_brep_step, BrepParams};
use scaffold_gen::params::{PShapeScaffoldParams, ScaffoldPattern};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

fn specimen(size: f32, layers: u32) -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        pattern: ScaffoldPattern::Honeycomb,
        structure_length: size,
        structure_width: size,
        filament_diameter: 0.55,
        filament_spacing: 1.2,
        layer_spacing: 0.45,
        layer_count: layers,
        line_path_radius: 0.29,
        honeycomb_wall_length: 1.0,
        honeycomb_cell_angle: 120.0,
        honeycomb_bond_layers: true,
        alternate_layer_rotation: true,
        edge_fit: scaffold_gen::EdgeFit::Flush,
        u_turn_phase: scaffold_gen::UTurnPhase::Aligned,
        extend_leg_ends: true,
        clean_layer_start: true,
        fit_to_structure: true,
        trim_offset: 0.275,
        ..PShapeScaffoldParams::default()
    }
}

fn violations(sp: &PShapeScaffoldParams, trim: bool) -> (usize, usize) {
    let (st, _) = export(sp, trim);
    (st.manifold_violations, st.solids)
}

fn export(sp: &PShapeScaffoldParams, trim: bool) -> (brep::ExportStats, String) {
    let parse = generate_p_shape_scaffold(sp).expect("scaffold gen");
    let tps = extract_toolpaths(&parse.segments, 0, 100_000, 0.005, 0, None);
    let bp = BrepParams {
        radius: sp.filament_diameter as f64 * 0.5,
        simplify_eps: 0.005,
        line_path_radius: sp.line_path_radius as f64,
        fuse_layers: true,
        cut_after_fuse: true,
        trim_enabled: trim,
        trim_offset: sp.trim_offset as f64,
        trim_side: Some("both".into()),
        structure_length: sp.structure_length as f64,
        structure_width: sp.structure_width as f64,
        layer_spacing: sp.layer_spacing as f64,
        ..BrepParams::default()
    };
    let mut buf: Vec<u8> = Vec::new();
    let st = write_brep_step(&mut buf, &tps, &bp, &AtomicUsize::new(0)).expect("write step");
    (st, String::from_utf8(buf).expect("utf8 step"))
}

/// Length of the shortest edge between two DISTINCT vertices in a STEP text.
fn shortest_edge(step: &str) -> f64 {
    use std::collections::HashMap;
    let mut points: HashMap<&str, [f64; 3]> = HashMap::new();
    let mut vertex: HashMap<&str, &str> = HashMap::new();
    let mut edges: Vec<(&str, &str)> = Vec::new();
    for line in step.lines() {
        let Some((id, rest)) = line.split_once('=') else { continue };
        let (id, rest) = (id.trim(), rest.trim());
        if let Some(body) = rest.strip_prefix("CARTESIAN_POINT(") {
            let nums: Vec<f64> = body
                .trim_end_matches(';')
                .split(|c| c == '(' || c == ')' || c == ',')
                .filter_map(|t| t.trim().parse::<f64>().ok())
                .collect();
            if nums.len() == 3 {
                points.insert(id, [nums[0], nums[1], nums[2]]);
            }
        } else if let Some(body) = rest.strip_prefix("VERTEX_POINT(") {
            if let Some(p) = body.split(',').nth(1) {
                vertex.insert(id, p.trim().trim_end_matches(");").trim());
            }
        } else if let Some(body) = rest.strip_prefix("EDGE_CURVE(") {
            let f: Vec<&str> = body.split(',').collect();
            if f.len() >= 3 {
                edges.push((f[1].trim(), f[2].trim()));
            }
        }
    }
    let mut best = f64::MAX;
    for (a, b) in edges {
        if a == b {
            continue;
        }
        let (Some(pa), Some(pb)) = (vertex.get(a).and_then(|p| points.get(p)), vertex.get(b).and_then(|p| points.get(p))) else {
            continue;
        };
        let d = ((pa[0] - pb[0]).powi(2) + (pa[1] - pb[1]).powi(2) + (pa[2] - pb[2]).powi(2)).sqrt();
        best = best.min(d);
    }
    best
}

#[test]
fn small_honeycomb_with_flush_coplanar_caps_fuses_clean() {
    let (v, solids) = violations(&specimen(4.0, 2), false);
    assert_eq!(v, 0, "gate + STEP violations");
    assert_eq!(solids, 1);
}

#[test]
fn specimen_honeycomb_two_layers_fuses_and_trims_clean() {
    let sp = specimen(15.0, 2);
    assert_eq!(violations(&sp, false), (0, 1), "fused");
    assert_eq!(violations(&sp, true), (0, 1), "fused + trimmed");
}

/// Stacked walls end at the SAME points: the turns of two layers at one
/// corner differ by the corner noise of their other legs (~0.02°), which put
/// the two junction planes 80 nm apart and an edge that short at every
/// crossing.  SolidWorks read 3368 of 13974 faces of the 15 × 15 × 12 specimen
/// as self-intersecting; with the wall ends matched, the micron-wide grazes
/// past an elbow's end routed over the neighbouring leg, and the samples on
/// elbow curves refined, it reads none.  Here: watertight, and no edge shorter
/// than a micron (the grazes themselves are ~7–11 µm).
#[test]
fn stacked_walls_end_at_the_same_points() {
    let (st, step) = export(&specimen(6.0, 4), true);
    assert_eq!((st.manifold_violations, st.solids), (0, 1));
    let s = shortest_edge(&step);
    assert!(s > 1.0e-3, "shortest edge {s:.3e} mm — junction planes of stacked walls apart again");
}
