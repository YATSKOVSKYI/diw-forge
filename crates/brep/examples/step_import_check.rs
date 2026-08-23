//! Import a STEP file and report what actually came out.
//!
//! Run with `cargo run --release -p brep --example step_import_check -- <file>`.
//! The volume and open-edge count are the two numbers that catch a bad import:
//! a stray full torus or a phantom tube moves the volume immediately, and a
//! mis-sampled shared edge shows up as open edges.

fn main() {
    let path = match std::env::args().nth(1) {
        Some(p) => p,
        None => {
            eprintln!("usage: step_import_check <file.step> [chord_tol_mm]");
            std::process::exit(2);
        }
    };
    let tol: f64 = std::env::args()
        .nth(2)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0.02);

    let t0 = std::time::Instant::now();
    let text = std::fs::read_to_string(&path).expect("read");
    let read_ms = t0.elapsed().as_millis();

    let t1 = std::time::Instant::now();
    let opts = brep::ImportOptions {
        chord_tol: tol,
        ..Default::default()
    };
    // The old path is kept reachable so the two can be rendered side by side.
    let (meshes, rep) = if std::env::var("STEP_IMPORT_OLD").is_ok() {
        let b = brep::read_step_to_brep(&text).expect("old reader");
        let m = brep::tessellate_brep(&b);
        let mut r = brep::ImportReport {
            length_scale_mm: 1.0,
            ..Default::default()
        };
        r.faces_total = m.len();
        r.faces_meshed = m.len();
        r.triangles = m.iter().map(|f| f.indices.len() / 3).sum();
        r.vertices = m.iter().map(|f| f.positions.len() / 3).sum();
        let mut lo = [f64::INFINITY; 3];
        let mut hi = [f64::NEG_INFINITY; 3];
        for f in &m {
            for p in f.positions.chunks_exact(3) {
                for a in 0..3 {
                    lo[a] = lo[a].min(p[a] as f64);
                    hi[a] = hi[a].max(p[a] as f64);
                }
            }
        }
        r.bbox_min = lo;
        r.bbox_max = hi;
        (m, r)
    } else {
        brep::import_step(&text, &opts).expect("import")
    };
    let ms = t1.elapsed().as_millis();

    println!("file            {path}");
    println!("read            {read_ms} ms, {:.1} MB", text.len() as f64 / 1e6);
    println!("import          {ms} ms");
    println!("unit            {} mm per file unit", rep.length_scale_mm);
    println!("solids          {}", rep.solids);
    println!(
        "faces           {} total, {} meshed, {} failed",
        rep.faces_total, rep.faces_meshed, rep.faces_failed
    );
    println!("triangles       {}", rep.triangles);
    println!("vertices        {}", rep.vertices);
    println!("open edges      {}", rep.open_edges);
    println!("inconsistent    {} edges", rep.inconsistent_edges);
    println!(
        "bbox            [{:.3} {:.3} {:.3}] .. [{:.3} {:.3} {:.3}]",
        rep.bbox_min[0], rep.bbox_min[1], rep.bbox_min[2], rep.bbox_max[0], rep.bbox_max[1], rep.bbox_max[2]
    );
    let vol = brep::mesh_volume(&meshes);
    let bb = (rep.bbox_max[0] - rep.bbox_min[0])
        * (rep.bbox_max[1] - rep.bbox_min[1])
        * (rep.bbox_max[2] - rep.bbox_min[2]);
    println!(
        "volume          {vol:.4} mm3  ({:.2} % of the bounding box)",
        if bb > 0.0 { vol / bb * 100.0 } else { 0.0 }
    );
    // Independent volume: shoot rays up the z axis and add up the lengths that
    // land inside. It uses only the triangle positions, so it agrees with the
    // divergence-theorem number above only if the faces are wound consistently
    // — which makes the pair of them a check on the import, not just a report.
    println!("ray volume      {:.4} mm3", ray_volume(&meshes, &rep, std::env::var("RAYN").ok().and_then(|v| v.parse().ok()).unwrap_or(400)));
    let (vfix, aflip, atot) = oriented_volume(&meshes);
    println!(
        "volume (fixed)  {vfix:.4} mm3   flipped area {:.4} of {:.4} mm2 ({:.2} %)",
        aflip,
        atot,
        if atot > 0.0 { aflip / atot * 100.0 } else { 0.0 }
    );

    if let Ok(out) = std::env::var("STEP_IMPORT_OBJ") {
        let mut o = String::new();
        let mut base = 1usize;
        for m in &meshes {
            for p in m.positions.chunks_exact(3) {
                o.push_str(&format!("v {} {} {}
", p[0], p[1], p[2]));
            }
            for n in m.normals.chunks_exact(3) {
                o.push_str(&format!("vn {} {} {}
", n[0], n[1], n[2]));
            }
            for t in m.indices.chunks_exact(3) {
                let (a, b, c) = (
                    base + t[0] as usize,
                    base + t[1] as usize,
                    base + t[2] as usize,
                );
                o.push_str(&format!("f {a}//{a} {b}//{b} {c}//{c}
"));
            }
            base += m.positions.len() / 3;
        }
        std::fs::write(&out, o).expect("write obj");
        println!("wrote           {out}");
    }

    if !rep.failures.is_empty() {
        println!("failures:");
        for f in &rep.failures {
            println!("  - {f}");
        }
    }
    if !rep.warnings.is_empty() {
        println!("warnings:");
        for w in &rep.warnings {
            println!("  - {w}");
        }
    }
}

fn ray_volume(meshes: &[brep::FaceMesh], rep: &brep::ImportReport, n: usize) -> f64 {
    let (lo, hi) = (rep.bbox_min, rep.bbox_max);
    let (dx, dy) = ((hi[0] - lo[0]) / n as f64, (hi[1] - lo[1]) / n as f64);
    if dx <= 0.0 || dy <= 0.0 {
        return 0.0;
    }
    let mut cells: Vec<Vec<(usize, usize)>> = vec![Vec::new(); n * n];
    for (mi, m) in meshes.iter().enumerate() {
        for (ti, t) in m.indices.chunks_exact(3).enumerate() {
            let p: Vec<[f64; 3]> = t
                .iter()
                .map(|&i| {
                    let o = i as usize * 3;
                    [m.positions[o] as f64, m.positions[o + 1] as f64, m.positions[o + 2] as f64]
                })
                .collect();
            let x0 = p.iter().map(|q| q[0]).fold(f64::INFINITY, f64::min);
            let x1 = p.iter().map(|q| q[0]).fold(f64::NEG_INFINITY, f64::max);
            let y0 = p.iter().map(|q| q[1]).fold(f64::INFINITY, f64::min);
            let y1 = p.iter().map(|q| q[1]).fold(f64::NEG_INFINITY, f64::max);
            let i0 = (((x0 - lo[0]) / dx).floor().max(0.0) as usize).min(n - 1);
            let i1 = (((x1 - lo[0]) / dx).ceil().max(0.0) as usize).min(n - 1);
            let j0 = (((y0 - lo[1]) / dy).floor().max(0.0) as usize).min(n - 1);
            let j1 = (((y1 - lo[1]) / dy).ceil().max(0.0) as usize).min(n - 1);
            for i in i0..=i1 {
                for j in j0..=j1 {
                    cells[j * n + i].push((mi, ti));
                }
            }
        }
    }
    let mut total = 0.0;
    let mut hits: Vec<f64> = Vec::new();
    for j in 0..n {
        for i in 0..n {
            let rx = lo[0] + (i as f64 + 0.5) * dx;
            let ry = lo[1] + (j as f64 + 0.5) * dy;
            hits.clear();
            for &(mi, ti) in &cells[j * n + i] {
                let m = &meshes[mi];
                let t = &m.indices[ti * 3..ti * 3 + 3];
                let p: Vec<[f64; 3]> = t
                    .iter()
                    .map(|&k| {
                        let o = k as usize * 3;
                        [m.positions[o] as f64, m.positions[o + 1] as f64, m.positions[o + 2] as f64]
                    })
                    .collect();
                let d = (p[1][1] - p[2][1]) * (p[0][0] - p[2][0]) + (p[2][0] - p[1][0]) * (p[0][1] - p[2][1]);
                if d.abs() < 1e-18 {
                    continue;
                }
                let a = ((p[1][1] - p[2][1]) * (rx - p[2][0]) + (p[2][0] - p[1][0]) * (ry - p[2][1])) / d;
                let b = ((p[2][1] - p[0][1]) * (rx - p[2][0]) + (p[0][0] - p[2][0]) * (ry - p[2][1])) / d;
                let c = 1.0 - a - b;
                if a < 0.0 || b < 0.0 || c < 0.0 {
                    continue;
                }
                hits.push(a * p[0][2] + b * p[1][2] + c * p[2][2]);
            }
            hits.sort_by(|x, y| x.partial_cmp(y).unwrap_or(std::cmp::Ordering::Equal));
            let mut k = 0;
            while k + 1 < hits.len() {
                total += (hits[k + 1] - hits[k]) * dx * dy;
                k += 2;
            }
        }
    }
    total
}

/// Volume with every triangle turned to agree with the normal it carries, plus
/// how much surface area had to be turned. If this matches the ray volume the
/// geometry is right and only the winding was wrong.
fn oriented_volume(meshes: &[brep::FaceMesh]) -> (f64, f64, f64) {
    let mut v = 0.0;
    let mut a_flip = 0.0;
    let mut a_tot = 0.0;
    for m in meshes {
        for t in m.indices.chunks_exact(3) {
            let p: Vec<[f64; 3]> = t
                .iter()
                .map(|&i| {
                    let o = i as usize * 3;
                    [m.positions[o] as f64, m.positions[o + 1] as f64, m.positions[o + 2] as f64]
                })
                .collect();
            let n: Vec<[f64; 3]> = t
                .iter()
                .map(|&i| {
                    let o = i as usize * 3;
                    [m.normals[o] as f64, m.normals[o + 1] as f64, m.normals[o + 2] as f64]
                })
                .collect();
            let e1 = [p[1][0] - p[0][0], p[1][1] - p[0][1], p[1][2] - p[0][2]];
            let e2 = [p[2][0] - p[0][0], p[2][1] - p[0][1], p[2][2] - p[0][2]];
            let cr = [
                e1[1] * e2[2] - e1[2] * e2[1],
                e1[2] * e2[0] - e1[0] * e2[2],
                e1[0] * e2[1] - e1[1] * e2[0],
            ];
            let area = 0.5 * (cr[0] * cr[0] + cr[1] * cr[1] + cr[2] * cr[2]).sqrt();
            let ns = [
                n[0][0] + n[1][0] + n[2][0],
                n[0][1] + n[1][1] + n[2][1],
                n[0][2] + n[1][2] + n[2][2],
            ];
            let agree = cr[0] * ns[0] + cr[1] * ns[1] + cr[2] * ns[2] >= 0.0;
            a_tot += area;
            if !agree {
                a_flip += area;
            }
            let q = if agree { [p[0], p[1], p[2]] } else { [p[0], p[2], p[1]] };
            v += q[0][0] * (q[1][1] * q[2][2] - q[2][1] * q[1][2])
                - q[1][0] * (q[0][1] * q[2][2] - q[2][1] * q[0][2])
                + q[2][0] * (q[0][1] * q[1][2] - q[1][1] * q[0][2]);
        }
    }
    (v / 6.0, a_flip, a_tot)
}
