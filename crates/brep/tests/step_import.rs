//! Round-trip tests for the trimmed-surface STEP importer.
//!
//! Each test builds a solid whose volume is known from geometry, writes it out
//! through the kernel's own STEP writer, reads it back with
//! [`brep::import_step`], and checks the mesh against the number it should have
//! produced.
//!
//! Volume is the assertion that matters, because it fails loudly on exactly the
//! bugs that are otherwise invisible. The importer this replaced drew a face it
//! did not recognise as the nearest primitive it did — a trimmed toroidal patch
//! became a whole donut, a cylinder cut by two ellipses became a 10 mm tube —
//! and a picture of that still looks like a scaffold. The enclosed volume does
//! not.

use cadcore::ops::{sweep_circle_along_polyline, union_solids, SweepOptions};
use cadcore::step::brep_to_step;
use cadcore::{topo::BRep, Point3};

const R: f64 = 0.275;
const TOL: f64 = 0.004;

fn import(step: &str) -> (Vec<brep::FaceMesh>, brep::ImportReport) {
    brep::import_step(
        step,
        &brep::ImportOptions {
            chord_tol: TOL,
            ..Default::default()
        },
    )
    .expect("import")
}

fn bbox(meshes: &[brep::FaceMesh]) -> ([f64; 3], [f64; 3]) {
    let mut lo = [f64::INFINITY; 3];
    let mut hi = [f64::NEG_INFINITY; 3];
    for m in meshes {
        for p in m.positions.chunks_exact(3) {
            for a in 0..3 {
                lo[a] = lo[a].min(p[a] as f64);
                hi[a] = hi[a].max(p[a] as f64);
            }
        }
    }
    (lo, hi)
}

fn straight_cylinder(len: f64) -> BRep {
    let mut b = BRep::new();
    sweep_circle_along_polyline(
        &mut b,
        &[Point3::new(0.0, 0.0, 0.0), Point3::new(len, 0.0, 0.0)],
        R,
        &SweepOptions::default(),
    )
    .expect("sweep");
    b
}

#[test]
fn cylinder_round_trips_to_its_own_volume() {
    let len = 4.0;
    let step = brep_to_step(&straight_cylinder(len)).expect("write");
    let (meshes, rep) = import(&step);

    assert_eq!(rep.faces_failed, 0, "faces refused: {:?}", rep.failures);
    assert_eq!(rep.faces_meshed, rep.faces_total);
    assert_eq!(rep.open_edges, 0, "mesh is not closed");

    let want = std::f64::consts::PI * R * R * len;
    let got = brep::mesh_volume(&meshes);
    // A chorded circle sits inside the true one, so the mesh is a little small;
    // the shortfall is second order in the tolerance and nowhere near the
    // factor a mis-trimmed face would cost.
    let err = (got - want).abs() / want;
    assert!(err < 0.01, "volume {got:.5} vs {want:.5} ({:.2} %)", err * 100.0);
}

#[test]
fn elbow_stays_an_elbow() {
    // A right-angle bend puts a trimmed toroidal patch at the corner. The old
    // reader could not tell how much of the torus the face covered and drew the
    // whole ring, which shows up immediately as a bounding box far larger than
    // the path that produced it.
    let mut b = BRep::new();
    sweep_circle_along_polyline(
        &mut b,
        &[
            Point3::new(0.0, 0.0, 0.0),
            Point3::new(4.0, 0.0, 0.0),
            Point3::new(4.0, 4.0, 0.0),
        ],
        R,
        &SweepOptions::default(),
    )
    .expect("sweep");
    let step = brep_to_step(&b).expect("write");
    let (meshes, rep) = import(&step);

    assert_eq!(rep.faces_failed, 0, "faces refused: {:?}", rep.failures);
    let (lo, hi) = bbox(&meshes);
    for (a, name) in [(0usize, "x"), (1, "y")] {
        assert!(
            lo[a] > -R - 0.01 && hi[a] < 4.0 + R + 0.01,
            "{name} spans {:.3}..{:.3}, outside the swept path",
            lo[a],
            hi[a]
        );
    }
    assert!(
        lo[2] > -R - 0.01 && hi[2] < R + 0.01,
        "z spans {:.3}..{:.3}; a full torus at the corner would reach further",
        lo[2],
        hi[2]
    );
}

#[test]
fn crossing_cylinders_import_closed() {
    // The elementary woodpile crossing: each side face comes back with a hole
    // in it where the other filament passes through.
    let mut b = BRep::new();
    let opts = SweepOptions::default();
    sweep_circle_along_polyline(
        &mut b,
        &[Point3::new(-2.0, 0.0, 0.0), Point3::new(2.0, 0.0, 0.0)],
        R,
        &opts,
    )
    .expect("sweep a");
    sweep_circle_along_polyline(
        &mut b,
        &[Point3::new(0.0, -2.0, 0.35), Point3::new(0.0, 2.0, 0.35)],
        R,
        &opts,
    )
    .expect("sweep b");
    let _ = union_solids(&mut b);

    let step = brep_to_step(&b).expect("write");
    let (meshes, rep) = import(&step);

    assert_eq!(rep.faces_failed, 0, "faces refused: {:?}", rep.failures);
    assert_eq!(rep.open_edges, 0, "mesh is not closed");

    // Two 4 mm filaments, less whatever they share. The union removes material,
    // so the result must sit below the sum and above one filament alone.
    let one = std::f64::consts::PI * R * R * 4.0;
    let got = brep::mesh_volume(&meshes);
    assert!(
        got > one && got < 2.0 * one,
        "volume {got:.4} outside ({one:.4}, {:.4})",
        2.0 * one
    );
}

#[test]
fn units_are_read_from_the_file() {
    // The same solid declared in metres must come back the same size in
    // millimetres. Guessing here silently scales a whole model by a thousand.
    let step = brep_to_step(&straight_cylinder(4.0)).expect("write");
    let in_metres = step.replace("SI_UNIT(.MILLI.,.METRE.)", "SI_UNIT($,.METRE.)");
    assert_ne!(step, in_metres, "fixture did not contain the unit to swap");

    let (_, mm) = import(&step);
    let (_, m) = import(&in_metres);
    assert!((mm.length_scale_mm - 1.0).abs() < 1e-9);
    assert!((m.length_scale_mm - 1000.0).abs() < 1e-9);
    let grew = (m.bbox_max[0] - m.bbox_min[0]) / (mm.bbox_max[0] - mm.bbox_min[0]);
    assert!((grew - 1000.0).abs() < 1.0, "scaled by {grew:.1}, expected 1000");
}

#[test]
fn a_file_that_is_not_step_is_refused() {
    assert!(brep::import_step("hello", &brep::ImportOptions::default()).is_err());
}
