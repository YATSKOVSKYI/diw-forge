//! Network model vs voxel FEM over raster angle and hℓ — reads the table
//! `fem_angle_sweep` wrote and prints, per hℓ, σ/σs and the gain over 45° for
//! both, with the legacy model (neck seen as an equal-area circle) alongside.
//!
//! ```text
//! cargo run --release -p scaffold-gen --example conduction_angle_check -- sweep.tsv
//! ```

use scaffold_gen::conduction::{analyze, lattice_from_params, AnalysisOptions, CurrentAxis, ModelConstants};
use scaffold_gen::{EdgeFit, PShapeScaffoldParams, ScaffoldPattern};

fn net(p: &PShapeScaffoldParams, model: ModelConstants) -> f64 {
    let o = AnalysisOptions { axis: CurrentAxis::X, max_nodes: 2_000_000, model, ..Default::default() };
    let r = analyze(&lattice_from_params(p), &o);
    if std::env::var("FACTORS").is_ok() {
        let f = r.factors;
        eprintln!("F	{}	{}	{:.5}	{:.5}	{:.5}	{:.5}	{:.5}	{:.5}	{:.4}", p.layer_spacing, p.diamond_angle_1, f.sigma_ratio, f.density, f.utilization, f.tortuosity, f.fusion, f.junction, r.junctions.hops);
    }
    r.factors.sigma_ratio
}

fn main() {
    let path = std::env::args().nth(1).expect("sweep.tsv");
    let text = std::fs::read_to_string(path).expect("read sweep");
    let base = PShapeScaffoldParams {
        pattern: ScaffoldPattern::Diamond,
        structure_length: 14.06,
        structure_width: 13.94,
        filament_diameter: 0.55,
        layer_spacing: 0.37,
        layer_count: 12,
        filament_spacing: 1.4383838,
        u_shape_width: 1.4383838,
        diamond_angle_1: 45.0,
        diamond_angle_2: 135.0,
        edge_fit: EdgeFit::Flush,
        line_path_radius: 0.29,
        alternate_layer_rotation: true,
        clean_layer_start: true,
        ..PShapeScaffoldParams::default()
    };
    let legacy = ModelConstants { neck_width: false, fusion_angle: false, ..Default::default() };
    let current = ModelConstants::default();
    let mut rows: Vec<(f32, f32, f64)> = text
        .lines()
        .skip(1)
        .filter_map(|l| {
            let f: Vec<&str> = l.split('\t').collect();
            Some((f.first()?.parse().ok()?, f.get(1)?.parse().ok()?, f.get(2)?.parse().ok()?))
        })
        .collect();
    rows.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap().then(b.1.partial_cmp(&a.1).unwrap()));
    println!("{:>5} {:>5} │ {:>7} {:>7} {:>7} │ {:>8} {:>8} {:>8}", "hℓ", "α", "FEM", "legacy", "model", "FEM g", "legacy g", "model g");
    let mut ref45: Option<(f32, f64, f64, f64)> = None;
    for (hl, a, fem) in rows {
        let p = PShapeScaffoldParams { layer_spacing: hl, diamond_angle_1: a, diamond_angle_2: 180.0 - a, ..base };
        let (l, m) = (net(&p, legacy), net(&p, current));
        if a == 45.0 {
            ref45 = Some((hl, fem, l, m));
        }
        let g = |x: f64, x0: f64| format!("{:+.1}%", 100.0 * (x / x0 - 1.0));
        match ref45 {
            Some((h0, f0, l0, m0)) if h0 == hl => println!(
                "{hl:>5} {a:>5} │ {fem:>7.4} {l:>7.4} {m:>7.4} │ {:>8} {:>8} {:>8}",
                g(fem, f0),
                g(l, l0),
                g(m, m0)
            ),
            _ => println!("{hl:>5} {a:>5} │ {fem:>7.4} {l:>7.4} {m:>7.4} │"),
        }
    }
}
