//! Regression: the diamond pattern used to tear a STEP at the box corners.
//!
//! Where a diagonal landed a hair away from a corner of the boundary, the
//! boundary routing left a 0.06 mm stub.  `round_corners` then clamped the
//! requested 0.5 mm radius to 0.027 mm — tighter than the 0.275 mm tube, i.e. a
//! self-intersecting elbow — and the sweep emitted it as a fan of micron-long
//! cylinders at angles that belong to no filament family (1.9°, 80.6°, 84.4°,
//! 88.1° were the ones in the user's `Grid-Diamand.step`).  CAD tore there, and
//! the corners that *did* survive were the ones with a long enough stub, which
//! is why only some corners looked rounded.
//!
//! The fix is twofold: the routing snaps stubs shorter than a quarter diameter
//! away, and `round_corners` leaves a corner sharp rather than fitting an arc
//! the tube cannot hold.  This test locks both in by reading the emitted STEP.

use std::collections::BTreeMap;
use std::sync::atomic::AtomicUsize;

use brep::{extract_toolpaths, write_brep_step, BrepParams};
use scaffold_gen::params::{PShapeScaffoldParams, ScaffoldPattern};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

/// The parameter set recovered from the reported file.
fn reported() -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        pattern: ScaffoldPattern::Diamond,
        structure_length: 14.06,
        structure_width: 13.94,
        filament_diameter: 0.55,
        filament_spacing: 1.4385,
        u_shape_width: 1.4385,
        diamond_angle_1: 45.0,
        diamond_angle_2: 135.0,
        layer_spacing: 0.37,
        layer_count: 12,
        line_path_radius: 0.5,
        alternate_layer_rotation: true,
        ..PShapeScaffoldParams::default()
    }
}

/// Directions of every cylindrical face in the STEP, in degrees mod 180.
fn cylinder_angles(step: &str) -> Vec<f64> {
    // #id = ENTITY(args);
    let mut ent: BTreeMap<u64, (String, String)> = BTreeMap::new();
    for line in step.split(';') {
        let line = line.trim_start();
        let Some(rest) = line.strip_prefix('#') else { continue };
        let Some((id, body)) = rest.split_once('=') else { continue };
        let Ok(id) = id.trim().parse::<u64>() else { continue };
        let body = body.trim();
        let Some(open) = body.find('(') else { continue };
        ent.insert(id, (body[..open].trim().to_string(), body[open + 1..].to_string()));
    }
    let refs = |s: &str| -> Vec<u64> {
        s.split('#').skip(1)
            .filter_map(|t| t.chars().take_while(|c| c.is_ascii_digit()).collect::<String>().parse().ok())
            .collect()
    };
    let triple = |s: &str| -> Option<[f64; 3]> {
        let v: Vec<f64> = s.split(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-' || c == 'E' || c == '+'))
            .filter(|t| !t.is_empty())
            .filter_map(|t| t.parse().ok())
            .collect();
        (v.len() >= 3).then(|| [v[v.len() - 3], v[v.len() - 2], v[v.len() - 1]])
    };

    let mut out = Vec::new();
    for (_, (kind, args)) in &ent {
        if kind != "CYLINDRICAL_SURFACE" { continue; }
        let Some(&place) = refs(args).first() else { continue };
        let Some((_, pargs)) = ent.get(&place) else { continue };
        let pr = refs(pargs);
        if pr.len() < 2 { continue; }
        let Some((_, dargs)) = ent.get(&pr[1]) else { continue };
        // DIRECTION('',(x,y,z)) — take the last three numbers of the arg list.
        let Some(d) = triple(dargs) else { continue };
        out.push(d[1].atan2(d[0]).to_degrees().rem_euclid(180.0));
    }
    out
}

/// Build the reported case and hand back the STEP text.
fn reported_step() -> String {
    let sp = reported();
    let parse = generate_p_shape_scaffold(&sp).expect("scaffold gen");
    let tps = extract_toolpaths(&parse.segments, 0, 1_000_000, 0.0, 0, None);
    let bp = BrepParams {
        radius: sp.filament_diameter as f64 * 0.5,
        line_path_radius: sp.line_path_radius as f64,
        structure_length: sp.structure_length as f64,
        structure_width: sp.structure_width as f64,
        ..BrepParams::default()
    };
    let mut buf: Vec<u8> = Vec::new();
    let progress = AtomicUsize::new(0);
    write_brep_step(&mut buf, &tps, &bp, &progress).expect("write step");
    String::from_utf8(buf).expect("utf8")
}

/// Every layer must carry its elbows.
///
/// The corner radius is resolved per *layer*: `safe_centerline_radius_path` takes
/// the tightest corner of the whole path and, if no radius ≥ the tube fits there,
/// drops the entire layer to sharp mitres.  So one 0.06 mm stub at a box corner
/// cost that layer all 24 of its fillets — and because only one of the two
/// diagonal families grazed a corner, the result was rounded/sharp on alternating
/// floors, which is exactly what the user saw.
///
/// A mitred joint is visible in the STEP as an `ELLIPSE` edge (a cylinder cut by
/// an angled plane); a filleted one as a spline patch.  Assert on both.
#[test]
fn every_layer_keeps_its_elbows() {
    let step = reported_step();
    let elbows = step.matches("B_SPLINE_SURFACE_WITH_KNOTS").count();
    let mitres = step.matches("ELLIPSE(").count();

    // 12 layers × 24 corners, and no layer left mitred.
    assert_eq!(mitres, 0, "{mitres} mitred joints — a layer fell back to sharp corners");
    assert!(
        elbows >= 12 * 24,
        "only {elbows} elbow patches for 12 layers × 24 corners — some layer lost its rounding",
    );
}

/// One stub must not cost a layer its fillets.
///
/// Reported twice.  The bend radius is resolved once per path, so a single
/// corner that cannot host the smallest admissible fillet used to send the whole
/// layer to sharp mitres.  On this parameter set (the user's DIAMAND2: 45°/125°
/// on a 13.5 × 13.94 box at Rₚ 0.29) exactly one corner per 125°-layer sits at
/// the box corner with a 0.22 mm leg — under the 0.2778 mm floor — and took 24
/// fillets down with it, on every second floor.
///
/// `drop_stub_corners` now removes that sub-resolution vertex instead, so the
/// decision is per corner rather than per layer.
#[test]
fn a_single_stub_corner_does_not_cost_the_layer_its_fillets() {
    let sp = PShapeScaffoldParams {
        pattern: ScaffoldPattern::Diamond,
        structure_length: 13.5,
        structure_width: 13.94,
        filament_diameter: 0.55,
        filament_spacing: 1.4383838,
        u_shape_width: 1.4383838,
        diamond_angle_1: 45.0,
        diamond_angle_2: 125.0,
        layer_spacing: 0.37,
        layer_count: 12,
        line_path_radius: 0.29,
        alternate_layer_rotation: true,
        ..PShapeScaffoldParams::default()
    };
    let parse = generate_p_shape_scaffold(&sp).expect("scaffold gen");
    let tps = extract_toolpaths(&parse.segments, 0, 1_000_000, 0.0, 0, None);
    let bp = BrepParams {
        radius: sp.filament_diameter as f64 * 0.5,
        line_path_radius: sp.line_path_radius as f64,
        structure_length: sp.structure_length as f64,
        structure_width: sp.structure_width as f64,
        ..BrepParams::default()
    };
    let mut buf: Vec<u8> = Vec::new();
    let progress = AtomicUsize::new(0);
    write_brep_step(&mut buf, &tps, &bp, &progress).expect("write step");
    let step = String::from_utf8(buf).expect("utf8");

    let mitres = step.matches("ELLIPSE(").count();
    let elbows = step.matches("B_SPLINE_SURFACE_WITH_KNOTS").count();
    assert_eq!(mitres, 0, "{mitres} mitred joints — a layer fell back to sharp corners");
    assert!(elbows >= 12 * 24, "only {elbows} elbows for 12 layers");
}

#[test]
fn diamond_corners_do_not_shatter_into_micro_cylinders() {
    let sp = reported();
    let parse = generate_p_shape_scaffold(&sp).expect("scaffold gen");
    let tps = extract_toolpaths(&parse.segments, 0, 1_000_000, 0.0, 0, None);
    let bp = BrepParams {
        radius: sp.filament_diameter as f64 * 0.5,
        line_path_radius: sp.line_path_radius as f64,
        structure_length: sp.structure_length as f64,
        structure_width: sp.structure_width as f64,
        ..BrepParams::default()
    };
    let mut buf: Vec<u8> = Vec::new();
    let progress = AtomicUsize::new(0);
    write_brep_step(&mut buf, &tps, &bp, &progress).expect("write step");
    let step = String::from_utf8(buf).expect("utf8");

    // Straight runs only ever point along a filament family: the two diagonals
    // and the two boundary directions.  Anything else is a shard of a collapsed
    // elbow.  (Arc samples live in the B-spline patches, not in cylinders.)
    let expected = [0.0_f64, 45.0, 90.0, 135.0];
    let strays: Vec<f64> = cylinder_angles(&step)
        .into_iter()
        .filter(|a| expected.iter().all(|e| (a - e).abs() > 1.0 && (a - e).abs() < 179.0))
        .collect();

    assert!(
        strays.is_empty(),
        "{} cylinders point along no filament family — collapsed corners: {:?}",
        strays.len(),
        &strays[..strays.len().min(12)],
    );
}
