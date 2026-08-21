//! Silver-plate electrodes on a real scaffold: every placement the UI can ask
//! for must export as watertight AP214 geometry and land where it was asked to.
//!
//! The X- and Z-normal plates go through the generalised rounded-plate emitter
//! (`build_solid_rounded_plate`), so this is the end-to-end guard for the class
//! of bug that once made electrodes render transparent in SpaceClaim: a
//! backwards face loop leaves edges used once instead of twice → open shell.

use std::sync::atomic::AtomicUsize;

use brep::{extract_toolpaths, write_brep_step, BrepParams};
use scaffold_gen::params::{
    ElectrodeCornerMode, PShapeScaffoldParams, ScaffoldPattern, TrimSide,
};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

mod common;
use common::manifold_violations;

fn scaffold_params() -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        structure_length: 6.0,
        structure_width: 6.0,
        pattern: ScaffoldPattern::Orthogonal,
        diamond_angle_1: 45.0,
        diamond_angle_2: 135.0,
        honeycomb_wall_length: 1.0,
        honeycomb_cell_angle: 120.0,
        honeycomb_bond_layers: true,
        honeycomb_rotate_90: false,
        filament_diameter: 0.4,
        filament_spacing: 1.5,
        layer_spacing: 0.4,
        layer_count: 3,
        u_shape_width: 1.5,
        u_shape_length: 5.0,
        edge_offset: 0.0,
        line_path_radius: 0.6,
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
        electrodes_enabled: true,
        electrode_thickness: 0.5,
        electrode_corner_radius: 0.2,
        electrode_corner_mode: ElectrodeCornerMode::Corners,
        electrode_width: 0.0,
        electrode_height: 0.0,
        fuse_layers: false,
    }
}

fn base_brep_params(sp: &PShapeScaffoldParams) -> BrepParams {
    BrepParams {
        radius: sp.filament_diameter as f64 / 2.0,
        line_path_radius: sp.line_path_radius as f64,
        structure_length: sp.structure_length as f64,
        structure_width: sp.structure_width as f64,
        layer_spacing: sp.layer_spacing as f64,
        electrodes_enabled: true,
        electrode_thickness: 0.5,
        electrode_corner_radius: 0.2,
        electrode_corner_mode: "corners".into(),
        electrode_sides: "both".into(),
        ..BrepParams::default()
    }
}

fn build_step(sp: &PShapeScaffoldParams, bp: &BrepParams) -> String {
    let parse = generate_p_shape_scaffold(sp).expect("scaffold gen");
    let tps = extract_toolpaths(&parse.segments, 0, 10, 0.0, 0, None);
    assert!(!tps.is_empty(), "no toolpaths extracted");
    let mut buf: Vec<u8> = Vec::new();
    let progress = AtomicUsize::new(0);
    write_brep_step(&mut buf, &tps, bp, &progress).expect("write step");
    String::from_utf8(buf).expect("utf8 step")
}

/// World-axis bounds of the boundary vertices in a STEP file.
fn vertex_bounds(step: &str) -> ([f64; 3], [f64; 3]) {
    let mut lo = [f64::MAX; 3];
    let mut hi = [f64::MIN; 3];
    for line in step.lines() {
        if !line.contains("CARTESIAN_POINT('v',") {
            continue;
        }
        let Some(open) = line.find("CARTESIAN_POINT") else { continue };
        let tail = &line[open..];
        let Some(lp) = tail.rfind('(') else { continue };
        let inner = &tail[lp + 1..];
        let Some(rp) = inner.find(')') else { continue };
        let nums: Vec<f64> = inner[..rp]
            .split(',')
            .filter_map(|s| s.trim().parse::<f64>().ok())
            .collect();
        if nums.len() != 3 {
            continue;
        }
        for a in 0..3 {
            lo[a] = lo[a].min(nums[a]);
            hi[a] = hi[a].max(nums[a]);
        }
    }
    (lo, hi)
}

/// Plates on every axis, in every corner mode, stay watertight.
#[test]
fn every_placement_exports_watertight() {
    let sp = scaffold_params();
    for axis in ["y", "x", "z"] {
        for mode in ["corners", "full", "vertical"] {
            for sides in ["both", "min", "max"] {
                let bp = BrepParams {
                    electrode_axis: axis.into(),
                    electrode_corner_mode: mode.into(),
                    electrode_sides: sides.into(),
                    ..base_brep_params(&sp)
                };
                let step = build_step(&sp, &bp);
                let v = manifold_violations(&step);
                assert!(
                    v.is_empty(),
                    "axis={axis} mode={mode} sides={sides}: {} AP214 violations, first: {:?}",
                    v.len(),
                    v.first()
                );
            }
        }
    }
}

/// The scaffold's physical envelope: the swept centre-line bbox expanded by one
/// filament radius.  This is what a flush plate must match — *not* the STEP
/// vertex bbox, which sits inside it (a cylinder's extreme surface point is not
/// a vertex).
fn envelope(sp: &PShapeScaffoldParams) -> ([f64; 3], [f64; 3]) {
    let parse = generate_p_shape_scaffold(sp).expect("scaffold gen");
    let tps = extract_toolpaths(&parse.segments, 0, 10, 0.0, 0, None);
    let mut lo = [f64::MAX; 3];
    let mut hi = [f64::MIN; 3];
    for tp in &tps {
        for p in &tp.points {
            for a in 0..3 {
                lo[a] = lo[a].min(p[a]);
                hi[a] = hi[a].max(p[a]);
            }
        }
    }
    let r = sp.filament_diameter as f64 / 2.0;
    for a in 0..3 {
        lo[a] -= r;
        hi[a] += r;
    }
    (lo, hi)
}

/// Switching the axis moves the plates: they always stick out past the scaffold
/// envelope along the chosen axis, and stay flush with it on the other two.
#[test]
fn plates_stick_out_along_the_chosen_axis_only() {
    let sp = scaffold_params();
    let th = 0.5;
    let (env_lo, env_hi) = envelope(&sp);

    for (axis, idx) in [("x", 0usize), ("y", 1), ("z", 2)] {
        let bp = BrepParams {
            electrode_axis: axis.into(),
            ..base_brep_params(&sp)
        };
        let (lo, hi) = vertex_bounds(&build_step(&sp, &bp));
        for a in 0..3 {
            if a == idx {
                // A plate of thickness `th` grows the model by exactly `th`.
                assert!(
                    (lo[a] - (env_lo[a] - th)).abs() < 1e-4
                        && (hi[a] - (env_hi[a] + th)).abs() < 1e-4,
                    "axis={axis}: plates are not {th} mm proud of the envelope on axis {a} \
                     ({:.3}..{:.3} vs envelope {:.3}..{:.3})",
                    lo[a],
                    hi[a],
                    env_lo[a],
                    env_hi[a],
                );
            } else {
                // Across the plate the footprint is the envelope face — flush,
                // never proud of it.
                assert!(
                    lo[a] >= env_lo[a] - 1e-6 && hi[a] <= env_hi[a] + 1e-6,
                    "axis={axis}: plates overflow the envelope on axis {a} \
                     ({:.3}..{:.3} vs envelope {:.3}..{:.3})",
                    lo[a],
                    hi[a],
                    env_lo[a],
                    env_hi[a],
                );
            }
        }
    }
}

/// The fit controls reach the export: a margin grows the footprint, an explicit
/// width pinned to one edge starts there, and a gap lifts the plate off.
#[test]
fn fit_controls_change_the_exported_geometry() {
    let sp = scaffold_params();
    let flush = build_step(&sp, &base_brep_params(&sp));
    let (flush_lo, flush_hi) = vertex_bounds(&flush);

    // ── Margin: +1 mm on every in-plane side (X and Z for a Y-axis plate) ────
    let grown = build_step(
        &sp,
        &BrepParams {
            electrode_margin: 1.0,
            ..base_brep_params(&sp)
        },
    );
    let (g_lo, g_hi) = vertex_bounds(&grown);
    for a in [0usize, 2] {
        assert!(
            (g_lo[a] - (flush_lo[a] - 1.0)).abs() < 1e-4
                && (g_hi[a] - (flush_hi[a] + 1.0)).abs() < 1e-4,
            "margin did not grow axis {a}: {:.3}..{:.3} vs flush {:.3}..{:.3}",
            g_lo[a],
            g_hi[a],
            flush_lo[a],
            flush_hi[a],
        );
    }
    assert!(manifold_violations(&grown).is_empty());

    // ── Gap: the plate stands 0.3 mm off the terminal face ──────────────────
    let gapped = build_step(
        &sp,
        &BrepParams {
            electrode_gap: 0.3,
            ..base_brep_params(&sp)
        },
    );
    let (gap_lo, gap_hi) = vertex_bounds(&gapped);
    assert!(
        (gap_lo[1] - (flush_lo[1] - 0.3)).abs() < 1e-4
            && (gap_hi[1] - (flush_hi[1] + 0.3)).abs() < 1e-4,
        "gap did not offset the plates: {:.3}..{:.3} vs flush {:.3}..{:.3}",
        gap_lo[1],
        gap_hi[1],
        flush_lo[1],
        flush_hi[1],
    );

    // ── Explicit width pinned to the low edge ───────────────────────────────
    let pinned = build_step(
        &sp,
        &BrepParams {
            electrode_width: 2.0,
            electrode_align_width: "min".into(),
            ..base_brep_params(&sp)
        },
    );
    assert!(manifold_violations(&pinned).is_empty());
    let (p_lo, _) = vertex_bounds(&pinned);
    assert!(
        (p_lo[0] - flush_lo[0]).abs() < 1e-4,
        "a min-aligned plate must start at the envelope edge: {:.3} vs {:.3}",
        p_lo[0],
        flush_lo[0],
    );
}

/// Two protruding serpentine end-caps must not drag the contact face sideways.
///
/// `extend_leg_ends` pushes the polyline's two free ends out by half a diameter.
/// With an ODD leg count those ends sit on opposite sides and the part stays
/// symmetric; with an EVEN count they land on the *same* side, so the raw
/// surface bbox grows on one side only.  An envelope that followed that bbox
/// put a `W`-wide plate half a filament radius off the grid — the scaffold
/// below is the smallest reproduction: at a 1.6 mm pitch its leg count is the
/// first even one, and 1.0 / 1.2 / 1.4 mm stayed symmetric by luck.
#[test]
fn protruding_end_caps_do_not_shift_the_plate() {
    let mut sp = scaffold_params();
    sp.structure_length = 14.95;
    sp.structure_width = 14.88;
    sp.filament_diameter = 0.546;
    sp.layer_spacing = 0.414;
    sp.layer_count = 4;
    sp.line_path_radius = 0.35;
    sp.extend_leg_ends = true;
    sp.u_turn_phase = scaffold_gen::UTurnPhase::Aligned;

    for pitch in [1.0_f32, 1.2, 1.4, 1.6] {
        sp.filament_spacing = pitch;
        let parse = generate_p_shape_scaffold(&sp).expect("scaffold gen");
        let tps = extract_toolpaths(&parse.segments, 0, 100, 0.0, 0, None);
        let refs: Vec<&brep::toolpath::Toolpath> = tps.iter().collect();

        let bp = BrepParams {
            electrode_axis: "x".into(),
            // Footprint bound to W, centred — what the FEM tab sends.
            electrode_width: sp.structure_width as f64,
            ..base_brep_params(&sp)
        };
        let env = brep::scaffold_envelope(&bp, &refs).expect("envelope");
        let plate = &brep::plan_electrodes(&brep::ElectrodeSpec::from_params(&bp), &env)[0];

        // The grid's terminal planes, whatever the leg-count parity.
        assert!(
            plate.lo[1].abs() < 1e-6 && (plate.hi[1] - sp.structure_width as f64).abs() < 1e-6,
            "pitch {pitch}: plate spans Y[{:.4},{:.4}], expected the grid [0.0000,{:.4}]",
            plate.lo[1],
            plate.hi[1],
            sp.structure_width,
        );
    }
}
