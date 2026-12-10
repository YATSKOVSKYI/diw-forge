//! Diagnostic: one STEP per filament from polylines given as JSON
//! `{"r":0.275,"fillet":0.29,"paths":[[[x,y,z],...],...]}`.
//!
//! cargo run --release -p brep --example fil_from_json -- <in.json> <out_dir>
use cadcore::math::Point3;
use cadcore::union::{fuse_and_trim, Filament, FuseOptions};

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let j: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&a[0]).unwrap()).unwrap();
    let r = j["r"].as_f64().unwrap();
    let fillet = j["fillet"].as_f64().unwrap();
    std::fs::create_dir_all(&a[1]).unwrap();
    for (k, p) in j["paths"].as_array().unwrap().iter().enumerate() {
        let pts: Vec<Point3> = p.as_array().unwrap().iter().map(|q| Point3::new(q[0].as_f64().unwrap(), q[1].as_f64().unwrap(), q[2].as_f64().unwrap())).collect();
        let f = Filament::serpentine(&pts, r, fillet);
        let one = fuse_and_trim(std::slice::from_ref(&f), &FuseOptions::default(), &[], 1.0e-6);
        std::fs::write(format!("{}/fil{k:03}.step", a[1]), cadcore::brep_to_step(&one.brep).unwrap()).unwrap();
    }
}
