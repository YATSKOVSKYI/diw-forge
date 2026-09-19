use std::f64::consts::PI;

use super::advisor::{advise, AdviseOptions};
use super::*;
use crate::params::{EdgeFit, PShapeScaffoldParams, ScaffoldPattern};

fn opts(axis: CurrentAxis) -> AnalysisOptions {
    AnalysisOptions { axis, ..Default::default() }
}

/// The decomposition is an identity: the factors must multiply back to the
/// solved conductivity.
fn assert_exact(r: &ConductionReport) {
    let f = &r.factors;
    let product = f.density * f.straightness * f.interlayer;
    assert!(
        (product / f.sigma_ratio - 1.0).abs() < 1e-6,
        "φ·S·Ψ = {product} but σ/σs = {}",
        f.sigma_ratio
    );
    assert!(f.utilization <= 1.0 + 1e-9, "U = {}", f.utilization);
    assert!(f.tortuosity >= 1.0 - 1e-9, "τ = {}", f.tortuosity);
    assert!(f.straightness <= 1.0 + 1e-9, "S = {}", f.straightness);
    assert!(f.junction <= 1.0 + 1e-9, "β = {}", f.junction);
    assert!(r.status.balance_error < 1e-6, "charge balance {}", r.status.balance_error);
}

fn grid(axis_rotation: bool) -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        pattern: ScaffoldPattern::Orthogonal,
        structure_length: 8.0,
        structure_width: 8.0,
        filament_diameter: 0.55,
        filament_spacing: 1.5,
        u_shape_width: 1.5,
        layer_spacing: 0.5,
        layer_count: 6,
        line_path_radius: 0.0,
        edge_fit: EdgeFit::Flush,
        alternate_layer_rotation: axis_rotation,
        ..PShapeScaffoldParams::default()
    }
}

#[test]
fn straight_bundle_is_the_ideal() {
    // Four parallel beads, one level, electrodes at their ends.
    let d = 0.5;
    let paths = (0..4)
        .map(|k| vec![[0.0, k as f64 * 1.0, 0.0], [10.0, k as f64 * 1.0, 0.0]])
        .collect();
    let lat = Lattice { paths, diameter: d };
    let r = analyze(&lat, &opts(CurrentAxis::X));
    assert!(r.status.connected);
    let a0 = PI * d * d / 4.0;
    // σ/σs = n·a0 / face, face = (3 + d)·d.
    let expect = 4.0 * a0 / ((3.0 + d) * d);
    assert!((r.factors.sigma_ratio / expect - 1.0).abs() < 1e-9, "{} vs {expect}", r.factors.sigma_ratio);
    assert!((r.factors.utilization - 1.0).abs() < 1e-9);
    assert!((r.factors.tortuosity - 1.0).abs() < 1e-9);
    assert!((r.factors.junction - 1.0).abs() < 1e-12);
    assert_exact(&r);
    // Across the bundle there is no path at all.
    let across = analyze(&lat, &opts(CurrentAxis::Y));
    assert!(!across.status.connected);
}

#[test]
fn zigzag_tortuosity_is_the_secant() {
    // One zigzag at ±30° to x: τ = 1 / cos 30°, U = 1.
    let (a, b) = (1.0f64, (30.0f64).to_radians().tan());
    let mut pts = Vec::new();
    for k in 0..=10 {
        pts.push([k as f64 * a, if k % 2 == 0 { 0.0 } else { b }, 0.0]);
    }
    let lat = Lattice { paths: vec![pts], diameter: 0.3 };
    let r = analyze(&lat, &opts(CurrentAxis::X));
    let tau = 1.0 / (30.0f64).to_radians().cos();
    assert!((r.factors.tortuosity / tau - 1.0).abs() < 1e-6, "τ = {}", r.factors.tortuosity);
    assert!((r.factors.utilization - 1.0).abs() < 1e-6);
    assert_exact(&r);
}

#[test]
fn decomposition_is_exact_for_every_topology_and_axis() {
    let mut hc = grid(true);
    hc.pattern = ScaffoldPattern::Honeycomb;
    hc.filament_spacing = 1.5;
    hc.u_shape_width = 1.5;
    hc.honeycomb_wall_length = 1.0;
    let mut diamond = grid(true);
    diamond.pattern = ScaffoldPattern::Diamond;
    for p in [grid(true), grid(false), diamond, hc] {
        for axis in CurrentAxis::ALL {
            let r = analyze(&lattice_from_params(&p), &opts(axis));
            if !r.status.connected {
                // Only a unidirectional grid may fail, and only across its legs.
                assert!(!p.alternate_layer_rotation && axis == CurrentAxis::X, "{:?} {:?}", p.pattern, axis);
                continue;
            }
            assert_exact(&r);
        }
    }
}

#[test]
fn grid_along_its_legs_uses_half_the_material() {
    let r = analyze(&lattice_from_params(&grid(true)), &opts(CurrentAxis::Y));
    assert!(r.status.connected);
    // Aligned legs carry everything, transverse ones next to nothing.
    // Side-wall U-turns pull a little current sideways on a part this small.
    assert!(r.factors.tortuosity < 1.1, "τ = {}", r.factors.tortuosity);
    assert!(r.factors.utilization > 0.35 && r.factors.utilization < 0.6, "U = {}", r.factors.utilization);
    assert!(r.robustness.dead_fraction > 0.3, "dead = {}", r.robustness.dead_fraction);
    // Fusion bonus at hℓ/d = 0.91: k_f = 1 + 0.21·√(1 − 0.826) near every crossing.
    assert!(r.factors.fusion > 1.04, "K_f = {}", r.factors.fusion);
}

#[test]
fn layers_that_do_not_touch_do_not_conduct_vertically() {
    let mut p = grid(true);
    p.layer_spacing = 0.56; // > d
    let r = analyze(&lattice_from_params(&p), &opts(CurrentAxis::Z));
    assert!(!r.status.connected);
    assert_eq!(r.status.reason.as_deref(), Some("layers_apart"));

    p.layer_spacing = 0.45;
    let r = analyze(&lattice_from_params(&p), &opts(CurrentAxis::Z));
    assert!(r.status.connected);
    assert_exact(&r);
    // Vertical transport is all junctions: a real share of it is neck loss.
    assert!(r.junctions.loss_share > 0.1, "loss {}", r.junctions.loss_share);
    // The beads carry that current through their thickness, so they work.
    assert!(r.robustness.dead_fraction < 0.5, "dead {}", r.robustness.dead_fraction);
}

#[test]
fn deeper_fusion_conducts_better() {
    let mut last = 0.0;
    for hl in [0.52, 0.48, 0.44, 0.40] {
        let mut p = grid(true);
        p.layer_spacing = hl;
        let r = analyze(&lattice_from_params(&p), &opts(CurrentAxis::Y));
        assert!(r.factors.sigma_ratio > last, "hℓ {hl}: {} ≤ {last}", r.factors.sigma_ratio);
        last = r.factors.sigma_ratio;
    }
}

#[test]
fn denser_pitch_conducts_better() {
    let mut last = f64::INFINITY;
    for hp in [1.0, 1.2, 1.4, 1.6] {
        let mut p = grid(true);
        p.structure_length = 12.0;
        p.structure_width = 12.0;
        p.filament_spacing = hp;
        p.u_shape_width = hp;
        let r = analyze(&lattice_from_params(&p), &opts(CurrentAxis::Y));
        assert!(r.factors.sigma_ratio < last, "hp {hp}");
        last = r.factors.sigma_ratio;
    }
}

#[test]
fn junction_sensitivity_separates_diamond_from_grid() {
    let o = AnalysisOptions { junction_sensitivity: true, ..opts(CurrentAxis::Y) };
    let g = analyze(&lattice_from_params(&grid(true)), &o);
    let mut dp = grid(true);
    dp.pattern = ScaffoldPattern::Diamond;
    let dmd = analyze(&lattice_from_params(&dp), &o);
    let sg = g.robustness.junction_sensitivity.unwrap();
    let sd = dmd.robustness.junction_sensitivity.unwrap();
    assert!(sd > 1.5 * sg, "diamond {sd} vs grid {sg}");
    assert!(sd > 0.02, "diamond {sd}");
}

#[test]
fn field_payload_is_consistent() {
    let o = AnalysisOptions { want_field: true, ..opts(CurrentAxis::Y) };
    let r = analyze(&lattice_from_params(&grid(true)), &o);
    let f = r.field.expect("field");
    let m = f.edge_current.len();
    assert_eq!(f.edge_nodes.len(), 2 * m);
    assert_eq!(f.edge_load.len(), m);
    assert_eq!(f.edge_phase.len(), m);
    assert_eq!(f.node_pos.len(), 3 * f.node_v.len());
    assert_eq!(f.junction_pos.len(), 3 * f.junction_current.len());
    assert_eq!(f.junction_nodes.len(), 2 * f.junction_current.len());
    // Potentials span the drive.
    let vmax = f.node_v.iter().cloned().filter(|v| v.is_finite()).fold(f32::MIN, f32::max);
    let vmin = f.node_v.iter().cloned().filter(|v| v.is_finite()).fold(f32::MAX, f32::min);
    assert!((vmax - 1.0).abs() < 1e-6 && vmin.abs() < 1e-6);
}

/// The drawn load is a current density: it must stay near the ideal-bundle
/// value J₀ = I/(φA), also where a U-turn stacks beads with round-off offsets.
#[test]
fn field_density_stays_physical() {
    let p = PShapeScaffoldParams::default();
    for axis in [CurrentAxis::Y, CurrentAxis::Z] {
        let r = analyze(&lattice_from_params(&p), &AnalysisOptions { want_field: true, ..opts(axis) });
        let f = r.field.as_ref().expect("field");
        let j0 = r.conductance / (r.factors.density * r.geometry.face_area);
        let k = f.j_ref as f64 / j0;
        let peak = f.edge_load.iter().fold(0.0f64, |m, &l| m.max(l as f64 * k));
        assert!(peak > 1.0 && peak < 10.0, "{axis:?}: peak j/J0 = {peak}");
    }
}

#[test]
fn crop_keeps_the_answer_intensive() {
    let mut p = grid(true);
    p.structure_length = 20.0;
    p.structure_width = 20.0;
    let full = analyze(&lattice_from_params(&p), &opts(CurrentAxis::Y));
    let small = analyze(
        &lattice_from_params(&p),
        &AnalysisOptions { max_nodes: 2500, ..opts(CurrentAxis::Y) },
    );
    assert!(small.status.cropped && !full.status.cropped);
    // The bulk of a lattice conducts a little less than a finished part,
    // whose outermost legs sit a bead — not a pitch — from its faces and whose
    // side-wall U-turns add rails along the current.
    assert!((small.factors.sigma_ratio / full.factors.sigma_ratio - 1.0).abs() < 0.12,
        "crop {} vs full {}", small.factors.sigma_ratio, full.factors.sigma_ratio);
}

/// A wall of fused beads stacked along the current conducts through its union
/// section — the Wiener bound σ_eff = φ·σ_s, η = 1 — and not through the sum
/// of its beads: stacked beads share their lens instead of gaining section.
#[test]
fn stacked_wall_conducts_through_its_union_section() {
    let (d, s, len) = (0.55f64, 0.45f64, 10.0f64);
    let paths = (0..3).map(|k| vec![[0.0, 0.0, k as f64 * s], [len, 0.0, k as f64 * s]]).collect();
    let r = analyze(&Lattice { paths, diameter: d }, &opts(CurrentAxis::X));
    assert!(r.status.connected);
    let (rr, half) = (0.5 * d, 0.5 * s);
    let lens = 2.0 * rr * rr * (half / rr).acos() - half * (4.0 * rr * rr - s * s).sqrt();
    let a0 = PI * d * d / 4.0;
    let expect = (3.0 * a0 - 2.0 * lens) / len;
    assert!((r.conductance / expect - 1.0).abs() < 1e-6, "G {} vs union {expect}", r.conductance);
    assert!((r.factors.efficiency - 1.0).abs() < 1e-6, "η = {}", r.factors.efficiency);
    assert_exact(&r);
}

/// No lay-up conducts better than straight filaments along the current at the
/// same solid fraction — also not a unidirectional one, whose legs are crossed
/// only at their turns.
#[test]
fn every_lay_up_respects_the_wiener_bound() {
    for hl in [0.35f32, 0.45, 0.52] {
        let mut p = grid(false);
        p.layer_spacing = hl;
        p.layer_count = 8;
        let r = analyze(&lattice_from_params(&p), &opts(CurrentAxis::Y));
        assert!(r.status.connected);
        assert!(r.factors.efficiency <= 1.0 + 1e-9, "hℓ {hl}: η = {}", r.factors.efficiency);
        assert!(r.factors.efficiency > 0.85, "hℓ {hl}: η = {}", r.factors.efficiency);
    }
    // Two families at ±β to the current both carry it; neither lends the other
    // idle section, so a small β approaches the bound from below.
    for beta in [5.0f32, 10.0, 15.0, 20.0] {
        let mut p = grid(true);
        p.pattern = ScaffoldPattern::Diamond;
        p.structure_length = 10.0;
        p.structure_width = 10.0;
        p.filament_spacing = 1.2;
        p.u_shape_width = 1.2;
        p.layer_spacing = 0.40;
        p.diamond_angle_1 = 90.0 - beta;
        p.diamond_angle_2 = 90.0 + beta;
        let r = analyze(&lattice_from_params(&p), &opts(CurrentAxis::Y));
        assert!(r.status.connected);
        assert!(r.factors.efficiency <= 1.0 + 1e-9, "±{beta}°: η = {}", r.factors.efficiency);
    }
}

/// A cross-ply whose serpentine ends are carried to the faces conducts, untrimmed,
/// like the same lattice trimmed through its turns: the plate lies against the
/// turns and the caps together, not against the two caps of each layer alone.
#[test]
fn extended_end_caps_do_not_narrow_the_electrodes() {
    let mut p = grid(true);
    p.structure_length = 10.0;
    p.structure_width = 10.0;
    p.filament_spacing = 1.2;
    p.u_shape_width = 1.2;
    p.layer_spacing = 0.42;
    p.line_path_radius = 0.29;
    p.extend_leg_ends = true;
    let untrimmed = analyze(&lattice_from_params(&p), &opts(CurrentAxis::Y));
    p.trim_enabled = true;
    p.trim_applied = true;
    p.trim_offset = 0.275;
    p.trim_side = crate::params::TrimSide::Both;
    let trimmed = analyze(&lattice_from_params(&p), &opts(CurrentAxis::Y));
    let ratio = untrimmed.factors.sigma_ratio / trimmed.factors.sigma_ratio;
    assert!((ratio - 1.0).abs() < 0.06, "untrimmed {} vs trimmed {}", untrimmed.factors.sigma_ratio, trimmed.factors.sigma_ratio);
}

/// The face the conductance is reported over is the envelope the solid fills,
/// W × ((N − 1)hℓ + d), also when the free ends of the serpentines are carried
/// to the faces and when the ends are trimmed.
#[test]
fn face_is_the_solid_envelope() {
    for (extend, trim) in [(false, false), (true, false), (true, true), (false, true)] {
        let mut p = grid(true);
        p.structure_length = 9.0;
        p.structure_width = 8.4;
        p.layer_spacing = 0.42;
        p.extend_leg_ends = extend;
        p.line_path_radius = 0.29;
        p.trim_enabled = trim;
        p.trim_applied = trim;
        p.trim_offset = 0.275;
        p.trim_side = crate::params::TrimSide::BothX;
        let r = analyze(&lattice_from_params(&p), &opts(CurrentAxis::X));
        assert!(r.status.connected);
        let h = (p.layer_count - 1) as f64 * p.layer_spacing as f64 + p.filament_diameter as f64;
        let face = p.structure_width as f64 * h;
        assert!(
            (r.geometry.face_area / face - 1.0).abs() < 1e-4,
            "extend {extend} trim {trim}: face {} vs W·H {face}",
            r.geometry.face_area
        );
        assert_exact(&r);
    }
}

/// With the interlayer contacts removed only the continuous in-layer paths
/// conduct: nearly everything in a cross-ply measured along a family, little
/// in a ±45° diamond, whose layers meander between the side faces.
#[test]
fn junction_free_share_separates_aligned_from_junction_dependent_lattices() {
    let o = AnalysisOptions { junction_sensitivity: true, ..opts(CurrentAxis::Y) };
    let g = analyze(&lattice_from_params(&grid(true)), &o);
    let mut dp = grid(true);
    dp.pattern = ScaffoldPattern::Diamond;
    let dmd = analyze(&lattice_from_params(&dp), &o);
    let (cg, cd) = (g.robustness.junction_free.unwrap(), dmd.robustness.junction_free.unwrap());
    assert!(cg > 0.85 && cg <= 1.0, "grid χ = {cg}");
    assert!(cd < 0.5, "diamond χ = {cd}");
    // Across the legs of a unidirectional lay-up nothing is left at all.
    let across = analyze(&lattice_from_params(&grid(false)), &AnalysisOptions { junction_sensitivity: true, ..opts(CurrentAxis::Z) });
    assert_eq!(across.robustness.junction_free, Some(0.0));
    // Not requested, not reported.
    assert!(analyze(&lattice_from_params(&grid(true)), &opts(CurrentAxis::Y)).robustness.junction_free.is_none());
}

#[test]
fn advisor_finds_the_known_levers() {
    let mut p = grid(true);
    p.layer_spacing = 0.52;
    let rep = advise(&p, &AdviseOptions { axis: CurrentAxis::Y, ..Default::default() });
    assert!(rep.valid);
    let ids: Vec<&str> = rep.suggestions.iter().map(|s| s.id.as_str()).collect();
    assert!(ids.contains(&"lower_hl"), "{ids:?}");
    assert!(ids.contains(&"denser_hp"), "{ids:?}");
    assert!(rep.suggestions.iter().all(|s| s.gain > 0.0));
    assert_eq!(rep.topologies.len(), 3);
    assert_eq!(rep.topologies.iter().filter(|t| t.best).count(), 1);
    assert!(rep.topologies.iter().any(|t| t.current));
    assert!(rep.anisotropy.iter().all(|&s| s > 0.0));

    // Kissing layers: the advisor must lead with the fix, and invent neither
    // a porosity change nor a winning topology against a dead part.
    p.layer_spacing = 0.56;
    let rep = advise(&p, &AdviseOptions { axis: CurrentAxis::Z, ..Default::default() });
    let first = rep.suggestions.first().expect("a fix");
    assert_eq!(first.id, "restore_overlap");
    assert!(first.critical && first.density_change == 0.0);
    assert!(!first.warnings.iter().any(|w| w == "porosity_drop"));
    assert!(rep.topologies.iter().all(|t| !t.best));
}

#[test]
fn honeycomb_advice_is_evaluated_not_guessed() {
    let p = PShapeScaffoldParams {
        pattern: ScaffoldPattern::Honeycomb,
        structure_length: 10.0,
        structure_width: 10.0,
        filament_diameter: 0.55,
        filament_spacing: 1.8,
        u_shape_width: 1.8,
        honeycomb_wall_length: 1.2,
        layer_spacing: 0.5,
        layer_count: 6,
        line_path_radius: 0.0,
        ..PShapeScaffoldParams::default()
    };
    let rep = advise(&p, &AdviseOptions { axis: CurrentAxis::Y, ..Default::default() });
    assert!(rep.valid);
    for s in &rep.suggestions {
        let q = s.patch.apply(&p);
        let axis = s.patch.electrode_axis.unwrap_or(CurrentAxis::Y);
        let r = analyze(&lattice_from_params(&q), &AnalysisOptions { axis, max_nodes: 60_000, ..Default::default() });
        assert!((r.factors.sigma_ratio - s.factors.sigma_ratio).abs() < 1e-9, "{}", s.id);
    }
}

#[test]
fn advisor_scales_large_parts_down_to_a_representative_block() {
    let p = PShapeScaffoldParams {
        pattern: ScaffoldPattern::Orthogonal,
        structure_length: 60.0,
        structure_width: 60.0,
        filament_diameter: 0.4,
        filament_spacing: 0.8,
        u_shape_width: 0.8,
        layer_spacing: 0.3,
        layer_count: 40,
        line_path_radius: 0.0,
        ..PShapeScaffoldParams::default()
    };
    let started = std::time::Instant::now();
    let rep = advise(&p, &AdviseOptions { axis: CurrentAxis::Y, max_nodes: 20_000, ..Default::default() });
    assert!(rep.valid);
    assert!(rep.base.status.cropped);
    assert!(rep.base.status.nodes <= 60_000, "{} nodes", rep.base.status.nodes);
    assert!(rep.base.factors.sigma_ratio > 0.1);
    assert!(started.elapsed().as_secs_f64() < 60.0);
}
