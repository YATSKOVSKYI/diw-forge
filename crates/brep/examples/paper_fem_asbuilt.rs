//! Fig. 5b of the paper: potential in the as-built diamond lattice, computed by the built-in voxel solver on
//! the solid model of the kernel; terminals cut at d/2 through the axes of the outermost filaments, silver
//! plates on the cut faces with imprinted contacts.  Writes into <out_dir> the same files as `paper_kernel`
//! with the prefix `asb_` (centre lines, part STEP, its CLOSED_SHELL lists, potential on a grid).
//!
//! cargo run --release -p brep --example paper_fem_asbuilt -- <project.json> <structure index> <out_dir> [h]

use brep::{extract_toolpaths, scaffold_lattice, BrepParams};
use cadcore::geom::Plane3;
use cadcore::math::{Point3, UnitVec3};
use cadcore::topo::BRep;
use cadcore::union::{fuse_and_trim, Filament, FuseOptions};
use fem_solver::mesh::SolidOracle;
use fem_solver::types::*;
use scaffold_gen::params::PShapeScaffoldParams;
use scaffold_gen::toolpaths::generate_p_shape_scaffold;

fn centre_points(f: &Filament) -> Vec<[f64; 3]> {
    let mut pts = Vec::new();
    for (k, leg) in f.legs.iter().enumerate() {
        let o = leg.surf.frame.origin;
        let a = leg.surf.frame.z.as_vec();
        for s in 0..=20 {
            let q = o + a * (leg.length * s as f64 / 20.0);
            pts.push([q.x, q.y, q.z]);
        }
        if let Some(el) = f.elbows.get(k) {
            let t = &el.surf;
            for s in 1..24 {
                let th = el.theta_lo + (el.theta_hi - el.theta_lo) * s as f64 / 24.0;
                let d = t.frame.x.as_vec() * th.cos() + t.frame.y.as_vec() * th.sin();
                let q = t.frame.origin + d * t.major_radius;
                pts.push([q.x, q.y, q.z]);
            }
        }
    }
    pts
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let proj: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&args[1]).expect("read")).expect("json");
    let idx: usize = args[2].parse().unwrap();
    let dir = &args[3];
    let h: f32 = args.get(4).and_then(|v| v.parse().ok()).unwrap_or(0.05);
    std::fs::create_dir_all(dir).unwrap();
    let w = |name: &str, text: &str| std::fs::write(format!("{dir}/{name}"), text).unwrap();
    let st = &proj["structures"][idx];
    let sp: PShapeScaffoldParams = serde_json::from_value(st["scaffold"].clone()).expect("scaffold");
    let d = sp.filament_diameter as f64;
    println!("{}: L {} W {} d {} n {}", st["name"], sp.structure_length, sp.structure_width, d, sp.layer_count);

    let parse = generate_p_shape_scaffold(&sp).expect("scaffold gen");
    let tps = extract_toolpaths(&parse.segments, 0, 100_000, 0.005, 0, None);
    let bp = BrepParams {
        radius: d / 2.0,
        simplify_eps: 0.005,
        line_path_radius: sp.line_path_radius as f64,
        structure_length: sp.structure_length as f64,
        structure_width: sp.structure_width as f64,
        trim_enabled: true,
        trim_offset: 0.0,
        ..BrepParams::default()
    };
    let lattice = scaffold_lattice(&tps, &bp).expect("kernel lattice");
    let fils = &lattice.filaments;
    // current along x: terminal planes through the axes of the outermost filaments (centre-line extremes)
    let cen: Vec<Vec<[f64; 3]>> = fils.iter().map(centre_points).collect();
    let xs = cen.iter().flatten().map(|p| p[0]);
    let (x0, x1) = xs.clone().fold((f64::MAX, f64::MIN), |(a, b), x| (a.min(x), b.max(x)));
    println!("{} filaments; centre lines x {x0:.4} .. {x1:.4} (envelope {:.4} .. {:.4})", fils.len(), x0 - d / 2.0, x1 + d / 2.0);
    let planes = [
        Plane3::from_origin_normal(Point3::new(x0, 0.0, 0.0), UnitVec3::X),
        Plane3::from_origin_normal(Point3::new(x1, 0.0, 0.0), -UnitVec3::X),
    ];
    let keep: &[Plane3] = &planes;
    let model = |extra: f64| cadcore::union::LatticeModel::inflated(fils, keep, extra);
    let cj: Vec<String> = cen
        .iter()
        .map(|f| format!("[{}]", f.iter().map(|q| format!("[{:.5},{:.5},{:.5}]", q[0], q[1], q[2])).collect::<Vec<_>>().join(",")))
        .collect();
    w("asb_centre.json", &format!("{{\"r\":{},\"filaments\":[{}]}}", d / 2.0, cj.join(",")));

    // part: fused, trimmed, plates with imprinted contacts
    let t = std::time::Instant::now();
    let mut part = fuse_and_trim(fils, &FuseOptions::default(), keep, 1.0e-6);
    println!("trimmed: {} faces, watertight {}, {:.1} s", part.brep.faces.len(), part.is_watertight(), t.elapsed().as_secs_f64());
    let lat_shell = part.shell;
    let (lo, hi) = {
        let (a, b) = model(0.0).bounds();
        ([a.x, a.y, a.z], [b.x, b.y, b.z])
    };
    let thick = d / 2.0;
    for p in keep {
        let n = p.frame.z.as_vec();
        let at = p.frame.origin.x;
        let (mut plo, mut phi) = (lo, hi);
        for k in 1..3 {
            plo[k] -= 0.05;
            phi[k] += 0.05;
        }
        if n.x > 0.0 { plo[0] = at - thick; phi[0] = at; } else { plo[0] = at; phi[0] = at + thick; }
        let solid = cadcore::union::build_box_solid(&mut part.brep, plo, phi, Some("plate".into()));
        let shell = part.brep.solids[solid].shells[0];
        for face in part.brep.shells[shell].faces.clone() {
            let contacts = cadcore::union::coplanar_contact_faces(&part.brep, lat_shell, face, 1.0e-6);
            if contacts.is_empty() {
                continue;
            }
            let r = cadcore::union::imprint_coplanar(&mut part.brep, face, &contacts, 1.0e-6).expect("imprint");
            println!("  plate at x = {at:.3}: {} patches, {:.3} mm2", r.patches, r.area);
        }
    }
    let brep: BRep = part.brep;
    let s_part = cadcore::brep_to_step(&brep).expect("step");
    w("asb_part.step", &s_part);
    let shells: Vec<String> = s_part
        .lines()
        .filter(|l| l.contains("CLOSED_SHELL"))
        .map(|l| {
            let ids: Vec<String> = l.split('#').skip(2).map(|t| t.chars().take_while(|c| c.is_ascii_digit()).collect()).collect();
            format!("[{}]", ids.join(","))
        })
        .collect();
    w("asb_part_shells.json", &format!("[{}]", shells.join(",")));

    // built-in voxel FEM on the kernel model, 1 V between the plates
    let inp = SimulationInput {
        enabled: true,
        input_mode: InputMode::Voltage,
        voltage: 1.0,
        input_current: 0.0,
        sigma_scaffold: 64.1e-3,
        sigma_silver: 6.3e7,
        electrode_mode: ElectrodeMode::DirichletContact,
        current_axis: CurrentAxis::X,
        source_at_max: false,
        effective_length: EffectiveLengthMode::AutoTrimmed,
        cross_section: CrossSectionMode::BoundingBox,
        filament_diameter: d as f32,
        contact_depth: Some(h * 0.6),
        mesh: MeshSettings { target_element_size: h, refine_electrodes: false, mesh_type: MeshType::Voxel, weld_contacts: false },
        solver: SolverSettings { max_iterations: 200_000, ..SolverSettings::default() },
        max_glyphs: 0,
    };
    let (mlo, mhi) = model(0.0).bounds();
    let mut slo = [mlo.x as f32, mlo.y as f32, mlo.z as f32];
    let mut shi = [mhi.x as f32, mhi.y as f32, mhi.z as f32];
    slo[0] = x0 as f32;
    shi[0] = x1 as f32;
    let make = |extra: f32| -> Box<dyn Fn([f32; 3]) -> bool + Send + Sync> {
        let m = model(extra as f64);
        Box::new(move |p: [f32; 3]| m.contains(brep::KernelPoint::new(p[0] as f64, p[1] as f64, p[2] as f64)))
    };
    let solid = SolidOracle { lo: slo, hi: shi, make: &make };
    let t = std::time::Instant::now();
    let mesh = fem_solver::generate_mesh_from_solid_with_progress(&solid, &inp, &|_, _| {}).expect("voxel").expect("mesh");
    let sim = fem_solver::solve_on_mesh(1, mesh, &inp).expect("solve");
    println!(
        "FEM: h {h} mm, I = {:.5} A, R = {:.3} ohm, {} elements, converged {}, {:.1} s",
        sim.summary.total_current,
        1.0 / sim.summary.total_current,
        sim.summary.mesh.element_count,
        sim.summary.convergence.converged,
        t.elapsed().as_secs_f64()
    );
    let mut cached = sim.into_cached();
    cached.ensure_nodal_field_cache();
    let g = 0.04f32;
    let n: Vec<usize> = (0..3).map(|k| ((shi[k] - slo[k]) / g).ceil() as usize + 1).collect();
    let mut pts = Vec::with_capacity(n[0] * n[1] * n[2]);
    for i in 0..n[0] {
        for j in 0..n[1] {
            for k in 0..n[2] {
                pts.push([slo[0] + i as f32 * g, slo[1] + j as f32 * g, slo[2] + k as f32 * g]);
            }
        }
    }
    let (v, _) = cached.sample_field(&pts, None).expect("sample");
    let vs: Vec<String> = v.iter().map(|x| if x.is_finite() { format!("{x:.4}") } else { "null".into() }).collect();
    w("asb_field.json", &format!("{{\"axis\":0,\"lo\":[{},{},{}],\"step\":{g},\"n\":[{},{},{}],\"v\":[{}]}}",
        slo[0], slo[1], slo[2], n[0], n[1], n[2], vs.join(",")));
    println!("done");
}

