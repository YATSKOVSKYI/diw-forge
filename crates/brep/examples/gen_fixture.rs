//! Write the small round-trip fixtures to disk so they can be inspected.
use cadcore::ops::{sweep_circle_along_polyline, SweepOptions};
use cadcore::step::brep_to_step;
use cadcore::{topo::BRep, Point3};

fn main() {
    let dir = std::env::args().nth(1).expect("out dir");
    let mut b = BRep::new();
    sweep_circle_along_polyline(
        &mut b,
        &[Point3::new(0.0, 0.0, 0.0), Point3::new(4.0, 0.0, 0.0)],
        0.275,
        &SweepOptions::default(),
    )
    .unwrap();
    std::fs::write(format!("{dir}/fix_cyl.step"), brep_to_step(&b).unwrap()).unwrap();
    println!("faces {} solids {}", b.faces.len(), b.solids.len());
}
