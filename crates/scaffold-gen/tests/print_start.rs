use gcode_parser::{ParseResult, SectionType, Segment};
use scaffold_gen::machine::{ControllerAxis, ManualAnchor, MotionComponent, PrintStartMode};
use scaffold_gen::print_program::generate_print_program;
use scaffold_gen::{MachineProfile, PShapeScaffoldParams};

fn fixture() -> ParseResult {
    let segments = vec![
        Segment {
            start: [10., 20., 0.35],
            end: [20., 20., 0.35],
            section: SectionType::Infill,
            layer: 0,
            is_extrusion: true,
        },
        Segment {
            start: [20., 20., 0.70],
            end: [10., 20., 0.70],
            section: SectionType::Infill,
            layer: 1,
            is_extrusion: true,
        },
    ];
    ParseResult {
        segments,
        layer_count: 2,
        bounds_min: [10., 20., 0.35],
        bounds_max: [20., 20., 0.70],
        center: [15., 20., 0.525],
    }
}
fn manual() -> MachineProfile {
    MachineProfile {
        start_mode: Some(PrintStartMode::ManualGap),
        disable_motors_after_print: false,
        ..Default::default()
    }
}
fn parameters() -> PShapeScaffoldParams {
    PShapeScaffoldParams {
        layer_spacing: 0.35,
        print_speed: 360.,
        travel_speed: 720.,
        z_speed: 180.,
        first_layer_speed: 0.5,
        ..Default::default()
    }
}
fn word(line: &str, axis: char) -> f32 {
    line.split_whitespace()
        .find_map(|s| s.strip_prefix(axis))
        .unwrap()
        .parse()
        .unwrap()
}

#[test]
fn manual_gap_has_no_home_or_first_lift_and_keeps_layer_spacing() {
    let code = generate_print_program(&fixture(), &parameters(), &manual()).unwrap();
    assert!(!code.lines().any(|s| s.starts_with("G28")));
    assert!(code.contains("G92 X15.000 Y20.000 Z0.350"));
    let first_feed = code.find("M101").unwrap();
    let approach = &code[..first_feed];
    assert!(
        !approach.lines().any(|s| s.starts_with("G1 Z")),
        "{approach}"
    );
    assert!(approach.contains("G1 X10.000 Y20.000 F720.000"));
    assert!(approach.find("M103").unwrap() < approach.find("G1 ").unwrap());
    let print: Vec<_> = code
        .lines()
        .filter(|s| s.starts_with("G1 ") && s.contains(" E"))
        .collect();
    assert!((word(print[1], 'Z') - word(print[0], 'Z') - 0.35).abs() < 1e-5);
    assert_eq!(word(print[0], 'F'), 180.);
    assert_eq!(word(print[1], 'F'), 360.);
    assert!(code.contains("M103\nG1 Z0.700 F180.000"));
    assert!(!code.lines().any(|s| s.starts_with("M84")));
}

#[test]
fn exact_first_point_starts_printing_without_positioning() {
    let mut m = manual();
    m.manual_anchor = ManualAnchor::FirstPoint;
    let code = generate_print_program(&fixture(), &parameters(), &m).unwrap();
    assert!(code.contains("G92 X10.000 Y20.000 Z0.350"));
    assert!(!code[..code.find("M101").unwrap()]
        .lines()
        .any(|s| s.starts_with("G1 ")));
}

#[test]
fn manual_origin_is_mapped_once_for_reversed_and_permuted_axes() {
    let mut m = manual();
    m.axes[0].controller_axis = ControllerAxis::Y;
    m.axes[1].controller_axis = ControllerAxis::X;
    m.axes[1].motion = MotionComponent::Bed;
    m.axes[2].invert = true;
    m.work_offset = [2., 3., 4.];
    let code = generate_print_program(&fixture(), &parameters(), &m).unwrap();
    assert!(code.contains("G92 X177.000 Y17.000 Z195.650"), "{code}");
    assert!(!code[..code.find("M101").unwrap()]
        .lines()
        .any(|s| s.starts_with("G1 Z")));
    let print: Vec<_> = code
        .lines()
        .filter(|s| s.starts_with("G1 ") && s.contains(" E"))
        .collect();
    assert!((word(print[1], 'Z') - word(print[0], 'Z') + 0.35).abs() < 1e-4);
}

#[test]
fn legacy_home_setting_and_explicit_controller_mode_remain_distinct() {
    let mut m = MachineProfile::default();
    let home = generate_print_program(&fixture(), &parameters(), &m).unwrap();
    assert_eq!(home.lines().filter(|s| s.starts_with("G28")).count(), 1);
    assert!(!home.contains("G92 X"));
    assert!(home.find("G1 Z0.350").unwrap() < home.find("G1 X10.000").unwrap());
    m.home_before_print = false;
    let existing = generate_print_program(&fixture(), &parameters(), &m).unwrap();
    assert!(!existing.contains("G28"));
    assert!(!existing.contains("G92 X"));
    m.start_mode = Some(PrintStartMode::ManualGap);
    m.home_before_print = true;
    assert!(!generate_print_program(&fixture(), &parameters(), &m)
        .unwrap()
        .contains("G28"));
}

#[test]
fn actual_travels_and_start_points_are_checked_even_with_stale_bounds() {
    let mut path = fixture();
    path.segments[1].end[0] = 201.;
    path.segments[1].is_extrusion = false;
    assert!(generate_print_program(&path, &parameters(), &manual()).is_err());
    path = fixture();
    path.segments[0].start[0] = -1.;
    assert!(generate_print_program(&path, &parameters(), &manual()).is_err());
    path = fixture();
    path.segments[1].end[1] = f32::NAN;
    assert!(generate_print_program(&path, &parameters(), &manual()).is_err());
}

#[test]
fn rejects_non_finite_or_zero_process_values_and_comment_injection() {
    for value in [f32::NAN, f32::INFINITY, 0., -1.] {
        let mut p = parameters();
        p.travel_speed = value;
        assert!(generate_print_program(&fixture(), &p, &manual()).is_err());
    }
    let mut m = manual();
    m.name = "printer\nG28".into();
    assert!(generate_print_program(&fixture(), &parameters(), &m).is_err());
}

#[test]
fn scaffold_with_and_without_skirt_positions_before_first_extrusion() {
    for skirt_loops in [0, 2] {
        let mut p = parameters();
        p.skirt_loops = skirt_loops;
        let mut m = manual();
        m.work_offset = [20., 20., 0.];
        let code = scaffold_gen::generate_scaffold_gcode_for_machine(&p, &m).unwrap();
        let before = &code[..code.find("M101").unwrap()];
        assert!(before.contains("XY travel, feed off"));
        assert!(!before.lines().any(|s| s.starts_with("G1 Z")));
    }
}

#[test]
fn extrusion_uses_requested_process_and_travel_has_no_e() {
    let p = parameters();
    let code = generate_print_program(&fixture(), &p, &manual()).unwrap();
    let expected = 10. * p.filament_diameter * p.layer_spacing * p.extrusion_multiplier
        / (std::f32::consts::PI * (p.feed_diameter / 2.).powi(2));
    let first = code
        .lines()
        .find(|s| s.starts_with("G1 ") && s.contains(" E"))
        .unwrap();
    assert!((word(first, 'E') - expected).abs() < 0.00001);
    assert!(code
        .lines()
        .filter(|s| s.contains("travel, feed off"))
        .all(|s| !s.contains(" E")));
    assert!(code.find("M400").unwrap() < code.len());
}
