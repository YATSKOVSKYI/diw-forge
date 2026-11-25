//! Print legs and elbows of one filament as the native fuse sees them.
//! BENCH_PARAMS=<json> cargo run --release -p brep --example dump_legs -- [filament]
use brep::{extract_toolpaths, BrepParams};
use scaffold_gen::params::PShapeScaffoldParams;
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

fn main() {
    let fi: usize = std::env::args().nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    let path = std::env::var("BENCH_PARAMS").expect("BENCH_PARAMS");
    let sp: PShapeScaffoldParams = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    let parse = generate_p_shape_scaffold(&sp).expect("gen");
    let bp = BrepParams {
        radius: sp.filament_diameter as f64 / 2.0,
        line_path_radius: sp.line_path_radius as f64,
        structure_length: sp.structure_length as f64,
        structure_width: sp.structure_width as f64,
        fuse_layers: true,
        layer_spacing: sp.layer_spacing as f64,
        ..BrepParams::default()
    };
    let tps = extract_toolpaths(&parse.segments, 0, 100_000, bp.simplify_eps, bp.max_segments, None);
    let lat = brep::scaffold_lattice(&tps, &bp).expect("lattice");
    let f = &lat.filaments[fi];
    for (k, leg) in f.legs.iter().enumerate() {
        let o = leg.surf.frame.origin;
        let a = leg.surf.frame.z.as_vec();
        let e = o + a * leg.length;
        println!("leg {k:2}: ({:7.3},{:7.3}) -> ({:7.3},{:7.3})  len {:7.3}  dir {:7.2} deg  ax=({:+.3e},{:+.3e}) x0={:.9}", o.x, o.y, e.x, e.y, leg.length, a.y.atan2(a.x).to_degrees(), a.x, a.y, o.x);
        if let Some(el) = f.elbows.get(k) {
            println!("   elbow R {:.3}  sweep {:7.2} deg  centre ({:7.3},{:7.3})", el.surf.major_radius, (el.theta_hi - el.theta_lo).to_degrees(), el.surf.frame.origin.x, el.surf.frame.origin.y);
        }
    }
}
