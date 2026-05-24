//! G-code 3D viewer — main application.
//!
//! # Architecture
//! ```
//! eframe window
//!   ├── TopPanel    — view preset buttons + export
//!   ├── SidePanel   — controls (file, layers, tube params, sections)
//!   └── CentralPanel — 3D viewport
//!          ├── wgpu offscreen render with depth  (GcodeRenderer + GridRenderer)
//!          └── egui overlay: orientation gizmo
//! ```

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod camera;
mod export;
mod renderer;
mod theme;

use std::io::BufWriter;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

use camera::Camera;
use eframe::egui::{self, Color32, Pos2, RichText, Sense, Stroke, Vec2};
use eframe::egui_wgpu;
use gcode_parser::{ParseResult, SectionType};
use glam::{Mat4, Vec3};
use mesh_gen::{build_brep_preview_mesh, build_tube_mesh, section_color, TubeParams, Vertex};
use renderer::{GcodeRenderer, GridRenderer, Uniforms, ViewerCallback};
use scaffold_gen::{
    compute_layout, generate_p_shape_scaffold, snap_to_clean_tile, PShapeScaffoldParams,
};
use theme::{Palette, Theme};

// ---------------------------------------------------------------------------
// XY placement modes for the Transform panel.
// ---------------------------------------------------------------------------

#[derive(Copy, Clone, PartialEq, Eq)]
enum XyPlacement {
    /// Don't translate the model in XY.
    Keep,
    /// Centre the bounding box at (0, 0).
    Center,
    /// Move the bounding-box minimum corner to (0, 0).
    Corner,
}

// ---------------------------------------------------------------------------
// B-Rep export state (lives while the background thread is running)
// ---------------------------------------------------------------------------

struct BrepExport {
    /// Written 0..=100 by the worker thread; read by the UI thread.
    progress: Arc<brep::AtomicUsize>,
    /// Set to Some(Ok | Err) when the thread finishes.
    result:   Arc<Mutex<Option<Result<String, String>>>>,
}

// ---------------------------------------------------------------------------
// Application state
// ---------------------------------------------------------------------------

struct App {
    parsed: Option<ParseResult>,
    /// Original parsed result — source of truth for re-applying transforms.
    /// Set once on file open, never mutated.
    parsed_original: Option<ParseResult>,

    mesh:     Arc<(Vec<Vertex>, Vec<u32>)>,
    dirty:    bool,
    gpu_mesh: Option<Arc<(Vec<Vertex>, Vec<u32>)>>,

    camera:      Camera,
    last_pos:    Option<egui::Pos2>,
    drag_button: Option<egui::PointerButton>,

    params:    TubeParams,
    layer_min: u32,
    layer_max: u32,

    show_travel:     bool,
    section_visible: [bool; SectionType::COUNT],

    show_grid:    bool,
    /// When true the viewer renders capsule-union geometry (sphere at every
    /// joint + open cylinder per segment) — identical to the B-Rep STEP solid.
    brep_preview: bool,

    /// Active B-Rep export (None when idle).
    brep_export: Option<BrepExport>,
    /// Message from the last completed export (shown in toolbar).
    brep_status: Option<String>,

    // ── B-Rep per-path edge fillet ───────────────────────────────────────────
    /// Apply BRepFilletAPI_MakeFillet to each path solid after sweeping.
    brep_fillet_enabled: bool,
    /// Per-path fillet radius in mm.
    brep_fillet_radius: f64,

    // ── B-Rep post-fuse solid edge fillet ────────────────────────────────────
    /// Apply BRepFilletAPI_MakeFillet to the final assembled solid after fuse.
    brep_solid_fillet_enabled: bool,
    /// Post-fuse fillet radius in mm.
    brep_solid_fillet_radius: f64,

    // ── Model transform ───────────────────────────────────────────────────────
    /// Rotation around X axis (degrees). Applied around the model's bbox center.
    transform_rx: f32,
    /// Rotation around Y axis (degrees).
    transform_ry: f32,
    /// Rotation around Z axis (degrees).
    transform_rz: f32,
    /// After rotation, translate so the lowest point sits at Z = 0.
    transform_place_on_bed: bool,
    /// After rotation, control where the model lands in XY.
    transform_xy: XyPlacement,

    // ── Material (PBR) ──────────────────────────────────────────────────────
    /// 0.0 = dielectric (plastic), 1.0 = conductor (metal).
    mat_metallic:  f32,
    /// 0.0 = mirror-like, 1.0 = fully diffuse.
    mat_roughness: f32,
    /// When true, `mat_color` overrides per-vertex filament colour.
    mat_color_override: bool,
    mat_color: Color32,

    // ── Theme ────────────────────────────────────────────────────────────────
    /// Active visual theme (light/dark, macOS Tahoe style).
    theme: Theme,

    // ── Scaffold generator ──────────────────────────────────────────────────
    /// Whether the right-side Scaffold panel is open.
    scaffold_open:   bool,
    /// Live-edited parameters for the next Generate click.
    scaffold_params: PShapeScaffoldParams,
    /// Last generation message (success summary or validation error).
    scaffold_status: Option<(bool, String)>,
}

impl Default for App {
    fn default() -> Self {
        Self {
            parsed:          None,
            parsed_original: None,
            mesh:            Arc::new((vec![], vec![])),
            dirty:           false,
            gpu_mesh:        None,
            camera:          Camera::new(Vec3::ZERO, 200.0),
            last_pos:        None,
            drag_button:     None,
            params:          TubeParams { diameter: 0.40, sides: 6, miter_limit: 3.0 },
            layer_min:       0,
            layer_max:       0,
            show_travel:     false,
            section_visible: [true; SectionType::COUNT],
            show_grid:       true,
            brep_preview:    false,
            brep_export:          None,
            brep_status:          None,
            brep_fillet_enabled:        false,
            brep_fillet_radius:         0.2,
            brep_solid_fillet_enabled:  false,
            brep_solid_fillet_radius:   0.1,
            transform_rx:           0.0,
            transform_ry:           0.0,
            transform_rz:           0.0,
            transform_place_on_bed: true,
            transform_xy:           XyPlacement::Corner,
            mat_metallic:        0.0,
            mat_roughness:       0.75,
            mat_color_override:  false,
            mat_color:           Color32::from_rgb(0xC0, 0xC8, 0xD8),
            theme:                  Theme::Dark,
            scaffold_open:   false,
            scaffold_params: PShapeScaffoldParams::default(),
            scaffold_status: None,
        }
    }
}

impl App {
    fn new(cc: &eframe::CreationContext<'_>) -> Self {
        if let Some(ws) = cc.wgpu_render_state.as_ref() {
            let mut r = ws.renderer.write();
            r.callback_resources
                .insert(GcodeRenderer::new(&ws.device, ws.target_format));
            r.callback_resources
                .insert(GridRenderer::new(&ws.device, ws.target_format, 10.0, 30));
        }

        // Install OS font + apply theme before the first frame so nothing flashes.
        let app = Self::default();
        theme::install_native_fonts(&cc.egui_ctx);
        theme::apply(&cc.egui_ctx, app.theme);
        app
    }

    // ── File I/O ─────────────────────────────────────────────────────────────

    fn open_file(&mut self) {
        let Some(path) = rfd::FileDialog::new()
            .add_filter("G-code", &["gcode", "gc", "g", "gco", "ngc"])
            .pick_file()
        else { return; };

        let Ok(text) = std::fs::read_to_string(&path) else { return; };
        let result   = gcode_parser::parse(&text);

        let bmin = Vec3::from(result.bounds_min);
        let bmax = Vec3::from(result.bounds_max);
        self.camera    = Camera::new(Vec3::from(result.center), bmax.distance(bmin) * 1.5);
        self.layer_min = 0;
        self.layer_max = result.layer_count.saturating_sub(1);

        // Store original so transforms can always start from clean data.
        self.parsed_original = Some(result.clone());
        self.parsed          = Some(result);

        // Reset transform angles to identity.
        self.transform_rx = 0.0;
        self.transform_ry = 0.0;
        self.transform_rz = 0.0;

        self.dirty = true;
    }

    // ── Model transform ──────────────────────────────────────────────────────

    /// Apply the current rotation angles to `parsed_original`, optionally
    /// place the result on Z = 0 and/or center it in XY, then update `parsed`.
    fn apply_transform(&mut self) {
        let Some(ref orig) = self.parsed_original else { return; };

        // Rotation around the original model's bounding-box center.
        let orig_center = Vec3::from(orig.center);

        // Build rotation matrix: Rz * Ry * Rx (X applied first).
        let rx = Mat4::from_rotation_x(self.transform_rx.to_radians());
        let ry = Mat4::from_rotation_y(self.transform_ry.to_radians());
        let rz = Mat4::from_rotation_z(self.transform_rz.to_radians());
        let rot = rz * ry * rx;

        let rotate_pt = |p: [f32; 3]| -> [f32; 3] {
            let local = Vec3::from(p) - orig_center;
            let r = rot.transform_vector3(local) + orig_center;
            r.to_array()
        };

        // Transform every segment.
        let new_segs: Vec<gcode_parser::Segment> = orig.segments.iter().map(|s| {
            gcode_parser::Segment {
                start: rotate_pt(s.start),
                end:   rotate_pt(s.end),
                ..*s
            }
        }).collect();

        // Recalculate bounds from extrusion segments only.
        let mut bmin = [f32::MAX; 3];
        let mut bmax = [f32::MIN; 3];
        for seg in &new_segs {
            if seg.is_extrusion {
                for (i, &v) in seg.end.iter().enumerate() {
                    if v < bmin[i] { bmin[i] = v; }
                    if v > bmax[i] { bmax[i] = v; }
                }
            }
        }
        if bmin[0] == f32::MAX { bmin = [0.0; 3]; bmax = [0.0; 3]; }

        // Translation vector.
        let (tx, ty) = match self.transform_xy {
            XyPlacement::Keep   => (0.0, 0.0),
            XyPlacement::Center => (-(bmin[0] + bmax[0]) * 0.5, -(bmin[1] + bmax[1]) * 0.5),
            XyPlacement::Corner => (-bmin[0], -bmin[1]),
        };
        let tz = if self.transform_place_on_bed { -bmin[2] } else { 0.0 };

        let translate = |p: [f32; 3]| -> [f32; 3] {
            [p[0] + tx, p[1] + ty, p[2] + tz]
        };

        let final_segs: Vec<gcode_parser::Segment> = new_segs.into_iter().map(|s| {
            gcode_parser::Segment {
                start: translate(s.start),
                end:   translate(s.end),
                ..s
            }
        }).collect();

        // Update bounds after translation.
        let t = [tx, ty, tz];
        for i in 0..3 {
            bmin[i] += t[i];
            bmax[i] += t[i];
        }
        let new_center = [
            (bmin[0] + bmax[0]) * 0.5,
            (bmin[1] + bmax[1]) * 0.5,
            (bmin[2] + bmax[2]) * 0.5,
        ];

        let new_result = gcode_parser::ParseResult {
            segments:    final_segs,
            layer_count: orig.layer_count,
            bounds_min:  bmin,
            bounds_max:  bmax,
            center:      new_center,
        };

        // Keep camera & layer range as-is so live slider updates don't
        // jump the viewport.  Users who want a fresh fit can hit "Origin".
        self.parsed = Some(new_result);
        self.dirty  = true;
    }

    /// Reset to original (no rotation, no translation).
    fn reset_transform(&mut self) {
        let Some(ref orig) = self.parsed_original else { return; };
        let bmin = Vec3::from(orig.bounds_min);
        let bmax = Vec3::from(orig.bounds_max);
        self.camera.fit_to_bounds(bmin, bmax);
        self.layer_min = 0;
        self.layer_max = orig.layer_count.saturating_sub(1);
        self.transform_rx = 0.0;
        self.transform_ry = 0.0;
        self.transform_rz = 0.0;
        self.parsed = Some(orig.clone());
        self.dirty  = true;
    }

    // ── Export ───────────────────────────────────────────────────────────────

    fn export_stl(&self) {
        if self.mesh.0.is_empty() { return; }
        let Some(path) = rfd::FileDialog::new()
            .add_filter("STL", &["stl"])
            .set_file_name("gcode_export.stl")
            .save_file()
        else { return; };

        if let Ok(f) = std::fs::File::create(&path) {
            let _ = export::write_stl(&mut BufWriter::new(f), &self.mesh.0, &self.mesh.1);
        }
    }

    fn export_step(&self) {
        if self.mesh.0.is_empty() { return; }
        let Some(path) = rfd::FileDialog::new()
            .add_filter("STEP", &["step", "stp"])
            .set_file_name("gcode_export.step")
            .save_file()
        else { return; };

        if let Ok(f) = std::fs::File::create(&path) {
            let _ = export::write_step(&mut BufWriter::new(f), &self.mesh.0, &self.mesh.1);
        }
    }

    fn export_obj(&self) {
        if self.mesh.0.is_empty() { return; }
        let Some(path) = rfd::FileDialog::new()
            .add_filter("OBJ", &["obj"])
            .set_file_name("gcode_export.obj")
            .save_file()
        else { return; };

        if let Ok(f) = std::fs::File::create(&path) {
            let _ = export::write_obj(&mut BufWriter::new(f), &self.mesh.0, &self.mesh.1);
        }
    }

    /// Launch a background B-Rep STEP export and store its progress handle.
    /// Returns immediately — the UI stays responsive.
    fn export_brep_step(&mut self, ctx: &egui::Context) {
        if self.brep_export.is_some() { return; }           // already running
        let Some(ref parsed) = self.parsed else { return; };

        let Some(path) = rfd::FileDialog::new()
            .add_filter("STEP", &["step", "stp"])
            .set_file_name("gcode_brep.step")
            .save_file()
        else { return; };

        let params = brep::BrepParams {
            radius:               (self.params.diameter as f64) / 2.0,
            simplify_eps:         0.0,
            fuse_mode:            brep::BrepFuseMode::PerPath,
            fillet_radius:        if self.brep_fillet_enabled { self.brep_fillet_radius } else { 0.0 },
            solid_fillet_radius:  if self.brep_solid_fillet_enabled { self.brep_solid_fillet_radius } else { 0.0 },
            ..brep::BrepParams::default()
        };

        let segments       = parsed.segments.clone();
        let layer_min      = self.layer_min;
        let layer_max      = self.layer_max;
        let section_visible = self.section_visible;

        // Shared state between this thread and the UI.
        let progress = Arc::new(brep::AtomicUsize::new(0));
        let result   = Arc::new(Mutex::new(None::<Result<String, String>>));

        let progress_t = Arc::clone(&progress);
        let result_t   = Arc::clone(&result);
        let ctx_t      = ctx.clone(); // cheap clone — just an Arc internally

        std::thread::spawn(move || {
            let toolpaths = brep::extract_toolpaths(
                &segments, layer_min, layer_max,
                params.simplify_eps, params.max_segments,
                Some(&section_visible),
            );

            let outcome: Result<String, String> = (|| {
                let f = std::fs::File::create(&path).map_err(|e| e.to_string())?;
                let mut w = BufWriter::new(f);
                let s = brep::write_brep_step(&mut w, &toolpaths, &params, &progress_t)
                    .map_err(|e| e.to_string())?;
                Ok(format!("{} тулпатей · {} тел · {} сегментов",
                    s.toolpaths, s.solids, s.segments))
            })();

            *result_t.lock().unwrap() = Some(outcome);
            ctx_t.request_repaint(); // wake the UI for the final update
        });

        self.brep_export = Some(BrepExport { progress, result });
        self.brep_status = None;
    }

    /// Poll the active export; clear it when done, schedule repaints while running.
    fn poll_brep_export(&mut self, ctx: &egui::Context) {
        let finished = {
            let Some(ref exp) = self.brep_export else { return; };
            // Try to pick up the result without blocking.
            exp.result.try_lock().ok()
                .and_then(|mut g| g.take())
        };

        if let Some(outcome) = finished {
            self.brep_status = Some(match outcome {
                Ok(msg)  => format!("✓ {msg}"),
                Err(msg) => format!("✗ {msg}"),
            });
            self.brep_export = None;
        } else {
            // Still running — repaint at ~20 fps to animate the progress bar.
            ctx.request_repaint_after(std::time::Duration::from_millis(50));
        }
    }

    // ── Mesh rebuild ─────────────────────────────────────────────────────────

    fn rebuild_mesh(&mut self) {
        if let Some(ref p) = self.parsed {
            let (verts, idxs) = if self.brep_preview {
                build_brep_preview_mesh(
                    &p.segments,
                    &self.params,
                    self.show_travel,
                    &self.section_visible,
                    self.layer_min,
                    self.layer_max,
                )
            } else {
                build_tube_mesh(
                    &p.segments,
                    &self.params,
                    self.show_travel,
                    &self.section_visible,
                    self.layer_min,
                    self.layer_max,
                )
            };
            self.mesh = Arc::new((verts, idxs));
        }
        self.dirty = false;
    }

    // ── Top toolbar ──────────────────────────────────────────────────────────

    fn show_toolbar(&mut self, ctx: &egui::Context, ui: &mut egui::Ui) {
        let p = Palette::for_theme(self.theme);
        ui.horizontal(|ui| {
            ui.label(RichText::new("View").small().color(p.fg_muted));
            if ui.small_button("ISO").clicked()    { self.camera.set_iso(); }
            if ui.small_button("Top").clicked()    { self.camera.set_top(); }
            if ui.small_button("Bottom").clicked() { self.camera.set_bottom(); }
            if ui.small_button("Front").clicked()  { self.camera.set_front(); }
            if ui.small_button("Back").clicked()   { self.camera.set_back(); }
            if ui.small_button("Right").clicked()  { self.camera.set_right(); }
            if ui.small_button("Left").clicked()   { self.camera.set_left(); }

            ui.separator();

            if ui.small_button("Fit").clicked() {
                if let Some(ref p) = self.parsed {
                    self.camera.fit_to_bounds(
                        Vec3::from(p.bounds_min),
                        Vec3::from(p.bounds_max),
                    );
                }
            }
            if ui.small_button("⌖ Origin").clicked() {
                self.camera.reset_to_origin();
            }

            ui.separator();
            // Scaffold generator toggle — opens the right side panel.
            ui.toggle_value(&mut self.scaffold_open, "⚙ Scaffold")
                .on_hover_text("Generate a parametric U-shape filament scaffold");

            ui.separator();
            ui.checkbox(&mut self.show_grid, "Grid");

            // B-Rep preview toggle — switches mesh generation to capsule-union
            // geometry (sphere at every joint + cylinder per segment) so the
            // viewport shows exactly what the STEP export will contain.
            let prev_brep = self.brep_preview;
            ui.add_space(4.0);
            ui.checkbox(&mut self.brep_preview, "B-Rep Preview")
                .on_hover_text(
                    "Show capsule-union geometry (sphere per joint + cylinder per segment).\n\
                     Identical to the B-Rep STEP solid — what you see = what SpaceClaim imports."
                );
            if self.brep_preview != prev_brep { self.dirty = true; }

            ui.separator();

            ui.label(RichText::new("Export").small().color(p.fg_muted));
            if ui.small_button("STL").clicked()  { self.export_stl(); }
            if ui.small_button("OBJ").clicked()  { self.export_obj(); }
            if ui.small_button("STEP").clicked() { self.export_step(); }

            // ── B-Rep per-path edge fillet ───────────────────────────────────
            ui.separator();
            ui.checkbox(&mut self.brep_fillet_enabled, "Fillet corners")
                .on_hover_text(
                    "Round edges of each individual path solid after sweeping.\n\
                     Uses BRepFilletAPI_MakeFillet on each swept tube separately."
                );
            if self.brep_fillet_enabled {
                ui.add(
                    egui::Slider::new(&mut self.brep_fillet_radius, 0.05..=2.0)
                        .text("R (mm)")
                        .step_by(0.05)
                        .clamp_to_range(true),
                )
                .on_hover_text("Per-path fillet radius in mm");
            }

            // ── B-Rep post-fuse solid edge fillet ────────────────────────────
            ui.checkbox(&mut self.brep_solid_fillet_enabled, "Solid fillet")
                .on_hover_text(
                    "Round all edges of the final assembled solid after fusing.\n\
                     BRepFilletAPI_MakeFillet applied post-fuse — the correct CAD\n\
                     operation for rounding scaffold structure corners."
                );
            if self.brep_solid_fillet_enabled {
                ui.add(
                    egui::Slider::new(&mut self.brep_solid_fillet_radius, 0.01..=1.0)
                        .text("R (mm)")
                        .step_by(0.01)
                        .clamp_to_range(true),
                )
                .on_hover_text("Post-fuse solid fillet radius in mm");
            }
            ui.separator();

            // B-Rep export: show progress bar while running, button when idle.
            if let Some(ref exp) = self.brep_export {
                let pct = exp.progress.load(Ordering::Relaxed) as f32 / 100.0;
                ui.add(
                    egui::ProgressBar::new(pct)
                        .desired_width(140.0)
                        .text(format!("B-Rep  {}%", (pct * 100.0) as u8))
                        .animate(true),
                );
            } else {
                if ui.small_button("B-Rep STEP")
                    .on_hover_text("Real CAD sweep-solid B-Rep (for SpaceClaim / FEM)")
                    .clicked()
                {
                    self.export_brep_step(ctx);
                }
                // Show result of last export (fades on next export start).
                if let Some(ref status) = self.brep_status {
                    ui.label(RichText::new(status).small().weak());
                }
            }

            // ── Material presets ─────────────────────────────────────────────
            ui.separator();
            ui.label(RichText::new("Material").small().color(p.fg_muted));

            // Preset buttons — each sets metallic + roughness
            let presets: &[(&str, f32, f32, &str)] = &[
                ("Matte",   0.0, 0.85, "Matte plastic / painted surface"),
                ("Satin",   0.0, 0.45, "Satin / semi-gloss plastic"),
                ("Gloss",   0.0, 0.12, "Glossy / polished plastic"),
                ("Metal",   1.0, 0.55, "Brushed / anodised metal"),
                ("Polish",  1.0, 0.08, "Polished / mirror metal"),
            ];
            for &(name, m, r, tip) in presets {
                let active = (self.mat_metallic - m).abs() < 0.01
                           && (self.mat_roughness - r).abs() < 0.01;
                let btn = egui::Button::new(RichText::new(name).small())
                    .selected(active);
                if ui.add(btn).on_hover_text(tip).clicked() {
                    self.mat_metallic  = m;
                    self.mat_roughness = r;
                }
            }

            ui.add(egui::Slider::new(&mut self.mat_roughness, 0.0..=1.0)
                .text("R")
                .step_by(0.01)
                .fixed_decimals(2)
                .clamp_to_range(true))
                .on_hover_text("Roughness  0 = mirror · 1 = fully diffuse");

            ui.add(egui::Slider::new(&mut self.mat_metallic, 0.0..=1.0)
                .text("M")
                .step_by(0.01)
                .fixed_decimals(2)
                .clamp_to_range(true))
                .on_hover_text("Metallic  0 = dielectric · 1 = metal");

            // Optional colour override
            ui.checkbox(&mut self.mat_color_override, "Color");
            if self.mat_color_override {
                ui.color_edit_button_srgba(&mut self.mat_color);
            }

            // ── Theme toggle (right-aligned) ─────────────────────────────────
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                let (glyph, tip) = if self.theme.is_dark() {
                    ("☀", "Switch to light theme")
                } else {
                    ("☾", "Switch to dark theme")
                };
                if ui.small_button(glyph).on_hover_text(tip).clicked() {
                    self.theme = self.theme.toggled();
                    theme::apply(ctx, self.theme);
                }
            });
        });
    }

    // ── Sidebar ──────────────────────────────────────────────────────────────

    fn show_sidebar(&mut self, ui: &mut egui::Ui) {
        let p = Palette::for_theme(self.theme);
        // Local helper for the small, all-caps section headers (Apple HIG style).
        let section_header = |ui: &mut egui::Ui, label: &str| {
            ui.label(
                RichText::new(label)
                    .small()
                    .color(p.fg_muted)
                    .strong(),
            );
            ui.add_space(2.0);
        };

        ui.add_space(6.0);

        section_header(ui, "FILE");
        if ui.button("  Open G-code…  ").clicked() { self.open_file(); }

        if let Some(ref p) = self.parsed {
            ui.add_space(10.0);
            ui.separator();
            ui.add_space(6.0);

            ui.label(format!("Layers   : {}", p.layer_count));
            ui.label(format!("Segments : {}", p.segments.len()));
            ui.label(format!("Triangles: {}", self.mesh.1.len() / 3));

            ui.add_space(10.0);
            ui.separator();
            ui.add_space(6.0);

            section_header(ui, "LAYERS");
            let max_l = p.layer_count.saturating_sub(1);
            let r1 = ui.add(
                egui::Slider::new(&mut self.layer_min, 0..=self.layer_max).text("From"),
            );
            let r2 = ui.add(
                egui::Slider::new(&mut self.layer_max, self.layer_min..=max_l).text("To"),
            );
            if r1.changed() || r2.changed() { self.dirty = true; }
        }

        ui.add_space(10.0);
        ui.separator();
        ui.add_space(6.0);

        section_header(ui, "FILAMENT");

        let rd = ui.add(
            egui::Slider::new(&mut self.params.diameter, 0.05..=3.0)
                .text("Diameter (mm)").step_by(0.05),
        );
        if rd.changed() { self.dirty = true; }

        let mut sides_i32 = self.params.sides as i32;
        let rs = ui.add(egui::Slider::new(&mut sides_i32, 3..=16).text("Sides"));
        if rs.changed() { self.params.sides = sides_i32 as u32; self.dirty = true; }

        if !self.brep_preview {
            let rm = ui.add(
                egui::Slider::new(&mut self.params.miter_limit, 1.0..=5.0)
                    .text("Corner sharpness").step_by(0.1),
            );
            if rm.changed() { self.dirty = true; }
            ui.add_space(4.0);
            ui.label(RichText::new("1 = bevel  ·  5 = sharp miter").small().weak());
        } else {
            ui.add_space(4.0);
            ui.label(RichText::new("Corners: spherical joints (B-Rep mode)").small().weak());
        }

        ui.add_space(10.0);
        ui.separator();
        ui.add_space(6.0);

        // ── TRANSFORM ────────────────────────────────────────────────────────
        section_header(ui, "TRANSFORM");
        ui.add_space(2.0);

        let model_loaded = self.parsed_original.is_some();

        // Rotation sliders — every change reapplies the transform live.
        ui.add_enabled_ui(model_loaded, |ui| {
            ui.label(RichText::new("Rotate (°)").small());

            let mut any = false;
            any |= ui.add(
                egui::Slider::new(&mut self.transform_rx, -180.0..=180.0)
                    .text("X").suffix("°").step_by(1.0),
            ).changed();
            any |= ui.add(
                egui::Slider::new(&mut self.transform_ry, -180.0..=180.0)
                    .text("Y").suffix("°").step_by(1.0),
            ).changed();
            any |= ui.add(
                egui::Slider::new(&mut self.transform_rz, -180.0..=180.0)
                    .text("Z").suffix("°").step_by(1.0),
            ).changed();

            // Quick-preset buttons — clicking jumps the angle AND reapplies.
            ui.add_space(2.0);
            ui.label(RichText::new("Quick presets:").small().weak());
            ui.horizontal_wrapped(|ui| {
                if ui.small_button("X +90°").clicked() { self.transform_rx = 90.0;  any = true; }
                if ui.small_button("X -90°").clicked() { self.transform_rx = -90.0; any = true; }
                if ui.small_button("X 180°").clicked() { self.transform_rx = 180.0; any = true; }
            });
            ui.horizontal_wrapped(|ui| {
                if ui.small_button("Y +90°").clicked() { self.transform_ry = 90.0;  any = true; }
                if ui.small_button("Y -90°").clicked() { self.transform_ry = -90.0; any = true; }
                if ui.small_button("Y 180°").clicked() { self.transform_ry = 180.0; any = true; }
            });
            ui.horizontal_wrapped(|ui| {
                if ui.small_button("Z +90°").clicked() { self.transform_rz = 90.0;  any = true; }
                if ui.small_button("Z -90°").clicked() { self.transform_rz = -90.0; any = true; }
                if ui.small_button("Z 180°").clicked() { self.transform_rz = 180.0; any = true; }
            });

            ui.add_space(4.0);
            any |= ui.checkbox(&mut self.transform_place_on_bed, "Place on bed (Z min → 0)")
                .on_hover_text("Translate so the model's lowest point sits at Z = 0")
                .changed();

            ui.add_space(2.0);
            ui.label(RichText::new("XY placement:").small());
            ui.horizontal(|ui| {
                any |= ui.radio_value(&mut self.transform_xy, XyPlacement::Corner, "Corner")
                    .on_hover_text("Move the bounding-box minimum corner to (0, 0)")
                    .changed();
                any |= ui.radio_value(&mut self.transform_xy, XyPlacement::Center, "Center")
                    .on_hover_text("Centre the bounding box at (0, 0)")
                    .changed();
                any |= ui.radio_value(&mut self.transform_xy, XyPlacement::Keep, "Keep")
                    .on_hover_text("Don't translate in XY")
                    .changed();
            });

            ui.add_space(4.0);
            if ui.button("Reset").clicked() {
                self.reset_transform();
            }

            if any { self.apply_transform(); }
        });

        ui.add_space(10.0);
        ui.separator();
        ui.add_space(6.0);

        if ui.checkbox(&mut self.show_travel, "Show travel moves").changed() {
            self.dirty = true;
        }

        ui.add_space(10.0);
        ui.separator();
        ui.add_space(6.0);

        section_header(ui, "SECTIONS");

        const SECTIONS: &[SectionType] = &[
            SectionType::Perimeter,
            SectionType::InnerPerimeter,
            SectionType::Bridge,
            SectionType::Infill,
            SectionType::SolidInfill,   // top/bottom solid caps
            SectionType::Support,
            SectionType::Skirt,
            SectionType::Brim,
            SectionType::Raft,
            SectionType::Unknown,
        ];

        for &sec in SECTIONS {
            let [r, g, b, _] = section_color(sec);
            let col = Color32::from_rgb(
                (r * 220.0) as u8,
                (g * 220.0) as u8,
                (b * 220.0) as u8,
            );
            if ui.checkbox(
                &mut self.section_visible[sec as usize],
                RichText::new(sec.label()).color(col),
            ).changed() {
                self.dirty = true;
            }
        }

        ui.add_space(10.0);
        ui.separator();
        ui.add_space(6.0);

        section_header(ui, "CONTROLS");
        ui.label(RichText::new("Left-drag : orbit").small().color(p.fg_muted));
        ui.label(RichText::new("Mid-drag  : pan").small().color(p.fg_muted));
        ui.label(RichText::new("Scroll    : zoom").small().color(p.fg_muted));
    }

    // ── Scaffold generator ──────────────────────────────────────────────────

    /// Run the generator with the current params; on success replace `parsed`
    /// (and `parsed_original`) so the entire existing pipeline — preview,
    /// transform, STL / OBJ / STEP / B-Rep STEP export — works on the result
    /// without further code changes.
    fn apply_scaffold(&mut self) {
        match generate_p_shape_scaffold(&self.scaffold_params) {
            Ok(result) => {
                let bmin = Vec3::from(result.bounds_min);
                let bmax = Vec3::from(result.bounds_max);
                self.camera = Camera::new(
                    Vec3::from(result.center),
                    bmax.distance(bmin) * 1.5,
                );
                self.layer_min = 0;
                self.layer_max = result.layer_count.saturating_sub(1);

                // Mirror filament diameter into the sweep params so the
                // viewport mesh and the B-Rep export reflect what the user
                // specified in the Scaffold panel.
                self.params.diameter = self.scaffold_params.filament_diameter;

                let segs = result.segments.len();
                self.scaffold_status = Some((
                    true,
                    format!(
                        "✓ {} segments, {} layers",
                        segs, result.layer_count,
                    ),
                ));

                self.parsed_original = Some(result.clone());
                self.parsed          = Some(result);

                // Reset transform angles — the scaffold is already in its
                // intended pose.
                self.transform_rx = 0.0;
                self.transform_ry = 0.0;
                self.transform_rz = 0.0;

                self.dirty = true;
            }
            Err(e) => {
                self.scaffold_status = Some((false, format!("✗ {e}")));
            }
        }
    }

    fn show_scaffold_panel(&mut self, ui: &mut egui::Ui) {
        let p_col = Palette::for_theme(self.theme);
        let header = |ui: &mut egui::Ui, label: &str| {
            ui.add_space(2.0);
            ui.label(RichText::new(label).small().color(p_col.fg_muted).strong());
            ui.add_space(2.0);
        };

        ui.add_space(4.0);
        ui.label(
            RichText::new("Scaffold Generator")
                .heading()
                .color(p_col.fg_primary),
        );
        ui.label(
            RichText::new("U-shaped filament lattice")
                .small()
                .color(p_col.fg_muted),
        );

        ui.add_space(6.0);
        ui.separator();

        let sp = &mut self.scaffold_params;

        header(ui, "STRUCTURE");
        egui::Grid::new("scaffold_structure_grid")
            .num_columns(2)
            .spacing([8.0, 4.0])
            .show(ui, |ui| {
                ui.label("Length, mm");
                ui.add(egui::DragValue::new(&mut sp.structure_length)
                    .speed(0.5).range(0.5_f32..=500.0));
                ui.end_row();

                ui.label("Width, mm");
                ui.add(egui::DragValue::new(&mut sp.structure_width)
                    .speed(0.5).range(0.5_f32..=500.0));
                ui.end_row();

                ui.label("Edge offset, mm");
                ui.add(egui::DragValue::new(&mut sp.edge_offset)
                    .speed(0.1).range(0.0_f32..=50.0));
                ui.end_row();
            });

        ui.add_space(6.0);
        header(ui, "FILAMENT");
        egui::Grid::new("scaffold_filament_grid")
            .num_columns(2)
            .spacing([8.0, 4.0])
            .show(ui, |ui| {
                ui.label("Diameter, mm");
                ui.add(egui::DragValue::new(&mut sp.filament_diameter)
                    .speed(0.01).range(0.05_f32..=5.0));
                ui.end_row();

                ui.label("Spacing, mm");
                ui.add(egui::DragValue::new(&mut sp.filament_spacing)
                    .speed(0.05).range(0.05_f32..=20.0));
                ui.end_row();
            });

        ui.add_space(6.0);
        header(ui, "LEG LENGTH");

        // ── Fit-to-structure: leg length auto = structure extent per orientation
        ui.checkbox(&mut sp.fit_to_structure, "Fit leg length to structure")
            .on_hover_text(
                "When on, each layer's serpentine legs span the full perpendicular\n\
                 structure extent so the orthogonal layer rests flush on top of its\n\
                 boundary (no protruding caps).  When off, use the manual value below.",
            );

        let fit = sp.fit_to_structure;
        egui::Grid::new("scaffold_leg_grid")
            .num_columns(2)
            .spacing([8.0, 4.0])
            .show(ui, |ui| {
                ui.add_enabled(!fit, egui::Label::new("Length, mm"));
                ui.add_enabled(
                    !fit,
                    egui::DragValue::new(&mut sp.u_shape_length)
                        .speed(0.1).range(0.1_f32..=500.0),
                );
                ui.end_row();
            });

        ui.add_space(6.0);
        header(ui, "LAYERS");
        egui::Grid::new("scaffold_layers_grid")
            .num_columns(2)
            .spacing([8.0, 4.0])
            .show(ui, |ui| {
                ui.label("Layer count");
                let mut lc = sp.layer_count as i32;
                if ui.add(egui::DragValue::new(&mut lc)
                    .speed(1).range(1..=500)).changed()
                {
                    sp.layer_count = lc as u32;
                }
                ui.end_row();

                ui.label("Layer spacing, mm");
                ui.add(egui::DragValue::new(&mut sp.layer_spacing)
                    .speed(0.01).range(0.01_f32..=20.0));
                ui.end_row();
            });

        ui.add_space(6.0);
        ui.checkbox(&mut sp.alternate_layer_rotation, "Alternate layer orientation (90°)");
        ui.checkbox(&mut sp.alternate_path_direction, "Alternate path direction (180°)");
        ui.checkbox(&mut sp.extend_leg_ends, "Extend serpentine end-caps to edge")
            .on_hover_text(
                "Push the two end points of each layer's snake outward by half a\n\
                 filament diameter so the round sweep caps sit flush with the\n\
                 scaffold's outer face (instead of stopping short by half a radius).",
            );

        // ── Live layout preview ─────────────────────────────────────────────
        ui.add_space(8.0);
        header(ui, "LAYOUT PREVIEW");
        let summary = compute_layout(sp);
        let warn = Color32::from_rgb(0xFF, 0x9F, 0x0A);
        let good = Color32::from_rgb(0x34, 0xC7, 0x59);
        let hint = |ui: &mut egui::Ui, text: String, ok: bool| {
            let col = if ok { p_col.fg_secondary } else { warn };
            ui.label(RichText::new(text).small().color(col));
        };
        hint(ui,
            format!(
                "Y-layer:  {} filaments, leg {:.2} mm, span {:.2}/{:.2} mm{}",
                summary.y_oriented.u_count,
                summary.y_oriented.u_length,
                summary.y_oriented.used_extent,
                summary.y_oriented.usable_extent,
                if summary.y_oriented.clean_tile { "  ✓" } else { "  ⚠ overhang" },
            ),
            summary.y_oriented.clean_tile,
        );
        if sp.alternate_layer_rotation {
            hint(ui,
                format!(
                    "X-layer:  {} filaments, leg {:.2} mm, span {:.2}/{:.2} mm{}",
                    summary.x_oriented.u_count,
                    summary.x_oriented.u_length,
                    summary.x_oriented.used_extent,
                    summary.x_oriented.usable_extent,
                    if summary.x_oriented.clean_tile { "  ✓" } else { "  ⚠ overhang" },
                ),
                summary.x_oriented.clean_tile,
            );
        }
        ui.label(
            RichText::new(format!(
                "Scaffold cube: {:.2} × {:.2} × {:.2} mm",
                sp.structure_length, sp.structure_width, summary.total_height,
            ))
            .small()
            .color(p_col.fg_secondary),
        );
        if summary.fully_clean {
            ui.label(RichText::new("Tiles cleanly").small().color(good));
        } else {
            ui.label(
                RichText::new(format!(
                    "Suggested pitch for clean tile: {:.3} mm",
                    summary.suggested_pitch,
                ))
                .small()
                .color(warn),
            );
        }

        ui.add_space(10.0);
        ui.separator();
        ui.add_space(6.0);

        ui.horizontal(|ui| {
            if ui.button(RichText::new("Generate").strong()).clicked() {
                self.apply_scaffold();
            }
            if ui.button("Suggest")
                .on_hover_text(
                    "Snap U-shape width and filament spacing to a value that tiles\n\
                     the structure exactly, and set layer spacing = filament diameter.",
                )
                .clicked()
            {
                snap_to_clean_tile(&mut self.scaffold_params);
            }
            if ui.button("Reset").clicked() {
                self.scaffold_params = PShapeScaffoldParams::default();
                self.scaffold_status = None;
            }
        });

        ui.add_space(8.0);
        if let Some((ok, msg)) = &self.scaffold_status {
            let col = if *ok { good } else { Color32::from_rgb(0xFF, 0x45, 0x3A) };
            ui.label(RichText::new(msg).small().color(col));
        }

        ui.add_space(8.0);
        ui.label(
            RichText::new("After generation, use the toolbar's Export STL / OBJ / STEP / B-Rep STEP buttons.")
                .small()
                .color(p_col.fg_muted),
        );
    }

    // ── Orientation gizmo ────────────────────────────────────────────────────
    //
    // Drawn as an egui overlay in the bottom-left corner of the 3D viewport.
    // Three coloured arrows represent world X / Y / Z.  Clicking an arrow tip
    // aligns the camera to that axis.

    fn draw_gizmo(&mut self, ui: &mut egui::Ui, rect: egui::Rect) {
        const RADIUS: f32  = 32.0;
        const STROKE: f32  = 2.5;
        const MARGIN: f32  = 14.0;
        const TIP_DOT: f32 = 5.0;
        const FONT_SZ: f32 = 12.0;

        let center = rect.left_bottom() + Vec2::new(MARGIN + RADIUS, -MARGIN - RADIUS);

        // View-rotation matrix (no translation, no projection).
        let aspect = rect.width() / rect.height().max(1.0);
        let view   = Mat4::look_at_rh(self.camera.eye(), self.camera.target, Vec3::Y);

        // Axis: (world direction, colour, label, preset fn index)
        let axes: &[(Vec3, Color32, &str, u8)] = &[
            (Vec3::X, Color32::from_rgb(220, 60,  60),  "+X", 0),
            (Vec3::Y, Color32::from_rgb(60,  200, 60),  "+Y", 1),
            (Vec3::Z, Color32::from_rgb(60,  120, 220), "+Z", 2),
        ];

        let painter = ui.painter_at(rect);

        // Background circle — theme-aware glassy backplate
        let plate = if self.theme.is_dark() {
            Color32::from_rgba_unmultiplied(20, 22, 30, 180)
        } else {
            Color32::from_rgba_unmultiplied(255, 255, 255, 200)
        };
        let plate_ring = if self.theme.is_dark() {
            Color32::from_rgba_unmultiplied(255, 255, 255, 24)
        } else {
            Color32::from_rgba_unmultiplied(0, 0, 0, 24)
        };
        painter.circle_filled(center, RADIUS + 4.0, plate);
        painter.circle_stroke(center, RADIUS + 4.0, Stroke::new(1.0, plate_ring));

        // Sort axes back-to-front so the closer ones draw on top
        let mut sorted_axes: Vec<_> = axes.iter().map(|(world, col, label, preset)| {
            let cam = view.transform_vector3(*world);
            let tip = center + Vec2::new(cam.x * RADIUS, -cam.y * RADIUS);
            let depth = cam.z;  // positive = behind camera
            (tip, *col, *label, *preset, depth)
        }).collect();
        sorted_axes.sort_by(|a, b| b.4.partial_cmp(&a.4).unwrap_or(std::cmp::Ordering::Equal));

        let mut tips = Vec::new();
        for (tip, col, label, preset, _) in &sorted_axes {
            let faded = Color32::from_rgba_unmultiplied(
                (col.r() as f32 * 0.45) as u8,
                (col.g() as f32 * 0.45) as u8,
                (col.b() as f32 * 0.45) as u8,
                200,
            );
            // Draw negative axis (faded, dashed-look via short segment)
            let neg = center - (*tip - center);
            painter.line_segment([center, neg], Stroke::new(STROKE * 0.5, faded));

            // Draw positive axis
            painter.line_segment([center, *tip], Stroke::new(STROKE, *col));
            painter.circle_filled(*tip, TIP_DOT, *col);

            // Label offset away from center
            let off_dir = (*tip - center).normalized();
            let label_pos = *tip + off_dir * (TIP_DOT + 3.0);
            painter.text(
                label_pos,
                egui::Align2::CENTER_CENTER,
                *label,
                egui::FontId::proportional(FONT_SZ),
                *col,
            );
            tips.push((*tip, *preset));
        }

        // Center dot
        let dot = if self.theme.is_dark() { Color32::WHITE } else { Color32::from_gray(40) };
        painter.circle_filled(center, 3.5, dot);

        // Click detection
        let gizmo_rect = egui::Rect::from_center_size(
            center, Vec2::splat((RADIUS + TIP_DOT + 6.0) * 2.0),
        );
        let resp = ui.interact(gizmo_rect, ui.id().with("gizmo"), Sense::click());
        if resp.clicked() {
            if let Some(pos) = resp.interact_pointer_pos() {
                let (_, preset) = tips
                    .iter()
                    .min_by(|(ta, _), (tb, _)| {
                        let da = (*ta - pos).length();
                        let db = (*tb - pos).length();
                        da.partial_cmp(&db).unwrap_or(std::cmp::Ordering::Equal)
                    })
                    .copied()
                    .unwrap_or((Pos2::ZERO, 255));

                match preset {
                    0 => self.camera.set_right(),
                    1 => self.camera.set_top(),
                    2 => self.camera.set_front(),
                    _ => {}
                }
            }
        }

        // Cursor: show hand when hovering the gizmo
        if resp.hovered() {
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        }

        let _ = aspect; // suppress unused warning
    }

    // ── 3D viewport ──────────────────────────────────────────────────────────

    fn show_viewport(
        &mut self,
        ui:        &mut egui::Ui,
        push_mesh: Option<Arc<(Vec<Vertex>, Vec<u32>)>>,
    ) {
        let rect     = ui.available_rect_before_wrap();
        let response = ui.allocate_rect(rect, Sense::drag());

        // Input handling
        let pointer = ui.input(|i| i.pointer.clone());
        let scroll  = ui.input(|i| i.raw_scroll_delta.y);
        if scroll != 0.0 && response.hovered() {
            self.camera.zoom(scroll / 60.0);
        }

        if let Some(pos) = pointer.interact_pos() {
            if response.drag_started() {
                self.last_pos    = Some(pos);
                self.drag_button = pointer
                    .button_down(egui::PointerButton::Middle)
                    .then_some(egui::PointerButton::Middle)
                    .or_else(|| {
                        pointer
                            .button_down(egui::PointerButton::Primary)
                            .then_some(egui::PointerButton::Primary)
                    });
            }
            if response.dragged() {
                if let Some(prev) = self.last_pos {
                    let (dx, dy) = (pos.x - prev.x, pos.y - prev.y);
                    match self.drag_button {
                        Some(egui::PointerButton::Middle)  => self.camera.pan(dx, dy),
                        Some(egui::PointerButton::Primary) => self.camera.orbit(dx, dy),
                        _ => {}
                    }
                }
                self.last_pos = Some(pos);
            }
        }
        if response.drag_stopped() {
            self.last_pos    = None;
            self.drag_button = None;
        }

        // Camera uniforms
        let aspect   = rect.width() / rect.height().max(1.0);
        let vp       = self.camera.view_proj(aspect).to_cols_array_2d();
        let pal = Palette::for_theme(self.theme);
        let mat_color_linear = if self.mat_color_override {
            Palette::to_linear(self.mat_color)
        } else {
            [0.0, 0.0, 0.0, 0.0]  // a=0 → shader uses per-vertex colour
        };
        let uniforms = Uniforms {
            view_proj:  vp,
            camera_pos: self.camera.eye().to_array(),
            _pad0:      0.0,
            // Key light from upper-right-front — normalize([0.3, 0.9, 0.6])
            light_dir:  [0.267_f32, 0.802, 0.534],
            _pad1:      0.0,
            bg_top:         Palette::to_linear(pal.bg_grad_top),
            bg_bottom:      Palette::to_linear(pal.bg_grad_bottom),
            material_color: mat_color_linear,
            metallic:       self.mat_metallic,
            roughness:      self.mat_roughness,
            _pad2:          0.0,
            _pad3:          0.0,
        };

        // Physical-pixel viewport for the wgpu render pass
        let ppp = ui.ctx().pixels_per_point();
        let viewport_px = [
            rect.left()  * ppp,
            rect.top()   * ppp,
            rect.width() * ppp,
            rect.height()* ppp,
        ];

        // Paint callback (renders into offscreen, then blits)
        let cb = egui_wgpu::Callback::new_paint_callback(
            rect,
            ViewerCallback {
                uniforms,
                new_mesh:    push_mesh,
                show_grid:   self.show_grid,
                viewport_px,
            },
        );
        ui.painter().add(cb);

        // "No file" hint
        if self.parsed.is_none() {
            let hint = Palette::for_theme(self.theme).fg_muted;
            ui.painter().text(
                rect.center(),
                egui::Align2::CENTER_CENTER,
                "Open a G-code file to start",
                egui::FontId::proportional(18.0),
                hint,
            );
        }

        // Orientation gizmo overlay (drawn last, on top of the 3D view)
        self.draw_gizmo(ui, rect);
    }
}

// ---------------------------------------------------------------------------
// eframe App
// ---------------------------------------------------------------------------

impl eframe::App for App {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        // Poll B-Rep export thread; schedules repaints while it's running.
        self.poll_brep_export(ctx);

        if self.dirty { self.rebuild_mesh(); }

        let push_mesh = match &self.gpu_mesh {
            Some(prev) if Arc::ptr_eq(prev, &self.mesh) => None,
            _ => {
                self.gpu_mesh = Some(Arc::clone(&self.mesh));
                Some(Arc::clone(&self.mesh))
            }
        };

        let t = self.theme;

        egui::TopBottomPanel::top("toolbar")
            .frame(theme::toolbar_frame(t))
            .show(ctx, |ui| { self.show_toolbar(ctx, ui); });

        egui::SidePanel::left("sidebar")
            .frame(theme::sidebar_frame(t))
            .resizable(false)
            // separator line uses noninteractive.bg_stroke (= our hairline colour)
            .min_width(270.0)
            .max_width(300.0)
            .show(ctx, |ui| {
                egui::ScrollArea::vertical().show(ui, |ui| {
                    self.show_sidebar(ui);
                });
            });

        if self.scaffold_open {
            egui::SidePanel::right("scaffold_panel")
                .frame(theme::sidebar_frame(t))
                .resizable(false)
                .min_width(280.0)
                .max_width(310.0)
                .show(ctx, |ui| {
                    egui::ScrollArea::vertical().show(ui, |ui| {
                        self.show_scaffold_panel(ui);
                    });
                });
        }

        egui::CentralPanel::default()
            .frame(theme::viewport_frame(t))
            .show(ctx, |ui| {
                self.show_viewport(ui, push_mesh);
            });
    }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

fn main() -> eframe::Result<()> {
    env_logger::init();

    eframe::run_native(
        "G-code Viewer",
        eframe::NativeOptions {
            viewport: egui::ViewportBuilder::default()
                .with_inner_size(Vec2::new(1280.0, 800.0))
                .with_title("G-code Viewer"),
            renderer: eframe::Renderer::Wgpu,
            ..Default::default()
        },
        Box::new(|cc| Ok(Box::new(App::new(cc)))),
    )
}
