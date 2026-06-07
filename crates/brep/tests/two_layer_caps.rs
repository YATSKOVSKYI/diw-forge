//! Reproduction: a simple two-layer orthogonal scaffold must export to STEP as
//! a set of watertight, AP214-manifold solids.  Every EDGE_CURVE in every
//! CLOSED_SHELL must be referenced by exactly two ORIENTED_EDGEs with opposite
//! senses.  A violation at a filament *end* is exactly the "ends not drawn"
//! rendering bug reported by CAD tools (open shell → dropped/broken cap).

use std::collections::HashMap;
use std::sync::atomic::AtomicUsize;

use brep::{extract_toolpaths, write_brep_step, BrepParams};
use scaffold_gen::params::{
    ElectrodeCornerMode, PShapeScaffoldParams, ScaffoldPattern, TrimSide,
};
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

fn two_layer_params() -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        structure_length: 6.0,
        structure_width: 6.0,
        pattern: ScaffoldPattern::Orthogonal,
        diamond_angle_1: 45.0,
        diamond_angle_2: 135.0,
        filament_diameter: 0.4,
        filament_spacing: 1.5,
        layer_spacing: 0.4,
        layer_count: 2,
        u_shape_width: 1.5,
        u_shape_length: 5.0,
        edge_offset: 0.0,
        line_path_radius: 0.6,
        alternate_layer_rotation: true,
        alternate_path_direction: false,
        fit_to_structure: true,
        extend_leg_ends: false,
        clean_layer_start: false,
        skirt_loops: 0,
        skirt_gap: 2.0,
        print_speed: 360.0,
        skirt_speed: 180.0,
        travel_speed: 720.0,
        z_speed: 720.0,
        first_layer_speed: 0.5,
        extrusion_multiplier: 1.0,
        feed_diameter: 1.75,
        trim_enabled: false,
        trim_applied: false,
        trim_offset: 0.0,
        applied_trim_offset: None,
        trim_side: TrimSide::Both,
        electrodes_enabled: false,
        electrode_thickness: 0.5,
        electrode_corner_radius: 0.0,
        electrode_corner_mode: ElectrodeCornerMode::Corners,
        electrode_width: 0.0,
        electrode_height: 0.0,
        fuse_layers: false,
    }
}

/// Parse `#OE = ORIENTED_EDGE('',*,*,#EC,.S.);` lines → map ec_id → [(oe_id, sense)].
fn oriented_edge_uses(step: &str) -> HashMap<usize, Vec<(usize, String)>> {
    let mut map: HashMap<usize, Vec<(usize, String)>> = HashMap::new();
    for line in step.lines() {
        if !line.contains("ORIENTED_EDGE") {
            continue;
        }
        let parts: Vec<&str> = line.split(',').collect();
        if parts.len() < 4 {
            continue;
        }
        let ec_part = parts[parts.len() - 2].trim();
        let sense_part = parts[parts.len() - 1].trim().trim_end_matches(';').to_string();
        let ec_id: usize = ec_part.trim_start_matches('#').parse().ok().unwrap_or(0);
        let oe_id_str = line.trim().split('=').next().unwrap_or("").trim().trim_start_matches('#');
        let oe_id: usize = oe_id_str.parse().ok().unwrap_or(0);
        if ec_id > 0 && oe_id > 0 {
            map.entry(ec_id).or_default().push((oe_id, sense_part));
        }
    }
    map
}

fn manifold_violations(step: &str) -> Vec<String> {
    let uses = oriented_edge_uses(step);
    let mut violations = Vec::new();
    for (ec_id, refs) in &uses {
        let ec_line = format!("#{ec_id} = EDGE_CURVE");
        if !step.contains(&ec_line) {
            continue;
        }
        if refs.len() != 2 {
            violations.push(format!(
                "EC#{ec_id} used {} times (want 2): {:?}",
                refs.len(),
                refs
            ));
            continue;
        }
        let t = refs.iter().filter(|(_, s)| s.contains(".T.")).count();
        let f = refs.iter().filter(|(_, s)| s.contains(".F.")).count();
        if t != 1 || f != 1 {
            violations.push(format!(
                "EC#{ec_id} senses {:?} (want one .T. one .F.)",
                refs.iter().map(|(_, s)| s).collect::<Vec<_>>()
            ));
        }
    }
    violations.sort();
    violations
}

fn build_step(sp: &PShapeScaffoldParams, bp: &BrepParams) -> String {
    let parse = generate_p_shape_scaffold(sp).expect("scaffold gen");
    let tps = extract_toolpaths(&parse.segments, 0, 10, 0.0, 0, None);
    assert!(!tps.is_empty(), "no toolpaths extracted");
    let mut buf: Vec<u8> = Vec::new();
    let progress = AtomicUsize::new(0);
    write_brep_step(&mut buf, &tps, bp, &progress).expect("write step");
    String::from_utf8(buf).expect("utf8 step")
}

#[test]
fn scan_configs_for_cap_violations() {
    struct Cfg {
        name: &'static str,
        len: f32,
        lpr: f32,
        electrodes: bool,
        trim: bool,
    }
    let cfgs = [
        Cfg { name: "small-sharp", len: 6.0, lpr: 0.0, electrodes: false, trim: false },
        Cfg { name: "small-round", len: 6.0, lpr: 0.6, electrodes: false, trim: false },
        Cfg { name: "big-round", len: 20.0, lpr: 0.6, electrodes: false, trim: false },
        Cfg { name: "big-round-elec", len: 20.0, lpr: 0.6, electrodes: true, trim: false },
        Cfg { name: "big-round-trim", len: 20.0, lpr: 0.6, electrodes: false, trim: true },
        Cfg { name: "big-round-trim-elec", len: 20.0, lpr: 0.6, electrodes: true, trim: true },
    ];
    let mut any = false;
    for c in &cfgs {
        let mut sp = two_layer_params();
        sp.structure_length = c.len;
        sp.structure_width = c.len;
        sp.line_path_radius = c.lpr;
        sp.electrodes_enabled = c.electrodes;
        sp.trim_enabled = c.trim;
        sp.trim_applied = c.trim;
        sp.trim_offset = if c.trim { 1.0 } else { 0.0 };
        let bp = BrepParams {
            radius: 0.2,
            line_path_radius: c.lpr as f64,
            electrodes_enabled: c.electrodes,
            electrode_thickness: 0.5,
            electrode_corner_radius: 0.3,
            electrode_corner_mode: "corners".into(),
            trim_enabled: c.trim,
            trim_offset: 1.0,
            structure_length: c.len as f64,
            structure_width: c.len as f64,
            ..BrepParams::default()
        };
        let step = build_step(&sp, &bp);
        let v = manifold_violations(&step);
        println!("[{}] violations={}", c.name, v.len());
        for line in v.iter().take(8) {
            println!("    {line}");
        }
        if !v.is_empty() {
            any = true;
        }
    }
    assert!(!any, "found AP214 cap/manifold violations (see stdout)");
}
