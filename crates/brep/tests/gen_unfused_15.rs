//! Diagnostic generator: writes the UNFUSED 15×15 mm × 12-layer rounded model
//! (matches the user's `0.35mm` project) to repro/ for external OCC fuse tests.
//! Run: cargo test -p brep --test gen_unfused_15 -- --nocapture --ignored

use std::sync::atomic::AtomicUsize;

use brep::{extract_toolpaths, write_brep_step, BrepParams};
use scaffold_gen::params::{ElectrodeCornerMode, PShapeScaffoldParams, ScaffoldPattern, TrimSide};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

#[test]
#[ignore = "diagnostic / file-writer"]
fn gen_unfused_15x15x12() {
    gen_15x15x12(false);
}

#[test]
#[ignore = "diagnostic / file-writer"]
fn gen_fused_15x15x12() {
    gen_15x15x12(true);
}

fn gen_15x15x12(fuse: bool) {
    use std::path::PathBuf;
    let sp = PShapeScaffoldParams {
        structure_length: 15.0,
        structure_width: 15.0,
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
        layer_count: 12,
        u_shape_width: 1.2,
        u_shape_length: 15.0,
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
        fuse_layers: fuse,
    };
    let parse = generate_p_shape_scaffold(&sp).expect("scaffold gen");
    let tps = extract_toolpaths(&parse.segments, 0, 1000, 0.0, 0, None);
    let bp = BrepParams {
        radius: 0.275,
        line_path_radius: 0.5,
        fuse_layers: fuse,
        structure_length: 15.0,
        structure_width: 15.0,
        ..BrepParams::default()
    };
    let mut buf: Vec<u8> = Vec::new();
    let progress = AtomicUsize::new(0);
    write_brep_step(&mut buf, &tps, &bp, &progress).expect("write step");
    let step = String::from_utf8(buf).expect("utf8");
    let out = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../repro");
    let _ = std::fs::create_dir_all(&out);
    let name = if fuse { "scaffold_15x15x12_FUSED.step" } else { "scaffold_15x15x12_UNFUSED.step" };
    std::fs::write(out.join(name), &step).unwrap();
    println!(
        "15x15x12 fuse={fuse}: solids={} toruses={} cyls={} bytes={}",
        step.matches("MANIFOLD_SOLID_BREP").count(),
        step.matches("TOROIDAL_SURFACE").count(),
        step.matches("CYLINDRICAL_SURFACE").count(),
        step.len()
    );
}
