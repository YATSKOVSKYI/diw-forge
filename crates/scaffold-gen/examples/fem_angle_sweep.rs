//! Voxel-FEM ground truth for the conduction model: paper-2 diamond (measured
//! DIAMAND1 specimen, current along x) swept over raster angle and hℓ.
//!
//! ```text
//! cargo run --release -p scaffold-gen --example fem_angle_sweep > sweep.tsv
//! ```

use fem_solver::{
    run_simulation, CrossSectionMode, CurrentAxis as FemAxis, EffectiveLengthMode, ElectrodeMode, InputMode,
    MeshSettings, MeshType, Preconditioner, SimulationInput, SolverSettings,
};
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
    let base = PShapeScaffoldParams {
        pattern: ScaffoldPattern::Diamond,
        // L, W, HP override the measured specimen (e.g. its nominal design:
        // L=15.55 W=15.55 HP=1.515 HLS=0.50)
        structure_length: env("L", 14.06),
        structure_width: env("W", 13.94),
        filament_diameter: 0.55,
        layer_spacing: 0.37,
        layer_count: 12,
        filament_spacing: env("HP", 1.4383838),
        u_shape_width: env("HP", 1.4383838),
        diamond_angle_1: 45.0,
        diamond_angle_2: 135.0,
        edge_fit: EdgeFit::Flush,
        line_path_radius: 0.29,
        alternate_layer_rotation: true,
        clean_layer_start: true,
        ..PShapeScaffoldParams::default()
    };
    let hls: Vec<f32> = std::env::var("HLS").ok().map(|s| s.split(',').filter_map(|x| x.parse().ok()).collect()).unwrap_or(vec![0.37, 0.44, 0.50]);
    let angs: Vec<f32> = std::env::var("ANGS").ok().map(|s| s.split(',').filter_map(|x| x.parse().ok()).collect()).unwrap_or(vec![45.0, 40.0, 35.0, 30.0, 25.0, 20.0]);
    println!("hl	angle	fem	voxels	s");
    for &hl in &hls {
        for &a in &angs {
            let p = PShapeScaffoldParams { layer_spacing: hl, diamond_angle_1: a, diamond_angle_2: 180.0 - a, ..base };
            match fem_sigma(&p, h) {
                Some((f, c, s)) => println!("{hl}	{a}	{f:.5}	{c}	{s:.0}"),
                None => println!("{hl}	{a}	FAIL	0	0"),
            }
        }
    }
}
