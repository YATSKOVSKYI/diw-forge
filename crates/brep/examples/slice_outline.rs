//! Cut an imported STEP with an axis-aligned plane and write the section
//! outline the figure would draw.
//!
//! Two pictures come out: the raw chained cut, which is what the figure used to
//! show, and the union, which is what it shows now. Side by side they are the
//! whole of the crossing bug — the raw one draws every filament's own rectangle
//! straight through its neighbour's.
//!
//! cargo run --release -p brep --example slice_outline -- <file.step> [axis] [posfrac] [tol]

fn main() {
    let mut args = std::env::args().skip(1);
    let path = args
        .next()
        .expect("usage: slice_outline <file.step> [axis] [posfrac] [tol]");
    let axis: usize = args.next().and_then(|s| s.parse().ok()).unwrap_or(2);
    let frac: f64 = args.next().and_then(|s| s.parse().ok()).unwrap_or(0.5);
    let tol: f64 = args.next().and_then(|s| s.parse().ok()).unwrap_or(0.0125);

    let text = std::fs::read_to_string(&path).expect("read step");
    let opts = brep::ImportOptions {
        chord_tol: tol,
        ..Default::default()
    };
    let t0 = std::time::Instant::now();
    let (faces, rep) = brep::import_step(&text, &opts).expect("import");
    println!("import: {} ms", t0.elapsed().as_millis());
    println!(
        "faces {}/{} failed {} tris {} verts {} open_edges {} inconsistent {} stray_loops {}",
        rep.faces_meshed,
        rep.faces_total,
        rep.faces_failed,
        rep.triangles,
        rep.vertices,
        rep.open_edges,
        rep.inconsistent_edges,
        rep.stray_loops
    );
    for f in &rep.failures {
        println!("  failure: {f}");
    }

    // Flatten exactly the way the app does: per-face buffers, no vertex merge.
    let mut pos: Vec<f32> = Vec::new();
    let mut idx: Vec<u32> = Vec::new();
    for f in &faces {
        let base = (pos.len() / 3) as u32;
        pos.extend(f.positions.iter().map(|v| *v as f32));
        idx.extend(f.indices.iter().map(|i| i + base));
    }

    // Edge-use histogram over welded positions: what shape is the mesh really?
    {
        use std::collections::HashMap;
        let mut vid: HashMap<(i64, i64, i64), u32> = HashMap::new();
        let mut w: Vec<u32> = Vec::with_capacity(idx.len());
        for &i in &idx {
            let a = i as usize * 3;
            let k = (
                (pos[a] as f64 * 1e6).round() as i64,
                (pos[a + 1] as f64 * 1e6).round() as i64,
                (pos[a + 2] as f64 * 1e6).round() as i64,
            );
            let n = vid.len() as u32;
            w.push(*vid.entry(k).or_insert(n));
        }
        let mut use_count: HashMap<(u32, u32), (u32, u32)> = HashMap::new();
        for t in w.chunks_exact(3) {
            for e in 0..3 {
                let (a, b) = (t[e], t[(e + 1) % 3]);
                if a == b {
                    continue;
                }
                let ent = use_count.entry((a.min(b), a.max(b))).or_insert((0, 0));
                if a < b {
                    ent.0 += 1;
                } else {
                    ent.1 += 1;
                }
            }
        }
        let mut hist: HashMap<(u32, u32), usize> = HashMap::new();
        for v in use_count.values() {
            *hist.entry(*v).or_insert(0) += 1;
        }
        let mut hv: Vec<_> = hist.into_iter().collect();
        hv.sort_by_key(|(_, n)| std::cmp::Reverse(*n));
        print!("edge uses (fwd,rev)xN:");
        for (k, n) in hv.iter().take(8) {
            print!("  ({},{})x{}", k.0, k.1, n);
        }
        println!();
    }

    let lo = rep.bbox_min[axis];
    let hi = rep.bbox_max[axis];
    let at = lo + (hi - lo) * frac;
    println!("slicing axis {axis} at {at:.4} (bounds {lo:.4}..{hi:.4})");

    for (label, union) in [("raw", false), ("union", true)] {
        let o = brep::SectionOptions {
            union,
            ..Default::default()
        };
        let t = std::time::Instant::now();
        let sec = brep::section_outline(&pos, &idx, axis, at, &o);
        println!(
            "{label:>5}: {} ms  segments {} loops {} open {} dropped {} points {}",
            t.elapsed().as_millis(),
            sec.segments,
            sec.loops.len(),
            sec.open_chains,
            sec.interior_dropped,
            sec.loops.iter().map(|l| l.len()).sum::<usize>()
        );
        let out = format!("{path}.{label}{axis}_{frac}.svg");
        std::fs::write(&out, svg(&sec.loops, &sec.closed)).unwrap();
        println!("       wrote {out}");
    }
}

fn svg(loops: &[Vec<[f64; 2]>], closed: &[bool]) -> String {
    let (mut x0, mut y0, mut x1, mut y1) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
    for l in loops {
        for p in l {
            x0 = x0.min(p[0]);
            y0 = y0.min(p[1]);
            x1 = x1.max(p[0]);
            y1 = y1.max(p[1]);
        }
    }
    let pad = 0.3;
    let mut s = format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"{:.3} {:.3} {:.3} {:.3}\" width=\"1600\">\
         <g fill=\"none\" stroke=\"#111\" stroke-width=\"0.02\">",
        x0 - pad,
        y0 - pad,
        x1 - x0 + 2.0 * pad,
        y1 - y0 + 2.0 * pad
    );
    for (k, l) in loops.iter().enumerate() {
        s.push_str("<path d=\"M");
        for (i, p) in l.iter().enumerate() {
            if i > 0 {
                s.push('L');
            }
            s.push_str(&format!("{:.5} {:.5}", p[0], p[1]));
        }
        s.push_str(if closed.get(k).copied().unwrap_or(true) { "Z\"/>" } else { "\"/>" });
    }
    s.push_str("</g></svg>");
    s
}
