//! Fuse a lattice, then cut it with each trim plane at every robust shift and report the open edges.
//! BENCH_PARAMS=<json> cargo run --release -p brep --example cut_debug -- [layers]
use brep::{extract_toolpaths, BrepParams};
use scaffold_gen::params::PShapeScaffoldParams;
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

fn main() {
    let layers: u32 = std::env::args().nth(1).and_then(|s| s.parse().ok()).unwrap_or(2);
    let only: Option<usize> = std::env::args().nth(2).and_then(|s| s.parse().ok());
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
        cut_after_fuse: true,
        trim_enabled: true,
        trim_offset: sp.filament_diameter as f64 / 2.0,
        trim_side: Some("both_x".into()),
        layer_spacing: sp.layer_spacing as f64,
        ..BrepParams::default()
    };
    let tps = extract_toolpaths(&parse.segments, 0, 100_000, bp.simplify_eps, bp.max_segments, None);
    let lat = brep::scaffold_lattice(&tps, &bp).expect("lattice");
    let mut b = cadcore::topo::BRep::new();
    let (sh, _) = cadcore::union::fuse_filaments_with(&mut b, &lat.filaments, &Default::default());
    let kinds = |b: &cadcore::topo::BRep, tag: &str| {
        let (mut l, mut c, mut e, mut p, mut pv) = (0, 0, 0, 0, 0usize);
        for (_, ed) in b.edges.iter() {
            match &ed.geom {
                cadcore::topo::EdgeGeom::Line(_) => l += 1,
                cadcore::topo::EdgeGeom::Circle(_) => c += 1,
                cadcore::topo::EdgeGeom::Ellipse(_) => e += 1,
                cadcore::topo::EdgeGeom::Polyline(v) => { p += 1; pv += v.len(); }
            }
        }
        println!("{tag}: edges line {l} circle {c} ellipse {e} polyline {p} (pts {pv})  faces {}", b.faces.len());
    };
    kinds(&b, "fused");
    let near = |b: &cadcore::topo::BRep, tag: &str| {
        let Some(q) = std::env::var("NEAR").ok().map(|v| v.split(',').map(|t| t.parse::<f64>().unwrap()).collect::<Vec<_>>()) else { return };
        let c = cadcore::math::Point3::new(q[0], q[1], q[2]);
        println!("{tag}: edges near ({},{},{}) r={}", q[0], q[1], q[2], q[3]);
        for (id, ed) in b.edges.iter() {
            let (p0, p1) = (b.vertices[ed.v_start].point, b.vertices[ed.v_end].point);
            if (p0 - c).length() < q[3] || (p1 - c).length() < q[3] {
                let g = format!("{:?}", ed.geom);
                println!("   {id:?} ({:.6},{:.6},{:.6}) -> ({:.6},{:.6},{:.6}) len {:.3e} {}", p0.x, p0.y, p0.z, p1.x, p1.y, p1.z, (p1 - p0).length(), &g[..g.len().min(8)]);
            }
        }
    };
    near(&b, "fused");
    let (b, sh) = if std::env::var("SEQ").is_ok() {
        // the pipeline's order: plane 0 first, then plane 1 on its result
        let faces: Vec<_> = b.shells[sh].faces.clone();
        let r = cadcore::union::half_space_cut_robust(&b, &faces, &lat.keep[0], 1.0e-6).expect("cut 0");
        println!("plane 0 applied first: shift {:+.3} violations {} caps {}", r.shift, r.violations, r.outcome.caps);
        kinds(&r.outcome.brep, "after cut 0");
        near(&r.outcome.brep, "after cut 0");
        (r.outcome.brep, r.outcome.shell)
    } else {
        (b, sh)
    };
    let faces: Vec<_> = b.shells[sh].faces.clone();
    for (pi, plane) in lat.keep.iter().enumerate() {
        if only.map_or(false, |o| o != pi) {
            continue;
        }
        let n = plane.normal();
        println!("plane {pi}: o=({:.4},{:.4}) n=({:.0},{:.0})", plane.frame.origin.x, plane.frame.origin.y, n.as_vec().x, n.as_vec().y);
        for shift in cadcore::union::ROBUST_CUT_SHIFTS {
            let p = cadcore::geom::Plane3::from_origin_normal(plane.frame.origin + n.as_vec() * shift, n);
            let t = std::time::Instant::now();
            let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| cadcore::union::half_space_cut(&b, &faces, &p, 1.0e-6)));
            match r {
                Ok(Some(out)) => {
                    let mut cfg = cadcore::union::UnionConfig::default();
                    cfg.wires_strict = true;
                    let mut diag = cadcore::union::Diagnostics::new();
                    let v = cadcore::union::validate_shell(&out.brep, out.shell, &cfg, &mut diag);
                    println!("  shift {:+.3}: manifold {} wire {} dist {}  caps {}  {} ms", shift, v.manifold_violations.len(), v.wire_violations.len(), v.distance_violations.len(), out.caps, t.elapsed().as_millis());
                    if std::env::var("VERBOSE").is_ok() && shift == 0.0 {
                        // edges used once: where, and on what kind of face
                        let ob = &out.brep;
                        let mut uses: std::collections::HashMap<cadcore::topo::EdgeId, Vec<cadcore::topo::FaceId>> = Default::default();
                        for &fid in &ob.shells[out.shell].faces {
                            let f = &ob.faces[fid];
                            let mut ls = vec![f.outer_loop];
                            ls.extend(f.inner_loops.iter().copied());
                            for lid in ls {
                                let st = ob.loops[lid].start;
                                let mut c = st;
                                loop {
                                    uses.entry(ob.coedges[c].edge).or_default().push(fid);
                                    c = ob.coedges[c].next;
                                    if c == st { break; }
                                }
                            }
                        }
                        let mut open: Vec<_> = uses.iter().filter(|(_, v)| v.len() != 2).collect();
                        open.sort_by(|a, b| {
                            let (pa, pb) = (ob.vertices[ob.edges[*a.0].v_start].point, ob.vertices[ob.edges[*b.0].v_start].point);
                            (pa.z, pa.y).partial_cmp(&(pb.z, pb.y)).unwrap()
                        });
                        for (eid, fs) in open.iter().take(18) {
                            let e = &ob.edges[**eid];
                            let (p, q) = (ob.vertices[e.v_start].point, ob.vertices[e.v_end].point);
                            let kind = |f: cadcore::topo::FaceId| match &ob.faces[f].geom {
                                cadcore::topo::FaceGeom::Plane(_) => "plane",
                                cadcore::topo::FaceGeom::Cylinder(_) => "cyl",
                                cadcore::topo::FaceGeom::Torus(_) => "torus",
                                cadcore::topo::FaceGeom::Sphere(_) => "sphere",
                            };
                            let g = format!("{:?}", e.geom);
                            println!("      ({:.5},{:.5},{:.5}) -> ({:.5},{:.5},{:.5}) len {:.2e} on {:?} {}", p.x, p.y, p.z, q.x, q.y, q.z, (q - p).length(),
                                fs.iter().map(|&f| kind(f)).collect::<Vec<_>>(), &g[..g.len().min(12)]);
                        }
                    }
                }
                Ok(None) => println!("  shift {shift:+.3}: None"),
                Err(_) => println!("  shift {shift:+.3}: PANIC  {} ms", t.elapsed().as_millis()),
            }
        }
    }
}
