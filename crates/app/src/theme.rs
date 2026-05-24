//! 2026 design language — light/dark, Linear/Arc/Raycast-inspired.
//!
//! Palette uses a Tailwind-zinc neutral base with an indigo accent.  Three
//! background levels (`bg_app` → `bg_panel` → `bg_card`) provide a clear
//! hierarchy without resorting to heavy shadows.  Borders are 1-pixel hairlines
//! and rounding is consistent: 8 px for buttons, 10 px for cards, 14 px for
//! popups/windows.

use eframe::egui::{
    self, Color32, FontData, FontDefinitions, FontFamily, FontId, Margin, Rounding,
    Stroke, TextStyle, Visuals,
    epaint::Shadow,
    style::{Selection, WidgetVisuals, Widgets},
};

// ---------------------------------------------------------------------------
// Theme enum
// ---------------------------------------------------------------------------

#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum Theme {
    Light,
    Dark,
}

impl Theme {
    pub fn toggled(self) -> Self {
        match self {
            Theme::Light => Theme::Dark,
            Theme::Dark  => Theme::Light,
        }
    }

    pub fn is_dark(self) -> bool {
        matches!(self, Theme::Dark)
    }
}

// ---------------------------------------------------------------------------
// Palette
// ---------------------------------------------------------------------------

/// Every colour the UI uses — semantic names, not "blue" / "gray".
#[derive(Copy, Clone)]
#[allow(dead_code)]
pub struct Palette {
    // ── Surfaces (3 hierarchy levels + viewport) ───────────────────────────
    pub bg_app:        Color32,  // outermost (central panel padding)
    pub bg_panel:      Color32,  // sidebar / top / bottom bar fill
    pub bg_card:       Color32,  // raised surface inside panels
    pub bg_card_hover: Color32,
    pub bg_card_active:Color32,
    pub bg_input:      Color32,  // text-edit / slider track
    pub bg_viewport:   Color32,  // 3D-scene background fallback

    // ── Lines / borders ───────────────────────────────────────────────────
    pub border:        Color32,  // 1-px hairline
    pub border_strong: Color32,  // emphasised separator

    // ── Text hierarchy ─────────────────────────────────────────────────────
    pub fg_primary:    Color32,
    pub fg_secondary:  Color32,
    pub fg_muted:      Color32,
    pub fg_on_accent:  Color32,  // text on accent-coloured fill

    // ── Accent (indigo) ────────────────────────────────────────────────────
    pub accent:        Color32,
    pub accent_hover:  Color32,
    pub accent_pressed:Color32,
    pub accent_soft:   Color32,  // very low-saturation background tint

    // ── Status ─────────────────────────────────────────────────────────────
    pub success:       Color32,
    pub warning:       Color32,
    pub error:         Color32,

    // ── 3D viewport gradient ───────────────────────────────────────────────
    pub bg_grad_top:    Color32,
    pub bg_grad_bottom: Color32,

    // ── Effects ────────────────────────────────────────────────────────────
    pub shadow: Color32,
}

impl Palette {
    pub fn for_theme(theme: Theme) -> Self {
        match theme {
            // Light — paper-white base, vibrant indigo accent
            Theme::Light => Self {
                bg_app:        Color32::from_rgb(0xFA, 0xFA, 0xFB),
                bg_panel:      Color32::from_rgb(0xFF, 0xFF, 0xFF),
                bg_card:       Color32::from_rgb(0xF4, 0xF4, 0xF5),
                bg_card_hover: Color32::from_rgb(0xEE, 0xEE, 0xF0),
                bg_card_active:Color32::from_rgb(0xE4, 0xE4, 0xE7),
                bg_input:      Color32::from_rgb(0xFF, 0xFF, 0xFF),
                bg_viewport:   Color32::from_rgb(0xE2, 0xE3, 0xE8),

                border:        Color32::from_rgb(0xE4, 0xE4, 0xE7),
                border_strong: Color32::from_rgb(0xD4, 0xD4, 0xD8),

                fg_primary:    Color32::from_rgb(0x09, 0x09, 0x0B),
                fg_secondary:  Color32::from_rgb(0x52, 0x52, 0x5B),
                fg_muted:      Color32::from_rgb(0x8B, 0x8B, 0x92),
                fg_on_accent:  Color32::WHITE,

                accent:         Color32::from_rgb(0x4F, 0x46, 0xE5),
                accent_hover:   Color32::from_rgb(0x63, 0x5B, 0xFF),
                accent_pressed: Color32::from_rgb(0x43, 0x38, 0xCA),
                accent_soft:    Color32::from_rgb(0xEE, 0xF2, 0xFF),

                success:       Color32::from_rgb(0x10, 0xB9, 0x81),
                warning:       Color32::from_rgb(0xF5, 0x9E, 0x0B),
                error:         Color32::from_rgb(0xEF, 0x44, 0x44),

                bg_grad_top:    Color32::from_rgb(0x7A, 0xA0, 0xC0),
                bg_grad_bottom: Color32::from_rgb(0xD6, 0xE4, 0xEE),

                shadow:        Color32::from_rgba_unmultiplied(15, 15, 25, 22),
            },
            // Dark — near-black zinc base, lighter indigo accent
            Theme::Dark => Self {
                bg_app:        Color32::from_rgb(0x09, 0x09, 0x0B),
                bg_panel:      Color32::from_rgb(0x11, 0x11, 0x13),
                bg_card:       Color32::from_rgb(0x1B, 0x1B, 0x1F),
                bg_card_hover: Color32::from_rgb(0x25, 0x25, 0x2B),
                bg_card_active:Color32::from_rgb(0x32, 0x32, 0x39),
                bg_input:      Color32::from_rgb(0x16, 0x16, 0x19),
                bg_viewport:   Color32::from_rgb(0x0E, 0x10, 0x14),

                border:        Color32::from_rgb(0x27, 0x27, 0x2A),
                border_strong: Color32::from_rgb(0x3F, 0x3F, 0x46),

                fg_primary:    Color32::from_rgb(0xFA, 0xFA, 0xFA),
                fg_secondary:  Color32::from_rgb(0xA1, 0xA1, 0xAA),
                fg_muted:      Color32::from_rgb(0x6F, 0x6F, 0x78),
                fg_on_accent:  Color32::WHITE,

                accent:         Color32::from_rgb(0x81, 0x8C, 0xF8),
                accent_hover:   Color32::from_rgb(0x9C, 0xA3, 0xFA),
                accent_pressed: Color32::from_rgb(0x67, 0x75, 0xE5),
                accent_soft:    Color32::from_rgb(0x1F, 0x1E, 0x3A),

                success:       Color32::from_rgb(0x34, 0xD3, 0x99),
                warning:       Color32::from_rgb(0xFB, 0xBF, 0x24),
                error:         Color32::from_rgb(0xF8, 0x71, 0x71),

                bg_grad_top:    Color32::from_rgb(0x1E, 0x30, 0x50),
                bg_grad_bottom: Color32::from_rgb(0x0C, 0x15, 0x20),

                shadow:        Color32::from_rgba_unmultiplied(0, 0, 0, 110),
            },
        }
    }

    /// Convert any palette Color32 to a linear-light `[f32; 4]`.
    pub fn to_linear(c: Color32) -> [f32; 4] {
        let [r, g, b, a] = c.to_array();
        [
            srgb_to_linear(r as f32 / 255.0),
            srgb_to_linear(g as f32 / 255.0),
            srgb_to_linear(b as f32 / 255.0),
            a as f32 / 255.0,
        ]
    }
}

fn srgb_to_linear(c: f32) -> f32 {
    if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
}

// ---------------------------------------------------------------------------
// Style application
// ---------------------------------------------------------------------------

pub fn apply(ctx: &egui::Context, theme: Theme) {
    let p = Palette::for_theme(theme);
    let mut style = (*ctx.style()).clone();

    let mut v = if theme.is_dark() { Visuals::dark() } else { Visuals::light() };

    v.dark_mode           = theme.is_dark();
    v.override_text_color = Some(p.fg_primary);
    v.panel_fill          = p.bg_panel;
    v.window_fill         = p.bg_card;
    v.window_stroke       = Stroke::new(1.0, p.border);
    v.window_rounding     = Rounding::same(14.0);
    v.window_shadow = Shadow {
        offset: egui::vec2(0.0, 12.0),
        blur:   32.0,
        spread: 0.0,
        color:  p.shadow,
    };
    v.popup_shadow = Shadow {
        offset: egui::vec2(0.0, 8.0),
        blur:   24.0,
        spread: 0.0,
        color:  p.shadow,
    };
    v.menu_rounding = Rounding::same(10.0);
    v.faint_bg_color = if theme.is_dark() {
        Color32::from_rgba_unmultiplied(255, 255, 255, 6)
    } else {
        Color32::from_rgba_unmultiplied(0, 0, 0, 5)
    };
    v.extreme_bg_color = p.bg_input;
    v.code_bg_color    = p.bg_input;
    v.hyperlink_color  = p.accent;
    v.warn_fg_color    = p.warning;
    v.error_fg_color   = p.error;

    v.selection = Selection {
        bg_fill: p.accent,
        stroke:  Stroke::new(1.0, p.fg_on_accent),
    };

    v.slider_trailing_fill = true;
    v.handle_shape         = egui::style::HandleShape::Circle;

    // Widget visuals — 8 px rounding throughout
    let r = Rounding::same(8.0);

    v.widgets = Widgets {
        noninteractive: WidgetVisuals {
            bg_fill:      p.bg_panel,
            weak_bg_fill: p.bg_panel,
            bg_stroke:    Stroke::new(1.0, p.border),
            fg_stroke:    Stroke::new(1.0, p.fg_secondary),
            rounding:     r,
            expansion:    0.0,
        },
        inactive: WidgetVisuals {
            bg_fill:      p.bg_card,
            weak_bg_fill: p.bg_card,
            bg_stroke:    Stroke::new(1.0, p.border),
            fg_stroke:    Stroke::new(1.0, p.fg_primary),
            rounding:     r,
            expansion:    0.0,
        },
        hovered: WidgetVisuals {
            bg_fill:      p.bg_card_hover,
            weak_bg_fill: p.bg_card_hover,
            bg_stroke:    Stroke::new(1.0, p.border_strong),
            fg_stroke:    Stroke::new(1.0, p.fg_primary),
            rounding:     r,
            expansion:    0.5,
        },
        active: WidgetVisuals {
            bg_fill:      p.bg_card_active,
            weak_bg_fill: p.bg_card_active,
            bg_stroke:    Stroke::new(1.0, p.accent),
            fg_stroke:    Stroke::new(1.0, p.fg_primary),
            rounding:     r,
            expansion:    0.0,
        },
        open: WidgetVisuals {
            bg_fill:      p.bg_card_active,
            weak_bg_fill: p.bg_card_active,
            bg_stroke:    Stroke::new(1.0, p.accent),
            fg_stroke:    Stroke::new(1.0, p.fg_primary),
            rounding:     r,
            expansion:    0.0,
        },
    };

    // Spacing — 4-pt grid, generous breathing room
    style.spacing.item_spacing       = egui::vec2(8.0, 6.0);
    style.spacing.button_padding     = egui::vec2(11.0, 6.0);
    style.spacing.menu_margin        = Margin::same(8.0);
    style.spacing.window_margin      = Margin::same(14.0);
    style.spacing.indent             = 18.0;
    style.spacing.slider_width       = 130.0;
    style.spacing.combo_width        = 140.0;
    style.spacing.icon_width         = 16.0;
    style.spacing.icon_spacing       = 6.0;
    style.spacing.interact_size.y    = 26.0;
    style.spacing.scroll.bar_width   = 10.0;

    // Smooth animations
    style.animation_time = 0.15;

    // Typography — clear hierarchy, slightly tighter than default
    use TextStyle::*;
    style.text_styles.insert(Small,     FontId::new(11.0, FontFamily::Proportional));
    style.text_styles.insert(Body,      FontId::new(13.0, FontFamily::Proportional));
    style.text_styles.insert(Button,    FontId::new(13.0, FontFamily::Proportional));
    style.text_styles.insert(Heading,   FontId::new(16.0, FontFamily::Proportional));
    style.text_styles.insert(Monospace, FontId::new(12.0, FontFamily::Monospace));

    style.visuals = v;
    ctx.set_style(style);
}

// ---------------------------------------------------------------------------
// Native font loading (Segoe UI Variable → Segoe UI → fallback)
// ---------------------------------------------------------------------------

pub fn install_native_fonts(ctx: &egui::Context) {
    let mut fonts = FontDefinitions::default();

    let prop_candidates: &[&str] = &[
        r"C:\Windows\Fonts\SegUIVar.ttf",
        r"C:\Windows\Fonts\segoeuivar.ttf",
        r"C:\Windows\Fonts\segoeui.ttf",
    ];
    for path in prop_candidates {
        if let Ok(bytes) = std::fs::read(path) {
            fonts.font_data.insert("system-ui".to_owned(), FontData::from_owned(bytes));
            fonts.families.entry(FontFamily::Proportional).or_default()
                .insert(0, "system-ui".to_owned());
            break;
        }
    }

    let mono_candidates: &[&str] = &[
        r"C:\Windows\Fonts\consola.ttf",
        r"C:\Windows\Fonts\cascadiamono.ttf",
    ];
    for path in mono_candidates {
        if let Ok(bytes) = std::fs::read(path) {
            fonts.font_data.insert("system-mono".to_owned(), FontData::from_owned(bytes));
            fonts.families.entry(FontFamily::Monospace).or_default()
                .insert(0, "system-mono".to_owned());
            break;
        }
    }

    ctx.set_fonts(fonts);
}

// ---------------------------------------------------------------------------
// Reusable frame builders
// ---------------------------------------------------------------------------

/// Top bar — slim 44px chrome with subtle bottom border.
pub fn topbar_frame(theme: Theme) -> egui::Frame {
    let p = Palette::for_theme(theme);
    egui::Frame::none()
        .fill(p.bg_panel)
        .stroke(Stroke::NONE)
        .inner_margin(Margin { left: 14.0, right: 12.0, top: 8.0, bottom: 8.0 })
}

/// Bottom status bar — same chrome as top bar.
pub fn statusbar_frame(theme: Theme) -> egui::Frame {
    let p = Palette::for_theme(theme);
    egui::Frame::none()
        .fill(p.bg_panel)
        .stroke(Stroke::NONE)
        .inner_margin(Margin { left: 14.0, right: 14.0, top: 5.0, bottom: 5.0 })
}

/// Activity bar (left-most vertical strip) — slightly darker than the panel
/// so it reads as a distinct navigation surface.
pub fn activity_bar_frame(theme: Theme) -> egui::Frame {
    let bg = match theme {
        Theme::Light => Color32::from_rgb(0xF4, 0xF4, 0xF6),
        Theme::Dark  => Color32::from_rgb(0x06, 0x06, 0x08),
    };
    egui::Frame::none()
        .fill(bg)
        .inner_margin(Margin { left: 0.0, right: 0.0, top: 10.0, bottom: 10.0 })
}

/// Sidebar (left/right) — solid panel fill, no internal margins (cards add their own).
pub fn sidebar_frame(theme: Theme) -> egui::Frame {
    let p = Palette::for_theme(theme);
    egui::Frame::none()
        .fill(p.bg_panel)
        .inner_margin(Margin::same(0.0))
}

/// 3D viewport background frame.
pub fn viewport_frame(theme: Theme) -> egui::Frame {
    let p = Palette::for_theme(theme);
    egui::Frame::none()
        .fill(p.bg_viewport)
        .inner_margin(Margin::same(0.0))
}

/// Card — raised content surface with a soft fill and hairline border.
pub fn card_frame(theme: Theme) -> egui::Frame {
    let p = Palette::for_theme(theme);
    egui::Frame::none()
        .fill(p.bg_card)
        .stroke(Stroke::new(1.0, p.border))
        .rounding(Rounding::same(10.0))
        .inner_margin(Margin::symmetric(12.0, 10.0))
}
