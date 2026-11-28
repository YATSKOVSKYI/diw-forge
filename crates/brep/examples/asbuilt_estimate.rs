//! Conductivity estimate of the as-built lattices of a project file, current along x,
//! terminals trimmed at d/2 as in the exported FEM models.
//!
//! ```text
//! cargo run --release -p brep --example asbuilt_estimate -- docs/scripts/projects/as-printed.json 64.1
//! ```

use scaffold_gen::conduction::{analyze, lattice_from_params, AnalysisOptions, CurrentAxis};
use scaffold_gen::params::TrimSide;
use scaffold_gen::PShapeScaffoldParams;

fn main() {
    let path = std::env::args().nth(1).expect("project.json");
    let sigma_s: f64 = std::env::args().nth(2).and_then(|v| v.parse().ok()).unwrap_or(64.1);
    let proj: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&path).expect("read")).expect("json");
    for s in proj["structures"].as_array().expect("structures") {
        let mut p: PShapeScaffoldParams = serde_json::from_value(s["scaffold"].clone()).expect("scaffold");
        p.trim_enabled = true;
        p.trim_applied = true;
        p.trim_side = TrimSide::BothX;
        let r = analyze(&lattice_from_params(&p), &AnalysisOptions { axis: CurrentAxis::X, ..Default::default() });
        let f = &r.factors;
        println!(
            "{:<24} σ/σs {:.4}  σ {:.2} S/m  φ {:.4}  │ {:.0} ms",
            s["name"].as_str().unwrap_or("?"), f.sigma_ratio, f.sigma_ratio * sigma_s, f.density, r.status.elapsed_ms
        );
    }
}
