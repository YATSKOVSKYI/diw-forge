//! The conduction network against the project's own voxel FEM, on lattices
//! small enough to resolve the inter-layer necks.
//!
//! ```text
//! cargo run --release -p scaffold-gen --example conduction_vs_fem
//! H=0.05 BOX=8 HL=0.40 cargo run --release -p scaffold-gen --example conduction_vs_fem
//! ```
//!
//! Both sides use the same normalisation: current for 1 V and σ = 1, times the
//! centre-line span along the current, over the solid envelope's face.  The
//! FEM electrodes take everything beyond the outermost centre lines (a band
//! one bead radius deep), which is what the network's electrode nodes are.

use fem_solver::{
    run_simulation, CrossSectionMode, CurrentAxis as FemAxis, EffectiveLengthMode, ElectrodeMode, InputMode,
    MeshSettings, MeshType, Preconditioner, SimulationInput, SolverSettings,
};
use scaffold_gen::conduction::{analyze, lattice_from_params, AnalysisOptions, CurrentAxis};
use scaffold_gen::{generate_p_shape_scaffold, EdgeFit, PShapeScaffoldParams, ScaffoldPattern};

fn env(name: &str, default: f32) -> f32 {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

fn fem_sigma(p: &PShapeScaffoldParams, axis: CurrentAxis, h: f32) -> Option<(f64, usize, f64)> {
    let parsed = generate_p_shape_scaffold(p).ok()?;
    let d = p.filament_diameter;
    let fem_axis = match axis {
        CurrentAxis::X => FemAxis::X,
        CurrentAxis::Y => FemAxis::Y,
        CurrentAxis::Z => FemAxis::Z,
    };
    let input = SimulationInput {
        enabled: true,
        input_mode: InputMode::Voltage,
        voltage: 1.0,
        input_current: 0.0,
        sigma_scaffold: 1.0,
        sigma_silver: 6.3e4,
        electrode_mode: ElectrodeMode::DirichletContact,
        current_axis: fem_axis,
        source_at_max: false,
        effective_length: EffectiveLengthMode::AutoTrimmed,
        cross_section: CrossSectionMode::BoundingBox,
        filament_diameter: d,
        contact_depth: Some(0.5 * d),
        mesh: MeshSettings {
            target_element_size: h,
            refine_electrodes: false,
            mesh_type: MeshType::Voxel,
            weld_contacts: false,
        },
        solver: SolverSettings {
            prefer_gpu: false,
            tolerance: 1e-7,
            max_iterations: 60_000,
            preconditioner: Preconditioner::Jacobi,
            max_threads: None,
            max_ram_mb: None,
        },
        max_glyphs: 0,
    };
    let t = std::time::Instant::now();
    let sim = run_simulation(1, &parsed.segments, &input).ok()?;
    let current = sim.summary.total_current.abs();

    // Centre-line span along the current and envelope face across it.
    let k = axis.index();
    let (mut lo, mut hi) = ([f64::MAX; 3], [f64::MIN; 3]);
    for s in parsed.segments.iter().filter(|s| s.is_extrusion) {
        for q in [s.start, s.end] {
            for c in 0..3 {
                lo[c] = lo[c].min(q[c] as f64);
                hi[c] = hi[c].max(q[c] as f64);
            }
        }
    }
    let span = hi[k] - lo[k];
    let face: f64 = (0..3).filter(|&c| c != k).map(|c| hi[c] - lo[c] + d as f64).product();
    Some((current * span / face, sim.mesh.elements.len(), t.elapsed().as_secs_f64()))
}

fn main() {
    let h = env("H", 0.07);
    let size = env("BOX", 10.0);
    let hl = env("HL", 0.40);
    let base = PShapeScaffoldParams {
        structure_length: size,
        structure_width: size,
        filament_diameter: 0.55,
        layer_spacing: hl,
        layer_count: env("N", 6.0) as u32,
        edge_fit: EdgeFit::Flush,
        line_path_radius: 0.0,
        alternate_layer_rotation: true,
        ..PShapeScaffoldParams::default()
    };
    let grid = PShapeScaffoldParams {
        pattern: ScaffoldPattern::Orthogonal,
        filament_spacing: 1.5,
        u_shape_width: 1.5,
        ..base
    };
    let diamond = PShapeScaffoldParams {
        pattern: ScaffoldPattern::Diamond,
        filament_spacing: 1.515,
        u_shape_width: 1.515,
        diamond_angle_1: 45.0,
        diamond_angle_2: 135.0,
        ..base
    };
    let honeycomb = PShapeScaffoldParams {
        pattern: ScaffoldPattern::Honeycomb,
        filament_spacing: 1.8,
        u_shape_width: 1.8,
        honeycomb_wall_length: 1.2,
        honeycomb_cell_angle: 120.0,
        ..base
    };
    println!("box {size} mm, hℓ {hl} mm, d 0.55, voxel {h} mm\n");
    println!("{:<30} {:>9} {:>9} {:>8} │ {:>9} {:>6}", "case", "network", "voxelFEM", "net/FEM", "voxels", "s");
    for (name, p, axis) in [
        ("grid ∥ legs (y)", grid, CurrentAxis::Y),
        ("diamond 45/135 (y)", diamond, CurrentAxis::Y),
        ("honeycomb ∥ rows (x)", honeycomb, CurrentAxis::X),
        ("honeycomb ∥ bonds (y)", honeycomb, CurrentAxis::Y),
        ("grid vertical (z)", grid, CurrentAxis::Z),
    ] {
        let net = analyze(&lattice_from_params(&p), &AnalysisOptions { axis, max_nodes: 2_000_000, ..Default::default() });
        match fem_sigma(&p, axis, h) {
            Some((fem, cells, secs)) => println!(
                "{name:<30} {:>9.4} {:>9.4} {:>8.3} │ {:>9} {:>6.1}   (net φ {:.3} S {:.3} Ψ {:.3})",
                net.factors.sigma_ratio, fem, net.factors.sigma_ratio / fem, cells, secs,
                net.factors.density, net.factors.straightness, net.factors.interlayer,
            ),
            None => println!("{name:<30} {:>9.4}  FEM failed", net.factors.sigma_ratio),
        }
    }
}
