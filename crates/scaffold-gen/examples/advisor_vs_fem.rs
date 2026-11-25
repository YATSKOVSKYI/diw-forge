//! Does the advisor's advice hold up in FEM?
//!
//! Takes the diamond lattice of paper 2, asks the advisor for design changes,
//! applies each one and solves base and changed lattices with both the
//! conduction network and the built-in voxel FEM.  The comparison that matters
//! is the *gain* over the base design, predicted vs simulated.
//!
//! ```text
//! cargo run --release -p scaffold-gen --example advisor_vs_fem
//! H=0.035 BOX=8 cargo run --release -p scaffold-gen --example advisor_vs_fem
//! ```
//!
//! `BOX` shrinks the lattice to a representative block so the voxel mesh can
//! resolve the inter-layer necks (d − hℓ = 0.05 mm at hℓ = 0.50).

use fem_solver::{
    run_simulation, CrossSectionMode, CurrentAxis as FemAxis, EffectiveLengthMode, ElectrodeMode, InputMode,
    MeshSettings, MeshType, Preconditioner, SimulationInput, SolverSettings,
};
use scaffold_gen::conduction::advisor::{advise, AdviseOptions};
use scaffold_gen::conduction::{analyze, lattice_from_params, AnalysisOptions, CurrentAxis};
use scaffold_gen::{generate_p_shape_scaffold, EdgeFit, PShapeScaffoldParams, ScaffoldPattern};

fn axis_x() -> bool {
    std::env::var("NOMINAL").is_err()
}

fn env(name: &str, default: f32) -> f32 {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(default)
}

/// Same normalisation as `conduction_vs_fem`: current at 1 V, σ = 1, times the
/// centre-line span along the current, over the envelope face across it.
fn fem_sigma(p: &PShapeScaffoldParams, h: f32) -> Option<(f64, usize, f64)> {
    let parsed = generate_p_shape_scaffold(p).ok()?;
    let d = p.filament_diameter;
    let input = SimulationInput {
        enabled: true,
        input_mode: InputMode::Voltage,
        voltage: 1.0,
        input_current: 0.0,
        sigma_scaffold: 1.0,
        sigma_silver: 6.3e4,
        electrode_mode: ElectrodeMode::DirichletContact,
        current_axis: if axis_x() { FemAxis::X } else { FemAxis::Y },
        source_at_max: false,
        effective_length: EffectiveLengthMode::AutoTrimmed,
        cross_section: CrossSectionMode::BoundingBox,
        filament_diameter: d,
        contact_depth: Some(0.5 * d),
        mesh: MeshSettings { target_element_size: h, refine_electrodes: false, mesh_type: MeshType::Voxel, weld_contacts: false },
        solver: SolverSettings {
            prefer_gpu: false,
            tolerance: 1e-7,
            max_iterations: 80_000,
            preconditioner: Preconditioner::Jacobi,
            max_threads: None,
            max_ram_mb: None,
        },
        max_glyphs: 0,
    };
    let t = std::time::Instant::now();
    let sim = run_simulation(1, &parsed.segments, &input).ok()?;
    let current = sim.summary.total_current.abs();
    let k = if axis_x() { 0 } else { 1 };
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
    let h = env("H", 0.035);
    // Default: the FEM model of paper 2 — the measured specimen (Table 2:
    // L 14.06, W 13.94, H 4.62 → hℓ 0.37), structure DIAMAND1 of
    // Project-Models.scaffoldproj, current along +x.  NOMINAL=1 gives the
    // nominal design of Table 1 (15.55 × 15.55, hℓ 0.50, current along y).
    let nominal = !axis_x();
    let size = env("BOX", 15.55);
    let base = if nominal {
        PShapeScaffoldParams {
            pattern: ScaffoldPattern::Diamond,
            structure_length: size,
            structure_width: size,
            filament_diameter: 0.55,
            layer_spacing: env("HL", 0.50),
            layer_count: 12,
            filament_spacing: 1.515,
            u_shape_width: 1.515,
            diamond_angle_1: 45.0,
            diamond_angle_2: 135.0,
            edge_fit: EdgeFit::Flush,
            line_path_radius: 0.0,
            alternate_layer_rotation: true,
            ..PShapeScaffoldParams::default()
        }
    } else {
        PShapeScaffoldParams {
            pattern: ScaffoldPattern::Diamond,
            structure_length: 14.06,
            structure_width: 13.94,
            filament_diameter: 0.55,
            layer_spacing: 0.37,
            layer_count: 12,
            filament_spacing: 1.4383838,
            u_shape_width: 1.4383838,
            diamond_angle_1: 45.0,
            diamond_angle_2: 135.0,
            edge_fit: EdgeFit::Flush,
            line_path_radius: 0.29,
            alternate_layer_rotation: true,
            clean_layer_start: true,
            ..PShapeScaffoldParams::default()
        }
    };
    let axis = if nominal { CurrentAxis::Y } else { CurrentAxis::X };
    let opts = AnalysisOptions { axis, max_nodes: 2_000_000, ..Default::default() };
    let rep = advise(&base, &AdviseOptions { axis, max_nodes: 200_000, ..Default::default() });

    println!("diamond {} × {} mm, axis {axis:?}, {} layers, hℓ {}, voxel {h} mm\n", base.structure_length, base.structure_width, base.layer_count, base.layer_spacing);
    println!("{:<34} {:>8} {:>8} │ {:>9} {:>9} │ {:>9} {:>6}", "design", "net σ/σs", "FEM σ/σs", "net gain", "FEM gain", "voxels", "s");

    let net0 = analyze(&lattice_from_params(&base), &opts).factors.sigma_ratio;
    if std::env::var("NOFEM").is_ok() {
        // the network estimates only (seconds), e.g. to see which designs a model change touches
        println!("base {net0:.4}");
        for s in &rep.suggestions {
            let p = s.patch.apply(&base);
            let net = analyze(&lattice_from_params(&p), &opts).factors.sigma_ratio;
            println!("{} {:.3}->{:.3}  net {net:.4}  gain {:+.1}%  (advisor said {:+.1}%)", s.id, s.from, s.to, 100.0 * (net / net0 - 1.0), 100.0 * s.gain);
        }
        return;
    }
    let (fem0, cells0, secs0) = fem_sigma(&base, h).expect("base FEM failed");
    println!("{:<34} {net0:>8.4} {fem0:>8.4} │ {:>9} {:>9} │ {cells0:>9} {secs0:>6.0}", "base (paper 2 diamond)", "—", "—");

    for s in &rep.suggestions {
        let p = s.patch.apply(&base);
        let net = analyze(&lattice_from_params(&p), &opts).factors.sigma_ratio;
        let label = format!("{} {:.3}→{:.3}", s.id, s.from, s.to);
        match fem_sigma(&p, h) {
            Some((fem, cells, secs)) => println!(
                "{label:<34} {net:>8.4} {fem:>8.4} │ {:>+8.1}% {:>+8.1}% │ {cells:>9} {secs:>6.0}   (advisor said {:+.1}%)",
                100.0 * (net / net0 - 1.0),
                100.0 * (fem / fem0 - 1.0),
                100.0 * s.gain,
            ),
            None => println!("{label:<34} {net:>8.4}  FEM failed"),
        }
    }
}
