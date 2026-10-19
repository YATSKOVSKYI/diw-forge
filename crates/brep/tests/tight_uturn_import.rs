//! A serpentine's U-turn, bent as tight as the paper models bend it (path
//! radius 0.29 mm round a 0.275 mm filament), written by the kernel and read
//! back by the STEP importer.
//!
//! The writer emits each bend as a rational biquadratic NURBS - a quarter torus
//! whose tube passes within 15 um of the bend's own axis. Near that axis a tiny
//! step in position is a large step in the angle round the bend, which is
//! exactly where a point-to-parameter search can land on the wrong branch. The
//! volume of the swept tube is known exactly (Pappus: tube section times
//! centre-line length), so a patch that comes back with part of its tube
//! missing fails here, however plausible it looks in a picture.

use std::sync::atomic::AtomicUsize;

use brep::toolpath::Toolpath;
use brep::{write_brep_step, BrepParams};
use gcode_parser::SectionType;

const R: f64 = 0.275;
const BEND: f64 = 0.29;

fn uturn(points: Vec<[f64; 3]>) -> (f64, Vec<brep::FaceMesh>, brep::ImportReport) {
    let tp = Toolpath { layer: 0, feature: SectionType::Infill, points };
    let bp = BrepParams {
        radius: R,
        line_path_radius: BEND,
        structure_length: 5.0,
        structure_width: 5.0,
        ..BrepParams::default()
    };
    let mut buf: Vec<u8> = Vec::new();
    write_brep_step(&mut buf, &[tp], &bp, &AtomicUsize::new(0)).expect("write");
    let step = String::from_utf8(buf).expect("utf8");
    let (meshes, rep) = brep::import_step(
        &step,
        &brep::ImportOptions { chord_tol: 0.003, ..Default::default() },
    )
    .expect("import");
    (brep::mesh_volume(&meshes), meshes, rep)
}

/// Centre-line length of a U-turn polyline with two legs of `leg` and a step of
/// `step`, both corners rounded with `BEND`.
fn centre_line(leg: f64, step: f64) -> f64 {
    2.0 * (leg - BEND) + (step - 2.0 * BEND) + 2.0 * std::f64::consts::FRAC_PI_2 * BEND
}

fn degenerate_share(meshes: &[brep::FaceMesh]) -> f64 {
    let (mut all, mut bad) = (0usize, 0usize);
    for m in meshes {
        for t in m.indices.chunks_exact(3) {
            let p = |i: u32| {
                let k = i as usize * 3;
                [m.positions[k] as f64, m.positions[k + 1] as f64, m.positions[k + 2] as f64]
            };
            let (a, b, c) = (p(t[0]), p(t[1]), p(t[2]));
            let u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
            let v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
            let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
            all += 1;
            if (n[0] * n[0] + n[1] * n[1] + n[2] * n[2]).sqrt() < 1e-9 {
                bad += 1;
            }
        }
    }
    bad as f64 / all.max(1) as f64
}

fn check(name: &str, points: Vec<[f64; 3]>, leg: f64, step: f64) {
    let (got, meshes, rep) = uturn(points);
    let want = std::f64::consts::PI * R * R * centre_line(leg, step);
    let err = (got - want).abs() / want;
    let deg = degenerate_share(&meshes);
    println!(
        "{name}: volume {got:.5} vs {want:.5} ({:+.2} %), faces {}/{}, open edges {}, degenerate {:.1} %",
        (got - want) / want * 100.0,
        rep.faces_meshed,
        rep.faces_total,
        rep.open_edges,
        deg * 100.0
    );
    assert_eq!(rep.faces_failed, 0, "{name}: faces refused: {:?}", rep.failures);
    assert_eq!(rep.open_edges, 0, "{name}: mesh is not closed");
    assert!(err < 0.01, "{name}: volume {got:.5} vs {want:.5} ({:.2} %)", err * 100.0);
    assert!(deg < 0.05, "{name}: {:.1} % of the triangles have no area", deg * 100.0);
}

#[test]
fn tight_uturn_turning_left_keeps_its_tube() {
    // In along -x, round the corner to +y, back out along +x.
    check(
        "left",
        vec![[5.0, 0.0, 0.0], [R, 0.0, 0.0], [R, 0.92, 0.0], [5.0, 0.92, 0.0]],
        5.0 - R,
        0.92,
    );
}

#[test]
fn tight_uturn_turning_right_keeps_its_tube() {
    // Out along +x, round the corner to +y, back along -x.
    check(
        "right",
        vec![[0.0, 0.0, 0.0], [5.0 - R, 0.0, 0.0], [5.0 - R, 0.92, 0.0], [0.0, 0.92, 0.0]],
        5.0 - R,
        0.92,
    );
}
