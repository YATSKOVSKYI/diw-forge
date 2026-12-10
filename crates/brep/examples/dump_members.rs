//! Filament centrelines of a scaffold, as the native fuse sees them (straight legs + elbow arcs, in
//! print order), plus the trim planes — JSON for animation tools (the release video in Blender).
//!
//! BENCH_PARAMS=<structure json> cargo run --release -p brep --example dump_centerlines -- <out.json>

use brep::{extract_toolpaths, BrepParams};
use scaffold_gen::params::PShapeScaffoldParams;
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

fn main() {
    let out = std::env::args().nth(1).unwrap_or_else(|| "centerlines.json".into());
    let path = std::env::var("BENCH_PARAMS").expect("BENCH_PARAMS=<structure json>");
    let sp: PShapeScaffoldParams = serde_json::from_str(&std::fs::read_to_string(&path).expect("params")).expect("json");
    let parse = generate_p_shape_scaffold(&sp).expect("scaffold gen");
    let bp = BrepParams {
        radius: sp.filament_diameter as f64 / 2.0,
        simplify_eps: 0.005,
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
    let tps = extract_toolpaths(&parse.segments, 0, 100_000, bp.simplify_eps, bp.max_segments, None);
    let lat = brep::scaffold_lattice(&tps, &bp).expect("native filaments");
    let p3 = |p: cadcore::math::Point3| format!("[{},{},{}]", p.x, p.y, p.z);
    let mut fil = Vec::new();
    for f in &lat.filaments {
        // exact members in print order: ["L", start, end] and ["A", start, mid, end]
        let mut m: Vec<String> = Vec::new();
        for (k, leg) in f.legs.iter().enumerate() {
            let o = leg.surf.frame.origin;
            let a = leg.surf.frame.z.as_vec();
            m.push(format!("[\"L\",{},{}]", p3(o), p3(o + a * leg.length)));
            if let Some(el) = f.elbows.get(k) {
                let t = &el.surf;
                let at = |th: f64| t.frame.origin + (t.frame.x.as_vec() * th.cos() + t.frame.y.as_vec() * th.sin()) * t.major_radius;
                m.push(format!("[\"A\",{},{},{}]", p3(at(el.theta_lo)), p3(at(0.5 * (el.theta_lo + el.theta_hi))), p3(at(el.theta_hi))));
            }
        }
        fil.push(format!("{{\"members\":[{}]}}", m.join(",")));
    }
    let keep: Vec<String> = lat
        .keep
        .iter()
        .map(|pl| format!("{{\"o\":{},\"n\":{}}}", p3(pl.frame.origin), p3(cadcore::math::Point3::new(0.0, 0.0, 0.0) + pl.frame.z.as_vec())))
        .collect();
    let json = format!(
        "{{\"pattern\":\"{:?}\",\"r\":{},\"layer_spacing\":{},\"keep\":[{}],\"filaments\":[{}]}}",
        sp.pattern,
        bp.radius,
        bp.layer_spacing,
        keep.join(","),
        fil.join(",")
    );
    std::fs::write(&out, json).expect("write");
    eprintln!("{} filaments -> {}", lat.filaments.len(), out);
}
