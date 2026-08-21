//! Mini rounded repro: small footprint, few layers, FULL feature set
//! (U-elbows, crossings, corner trims, butt bites) for fast SW iteration.
//! Run: cargo test -p brep --test gen_mini_rounded -- --nocapture --ignored

use std::sync::atomic::AtomicUsize;

use brep::{extract_toolpaths, write_brep_step, BrepParams};
use scaffold_gen::params::{ElectrodeCornerMode, PShapeScaffoldParams, ScaffoldPattern, TrimSide};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

#[test]
#[ignore = "diagnostic / file-writer"]
fn gen_mini_rounded() {
    use std::path::PathBuf;
    let sp = PShapeScaffoldParams {
        structure_length: 5.4,
        structure_width: 5.4,
        pattern: ScaffoldPattern::Orthogonal,
        diamond_angle_1: 45.0,
        diamond_angle_2: 135.0,
        honeycomb_wall_length: 1.0,
        honeycomb_cell_angle: 120.0,
        honeycomb_bond_layers: true,
        honeycomb_rotate_90: false,
        filament_diameter: 0.55,
        filament_spacing: 1.2,
        layer_spacing: 0.35,
        layer_count: 4,
        u_shape_width: 1.2,
        u_shape_length: 5.4,
        edge_offset: 0.0,
        line_path_radius: 0.5,
        alternate_layer_rotation: true,
        alternate_path_direction: false,
        u_turn_phase: scaffold_gen::UTurnPhase::Auto,
        edge_fit: scaffold_gen::EdgeFit::Centred,
        fit_to_structure: true,
        extend_leg_ends: false,
        clean_layer_start: false,
        skirt_loops: 0,
        skirt_gap: 2.0,
        print_speed: 360.0,
        skirt_speed: 180.0,
        travel_speed: 720.0,
        z_speed: 720.0,
        first_layer_speed: 0.5,
        extrusion_multiplier: 1.0,
        feed_diameter: 1.75,
        trim_enabled: false,
        trim_applied: false,
        trim_offset: 0.0,
        applied_trim_offset: None,
        trim_side: TrimSide::Both,
        electrodes_enabled: false,
        electrode_thickness: 0.5,
        electrode_corner_radius: 0.0,
        electrode_corner_mode: ElectrodeCornerMode::Corners,
        electrode_width: 0.0,
        electrode_height: 0.0,
        fuse_layers: true,
    };
    let parse = generate_p_shape_scaffold(&sp).expect("scaffold gen");
    let tps = extract_toolpaths(&parse.segments, 0, 1000, 0.0, 0, None);
    let bp = BrepParams {
        radius: 0.275,
        line_path_radius: 0.5,
        fuse_layers: true,
        structure_length: 5.4,
        structure_width: 5.4,
        ..BrepParams::default()
    };
    let mut buf: Vec<u8> = Vec::new();
    let progress = AtomicUsize::new(0);
    write_brep_step(&mut buf, &tps, &bp, &progress).expect("write step");
    let step = String::from_utf8(buf).expect("utf8");
    let out = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../repro");
    std::fs::write(out.join("scaffold_mini_rounded_FUSED.step"), &step).unwrap();
    let solids = step.matches("CLOSED_SHELL").count();
    println!("mini rounded: shells={} bytes={}", solids, step.len());
    assert!(step.len() > 10_000, "file suspiciously small");
}
