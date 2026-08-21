//! Reproduction for the "SpaceClaim Combine destroys some filaments at
//! HL = 0.35 mm" report.
//!
//! Scaffold parameters from the field: filament diameter D = 0.55 mm,
//! inter-layer spacing (HL) = 0.35 mm.  At HL = 0.40 / 0.45 / 0.50 the Combine
//! (Boolean union) in ANSYS SpaceClaim succeeds; at HL = 0.35 a *subset* of
//! filaments collapse / disappear.
//!
//! The kernel does NOT perform the union — it exports each filament as an
//! independent overlapping analytic sweep solid (see pipeline.rs: "No Boolean
//! union").  The union is done downstream in SpaceClaim.  So this test does not
//! try to reproduce the Boolean itself; it reproduces the *geometry that is
//! handed to SpaceClaim* and measures the degenerate feature that scales with
//! HL — the thin web between two vertically-stacked, same-orientation
//! filaments.
//!
//! Run with:
//!   cargo test -p brep --test hl_sliver_repro -- --nocapture

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::AtomicUsize;

use brep::toolpath::Toolpath;
use brep::{extract_toolpaths, write_brep_step, BrepParams};
use scaffold_gen::params::{
    ElectrodeCornerMode, PShapeScaffoldParams, ScaffoldPattern, TrimSide,
};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

const D: f32 = 0.55; // filament diameter, mm

fn base_params(hl: f32) -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        structure_length: 4.0,
        structure_width: 4.0,
        pattern: ScaffoldPattern::Orthogonal,
        diamond_angle_1: 45.0,
        diamond_angle_2: 135.0,
        honeycomb_wall_length: 1.0,
        honeycomb_cell_angle: 120.0,
        honeycomb_bond_layers: true,
        honeycomb_rotate_90: false,
        filament_diameter: D,
        filament_spacing: 1.2,
        layer_spacing: hl,
        layer_count: 5, // 3 X-layers + 2 Y-layers -> stacked same-orientation pairs exist
        u_shape_width: 1.2,
        u_shape_length: 4.0,
        edge_offset: 0.0,
        line_path_radius: 0.0, // sharp U-turns: isolate the inter-layer junction geometry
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
        fuse_layers: false,
    }
}

/// Dominant in-plane axis of a toolpath: 'X' or 'Y'.
fn toolpath_axis(tp: &Toolpath) -> char {
    let (mut dx, mut dy) = (0.0_f64, 0.0_f64);
    for w in tp.points.windows(2) {
        dx += (w[1][0] - w[0][0]).abs();
        dy += (w[1][1] - w[0][1]).abs();
    }
    if dx >= dy {
        'X'
    } else {
        'Y'
    }
}

fn mean_z(tp: &Toolpath) -> f64 {
    let s: f64 = tp.points.iter().map(|p| p[2]).sum();
    s / tp.points.len().max(1) as f64
}

fn build_step(sp: &PShapeScaffoldParams) -> (String, Vec<Toolpath>) {
    let parse = generate_p_shape_scaffold(sp).expect("scaffold gen");
    let tps = extract_toolpaths(&parse.segments, 0, 1000, 0.0, 0, None);
    assert!(!tps.is_empty(), "no toolpaths extracted");
    let bp = BrepParams {
        radius: (D / 2.0) as f64,
        line_path_radius: sp.line_path_radius as f64,
        layer_spacing: sp.layer_spacing as f64,
        structure_length: sp.structure_length as f64,
        structure_width: sp.structure_width as f64,
        ..BrepParams::default()
    };
    let mut buf: Vec<u8> = Vec::new();
    let progress = AtomicUsize::new(0);
    write_brep_step(&mut buf, &tps, &bp, &progress).expect("write step");
    (String::from_utf8(buf).expect("utf8"), tps)
}

#[test]
fn repro_hl_sliver_sweep() {
    let out_dir: PathBuf = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../repro");
    let _ = fs::create_dir_all(&out_dir);

    let r = (D / 2.0) as f64;
    println!("\n=== HL sliver sweep, D = {D} mm (radius {r:.3} mm) ===");
    println!("throat = thinnest solid web between two vertically-stacked,");
    println!("same-orientation filaments  =  2*HL - D\n");
    println!(
        "{:>6} {:>10} {:>9} {:>9} {:>9}",
        "HL", "throat", "overlap", "X-layers", "stacked"
    );

    for &hl in &[0.35_f32, 0.40, 0.45, 0.50] {
        let sp = base_params(hl);
        let (step, tps) = build_step(&sp);

        // ── geometry analysis ────────────────────────────────────────────
        // overlap between ADJACENT orthogonal layers (the bond): D - HL.
        // throat = thinnest web between SAME-orientation layers (2 apart): 2*HL - D.
        let overlap = D as f64 - hl as f64;
        let throat = 2.0 * hl as f64 - D as f64;

        // Confirm against the actually-generated geometry: find same-axis
        // toolpaths at different Z whose XY footprints overlap, and measure
        // the real surface gap (centre-to-centre Z distance - D).
        let mut min_same_axis_surface_gap = f64::INFINITY;
        let mut x_layer_count = 0;
        for (i, a) in tps.iter().enumerate() {
            if toolpath_axis(a) == 'X' {
                x_layer_count += 1;
            }
            for b in tps.iter().skip(i + 1) {
                if toolpath_axis(a) != toolpath_axis(b) {
                    continue;
                }
                let dz = (mean_z(a) - mean_z(b)).abs();
                if dz < 1e-6 {
                    continue; // same layer
                }
                let gap = dz - D as f64;
                if gap < min_same_axis_surface_gap {
                    min_same_axis_surface_gap = gap;
                }
            }
        }
        // x_layer_count counted toolpaths, not layers; normalise roughly.

        let step_path = out_dir.join(format!("scaffold_D055_HL{:03}.step", (hl * 100.0) as i32));
        fs::write(&step_path, step.as_bytes()).expect("write step file");

        println!(
            "{:>6.2} {:>10.3} {:>9.3} {:>9} {:>9.3}",
            hl, throat, overlap, x_layer_count, min_same_axis_surface_gap
        );

        // sanity: measured stacked gap must equal the analytic throat.
        if min_same_axis_surface_gap.is_finite() {
            assert!(
                (min_same_axis_surface_gap - throat).abs() < 1e-3,
                "measured stacked surface gap {min_same_axis_surface_gap:.4} != analytic throat {throat:.4}"
            );
        }
    }

    println!("\nSTEP files written to: {}", out_dir.display());
    println!("\nInterpretation:");
    println!("  HL=0.35 -> throat 0.150 mm  (FAILS in SpaceClaim Combine)");
    println!("  HL=0.40 -> throat 0.250 mm  (ok)");
    println!("  HL=0.45 -> throat 0.350 mm  (ok)");
    println!("  HL=0.50 -> throat 0.450 mm  (ok)");
    println!("  => Boolean robustness threshold sits between 0.15 and 0.25 mm.");
}
