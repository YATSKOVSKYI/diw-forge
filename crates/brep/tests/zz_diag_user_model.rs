//! DIAGNOSTIC (temporary): localize which layers of the user's continuous DIW
//! model break under the real app settings (radius 0.5 = ⌀1mm, imported + fuse).
//! Run with:  cargo test -p brep --test zz_diag_user_model -- --nocapture --ignored

use std::sync::atomic::AtomicUsize;

use brep::{extract_toolpaths, write_brep_step, BrepParams};

mod common;
use common::manifold_violations;

fn gcode_path() -> Option<String> {
    for p in [
        r"C:\Users\Dmytr\Desktop\0622zhixian_continuous_after17.gcode",
        concat!(env!("CARGO_MANIFEST_DIR"), "/../../../0622zhixian_continuous_after17.gcode"),
    ] {
        if std::fs::metadata(p).is_ok() {
            return Some(p.to_string());
        }
    }
    None
}

fn build(tps: &[brep::toolpath::Toolpath], fuse: bool) -> (usize, Result<String, String>) {
    let band = std::env::var("DIAG_BAND").ok().and_then(|s| s.parse().ok()).unwrap_or(0.0);
    let bp = BrepParams {
        radius: 0.5,
        imported_mode: true,
        imported_new_union: true,
        imported_fuse_band_mm: band,
        fuse_layers: fuse,
        ..BrepParams::default()
    };
    let mut buf: Vec<u8> = Vec::new();
    let progress = AtomicUsize::new(0);
    match write_brep_step(&mut buf, tps, &bp, &progress) {
        Ok(_) => {
            let step = String::from_utf8(buf).unwrap();
            // Linear manifold check (common::manifold_violations is O(n²) on the
            // whole string — hangs on a large model's STEP).
            (
                cadcore::union::validate::step_text::manifold_check(&step).len(),
                Ok(step),
            )
        }
        Err(e) => (usize::MAX, Err(e.to_string())),
    }
}

/// Recenter every toolpath so the assembly bbox-min sits at the origin.
/// Tests whether the union failure is a coordinate-magnitude conditioning bug.
fn recenter(tps: &mut [brep::toolpath::Toolpath]) {
    let mut lo = [f64::MAX; 3];
    for t in tps.iter() {
        for p in &t.points {
            for k in 0..3 {
                lo[k] = lo[k].min(p[k]);
            }
        }
    }
    for t in tps.iter_mut() {
        for p in t.points.iter_mut() {
            for k in 0..3 {
                p[k] -= lo[k];
            }
        }
    }
}

/// Convert a toolpath polyline into one or more `Filament`s for the NEW
/// cadcore-union engine: fillet EVERY interior corner (the engine's model
/// requires a torus elbow at each joint), clamping the bend radius per-corner
/// so both adjacent legs stay positive-length, and SPLITTING into a fresh
/// (capped) filament wherever even a minimal valid fillet cannot fit (sharp
/// hairpins).  Mirrors `Filament::serpentine` but robust to mixed imported
/// geometry.
fn to_filaments(
    pts: &[[f64; 3]],
    r: f64,
    fillet_pref: f64,
) -> Vec<cadcore::union::arrange::scaffold::Filament> {
    use cadcore::geom::{CylSurf, TorusSurf};
    use cadcore::math::{Point3, UnitVec3};
    use cadcore::union::arrange::filament::{ElbowSeg, LegSeg};
    use cadcore::union::arrange::scaffold::Filament;

    let p = |a: &[f64; 3]| Point3::new(a[0], a[1], a[2]);
    // Dedup near-coincident consecutive vertices.
    let mut raw: Vec<Point3> = Vec::new();
    for a in pts {
        let q = p(a);
        if raw.last().map_or(true, |l| (*l - q).length() > 1e-6) {
            raw.push(q);
        }
    }
    let dir = |a: Point3, b: Point3| UnitVec3::try_from_vec(b - a);
    // Collapse collinear midpoints (arc samples / redundant points) so a real
    // straight leg is ONE leg, not dozens of micro-legs (which would make every
    // sampled corner a false hairpin).
    let mut v: Vec<Point3> = Vec::new();
    for (i, &q) in raw.iter().enumerate() {
        if i == 0 || i + 1 == raw.len() {
            v.push(q);
            continue;
        }
        match (dir(raw[i - 1], q), dir(q, raw[i + 1])) {
            (Some(a), Some(b)) if a.dot_vec(b.as_vec()).clamp(-1.0, 1.0) > 0.9999 => continue,
            _ => v.push(q),
        }
    }
    if v.len() < 2 {
        return Vec::new();
    }
    let min_fillet = r * 1.05; // torus must be non-spindle (major > minor)

    let mut out: Vec<Filament> = Vec::new();
    let mut legs: Vec<LegSeg> = Vec::new();
    let mut elbows: Vec<ElbowSeg> = Vec::new();
    let mut cur_start = v[0];

    let n = v.len();
    for i in 1..n - 1 {
        let (Some(din), Some(dout)) = (dir(v[i - 1], v[i]), dir(v[i], v[i + 1])) else {
            continue;
        };
        let cos_t = din.dot_vec(dout.as_vec()).clamp(-1.0, 1.0);
        if cos_t > 0.999_999 {
            continue; // straight — drop redundant vertex
        }
        // Deviation angle θ; fillet tangent (trim) = ρ·tan(θ/2)  [CORRECT
        // geometry — NOT serpentine's ρ/tan which only agrees at 90°].
        let turn = cos_t.acos();
        let tan_half = (turn * 0.5).tan();
        // Reserve at most 0.45 of EACH adjacent full leg for this corner so the
        // neighbouring corner's fillet also fits (0.45+0.45 < 1).
        let l_in = (v[i] - v[i - 1]).length();
        let l_out = (v[i + 1] - v[i]).length();
        let max_trim = 0.45 * l_in.min(l_out);
        let fillet_max = if tan_half > 1e-9 { max_trim / tan_half } else { 0.0 };
        let axis = UnitVec3::try_from_vec(din.as_vec().cross(dout.as_vec()));

        if fillet_max < min_fillet || axis.is_none() {
            // Hairpin / degenerate: cannot fillet — split (cap current filament).
            if let Some(a) = dir(cur_start, v[i]) {
                legs.push(LegSeg {
                    surf: CylSurf::new(cur_start, a, r),
                    length: (v[i] - cur_start).length(),
                });
            }
            if legs.len() == elbows.len() + 1 && !legs.is_empty() {
                out.push(Filament {
                    legs: std::mem::take(&mut legs),
                    elbows: std::mem::take(&mut elbows),
                });
            } else {
                legs.clear();
                elbows.clear();
            }
            cur_start = v[i];
            continue;
        }
        let axis = axis.unwrap();

        let fillet = fillet_pref.clamp(min_fillet, fillet_max);
        let trim = fillet * tan_half;
        let pin = v[i] - din.as_vec() * trim;
        let pout = v[i] + dout.as_vec() * trim;
        let inward = UnitVec3::try_from_vec(axis.as_vec().cross(din.as_vec())).unwrap();
        let centre = pin + inward.as_vec() * fillet;
        let torus = TorusSurf::new(centre, axis, fillet, r);
        let theta = |q: Point3| {
            let w = q - torus.frame.origin;
            let rd = w - torus.frame.z.as_vec() * torus.frame.z.dot_vec(w);
            torus.frame.y.dot_vec(rd).atan2(torus.frame.x.dot_vec(rd))
        };
        let lo = theta(pin);
        let mut d = theta(pout) - lo;
        while d > std::f64::consts::PI {
            d -= std::f64::consts::TAU;
        }
        while d < -std::f64::consts::PI {
            d += std::f64::consts::TAU;
        }
        if let Some(a) = dir(cur_start, pin) {
            legs.push(LegSeg {
                surf: CylSurf::new(cur_start, a, r),
                length: (pin - cur_start).length(),
            });
        }
        elbows.push(ElbowSeg {
            surf: torus,
            theta_lo: lo,
            theta_hi: lo + d,
        });
        cur_start = pout;
    }
    if let Some(a) = dir(cur_start, v[n - 1]) {
        legs.push(LegSeg {
            surf: CylSurf::new(cur_start, a, r),
            length: (v[n - 1] - cur_start).length(),
        });
    }
    if legs.len() == elbows.len() + 1 && !legs.is_empty() {
        out.push(Filament { legs, elbows });
    }
    out
}

#[test]
#[ignore]
fn diag_validate_user_step() {
    let path = std::env::var("USER_STEP")
        .unwrap_or_else(|_| r"C:\Users\Dmytr\Desktop\Новая папка (2)\scaffold_brep.step".into());
    let text = std::fs::read_to_string(&path).expect("read step");
    let brep = brep::read_step_to_brep(&text).expect("parse step");
    eprintln!(
        "read: {} faces, {} shells, {} solids, {} edges",
        brep.faces.len(),
        brep.shells.len(),
        brep.solids.len(),
        brep.edges.len()
    );
    let mut cfg = cadcore::union::UnionConfig::default();
    cfg.wires_strict = true;
    let (mut w_int, mut w_wind, mut dist, mut man) = (0usize, 0usize, 0usize, 0usize);
    use std::collections::HashMap;
    let mut kinds: HashMap<String, usize> = HashMap::new();
    for (sid, _) in brep.shells.iter() {
        let mut d = cadcore::union::Diagnostics::new();
        let r = cadcore::union::validate_shell(&brep, sid, &cfg, &mut d);
        for v in &r.wire_violations {
            if v.contains("INTERSECT") {
                w_int += 1;
            } else {
                w_wind += 1;
            }
            // classify by face geom
            if let Some(idx) = v.find("FaceId(") {
                let num: usize = v[idx + 7..]
                    .chars()
                    .take_while(|c| c.is_ascii_digit())
                    .collect::<String>()
                    .parse()
                    .unwrap_or(0);
                let kind = brep
                    .faces
                    .iter()
                    .find(|(fid, _)| format!("{fid:?}").contains(&format!("({num}v")))
                    .map(|(_, f)| match &f.geom {
                        cadcore::topo::FaceGeom::Cylinder(_) => "cyl",
                        cadcore::topo::FaceGeom::Torus(_) => "tor",
                        cadcore::topo::FaceGeom::Plane(_) => "pln",
                        cadcore::topo::FaceGeom::Sphere(_) => "sph",
                    })
                    .unwrap_or("?");
                let tag = if v.contains("INTERSECT") { "INTERSECT" } else { "WIND" };
                *kinds.entry(format!("{tag}/{kind}")).or_default() += 1;
            }
        }
        dist += r.distance_violations.len();
        man += r.manifold_violations.len();
    }
    eprintln!("WIRE intersect={w_int}  wire winding={w_wind}  distance={dist}  manifold={man}");
    let mut kv: Vec<_> = kinds.into_iter().collect();
    kv.sort_by_key(|(_, n)| std::cmp::Reverse(*n));
    for (k, n) in kv.iter().take(12) {
        eprintln!("  {k}: {n}");
    }
}

#[test]
#[ignore]
fn diag_validate_cap() {
    let Some(path) = gcode_path() else { return };
    let layer: u32 = std::env::var("DIAG_LAYER").ok().and_then(|s| s.parse().ok()).unwrap_or(0);
    let text = std::fs::read_to_string(&path).unwrap();
    let parsed = gcode_parser::parse(&text);
    let tps = extract_toolpaths(&parsed.segments, layer, layer, 0.0, 0, None);
    let mut filaments = Vec::new();
    for tp in &tps {
        filaments.extend(to_filaments(&tp.points, 0.5, 0.55));
    }
    let mut brep = cadcore::topo::BRep::new();
    let shell = cadcore::union::arrange::scaffold::fuse_scaffold_rimsafe(&mut brep, &filaments);
    let mut cfg = cadcore::union::UnionConfig::default();
    cfg.wires_strict = true;
    let mut diag = cadcore::union::Diagnostics::new();
    let report = cadcore::union::validate_shell(&brep, shell, &cfg, &mut diag);
    eprintln!(
        "layer {layer} FULL VALIDATION (SpaceClaim proxy): {} filaments",
        filaments.len()
    );
    eprintln!("  manifold_violations: {}", report.manifold_violations.len());
    eprintln!("  wire_violations:     {}", report.wire_violations.len());
    eprintln!("  distance_violations: {}", report.distance_violations.len());
    eprintln!("  max_edge_deviation:  {:.4} µm", report.max_edge_deviation * 1e3);
    // Classify wire-violation faces by geom + inner-loop count.
    use std::collections::HashMap;
    let mut bykind: HashMap<String, usize> = HashMap::new();
    for s in &report.wire_violations {
        // extract FaceId(Nv1)
        if let Some(idx) = s.find("FaceId(") {
            let rest = &s[idx + 7..];
            let num: usize = rest.chars().take_while(|c| c.is_ascii_digit()).collect::<String>().parse().unwrap_or(0);
            // find the face by slot index
            let kind = brep.faces.iter().find(|(fid, _)| format!("{fid:?}").contains(&format!("({num}v"))).map(|(_, f)| {
                let g = match &f.geom {
                    cadcore::topo::FaceGeom::Cylinder(_) => "cyl",
                    cadcore::topo::FaceGeom::Torus(_) => "tor",
                    cadcore::topo::FaceGeom::Plane(_) => "pln",
                    cadcore::topo::FaceGeom::Sphere(_) => "sph",
                };
                format!("{g}(holes={})", f.inner_loops.len())
            }).unwrap_or_else(|| "?".into());
            *bykind.entry(kind).or_default() += 1;
        }
    }
    let mut kv: Vec<_> = bykind.into_iter().collect();
    kv.sort_by_key(|(_, n)| std::cmp::Reverse(*n));
    for (k, n) in kv.iter().take(10) {
        eprintln!("    WIRE-FACE {k}: {n}");
    }
    for s in report.wire_violations.iter().take(3) {
        eprintln!("    WIRE: {s}");
    }
    for s in report.distance_violations.iter().take(6) {
        eprintln!("    DIST: {s}");
    }
}

#[test]
#[ignore]
fn diag_dump_new_layer() {
    let Some(path) = gcode_path() else { return };
    let layer: u32 = std::env::var("DIAG_LAYER").ok().and_then(|s| s.parse().ok()).unwrap_or(1);
    let text = std::fs::read_to_string(&path).unwrap();
    let parsed = gcode_parser::parse(&text);
    let tps = extract_toolpaths(&parsed.segments, layer, layer, 0.0, 0, None);
    let mut filaments = Vec::new();
    for tp in &tps {
        filaments.extend(to_filaments(&tp.points, 0.5, 0.55));
    }
    let mut brep = cadcore::topo::BRep::new();
    cadcore::union::arrange::scaffold::fuse_scaffold_rimsafe(&mut brep, &filaments);
    let step = cadcore::step::brep_to_step(&brep).unwrap_or_default();
    let v = manifold_violations(&step);
    std::fs::write(r"C:\Users\Dmytr\AppData\Local\Temp\claude\C--projects-3DcadCore\44cf56d1-9fd2-4971-8bd0-8b0de47b5b74\scratchpad\diag_layer.step", &step).ok();
    eprintln!("layer {layer}: {} filaments, {} violations, STEP {} bytes", filaments.len(), v.len(), step.len());
    // entity-type histogram to find what bloats the STEP
    let mut hist: std::collections::HashMap<&str, (usize, usize)> = std::collections::HashMap::new();
    for line in step.lines() {
        if let Some(eq) = line.find('=') {
            let rhs = line[eq + 1..].trim_start();
            let name: &str = rhs.split(['(', ' ']).next().unwrap_or("");
            if !name.is_empty() {
                let e = hist.entry(Box::leak(name.to_string().into_boxed_str())).or_insert((0, 0));
                e.0 += 1;
                e.1 += line.len();
            }
        }
    }
    let mut items: Vec<_> = hist.into_iter().collect();
    items.sort_by_key(|(_, (_, b))| std::cmp::Reverse(*b));
    for (name, (cnt, bytes)) in items.into_iter().take(10) {
        eprintln!("  ENTITY {name}: {cnt} × ({} KB total)", bytes / 1024);
    }
    for line in v.iter().take(6) {
        eprintln!("  VIOL: {line}");
    }

    // Walk the in-memory BRep: for every edge used != 2 times, report the geoms
    // + extents of the faces that reference it (ground truth on what over-welds).
    use cadcore::topo::{FaceExtent, FaceGeom};
    use std::collections::HashMap;
    let geom_tag = |g: &FaceGeom| match g {
        FaceGeom::Cylinder(_) => "cyl",
        FaceGeom::Torus(_) => "tor",
        FaceGeom::Plane(_) => "pln",
        FaceGeom::Sphere(_) => "sph",
    };
    let ext_tag = |e: &FaceExtent| match e {
        FaceExtent::Cylinder { .. } => "Cylinder",
        FaceExtent::TorusFillet { .. } => "TorusFillet",
        FaceExtent::Disk { .. } => "Disk",
        FaceExtent::Trimmed => "Trimmed",
        _ => "other",
    };
    let mut uses: HashMap<cadcore::topo::EdgeId, Vec<String>> = HashMap::new();
    for (fid, face) in brep.faces.iter() {
        let tag = format!("{}/{}", geom_tag(&face.geom), ext_tag(&face.extent));
        for lp in std::iter::once(face.outer_loop).chain(face.inner_loops.iter().copied()) {
            if let Some(ces) = brep.loop_coedges(lp) {
                for ce in ces {
                    if let Some(coe) = brep.coedges.get(ce) {
                        uses.entry(coe.edge).or_default().push(format!("{tag}#{:?}", fid));
                    }
                }
            }
        }
    }
    let mut over = 0;
    for (eid, us) in &uses {
        if us.len() != 2 {
            if over < 12 {
                let g = brep.edges.get(*eid).map(|e| match &e.geom {
                    cadcore::topo::EdgeGeom::Circle(_) => "Circle",
                    cadcore::topo::EdgeGeom::Line(_) => "Line",
                    cadcore::topo::EdgeGeom::Ellipse(_) => "Ellipse",
                    cadcore::topo::EdgeGeom::Polyline(_) => "Polyline",
                    _ => "other",
                }).unwrap_or("?");
                eprintln!("  edge {:?} [{g}] used {}x by: {:?}", eid, us.len(), us);
            }
            over += 1;
        }
    }
    eprintln!("TOTAL over/under-used edges: {over}");
}

#[test]
#[ignore]
fn diag_new_engine_per_layer() {
    let Some(path) = gcode_path() else { return };
    let text = std::fs::read_to_string(&path).unwrap();
    let parsed = gcode_parser::parse(&text);
    let r = 0.5;
    let fillet = 0.55; // slightly above min_fillet=0.525
    for l in [18u32, 22, 0, 16, 48, 49, 1, 5] {
        let tps = extract_toolpaths(&parsed.segments, l, l, 0.0, 0, None);
        if tps.is_empty() {
            continue;
        }
        let mut filaments = Vec::new();
        let mut split = 0usize;
        for tp in &tps {
            let fs = to_filaments(&tp.points, r, fillet);
            split += fs.len();
            filaments.extend(fs);
        }
        let mut brep = cadcore::topo::BRep::new();
        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            cadcore::union::arrange::scaffold::fuse_scaffold_rimsafe(&mut brep, &filaments)
        }));
        match res {
            Ok(_) => {
                let step = cadcore::step::brep_to_step(&brep).unwrap_or_default();
                let v = manifold_violations(&step);
                eprintln!(
                    "layer {l:2}: {} filaments ({split} pieces) -> NEW engine viol={}",
                    filaments.len(),
                    v.len()
                );
            }
            Err(_) => eprintln!("layer {l:2}: {} filaments -> NEW engine PANICKED", filaments.len()),
        }
    }
}

#[test]
#[ignore]
fn diag_dump_layer() {
    let Some(path) = gcode_path() else { return };
    let layer: u32 = std::env::var("DIAG_LAYER").ok().and_then(|s| s.parse().ok()).unwrap_or(22);
    let text = std::fs::read_to_string(&path).unwrap();
    let parsed = gcode_parser::parse(&text);
    let tps = extract_toolpaths(&parsed.segments, layer, layer, 0.0, 0, None);
    let (v, s) = build(&tps, true);
    eprintln!("layer {layer}: {v} violations");
    if let Ok(step) = s {
        let out = format!(
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../diag_layer_{}.step"),
            layer
        );
        std::fs::write(&out, &step).ok();
        eprintln!("wrote {out}");
    }
}

#[test]
#[ignore]
fn diag_recenter_hypothesis() {
    let Some(path) = gcode_path() else { return };
    let text = std::fs::read_to_string(&path).unwrap();
    let parsed = gcode_parser::parse(&text);
    // The layers proven geometrically identical in XY but breaking inconsistently.
    for l in [18u32, 20, 22, 26, 36, 42, 0, 48, 49] {
        let mut tps = extract_toolpaths(&parsed.segments, l, l, 0.0, 0, None);
        if tps.is_empty() {
            continue;
        }
        let (v_orig, _) = build(&tps, true);
        recenter(&mut tps);
        let (v_centered, _) = build(&tps, true);
        eprintln!("layer {l:2}: viol(orig)={v_orig:<5} viol(recentered)={v_centered}");
    }
}

#[test]
#[ignore]
fn diag_per_layer() {
    let Some(path) = gcode_path() else {
        eprintln!("sample not present");
        return;
    };
    let text = std::fs::read_to_string(&path).unwrap();
    let parsed = gcode_parser::parse(&text);
    let max_layer = parsed.segments.iter().map(|s| s.layer).max().unwrap_or(0);
    eprintln!("== per-layer manifold diagnostic (radius=0.5, imported, fuse=ON) ==");
    eprintln!("max_layer = {max_layer}");

    let mut bad_fuse = Vec::new();
    let mut bad_nofuse = Vec::new();
    for l in 0..=max_layer {
        let tps = extract_toolpaths(&parsed.segments, l, l, 0.0, 0, None);
        if tps.is_empty() {
            continue;
        }
        let npts: usize = tps.iter().map(|t| t.points.len()).sum();
        let (vf, _) = build(&tps, true);
        let (vn, _) = build(&tps, false);
        let flag = if vf != 0 { "  <== FUSE BREAKS" } else { "" };
        if vf != 0 {
            bad_fuse.push(l);
        }
        if vn != 0 {
            bad_nofuse.push(l);
        }
        eprintln!(
            "layer {l:2}  paths={:2} pts={npts:4}  viol(fuse)={vf:<6} viol(nofuse)={vn}{flag}",
            tps.len()
        );
    }
    eprintln!("\nLAYERS BROKEN (fuse):   {bad_fuse:?}");
    eprintln!("LAYERS BROKEN (nofuse): {bad_nofuse:?}");
}

#[test]
#[ignore]
fn diag_time_range() {
    let Some(path) = gcode_path() else { return };
    let text = std::fs::read_to_string(&path).unwrap();
    let parsed = gcode_parser::parse(&text);
    let lmax: u32 = std::env::var("DIAG_LMAX").ok().and_then(|s| s.parse().ok()).unwrap_or(9);
    let tps = extract_toolpaths(&parsed.segments, 0, lmax, 0.0, 0, None);
    let nlegs: usize = 0; // (filaments built inside pipeline; report toolpaths)
    let t0 = std::time::Instant::now();
    let (v, _) = build(&tps, true);
    let ms = t0.elapsed().as_millis();
    eprintln!(
        "layers 0..={lmax}: {} toolpaths, {nlegs} legs -> viol={v}  time={ms} ms",
        tps.len()
    );
}

#[test]
#[ignore]
fn diag_full_model() {
    let Some(path) = gcode_path() else { return };
    let text = std::fs::read_to_string(&path).unwrap();
    let parsed = gcode_parser::parse(&text);
    let tps = extract_toolpaths(&parsed.segments, 0, u32::MAX, 0.0, 0, None);
    eprintln!("full model: {} toolpaths", tps.len());
    let (vf, sf) = build(&tps, true);
    eprintln!("FULL MODEL viol(fuse) = {vf}");
    if let Ok(step) = sf {
        std::fs::write(
            concat!(env!("CARGO_MANIFEST_DIR"), "/../../diag_full_fuse.step"),
            &step,
        )
        .ok();
    }
}

/// Minimal repro of the dense-fill failure: a serpentine of parallel passes
/// spaced LESS than one filament diameter apart, so each U-turn elbow overlaps
/// the neighbouring parallel leg (tangent/parallel overlap → open SSI curve).
/// This is the top/bottom-cap configuration in miniature.
#[test]
#[ignore]
fn diag_dense_serpentine() {
    // radius 0.5 → diameter 1.0.  Pass spacing 0.9 mm < 1.0 → tubes overlap.
    for (spacing, npass) in [(0.9_f64, 3usize), (0.9, 5), (1.2, 3), (0.6, 4)] {
        let mut g = String::from("G21\nG90\nM82\n; layer 1, Z = 0.6\n; solid layer\n");
        g.push_str("G0 X0 Y0 Z0.6\n");
        let mut e = 0.0_f64;
        let len = 10.0;
        for k in 0..npass {
            let y = (k as f64) * spacing;
            // go across at this y
            let x_to = if k % 2 == 0 { len } else { 0.0 };
            e += 1.0;
            g.push_str(&format!("G1 X{x_to:.3} Y{y:.3} E{e:.4}\n"));
            // step to next pass (U-turn) unless last
            if k + 1 < npass {
                let y2 = ((k + 1) as f64) * spacing;
                e += 0.5;
                g.push_str(&format!("G1 X{x_to:.3} Y{y2:.3} E{e:.4}\n"));
            }
        }
        let parsed = gcode_parser::parse(&g);
        let tps = extract_toolpaths(&parsed.segments, 0, u32::MAX, 0.0, 0, None);
        let (vf, _) = build(&tps, true);
        let (vn, _) = build(&tps, false);
        eprintln!(
            "serpentine spacing={spacing} passes={npass}: viol(fuse)={vf} viol(nofuse)={vn}"
        );
    }
}
