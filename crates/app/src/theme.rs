//! macOS Tahoe-inspired light/dark theme for the G-code viewer.
//!
//! All visual styling lives here: colour palette, widget rounding, spacing,
//! shadows, fonts.  The application picks `Theme::Light` or `Theme::Dark`
//! and calls [`apply`] once per change to push a fully configured
//! `egui::Style` into the context.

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

/// Every concrete colour the UI uses.  Two flavours: light and dark.
#[derive(Copy, Clone)]
#[allow(dead_code)] // accent_hover/_pressed are part of the public palette API
pub struct Palette {
    // Surfaces
    pub bg_window:      Color32, // outermost surface (central panel)
    pub bg_sidebar:     Color32, // side panel fill
    pub bg_toolbar:     Color32, // top panel fill
    pub bg_card:        Color32, // raised surface (buttons, popups)
    pub bg_card_hover:  Color32,
    pub bg_card_active: Color32,
    pub bg_input:       Color32, // text-edit / extreme bg
    pub bg_viewport:      Color32, // 3D scene clear colour
    pub bg_grad_top:      Color32, // viewport gradient top
    pub bg_grad_bottom:   Color32, // viewport gradient bottom

    // Text
    pub fg_primary:   Color32,
    pub fg_secondary: Color32,
    pub fg_muted:     Color32,

    // Accents
    pub accent:         Color32,
    pub accent_hover:   Color32,
    pub accent_pressed: Color32,

    // Lines / overlays
    pub hairline: Color32, // 1-pixel separators and borders
    pub shadow:   Color32,
}

impl Palette {
    pub fn for_theme(theme: Theme) -> Self {
        match theme {
            Theme::Light => Self {
                bg_window:      Color32::from_rgb(0xEC, 0xEC, 0xEF),
                bg_sidebar:     Color32::from_rgb(0xF4, 0xF4, 0xF6),
                bg_toolbar:     Color32::from_rgb(0xEC, 0xEC, 0xEF),
                bg_card:        Color32::from_rgb(0xFF, 0xFF, 0xFF),
                bg_card_hover:  Color32::from_rgb(0xF6, 0xF6, 0xF9),
                bg_card_active: Color32::from_rgb(0xE3, 0xE3, 0xE8),
                bg_input:       Color32::from_rgb(0xFF, 0xFF, 0xFF),
                bg_viewport:    Color32::from_rgb(0xE2, 0xE3, 0xE8),
                bg_grad_top:    Color32::from_rgb(0x7A, 0xA0, 0xC0),  // FreeCAD sky
                bg_grad_bottom: Color32::from_rgb(0xD6, 0xE4, 0xEE),  // pale ground

                fg_primary:   Color32::from_rgb(0x1D, 0x1D, 0x1F),
                fg_secondary: Color32::from_rgb(0x4B, 0x4B, 0x50),
                fg_muted:     Color32::from_rgb(0x86, 0x86, 0x8B),

                accent:         Color32::from_rgb(0x00, 0x7A, 0xFF),
                accent_hover:   Color32::from_rgb(0x2B, 0x90, 0xFF),
                accent_pressed: Color32::from_rgb(0x00, 0x66, 0xD8),

                hairline: Color32::from_rgba_unmultiplied(0,   0,   0,   24),
                shadow:   Color32::from_rgba_unmultiplied(0,   0,   0,   28),
            },
            Theme::Dark => Self {
                bg_window:      Color32::from_rgb(0x1C, 0x1C, 0x1E),
                bg_sidebar:     Color32::from_rgb(0x22, 0x22, 0x24),
                bg_toolbar:     Color32::from_rgb(0x26, 0x26, 0x29),
                bg_card:        Color32::from_rgb(0x2C, 0x2C, 0x2F),
                bg_card_hover:  Color32::from_rgb(0x35, 0x35, 0x39),
                bg_card_active: Color32::from_rgb(0x3F, 0x3F, 0x44),
                bg_input:       Color32::from_rgb(0x18, 0x18, 0x1A),
                bg_viewport:    Color32::from_rgb(0x14, 0x15, 0x18),
                bg_grad_top:    Color32::from_rgb(0x1E, 0x30, 0x50),  // FreeCAD dark sky
                bg_grad_bottom: Color32::from_rgb(0x0C, 0x15, 0x20),  // dark ground

                fg_primary:   Color32::from_rgb(0xF2, 0xF2, 0xF7),
                fg_secondary: Color32::from_rgb(0xC7, 0xC7, 0xCC),
                fg_muted:     Color32::from_rgb(0x8E, 0x8E, 0x93),

                accent:         Color32::from_rgb(0x0A, 0x84, 0xFF),
                accent_hover:   Color32::from_rgb(0x3C, 0x9B, 0xFF),
                accent_pressed: Color32::from_rgb(0x00, 0x6E, 0xE6),

                hairline: Color32::from_rgba_unmultiplied(255, 255, 255, 20),
                shadow:   Color32::from_rgba_unmultiplied(0,   0,   0,   90),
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

    /// Viewport clear colour as a wgpu-friendly `[f32; 4]` (linear).
    /// egui colours are sRGB; for a wgpu surface with sRGB-aware format the
    /// raw 0..1 values map directly to the right tone, so we just normalise.
    pub fn viewport_clear(self) -> [f32; 4] {
        let [r, g, b, _] = self.bg_viewport.to_array();
        [
            srgb_to_linear(r as f32 / 255.0),
            srgb_to_linear(g as f32 / 255.0),
            srgb_to_linear(b as f32 / 255.0),
            1.0,
        ]
    }
}

fn srgb_to_linear(c: f32) -> f32 {
    if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
}

// ---------------------------------------------------------------------------
// Style application
// ---------------------------------------------------------------------------

/// Push a fully configured [`egui::Style`] into `ctx`.
/// Cheap enough to call on theme toggle (re-uploads style once).
pub fn apply(ctx: &egui::Context, theme: Theme) {
    let p = Palette::for_theme(theme);
    let mut style = (*ctx.style()).clone();

    // ── Visuals ─────────────────────────────────────────────────────────────
    let mut v = if theme.is_dark() { Visuals::dark() } else { Visuals::light() };

    v.dark_mode          = theme.is_dark();
    v.override_text_color = Some(p.fg_primary);
    v.panel_fill         = p.bg_window;
    v.window_fill        = p.bg_card;
    v.window_stroke      = Stroke::new(1.0, p.hairline);
    v.window_rounding    = Rounding::same(12.0);
    v.window_shadow = Shadow {
        offset: egui::vec2(0.0, 8.0),
        blur:   28.0,
        spread: 0.0,
        color:  p.shadow,
    };
    v.popup_shadow = Shadow {
        offset: egui::vec2(0.0, 6.0),
        blur:   20.0,
        spread: 0.0,
        color:  p.shadow,
    };
    v.menu_rounding   = Rounding::same(10.0);
    v.faint_bg_color  = if theme.is_dark() {
        Color32::from_rgba_unmultiplied(255, 255, 255, 8)
    } else {
        Color32::from_rgba_unmultiplied(0, 0, 0, 6)
    };
    v.extreme_bg_color = p.bg_input;
    v.code_bg_color    = p.bg_input;
    v.hyperlink_color  = p.accent;
    v.warn_fg_color    = Color32::from_rgb(0xFF, 0x9F, 0x0A);
    v.error_fg_color   = Color32::from_rgb(0xFF, 0x45, 0x3A);

    v.selection = Selection {
        bg_fill: p.accent,
        stroke:  Stroke::new(1.0, Color32::WHITE),
    };

    // Slider track fills toward the handle in the accent colour (Apple style).
    v.slider_trailing_fill = true;

    // Widgets: buttons, sliders, checkboxes …
    let r = Rounding::same(7.0);

    v.widgets = Widgets {
        noninteractive: WidgetVisuals {
            bg_fill:      p.bg_window,
            weak_bg_fill: p.bg_window,
            bg_stroke:    Stroke::new(1.0, p.hairline),
            fg_stroke:    Stroke::new(1.0, p.fg_secondary),
            rounding:     r,
            expansion:    0.0,
        },
        inactive: WidgetVisuals {
            bg_fill:      p.bg_card,
            weak_bg_fill: p.bg_card,
            bg_stroke:    Stroke::new(1.0, p.hairline),
            fg_stroke:    Stroke::new(1.0, p.fg_primary),
            rounding:     r,
            expansion:    0.0,
        },
        hovered: WidgetVisuals {
            bg_fill:      p.bg_card_hover,
            weak_bg_fill: p.bg_card_hover,
            bg_stroke:    Stroke::new(1.0, p.hairline),
            fg_stroke:    Stroke::new(1.0, p.fg_primary),
            rounding:     r,
            expansion:    0.5,
        },
        active: WidgetVisuals {
            bg_fill:      p.bg_card_active,
            weak_bg_fill: p.bg_card_active,
            bg_stroke:    Stroke::new(1.0, p.hairline),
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

    // ── Spacing (Apple-style breathing room) ────────────────────────────────
    style.spacing.item_spacing       = egui::vec2(8.0, 6.0);
    style.spacing.button_padding     = egui::vec2(10.0, 5.0);
    style.spacing.menu_margin        = Margin::same(6.0);
    style.spacing.window_margin      = Margin::same(12.0);
    style.spacing.indent             = 18.0;
    style.spacing.slider_width       = 100.0;
    style.spacing.combo_width        = 130.0;
    style.spacing.icon_width         = 16.0;
    style.spacing.icon_spacing       = 6.0;
    style.spacing.interact_size.y    = 24.0;
    style.spacing.scroll.bar_width   = 10.0;

    // Smoother interactions
    style.animation_time = 0.18;

    // ── Text hierarchy ──────────────────────────────────────────────────────
    use TextStyle::*;
    style.text_styles.insert(Small,     FontId::new(11.0, FontFamily::Proportional));
    style.text_styles.insert(Body,      FontId::new(13.0, FontFamily::Proportional));
    style.text_styles.insert(Button,    FontId::new(13.0, FontFamily::Proportional));
    style.text_styles.insert(Heading,   FontId::new(17.0, FontFamily::Proportional));
    style.text_styles.insert(Monospace, FontId::new(12.0, FontFamily::Monospace));

    style.visuals = v;
    ctx.set_style(style);
}

// ---------------------------------------------------------------------------
// Native font loading (Segoe UI on Windows, then graceful fallbacks)
// ---------------------------------------------------------------------------

/// Try to install the OS's native UI font so text matches the platform.
/// Looks for Segoe UI Variable first (Win11), then Segoe UI (Win10/11).
/// Falls back to egui's bundled font if neither is readable.
pub fn install_native_fonts(ctx: &egui::Context) {
    let mut fonts = FontDefinitions::default();

    // Proportional candidates, best first.
    let prop_candidates: &[&str] = &[
        r"C:\Windows\Fonts\SegUIVar.ttf",
        r"C:\Windows\Fonts\segoeuivar.ttf",
        r"C:\Windows\Fonts\segoeui.ttf",
    ];
    let mut prop_loaded = false;
    for path in prop_candidates {
        if let Ok(bytes) = std::fs::read(path) {
            fonts.font_data.insert(
                "system-ui".to_owned(),
                FontData::from_owned(bytes),
            );
            fonts
                .families
                .entry(FontFamily::Proportional)
                .or_default()
                .insert(0, "system-ui".to_owned());
            prop_loaded = true;
            break;
        }
    }

    // Monospace candidates.
    let mono_candidates: &[&str] = &[
        r"C:\Windows\Fonts\consola.ttf",
        r"C:\Windows\Fonts\cascadiamono.ttf",
    ];
    let mut mono_loaded = false;
    for path in mono_candidates {
        if let Ok(bytes) = std::fs::read(path) {
            fonts.font_data.insert(
                "system-mono".to_owned(),
                FontData::from_owned(bytes),
            );
            fonts
                .families
                .entry(FontFamily::Monospace)
                .or_default()
                .insert(0, "system-mono".to_owned());
            mono_loaded = true;
            break;
        }
    }

    if prop_loaded || mono_loaded {
        ctx.set_fonts(fonts);
    }
}

// ---------------------------------------------------------------------------
// Panel frames matching the macOS surface hierarchy
// ---------------------------------------------------------------------------

pub fn toolbar_frame(theme: Theme) -> egui::Frame {
    let p = Palette::for_theme(theme);
    // No outer stroke — it creates a hairline artefact on the separator boundary.
    egui::Frame::none()
        .fill(p.bg_toolbar)
        .inner_margin(Margin::symmetric(10.0, 7.0))
}

pub fn sidebar_frame(theme: Theme) -> egui::Frame {
    let p = Palette::for_theme(theme);
    // No outer stroke — the SidePanel draws its own 1-px separator line using
    // noninteractive.bg_stroke, which is already set to our hairline colour.
    egui::Frame::none()
        .fill(p.bg_sidebar)
        .inner_margin(Margin::symmetric(10.0, 8.0))
}

pub fn viewport_frame(theme: Theme) -> egui::Frame {
    let p = Palette::for_theme(theme);
    egui::Frame::none().fill(p.bg_viewport)
}
