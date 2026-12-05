//! Scaling of the fuse–trim export with lattice size: the same `write_brep_step` call the Export tab
//! makes (all filaments fused, terminals trimmed at d/2), timed over a grid of plan sizes and layer counts.
//!
//! cargo run --release -p brep --example bench_scaling -- <out.csv> <ortho.json> <diamond.json> <honey.json> [repeats]
//!
//! Each JSON holds a structure's own parameters (as in a .scaffoldproj); L = W and the layer count are
//! overridden. Series A: L = W = 10, 15, 20, 25, 30 mm at 12 layers. Series B: 15 mm at 6, 12, 18, 24 layers.

use std::io::Write;
use std::sync::atomic::AtomicUsize;
use std::time::Instant;

use brep::{extract_toolpaths, write_brep_step, BrepParams};
use scaffold_gen::params::PShapeScaffoldParams;
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let out = &a[0];
    let files = [("orthogonal", &a[1]), ("diamond", &a[2]), ("honeycomb", &a[3])];
    let repeats: usize = a.get(4).and_then(|s| s.parse().ok()).unwrap_or(3);
    let mut f = std::fs::File::create(out).unwrap();
    writeln!(f, "pattern,series,L_mm,layers,segments,legs,solids,manifold_violations,cyl_faces,tor_faces,step_bytes,t_mean_s,t_min_s,t_max_s").unwrap();
    let mut grid: Vec<(&str, f32, u32)> = Vec::new();
    for l in [10.0, 15.0, 20.0, 25.0, 30.0] {
        grid.push(("A", l, 12));
    }
    for n in [6, 18, 24] {
        grid.push(("B", 15.0, n));
    }
    for (name, path) in files {
        let base: PShapeScaffoldParams = serde_json::from_str(&std::fs::read_to_string(path).expect("params")).expect("json");
        for &(series, l, n) in &grid {
            let mut sp = base.clone();
            sp.structure_length = l;
            sp.structure_width = l;
            sp.layer_count = n;
            let parse = match generate_p_shape_scaffold(&sp) {
                Ok(p) => p,
                Err(e) => {
                    eprintln!("{name} L={l} n={n}: generator failed: {e:?}");
                    continue;
                }
            };
            let bp = BrepParams {
                radius: sp.filament_diameter as f64 / 2.0,
                simplify_eps: 0.005,
                fuzzy_tolerance: 0.002,
                line_path_radius: sp.line_path_radius as f64,
                structure_length: sp.structure_length as f64,
                structure_width: sp.structure_width as f64,
                trim_enabled: true,
                cut_after_fuse: true,
                trim_offset: sp.trim_offset as f64,
                trim_side: Some("both".into()),
                fuse_layers: true,
                layer_spacing: sp.layer_spacing as f64,
                ..BrepParams::default()
            };
            let mut ts = Vec::new();
            let mut last = None;
            for _ in 0..repeats {
                let t = Instant::now();
                let tps = extract_toolpaths(&parse.segments, 0, 100_000, bp.simplify_eps, bp.max_segments, None);
                let mut buf: Vec<u8> = Vec::new();
                let progress = AtomicUsize::new(0);
                let st = write_brep_step(&mut buf, &tps, &bp, &progress).expect("write step");
                ts.push(t.elapsed().as_secs_f64());
                last = Some((st, buf.len(), tps.len()));
            }
            let (st, bytes, legs) = last.unwrap();
            let mean = ts.iter().sum::<f64>() / ts.len() as f64;
            let mn = ts.iter().cloned().fold(f64::INFINITY, f64::min);
            let mx = ts.iter().cloned().fold(0.0, f64::max);
            let (cyl, tor) = st.step.as_ref().map(|s| (s.cylindrical_faces, s.toroidal_faces)).unwrap_or((0, 0));
            writeln!(f, "{name},{series},{l},{n},{},{legs},{},{},{cyl},{tor},{bytes},{mean:.3},{mn:.3},{mx:.3}",
                     parse.segments.len(), st.solids, st.manifold_violations).unwrap();
            f.flush().unwrap();
            println!("{name} {series} L={l} n={n}: {mean:.2} s, solids={} viol={} faces={}", st.solids, st.manifold_violations, cyl + tor);
        }
    }
}
