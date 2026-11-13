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
    (st.manifold_violations, st.solids)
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
