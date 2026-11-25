//! Nominal printing G-code for the Paper-1 spacing series (and a check against the Paper-3 files).
//!     cargo run --release --example paper1_nominal_gcode -- OUTDIR [check]
//! Machine and speeds as in the Paper-3 files that run on the lab printer (Gcode_HL_v3, "F360"):
//! DIW 70x70x50, manual gap, anchor = first point, no homing; print / skirt / travel / Z = 360 / 360 / 720 / 720
//! mm/min, first-layer factor 1; E per mm of path = 0.1261 (paper-3 calibration); 2 skirt loops.
use scaffold_gen::machine::{ManualAnchor, PrintStartMode};
use scaffold_gen::{generate_scaffold_gcode_for_machine, MachineProfile, PShapeScaffoldParams};
use std::{env, fs, path::Path};

const E_PER_MM: f32 = 0.1261;

fn machine(side: f32) -> MachineProfile {
    let mut m = MachineProfile::default();
    m.name = "DIW 70x70x50, manual gap".into();
    m.bed_size = [70.0, 70.0, 50.0];
    m.home_before_print = false;
    m.start_mode = Some(PrintStartMode::ManualGap);
    m.manual_anchor = ManualAnchor::FirstPoint;
    m.disable_motors_after_print = true;
    m.work_offset = [35.0 - side / 2.0, 35.0 - side / 2.0, 0.0]; // scaffold centred on the 70 x 70 bed
    m
}

fn params(side: f32, hp: f32, d: f32, layer: f32, n_layers: u32, radius: f32) -> PShapeScaffoldParams {
    let mut p = PShapeScaffoldParams::default();
    p.structure_length = side;
    p.structure_width = side;
    p.filament_diameter = d;
    p.filament_spacing = hp;
    p.layer_spacing = layer;
    p.layer_count = n_layers;
    p.u_shape_width = hp;
    p.line_path_radius = radius;
    p.skirt_loops = 2;
    p.skirt_gap = 4.0;
    p.print_speed = 360.0;
    p.skirt_speed = 360.0;
    p.travel_speed = 720.0;
    p.z_speed = 720.0;
    p.first_layer_speed = 1.0;
    p.feed_diameter = 1.75;
    p.clean_layer_start = true;
    // E/mm = d * layer * mult / (pi (feed/2)^2)  ->  choose mult so that E/mm = 0.1261
    let base = d * layer / (std::f32::consts::PI * (p.feed_diameter * 0.5).powi(2));
    p.extrusion_multiplier = E_PER_MM / base;
    p
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let out = Path::new(&args[1]);
    fs::create_dir_all(out).unwrap();
    if args.get(2).map(|s| s == "check").unwrap_or(false) {
        let p = params(15.0, 1.204, 0.55, 0.50, 12, 0.29);
        let g = generate_scaffold_gcode_for_machine(&p, &machine(15.0)).unwrap();
        fs::write(out.join("check_paper3_HL0.50.gcode"), g).unwrap();
        return;
    }
    let d = 0.55;
    for (hp, n) in [(1.0f32, 17u32), (1.2, 14), (1.4, 12), (1.6, 11)] {
        let side = (n - 1) as f32 * hp + d; // programmed envelope (Section 2.1): 16.55, 16.15, 15.95, 16.55 mm
        let p = params(side, hp, d, 0.55, 12, 0.29);
        let g = generate_scaffold_gcode_for_machine(&p, &machine(side)).unwrap_or_else(|e| panic!("hp {hp}: {e:?}"));
        let name = format!("Paper1_hp{hp:.1}_N{n}_L0.55_12L_skirt2_nohome_F360.gcode");
        fs::write(out.join(&name), g).unwrap();
        println!("{name}: envelope {side:.2} mm");
    }
}
