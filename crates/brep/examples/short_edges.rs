//! Fuse a lattice with the kernel and list near-zero-length edges of the result.
//! BENCH_PARAMS=<json> cargo run --release -p brep --example short_edges -- [layers] [tol_mm]
use brep::{extract_toolpaths, BrepParams};
use scaffold_gen::params::PShapeScaffoldParams;
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

fn main() {
    let layers: u32 = std::env::args().nth(1).and_then(|s| s.parse().ok()).unwrap_or(2);
    let tol: f64 = std::env::args().nth(2).and_then(|s| s.parse().ok()).unwrap_or(1.0e-4);
    let path = std::env::var("BENCH_PARAMS").expect("BENCH_PARAMS");
    let mut sp: PShapeScaffoldParams = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    sp.layer_count = layers;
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
    let mut b = cadcore::topo::BRep::new();
    let (sh, rep) = cadcore::union::fuse_filaments_with(&mut b, &lat.filaments, &Default::default());
    eprintln!("aborted {} notes {:?}", rep.aborted, rep.notes.iter().take(4).collect::<Vec<_>>());
    let mut cfg = cadcore::union::UnionConfig::default();
    cfg.wires_strict = true;
    let mut diag = cadcore::union::Diagnostics::new();
    let r = cadcore::union::validate_shell(&b, sh, &cfg, &mut diag);
    println!("gate wire={} distance={} manifold={}", r.wire_violations.len(), r.distance_violations.len(), r.manifold_violations.len());
    let mut n = 0;
    for (id, e) in b.edges.iter() {
        let (p, q) = (b.vertices[e.v_start].point, b.vertices[e.v_end].point);
        let d = (q - p).length();
        if e.v_start != e.v_end && d < tol {
            n += 1;
            if n <= 40 {
                let g = format!("{:?}", e.geom);
                println!("{id:?} len {d:.3e} at ({:.6},{:.6},{:.6}) t=[{:.6},{:.6}] {}", p.x, p.y, p.z, e.t_start, e.t_end, &g[..g.len().min(60)]);
            }
        }
    }
    println!("{n} edges shorter than {tol:e} mm");
}
