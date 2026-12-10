//! Network estimate of σ_eff/σ_s for structures stored as DIW Forge parameter files
//! (the `scaffold` object of a `.scaffoldproj`), current along x, normalised by the
//! centre-line span as in Eq. (1) of the paper.
//!
//! ```text
//! cargo run --release -p brep --example estimate_params -- a.json b.json ...
//! ```

use scaffold_gen::conduction::{analyze, lattice_from_params, AnalysisOptions, CurrentAxis};
use scaffold_gen::PShapeScaffoldParams;

fn main() {
    println!("file\tsigma_ratio\tvolume_fraction\tms");
    for path in std::env::args().skip(1) {
        let p: PShapeScaffoldParams =
            serde_json::from_str(&std::fs::read_to_string(&path).expect("read")).expect("params json");
        let opts = AnalysisOptions { axis: CurrentAxis::X, max_nodes: 2_000_000, ..Default::default() };
        let r = analyze(&lattice_from_params(&p), &opts);
        println!("{path}\t{:.4}\t{:.4}\t{:.0}", r.factors.sigma_ratio, r.factors.density, r.status.elapsed_ms);
    }
}
