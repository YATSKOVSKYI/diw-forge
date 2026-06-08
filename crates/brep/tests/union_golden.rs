//! Golden tests for the analytic Boolean **union** (`cadcore::ops::union_solids`).
//!
//! Fixture A: two perpendicular, equal-radius cylinders whose axes are offset in
//! Z by HL — the elementary woodpile crossing.  This is the smallest case that
//! exercises cyl∩cyl trimming.
//!
//! Phase 0 (current): `union_solids` only groups shells into one solid, so we
//! assert the wiring (one solid out, STEP emits).  The watertight-manifold
//! assertion is the Phase 4 acceptance gate and is `#[ignore]`d until then.

use cadcore::ops::{sweep_circle_along_polyline, union_solids, SweepOptions};
use cadcore::step::brep_to_step;
use cadcore::{topo::BRep, Point3};

mod common;
use common::manifold_violations;

const R: f64 = 0.275; // D = 0.55 mm
const HL: f64 = 0.35;

/// Build a BRep with two perpendicular crossing cylinders (X-axis at z=0,
/// Y-axis at z=HL).  Returns the populated BRep (two independent solids).
fn two_crossing_cylinders() -> BRep {
    let mut brep = BRep::new();
    let opts = SweepOptions::default();

    // Cylinder A: along X at (y=0, z=0).
    sweep_circle_along_polyline(
        &mut brep,
        &[Point3::new(-2.0, 0.0, 0.0), Point3::new(2.0, 0.0, 0.0)],
        R,
        &opts,
    )
    .expect("sweep A");

    // Cylinder B: along Y at (x=0, z=HL).
    sweep_circle_along_polyline(
        &mut brep,
        &[Point3::new(0.0, -2.0, HL), Point3::new(0.0, 2.0, HL)],
        R,
        &opts,
    )
    .expect("sweep B");

    brep
}

#[test]
fn union_two_crossing_cylinders_yields_one_solid() {
    let mut brep = two_crossing_cylinders();
    assert_eq!(brep.solids.len(), 2, "two cylinders before union");

    let n = union_solids(&mut brep);
    assert_eq!(n, 1, "union must produce exactly one solid");
    assert_eq!(brep.solids.len(), 1);

    let step = brep_to_step(&brep).expect("emit STEP");
    assert!(step.contains("MANIFOLD_SOLID_BREP"), "STEP has a solid");
}

/// Phase 4 acceptance: the fused crossing must be a watertight manifold
/// (every EDGE_CURVE shared by exactly two faces, opposite senses).
///
/// `#[ignore]` until the trim/weld stages land — Phase 0 union does not yet
/// remove the interior cylinder walls, so this currently has violations.
#[test]
#[ignore = "watertight manifold is the Phase 4 acceptance gate"]
fn union_two_crossing_cylinders_is_manifold() {
    let mut brep = two_crossing_cylinders();
    union_solids(&mut brep);
    let step = brep_to_step(&brep).expect("emit STEP");
    let v = manifold_violations(&step);
    assert!(v.is_empty(), "manifold violations: {} e.g. {:?}", v.len(), &v[..v.len().min(8)]);
}
