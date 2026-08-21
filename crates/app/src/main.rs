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
// Inspector tabs — top-of-sidebar segmented control.
// ---------------------------------------------------------------------------

#[derive(Copy, Clone, PartialEq, Eq)]
enum SidebarTab {
    File,
    Look,
    Model,
    Layers,
    Export,
    Scaffold,
}

impl SidebarTab {
    fn label(self) -> &'static str {
        match self {
            SidebarTab::File     => "File",
            SidebarTab::Look     => "Appearance",
            SidebarTab::Model    => "Geometry",
            SidebarTab::Layers   => "Layers",
            SidebarTab::Export   => "Export",
            SidebarTab::Scaffold => "Scaffold Builder",
        }
    }
}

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

    /// "Combine": fuse all filament solids into ONE watertight B-Rep on export
    /// (analytic Boolean union).  When off, each path is exported as its own
    /// overlapping solid.
    brep_combine: bool,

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
    /// Live-edited parameters for the next Generate click.
    scaffold_params: PShapeScaffoldParams,
    /// Last generation message (success summary or validation error).
    scaffold_status: Option<(bool, String)>,

    // ── UI ──────────────────────────────────────────────────────────────────
    /// Currently active inspector tab.
    active_tab: SidebarTab,
    /// Source file name (or "Scaffold" after generation).  Used by the top
    /// bar and status bar so the user always knows what's loaded.
    file_name: Option<String>,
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
            brep_combine:         true,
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
            scaffold_params: PShapeScaffoldParams::default(),
            scaffold_status: None,
            active_tab:      SidebarTab::File,
            file_name:       None,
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

        // Capture filename for the top / status bar
        self.file_name = path.file_name()
            .and_then(|n| n.to_str())
            .map(|s| s.to_owned());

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
            // "Combine" → analytic Boolean union into one watertight solid.
            fuse_layers:          self.brep_combine,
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

    // ── Top bar (app brand · filename · view group) ─────────────────────────

    fn show_topbar(&mut self, _ctx: &egui::Context, ui: &mut egui::Ui) {
        let p = Palette::for_theme(self.theme);
        ui.horizontal(|ui| {
            // App brand mark — bullet acts as a logo dot
            ui.label(RichText::new("●").color(p.accent).size(14.0));
            ui.add_space(2.0);
            ui.label(
                RichText::new("DIW Forge")
                    .strong()
                    .size(14.0)
                    .color(p.fg_primary),
            );

            // Filename pill — shows what's currently loaded
            if let Some(ref name) = self.file_name {
                ui.add_space(10.0);
                // Truncate long names so the bar doesn't blow up
                let display = if name.chars().count() > 42 {
                    let chunk: String = name.chars().take(40).collect();
                    format!("{chunk}…")
                } else {
                    name.clone()
                };
                egui::Frame::none()
                    .fill(p.bg_card)
                    .stroke(Stroke::new(1.0, p.border))
                    .rounding(egui::Rounding::same(6.0))
                    .inner_margin(egui::Margin::symmetric(8.0, 3.0))
                    .show(ui, |ui| {
                        ui.label(
                            RichText::new(display)
                                .size(12.0)
                                .color(p.fg_secondary),
                        );
                    });
            }

            // Right side: view-preset segmented group + Fit
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                // Fit always visible (action, not a preset)
                if ui.button(RichText::new("Fit").size(12.0))
                    .on_hover_text("Frame the model in view")
                    .clicked()
                {
                    if let Some(ref pa) = self.parsed {
                        self.camera.fit_to_bounds(
                            Vec3::from(pa.bounds_min),
                            Vec3::from(pa.bounds_max),
                        );
                    }
                }

                ui.add_space(6.0);

                // View presets — drawn as a single segmented pill group
                egui::Frame::none()
                    .fill(p.bg_card)
                    .stroke(Stroke::new(1.0, p.border))
                    .rounding(egui::Rounding::same(7.0))
                    .inner_margin(egui::Margin::same(2.0))
                    .show(ui, |ui| {
                        ui.horizontal(|ui| {
                            ui.spacing_mut().item_spacing.x = 1.0;
                            ui.spacing_mut().button_padding = egui::vec2(8.0, 4.0);
                            // Drawn right-to-left in parent layout
                            Self::seg_button(ui, "Right", &p, || self.camera.set_right());
                            Self::seg_button(ui, "Front", &p, || self.camera.set_front());
                            Self::seg_button(ui, "Top",   &p, || self.camera.set_top());
                            Self::seg_button(ui, "ISO",   &p, || self.camera.set_iso());
                        });
                    });
            });
        });
    }

    /// Flat, tight-padding button used inside the view-preset pill group.
    fn seg_button(ui: &mut egui::Ui, label: &str, p: &Palette, mut on_click: impl FnMut()) {
        let btn = egui::Button::new(
            RichText::new(label).size(12.0).color(p.fg_secondary),
        )
        .fill(Color32::TRANSPARENT)
        .stroke(Stroke::NONE)
        .rounding(egui::Rounding::same(5.0));
        if ui.add(btn).clicked() { on_click(); }
    }

    // ── Status bar (bottom) ─────────────────────────────────────────────────

    fn show_statusbar(&mut self, ui: &mut egui::Ui) {
        let p = Palette::for_theme(self.theme);
        ui.horizontal(|ui| {
            // Left cluster: status dot · filename · stats
            if let Some(ref parsed) = self.parsed {
                ui.label(RichText::new("●").color(p.success).size(10.0));
                if let Some(ref name) = self.file_name {
                    ui.label(
                        RichText::new(name)
                            .size(12.0)
                            .color(p.fg_primary)
                            .strong(),
                    );
                    ui.label(RichText::new("·").color(p.fg_muted));
                }
                ui.label(
                    RichText::new(format!(
                        "{}  layers   ·   {}  segs   ·   {}  tri",
                        parsed.layer_count,
                        Self::fmt_count(parsed.segments.len()),
                        Self::fmt_count(self.mesh.1.len() / 3),
                    ))
                    .small()
                    .color(p.fg_secondary),
                );
            } else {
                ui.label(RichText::new("○").color(p.fg_muted).size(10.0));
                ui.label(
                    RichText::new("No file loaded — open a G-code or generate a scaffold")
                        .small()
                        .color(p.fg_muted),
                );
            }

            // Right cluster: render-mode badge · B-Rep status
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                // Render-pipeline badge (subtle pill)
                egui::Frame::none()
                    .fill(p.bg_card)
                    .stroke(Stroke::new(1.0, p.border))
                    .rounding(egui::Rounding::same(5.0))
                    .inner_margin(egui::Margin::symmetric(6.0, 1.0))
                    .show(ui, |ui| {
                        ui.label(
                            RichText::new("PBR · MSAA ×4 · wgpu")
                                .size(10.0)
                                .color(p.fg_muted),
                        );
                    });

                if let Some(ref exp) = self.brep_export {
                    let pct = exp.progress.load(Ordering::Relaxed) as f32 / 100.0;
                    ui.add_space(10.0);
                    ui.label(
                        RichText::new(format!("B-Rep export  {}%", (pct * 100.0) as u8))
                            .small()
                            .color(p.accent)
                            .strong(),
                    );
                } else if let Some(ref s) = self.brep_status {
                    ui.add_space(10.0);
                    let col = if s.starts_with('✓') { p.success } else { p.error };
                    ui.label(RichText::new(s).small().color(col));
                }
            });
        });
    }

    /// Format a number with K / M suffix once it crosses the thresholds.
    fn fmt_count(n: usize) -> String {
        if      n >= 1_000_000 { format!("{:.1}M", n as f32 / 1_000_000.0) }
        else if n >= 1_000     { format!("{:.1}K", n as f32 / 1_000.0) }
        else                   { format!("{n}") }
    }

    // ── Activity bar (vertical icon strip — VS-Code/Linear pattern) ─────────

    fn show_activity_bar(&mut self, ctx: &egui::Context, ui: &mut egui::Ui) {
        let p = Palette::for_theme(self.theme);

        // Tab metadata: (variant, icon-glyph, short label, tooltip)
        const TABS: &[(SidebarTab, &str, &str, &str)] = &[
            (SidebarTab::File,     "▤", "File",   "Open a G-code file · inspect stats"),
            (SidebarTab::Look,     "◐", "Look",   "Material · render · display options"),
            (SidebarTab::Model,    "⬡", "Model",  "Tube geometry · transform"),
            (SidebarTab::Layers,   "≡", "Layers", "Layer range · section filters"),
            (SidebarTab::Export,   "↗", "Export", "STL · OBJ · STEP · B-Rep CAD"),
            (SidebarTab::Scaffold, "⬢", "Build",  "Parametric scaffold generator"),
        ];

        ui.vertical(|ui| {
            ui.spacing_mut().item_spacing.y = 2.0;
            for &(tab, icon, label, tip) in TABS {
                let active = self.active_tab == tab;
                if Self::activity_button(ui, icon, label, active, &p)
                    .on_hover_text(tip)
                    .clicked()
                {
                    self.active_tab = tab;
                }
            }

            // Push theme toggle to bottom
            ui.allocate_space(egui::vec2(0.0, ui.available_height() - 56.0));

            // Theme toggle as a smaller activity item
            let (glyph, label, tip) = if self.theme.is_dark() {
                ("☀", "Light", "Switch to light theme")
            } else {
                ("☾", "Dark", "Switch to dark theme")
            };
            if Self::activity_button(ui, glyph, label, false, &p)
                .on_hover_text(tip)
                .clicked()
            {
                self.theme = self.theme.toggled();
                theme::apply(ctx, self.theme);
            }
        });
    }

    /// Single activity-bar entry — icon stacked over a tiny label, with an
    /// accent left-bar + tinted background when active.  Returns the Response
    /// so callers can chain `.on_hover_text(...)`.
    fn activity_button(
        ui:     &mut egui::Ui,
        icon:   &str,
        label:  &str,
        active: bool,
        p:      &Palette,
    ) -> egui::Response {
        let size = egui::vec2(60.0, 54.0);
        let (rect, resp) = ui.allocate_exact_size(size, Sense::click());
        let painter = ui.painter();

        // Background fill (active or hovered)
        if active {
            painter.rect_filled(
                rect.shrink(4.0),
                egui::Rounding::same(8.0),
                p.accent_soft,
            );
        } else if resp.hovered() {
            painter.rect_filled(
                rect.shrink(4.0),
                egui::Rounding::same(8.0),
                p.bg_card_hover,
            );
        }

        // Active left-accent rail
        if active {
            let rail = egui::Rect::from_min_max(
                rect.left_top() + egui::vec2(0.0, 10.0),
                rect.left_bottom() + egui::vec2(3.0, -10.0),
            );
            painter.rect_filled(rail, egui::Rounding::same(2.0), p.accent);
        }

        let icon_color  = if active { p.accent } else { p.fg_secondary };
        let label_color = if active { p.fg_primary } else { p.fg_muted };

        painter.text(
            rect.center() + egui::vec2(0.0, -8.0),
            egui::Align2::CENTER_CENTER,
            icon,
            egui::FontId::proportional(18.0),
            icon_color,
        );
        painter.text(
            rect.center() + egui::vec2(0.0, 14.0),
            egui::Align2::CENTER_CENTER,
            label,
            egui::FontId::proportional(10.0),
            label_color,
        );

        if resp.hovered() {
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        }
        resp
    }

    // ── Inspector content (right of activity bar) ───────────────────────────

    fn show_inspector(&mut self, ctx: &egui::Context, ui: &mut egui::Ui) {
        let p = Palette::for_theme(self.theme);
        egui::Frame::none()
            .inner_margin(egui::Margin::symmetric(12.0, 12.0))
            .show(ui, |ui| {
                // Heading for the active tab — gives content area context
                ui.label(
                    RichText::new(self.active_tab.label())
                        .heading()
                        .color(p.fg_primary),
                );
                ui.add_space(4.0);
                ui.label(
                    RichText::new(self.tab_subtitle())
                        .small()
                        .color(p.fg_muted),
                );
                ui.add_space(12.0);

                egui::ScrollArea::vertical()
                    .auto_shrink([false; 2])
                    .show(ui, |ui| {
                        match self.active_tab {
                            SidebarTab::File     => self.tab_file(ui, &p),
                            SidebarTab::Look     => self.tab_look(ui, &p),
                            SidebarTab::Model    => self.tab_model(ui, &p),
                            SidebarTab::Layers   => self.tab_layers(ui, &p),
                            SidebarTab::Export   => self.tab_export(ctx, ui, &p),
                            SidebarTab::Scaffold => self.tab_scaffold(ui, &p),
                        }
                    });
            });
    }

    fn tab_subtitle(&self) -> &'static str {
        match self.active_tab {
            SidebarTab::File     => "Open files and inspect counts",
            SidebarTab::Look     => "Material · display · render options",
            SidebarTab::Model    => "Geometry · transform · placement",
            SidebarTab::Layers   => "Range slider and section filters",
            SidebarTab::Export   => "Triangle mesh and CAD B-Rep formats",
            SidebarTab::Scaffold => "Parametric U-shape filament lattice",
        }
    }

    /// Reusable card container — title + content in a rounded surface.
    fn card<R>(
        ui: &mut egui::Ui,
        theme: Theme,
        title: Option<&str>,
        add_contents: impl FnOnce(&mut egui::Ui) -> R,
    ) -> R {
        let p = Palette::for_theme(theme);
        let result = theme::card_frame(theme).show(ui, |ui| {
            if let Some(t) = title {
                ui.label(
                    RichText::new(t)
                        .size(11.0)
                        .color(p.fg_muted)
                        .strong(),
                );
                ui.add_space(8.0);
            }
            add_contents(ui)
        }).inner;
        ui.add_space(8.0);
        result
    }

    fn primary_button(ui: &mut egui::Ui, label: &str, p: &Palette) -> egui::Response {
        ui.add(
            egui::Button::new(
                RichText::new(label)
                    .color(p.fg_on_accent)
                    .strong()
                    .size(13.0),
            )
            .fill(p.accent)
            .stroke(Stroke::NONE)
            .min_size(egui::vec2(0.0, 32.0))
            .rounding(egui::Rounding::same(8.0)),
        )
    }

    // ── Tab: File ────────────────────────────────────────────────────────────

    fn tab_file(&mut self, ui: &mut egui::Ui, p: &Palette) {
        let t = self.theme;

        // Open file card
        Self::card(ui, t, Some("FILE"), |ui| {
            if Self::primary_button(ui, "Open G-code…", p).clicked() {
                self.open_file();
            }
        });

        // Stats card — only when a file is loaded
        if let Some(ref parsed) = self.parsed {
            let layer_count = parsed.layer_count;
            let segments = parsed.segments.len();
            let triangles = self.mesh.1.len() / 3;
            Self::card(ui, t, Some("STATISTICS"), |ui| {
                Self::stat_row(ui, "Layers",     &format!("{layer_count}"), p);
                Self::stat_row(ui, "Segments",   &format!("{segments}"), p);
                Self::stat_row(ui, "Triangles",  &format!("{triangles}"), p);
            });
        }

        // Controls hint card
        Self::card(ui, t, Some("MOUSE"), |ui| {
            Self::stat_row(ui, "Orbit",  "Left drag", p);
            Self::stat_row(ui, "Pan",    "Middle drag", p);
            Self::stat_row(ui, "Zoom",   "Scroll", p);
        });
    }

    fn stat_row(ui: &mut egui::Ui, label: &str, value: &str, p: &Palette) {
        ui.horizontal(|ui| {
            ui.label(RichText::new(label).small().color(p.fg_muted));
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                ui.label(
                    RichText::new(value)
                        .small()
                        .color(p.fg_primary),
                );
            });
        });
    }

    // ── Tab: Look (material + display) ──────────────────────────────────────

    fn tab_look(&mut self, ui: &mut egui::Ui, p: &Palette) {
        let t = self.theme;

        // Material presets card
        Self::card(ui, t, Some("MATERIAL PRESET"), |ui| {
            let presets: &[(&str, f32, f32, &str)] = &[
                ("Matte",  0.0, 0.85, "Painted / matte plastic"),
                ("Satin",  0.0, 0.45, "Semi-gloss plastic"),
                ("Gloss",  0.0, 0.12, "Polished plastic"),
                ("Metal",  1.0, 0.55, "Brushed metal"),
                ("Polish", 1.0, 0.08, "Mirror-finish metal"),
            ];

            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing.x = 4.0;
                for &(name, m, r, tip) in presets {
                    let active = (self.mat_metallic - m).abs() < 0.01
                              && (self.mat_roughness - r).abs() < 0.01;
                    let text = if active {
                        RichText::new(name).color(p.fg_on_accent).size(12.0).strong()
                    } else {
                        RichText::new(name).color(p.fg_secondary).size(12.0)
                    };
                    let btn = egui::Button::new(text)
                        .fill(if active { p.accent } else { p.bg_card_hover })
                        .stroke(Stroke::NONE)
                        .rounding(egui::Rounding::same(6.0));
                    if ui.add(btn).on_hover_text(tip).clicked() {
                        self.mat_metallic  = m;
                        self.mat_roughness = r;
                    }
                }
            });
        });

        // Fine-tune material card
        Self::card(ui, t, Some("FINE TUNE"), |ui| {
            ui.add(
                egui::Slider::new(&mut self.mat_roughness, 0.0..=1.0)
                    .text("Roughness")
                    .step_by(0.01)
                    .fixed_decimals(2)
                    .clamp_to_range(true),
            );
            ui.add(
                egui::Slider::new(&mut self.mat_metallic, 0.0..=1.0)
                    .text("Metallic")
                    .step_by(0.01)
                    .fixed_decimals(2)
                    .clamp_to_range(true),
            );
            ui.add_space(4.0);

            ui.horizontal(|ui| {
                ui.checkbox(&mut self.mat_color_override, "Override color");
                if self.mat_color_override {
                    ui.color_edit_button_srgba(&mut self.mat_color);
                }
            });
        });

        // Display options card
        Self::card(ui, t, Some("DISPLAY"), |ui| {
            ui.checkbox(&mut self.show_grid, "Show grid");

            let prev_brep = self.brep_preview;
            ui.checkbox(&mut self.brep_preview, "B-Rep preview")
                .on_hover_text(
                    "Show capsule-union geometry (sphere at every joint + cylinder per\n\
                     segment) — identical to the B-Rep STEP solid.",
                );
            if self.brep_preview != prev_brep { self.dirty = true; }

            if ui.checkbox(&mut self.show_travel, "Show travel moves").changed() {
                self.dirty = true;
            }
        });
    }

    // ── Tab: Model (geometry + transform) ───────────────────────────────────

    fn tab_model(&mut self, ui: &mut egui::Ui, p: &Palette) {
        let t = self.theme;

        Self::card(ui, t, Some("FILAMENT TUBE"), |ui| {
            let rd = ui.add(
                egui::Slider::new(&mut self.params.diameter, 0.05..=3.0)
                    .text("Diameter, mm")
                    .step_by(0.05),
            );
            if rd.changed() { self.dirty = true; }

            let mut sides_i32 = self.params.sides as i32;
            let rs = ui.add(
                egui::Slider::new(&mut sides_i32, 3..=16).text("Sides"),
            );
            if rs.changed() {
                self.params.sides = sides_i32 as u32;
                self.dirty = true;
            }

            if !self.brep_preview {
                let rm = ui.add(
                    egui::Slider::new(&mut self.params.miter_limit, 1.0..=5.0)
                        .text("Corner sharpness")
                        .step_by(0.1),
                );
                if rm.changed() { self.dirty = true; }
                ui.label(
                    RichText::new("1 = bevel  ·  5 = sharp miter")
                        .small()
                        .color(p.fg_muted),
                );
            } else {
                ui.label(
                    RichText::new("B-Rep preview uses continuous tube rings")
                        .small()
                        .color(p.fg_muted),
                );
            }
        });

        let model_loaded = self.parsed_original.is_some();
        Self::card(ui, t, Some("TRANSFORM"), |ui| {
            ui.add_enabled_ui(model_loaded, |ui| {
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

                ui.add_space(6.0);
                ui.label(
                    RichText::new("Quick rotations")
                        .small()
                        .color(p.fg_muted),
                );

                ui.horizontal_wrapped(|ui| {
                    ui.spacing_mut().item_spacing.x = 4.0;
                    if ui.small_button("X+90°").clicked() { self.transform_rx = 90.0;  any = true; }
                    if ui.small_button("X−90°").clicked() { self.transform_rx = -90.0; any = true; }
                    if ui.small_button("Y+90°").clicked() { self.transform_ry = 90.0;  any = true; }
                    if ui.small_button("Y−90°").clicked() { self.transform_ry = -90.0; any = true; }
                    if ui.small_button("Z+90°").clicked() { self.transform_rz = 90.0;  any = true; }
                    if ui.small_button("Z−90°").clicked() { self.transform_rz = -90.0; any = true; }
                });

                ui.add_space(8.0);
                any |= ui.checkbox(&mut self.transform_place_on_bed, "Place on bed (Z min → 0)")
                    .on_hover_text("Translate so the model's lowest point sits at Z = 0")
                    .changed();

                ui.add_space(4.0);
                ui.label(
                    RichText::new("XY placement")
                        .small()
                        .color(p.fg_muted),
                );
                ui.horizontal(|ui| {
                    any |= ui.radio_value(&mut self.transform_xy, XyPlacement::Corner, "Corner").changed();
                    any |= ui.radio_value(&mut self.transform_xy, XyPlacement::Center, "Center").changed();
                    any |= ui.radio_value(&mut self.transform_xy, XyPlacement::Keep,   "Keep").changed();
                });

                ui.add_space(8.0);
                if ui.button(RichText::new("Reset transform").small()).clicked() {
                    self.reset_transform();
                }

                if any { self.apply_transform(); }
            });
        });
    }

    // ── Tab: Layers ─────────────────────────────────────────────────────────

    fn tab_layers(&mut self, ui: &mut egui::Ui, p: &Palette) {
        let t = self.theme;

        if let Some(ref parsed) = self.parsed {
            let max_l = parsed.layer_count.saturating_sub(1);
            Self::card(ui, t, Some("LAYER RANGE"), |ui| {
                let r1 = ui.add(
                    egui::Slider::new(&mut self.layer_min, 0..=self.layer_max).text("From"),
                );
                let r2 = ui.add(
                    egui::Slider::new(&mut self.layer_max, self.layer_min..=max_l).text("To"),
                );
                if r1.changed() || r2.changed() { self.dirty = true; }

                ui.add_space(4.0);
                ui.label(
                    RichText::new(format!("{} / {} layers visible",
                        self.layer_max - self.layer_min + 1, parsed.layer_count))
                        .small()
                        .color(p.fg_muted),
                );
            });
        } else {
            Self::card(ui, t, None, |ui| {
                ui.label(
                    RichText::new("Load a G-code file first.")
                        .small()
                        .color(p.fg_muted),
                );
            });
        }

        Self::card(ui, t, Some("SECTION FILTERS"), |ui| {
            const SECTIONS: &[SectionType] = &[
                SectionType::Perimeter,
                SectionType::InnerPerimeter,
                SectionType::Bridge,
                SectionType::Infill,
                SectionType::SolidInfill,
                SectionType::Support,
                SectionType::Skirt,
                SectionType::Brim,
                SectionType::Raft,
                SectionType::Unknown,
            ];

            // Bulk action row
            ui.horizontal(|ui| {
                if ui.small_button("All").clicked() {
                    for &sec in SECTIONS { self.section_visible[sec as usize] = true; }
                    self.dirty = true;
                }
                if ui.small_button("None").clicked() {
                    for &sec in SECTIONS { self.section_visible[sec as usize] = false; }
                    self.dirty = true;
                }
                if ui.small_button("Invert").clicked() {
                    for &sec in SECTIONS {
                        let i = sec as usize;
                        self.section_visible[i] = !self.section_visible[i];
                    }
                    self.dirty = true;
                }
            });
            ui.add_space(8.0);

            // Coloured chip toggles — visual + tactile
            ui.horizontal_wrapped(|ui| {
                ui.spacing_mut().item_spacing = egui::vec2(5.0, 5.0);
                for &sec in SECTIONS {
                    let visible = self.section_visible[sec as usize];
                    let [cr, cg, cb, _] = section_color(sec);
                    let col = Color32::from_rgb(
                        (cr * 255.0) as u8,
                        (cg * 255.0) as u8,
                        (cb * 255.0) as u8,
                    );

                    let bg = if visible {
                        // Mix section colour with card bg for a tinted pill
                        Color32::from_rgba_unmultiplied(col.r(), col.g(), col.b(),
                            if t.is_dark() { 50 } else { 35 })
                    } else {
                        Color32::TRANSPARENT
                    };
                    let stroke_col = if visible { col } else { p.border };
                    let label_col  = if visible { p.fg_primary } else { p.fg_muted };

                    let btn = egui::Button::new(
                        RichText::new(sec.label())
                            .size(11.0)
                            .color(label_col),
                    )
                    .fill(bg)
                    .stroke(Stroke::new(1.0, stroke_col))
                    .rounding(egui::Rounding::same(12.0));

                    if ui.add(btn).clicked() {
                        self.section_visible[sec as usize] = !visible;
                        self.dirty = true;
                    }
                }
            });
        });
    }

    // ── Tab: Export ─────────────────────────────────────────────────────────

    fn tab_export(&mut self, ctx: &egui::Context, ui: &mut egui::Ui, p: &Palette) {
        let t = self.theme;

        Self::card(ui, t, Some("MESH EXPORT"), |ui| {
            ui.horizontal(|ui| {
                if ui.button("Export STL").clicked() { self.export_stl(); }
                if ui.button("Export OBJ").clicked() { self.export_obj(); }
                if ui.button("Export STEP").clicked() { self.export_step(); }
            });
            ui.label(
                RichText::new("Triangle mesh from the live viewport — no CAD topology.")
                    .small()
                    .color(p.fg_muted),
            );
        });

        Self::card(ui, t, Some("B-REP STEP (CAD)"), |ui| {
            let c1 = ui.checkbox(&mut self.brep_fillet_enabled, "Fillet per-path corners")
                .on_hover_text(
                    "Round the path centre-line before sweeping the filament profile."
                );
            if c1.changed() { self.dirty = true; }
            if self.brep_fillet_enabled {
                let s1 = ui.add(
                    egui::Slider::new(&mut self.brep_fillet_radius, 0.05..=2.0)
                        .text("Radius, mm")
                        .step_by(0.05)
                        .clamp_to_range(true),
                );
                if s1.changed() { self.dirty = true; }
            }

            ui.add_space(4.0);
            ui.checkbox(&mut self.brep_solid_fillet_enabled, "Fillet final solid")
                .on_hover_text(
                    "Round all edges of the fused solid — proper CAD operation for\n\
                     scaffold structure corners.",
                );
            if self.brep_solid_fillet_enabled {
                ui.add(
                    egui::Slider::new(&mut self.brep_solid_fillet_radius, 0.01..=1.0)
                        .text("Radius, mm")
                        .step_by(0.01)
                        .clamp_to_range(true),
                );
            }

            ui.add_space(8.0);
            ui.checkbox(&mut self.brep_combine, "Combine (fuse into one solid)")
                .on_hover_text(
                    "Analytic Boolean union: stitch all overlapping filament solids\n\
                     into ONE watertight B-Rep on export.  Off = each path is its\n\
                     own overlapping solid.",
                );
            ui.add_space(4.0);
            if let Some(ref exp) = self.brep_export {
                let pct = exp.progress.load(Ordering::Relaxed) as f32 / 100.0;
                ui.add(
                    egui::ProgressBar::new(pct)
                        .desired_width(f32::INFINITY)
                        .text(format!("B-Rep export  {}%", (pct * 100.0) as u8))
                        .animate(true),
                );
            } else {
                let label = if self.brep_combine {
                    "Export combined B-Rep STEP"
                } else {
                    "Export B-Rep STEP"
                };
                if Self::primary_button(ui, label, p).clicked() {
                    self.export_brep_step(ctx);
                }
            }

            if let Some(ref status) = self.brep_status {
                ui.add_space(6.0);
                let col = if status.starts_with('✓') { p.success } else { p.error };
                ui.label(RichText::new(status).small().color(col));
            }
        });
    }

    // ── Tab: Scaffold ───────────────────────────────────────────────────────

    fn tab_scaffold(&mut self, ui: &mut egui::Ui, p: &Palette) {
        let t = self.theme;
        let sp = &mut self.scaffold_params;

        Self::card(ui, t, Some("STRUCTURE"), |ui| {
            egui::Grid::new("scaffold_structure_grid")
                .num_columns(2).spacing([10.0, 6.0]).show(ui, |ui| {
                ui.label(RichText::new("Pattern").small().color(p.fg_muted));
                egui::ComboBox::from_id_source("scaffold_pattern")
                    .selected_text(match sp.pattern {
                        scaffold_gen::ScaffoldPattern::Orthogonal => "Orthogonal Grid",
                        scaffold_gen::ScaffoldPattern::Diamond => "Diamond Grid",
                        scaffold_gen::ScaffoldPattern::Honeycomb => "Honeycomb",
                    })
                    .show_ui(ui, |ui| {
                        ui.selectable_value(&mut sp.pattern, scaffold_gen::ScaffoldPattern::Orthogonal, "Orthogonal Grid");
                        ui.selectable_value(&mut sp.pattern, scaffold_gen::ScaffoldPattern::Diamond, "Diamond Grid");
                        ui.selectable_value(&mut sp.pattern, scaffold_gen::ScaffoldPattern::Honeycomb, "Honeycomb");
                    });
                ui.end_row();

                if sp.pattern == scaffold_gen::ScaffoldPattern::Honeycomb {
                    ui.label(RichText::new("Wall ℓ, mm").small().color(p.fg_muted));
                    ui.add(egui::DragValue::new(&mut sp.honeycomb_wall_length)
                        .speed(0.05).range(0.05_f32..=20.0));
                    ui.end_row();

                    ui.label(RichText::new("Cell angle α, °").small().color(p.fg_muted));
                    ui.add(egui::DragValue::new(&mut sp.honeycomb_cell_angle)
                        .speed(1.0).range(1.0_f32..=179.0));
                    ui.end_row();

                    ui.label(RichText::new("Bond layers").small().color(p.fg_muted));
                    ui.checkbox(&mut sp.honeycomb_bond_layers, "");
                    ui.end_row();

                    ui.label(RichText::new("Rotate 90°").small().color(p.fg_muted));
                    ui.checkbox(&mut sp.honeycomb_rotate_90, "");
                    ui.end_row();
                }

                if sp.pattern == scaffold_gen::ScaffoldPattern::Diamond {
                    ui.label(RichText::new("Layer 1 Angle, °").small().color(p.fg_muted));
                    ui.add(egui::DragValue::new(&mut sp.diamond_angle_1)
                        .speed(1.0).range(-180.0..=180.0));
                    ui.end_row();

                    ui.label(RichText::new("Layer 2 Angle, °").small().color(p.fg_muted));
                    ui.add(egui::DragValue::new(&mut sp.diamond_angle_2)
                        .speed(1.0).range(-180.0..=180.0));
                    ui.end_row();
                }

                ui.label(RichText::new("Length, mm").small().color(p.fg_muted));
                ui.add(egui::DragValue::new(&mut sp.structure_length)
                    .speed(0.5).range(0.5_f32..=500.0));
                ui.end_row();

                ui.label(RichText::new("Width, mm").small().color(p.fg_muted));
                ui.add(egui::DragValue::new(&mut sp.structure_width)
                    .speed(0.5).range(0.5_f32..=500.0));
                ui.end_row();

                ui.label(RichText::new("Edge offset, mm").small().color(p.fg_muted));
                ui.add(egui::DragValue::new(&mut sp.edge_offset)
                    .speed(0.1).range(0.0_f32..=50.0));
                ui.end_row();
            });
        });

        Self::card(ui, t, Some("FILAMENT"), |ui| {
            egui::Grid::new("scaffold_filament_grid")
                .num_columns(2).spacing([10.0, 6.0]).show(ui, |ui| {
                ui.label(RichText::new("Diameter, mm").small().color(p.fg_muted));
                ui.add(egui::DragValue::new(&mut sp.filament_diameter)
                    .speed(0.01).range(0.05_f32..=5.0));
                ui.end_row();

                ui.label(RichText::new("Spacing, mm").small().color(p.fg_muted));
                ui.add(egui::DragValue::new(&mut sp.filament_spacing)
                    .speed(0.05).range(0.05_f32..=20.0));
                ui.end_row();
            });
        });

        Self::card(ui, t, Some("LEG LENGTH"), |ui| {
            ui.checkbox(&mut sp.fit_to_structure, "Fit to structure")
                .on_hover_text(
                    "When on, each layer's serpentine legs span the full perpendicular\n\
                     structure extent.",
                );
            let fit = sp.fit_to_structure;
            ui.add_enabled_ui(!fit, |ui| {
                ui.horizontal(|ui| {
                    ui.label(RichText::new("Length, mm").small().color(p.fg_muted));
                    ui.add(egui::DragValue::new(&mut sp.u_shape_length)
                        .speed(0.1).range(0.1_f32..=500.0));
                });
            });
        });

        Self::card(ui, t, Some("LAYERS"), |ui| {
            egui::Grid::new("scaffold_layers_grid")
                .num_columns(2).spacing([10.0, 6.0]).show(ui, |ui| {
                ui.label(RichText::new("Count").small().color(p.fg_muted));
                let mut lc = sp.layer_count as i32;
                if ui.add(egui::DragValue::new(&mut lc).speed(1).range(1..=500)).changed() {
                    sp.layer_count = lc as u32;
                }
                ui.end_row();

                ui.label(RichText::new("Spacing, mm").small().color(p.fg_muted));
                ui.add(egui::DragValue::new(&mut sp.layer_spacing)
                    .speed(0.01).range(0.01_f32..=20.0));
                ui.end_row();
            });

            ui.add_space(6.0);
            ui.checkbox(&mut sp.alternate_layer_rotation, "Alternate orientation (90°)");
            ui.checkbox(&mut sp.alternate_path_direction, "Alternate direction (180°)");
            ui.checkbox(&mut sp.extend_leg_ends, "Extend end-caps to edge");
        });

        // Layout preview
        let sp_ref = &self.scaffold_params;
        let summary = compute_layout(sp_ref);
        Self::card(ui, t, Some("PREVIEW"), |ui| {
            let hint = |ui: &mut egui::Ui, text: String, ok: bool| {
                let col = if ok { p.fg_secondary } else { p.warning };
                ui.label(RichText::new(text).small().color(col));
            };
            hint(ui,
                format!(
                    "Y-layer:  {} filaments · leg {:.2} mm{}",
                    summary.y_oriented.u_count,
                    summary.y_oriented.u_length,
                    if summary.y_oriented.clean_tile { "  ✓" } else { "  ⚠" },
                ),
                summary.y_oriented.clean_tile,
            );
            if sp_ref.alternate_layer_rotation {
                hint(ui,
                    format!(
                        "X-layer:  {} filaments · leg {:.2} mm{}",
                        summary.x_oriented.u_count,
                        summary.x_oriented.u_length,
                        if summary.x_oriented.clean_tile { "  ✓" } else { "  ⚠" },
                    ),
                    summary.x_oriented.clean_tile,
                );
            }
            ui.add_space(4.0);
            ui.label(
                RichText::new(format!(
                    "Bounds: {:.1} × {:.1} × {:.1} mm",
                    sp_ref.structure_length, sp_ref.structure_width, summary.total_height,
                ))
                .small()
                .color(p.fg_secondary),
            );
            if summary.fully_clean {
                ui.label(RichText::new("Tiles cleanly").small().color(p.success));
            } else {
                ui.label(
                    RichText::new(format!(
                        "Suggested pitch: {:.3} mm",
                        summary.suggested_pitch,
                    ))
                    .small()
                    .color(p.warning),
                );
            }
        });

        // Actions
        Self::card(ui, t, None, |ui| {
            ui.horizontal(|ui| {
                if Self::primary_button(ui, "Generate", p).clicked() {
                    self.apply_scaffold();
                }
                if ui.button("Suggest").on_hover_text(
                    "Snap pitch and spacing to a value that tiles the structure exactly.",
                ).clicked() {
                    snap_to_clean_tile(&mut self.scaffold_params);
                }
                if ui.button("Reset").clicked() {
                    self.scaffold_params = PShapeScaffoldParams::default();
                    self.scaffold_status = None;
                }
            });

            if let Some((ok, msg)) = &self.scaffold_status {
                ui.add_space(6.0);
                let col = if *ok { p.success } else { p.error };
                ui.label(RichText::new(msg).small().color(col));
            }
        });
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

                // Synthetic filename so the user can see what's currently in
                // the viewport.
                self.file_name = Some(format!(
                    "Scaffold {:.0}×{:.0} mm",
                    self.scaffold_params.structure_length,
                    self.scaffold_params.structure_width,
                ));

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

        // Empty state — friendly call-to-action when no model is loaded
        if self.parsed.is_none() {
            self.draw_empty_state(ui, rect);
        }

        // Orientation gizmo overlay (drawn last, on top of the 3D view)
        self.draw_gizmo(ui, rect);
    }

    /// Centered hint shown over the viewport when no model is loaded.
    /// Pure painter — no widgets — so it sits cleanly on top of the wgpu output.
    fn draw_empty_state(&self, ui: &mut egui::Ui, rect: egui::Rect) {
        let p = Palette::for_theme(self.theme);
        let painter = ui.painter_at(rect);
        let center = rect.center();

        // Subtle backdrop card so the text reads against the gradient
        let card_w = 360.0;
        let card_h = 140.0;
        let card_rect = egui::Rect::from_center_size(center, egui::vec2(card_w, card_h));
        let card_bg = if self.theme.is_dark() {
            Color32::from_rgba_unmultiplied(15, 15, 20, 170)
        } else {
            Color32::from_rgba_unmultiplied(255, 255, 255, 200)
        };
        let card_ring = if self.theme.is_dark() {
            Color32::from_rgba_unmultiplied(255, 255, 255, 22)
        } else {
            Color32::from_rgba_unmultiplied(0, 0, 0, 18)
        };
        painter.rect(
            card_rect,
            egui::Rounding::same(14.0),
            card_bg,
            Stroke::new(1.0, card_ring),
        );

        // Big glyph
        painter.text(
            center + Vec2::new(0.0, -34.0),
            egui::Align2::CENTER_CENTER,
            "▤",
            egui::FontId::proportional(28.0),
            p.accent,
        );
        // Headline
        painter.text(
            center + Vec2::new(0.0, 2.0),
            egui::Align2::CENTER_CENTER,
            "Open a G-code file",
            egui::FontId::proportional(16.0),
            p.fg_primary,
        );
        // Hint
        painter.text(
            center + Vec2::new(0.0, 26.0),
            egui::Align2::CENTER_CENTER,
            "or use the Build tab to generate a scaffold",
            egui::FontId::proportional(12.0),
            p.fg_muted,
        );
        // Tertiary hint
        painter.text(
            center + Vec2::new(0.0, 48.0),
            egui::Align2::CENTER_CENTER,
            "Left-drag orbits  ·  Middle-drag pans  ·  Scroll zooms",
            egui::FontId::proportional(10.0),
            p.fg_muted,
        );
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

        // Top app bar — compact: title · view buttons · theme
        egui::TopBottomPanel::top("topbar")
            .frame(theme::topbar_frame(t))
            .show(ctx, |ui| { self.show_topbar(ctx, ui); });

        // Status bar at the bottom — file stats · render mode · B-Rep status
        egui::TopBottomPanel::bottom("statusbar")
            .frame(theme::statusbar_frame(t))
            .show(ctx, |ui| { self.show_statusbar(ui); });

        // Activity bar — vertical navigation strip on the far left
        egui::SidePanel::left("activity_bar")
            .frame(theme::activity_bar_frame(t))
            .resizable(false)
            .exact_width(60.0)
            .show(ctx, |ui| {
                self.show_activity_bar(ctx, ui);
            });

        // Inspector — cards for the active tab
        egui::SidePanel::left("inspector")
            .frame(theme::sidebar_frame(t))
            .resizable(false)
            .min_width(304.0)
            .max_width(304.0)
            .show(ctx, |ui| {
                self.show_inspector(ctx, ui);
            });

        // 3D viewport — fills the rest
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
        "DIW Forge",
        eframe::NativeOptions {
            viewport: egui::ViewportBuilder::default()
                .with_inner_size(Vec2::new(1280.0, 800.0))
                .with_title("DIW Forge"),
            renderer: eframe::Renderer::Wgpu,
            ..Default::default()
        },
        Box::new(|cc| Ok(Box::new(App::new(cc)))),
    )
}
