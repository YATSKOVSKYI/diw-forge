//! Silver-plate electrode placement.
//!
//! The plates are contact electrodes pressed against the scaffold's terminal
//! faces.  Nothing downstream unions them with the scaffold (the terminals are
//! cut flat and the plate is placed by hand in SpaceClaim / ANSYS), so their
//! geometry has to be right on its own: **flush** with the real filament
//! surface, aligned the way the user asked, and on the faces the user picked.
//!
//! This module owns that math and nothing else — it takes the toolpaths plus
//! [`BrepParams`] and returns plain AABBs.  `pipeline.rs` turns those into
//! cadcore solids.  Keeping it separate makes every placement rule unit-testable
//! without building a B-Rep.
//!
//! ## The model
//!
//! ```text
//!            ┌───────────────┐  ← plate: thickness along the plate axis,
//!            │               │    width × height in the plane
//!   ─────────┼───────────────┼─────────  ← envelope face (flush)  ── gap ──►
//!            │   scaffold    │
//! ```
//!
//! 1. **Envelope** — the scaffold's *physical* bounding box: the centre-line
//!    bbox of the swept filaments expanded by one filament radius, with any
//!    trimmed side replaced by its trim plane.  This is the surface a plate must
//!    be flush with.
//! 2. **Axis** — which pair of envelope faces carries the plates
//!    (Y = front/back terminals, X = left/right, Z = top/bottom).
//! 3. **Footprint** — auto (= the envelope face, optionally grown/shrunk by a
//!    margin) or an explicit width/height, positioned inside the envelope face
//!    by an alignment (min / centre / max) plus an offset.
//! 4. **Gap** — how far off the envelope face the plate sits along its normal.
//!    `0` = flush contact, `> 0` = an air gap, `< 0` = pressed in.

use cadcore::topo::PrismAxis;
use gcode_parser::SectionType;

use crate::pipeline::BrepParams;
use crate::toolpath::Toolpath;

// ── Axis / side / alignment ───────────────────────────────────────────────────

/// Which pair of scaffold faces the plates attach to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ElectrodeAxis {
    /// Plates on the X faces — the scaffold's left / right sides.
    X,
    /// Plates on the Y faces — the scaffold's front / back terminals (default).
    Y,
    /// Plates on the Z faces — the scaffold's bottom / top.
    Z,
}

impl ElectrodeAxis {
    /// Parse the frontend string; anything unknown (including `""`) means the
    /// classic Y terminals.
    pub fn parse(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "x" | "left_right" => Self::X,
            "z" | "top_bottom" => Self::Z,
            _ => Self::Y,
        }
    }

    /// World-axis index (0 = X, 1 = Y, 2 = Z) of the plate normal.
    pub fn index(self) -> usize {
        match self {
            Self::X => 0,
            Self::Y => 1,
            Self::Z => 2,
        }
    }

    /// World-axis index the plate's **width** runs along — the horizontal
    /// direction when you look the plate in the face.
    pub fn width_index(self) -> usize {
        match self {
            Self::X => 1, // looking down X: horizontal is Y
            Self::Y => 0, // looking down Y: horizontal is X
            Self::Z => 0, // looking down Z: horizontal is X
        }
    }

    /// World-axis index the plate's **height** runs along — vertical when you
    /// look the plate in the face (depth for a top/bottom plate).
    pub fn height_index(self) -> usize {
        match self {
            Self::X => 2, // looking down X: vertical is Z
            Self::Y => 2, // looking down Y: vertical is Z
            Self::Z => 1, // looking down Z (from above): the second axis is Y
        }
    }

    /// The kernel prism axis used to fillet the plate outline.
    pub fn prism(self) -> PrismAxis {
        match self {
            Self::X => PrismAxis::X,
            Self::Y => PrismAxis::Y,
            Self::Z => PrismAxis::Z,
        }
    }
}

/// Which of the two faces along the axis get a plate.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ElectrodeSides {
    /// Neither — electrodes effectively off for this axis.
    None,
    /// Only the low-coordinate face (front / left / bottom).
    Min,
    /// Only the high-coordinate face (back / right / top).
    Max,
    /// Both faces.
    Both,
}

impl ElectrodeSides {
    /// Parse the frontend string.  `""` means *legacy*: derive the sides from
    /// `trim_side`, which is what the electrode block did before the placement
    /// controls existed.
    pub fn parse(s: &str, trim_side: Option<&str>) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "none" => Self::None,
            "min" | "left" | "front" | "bottom" => Self::Min,
            "max" | "right" | "back" | "top" => Self::Max,
            "both" => Self::Both,
            // Legacy: the plates used to appear only where a Y trim plane did.
            _ => match trim_side.unwrap_or("both") {
                "both" | "all" => Self::Both,
                "left" => Self::Min,
                "right" => Self::Max,
                _ => Self::None,
            },
        }
    }

    fn has_min(self) -> bool {
        matches!(self, Self::Min | Self::Both)
    }

    fn has_max(self) -> bool {
        matches!(self, Self::Max | Self::Both)
    }
}

/// Where a footprint sits inside the envelope face when it is not the same size.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Align {
    /// Flush with the low-coordinate edge.
    Min,
    /// Centred (default).
    Center,
    /// Flush with the high-coordinate edge.
    Max,
}

impl Align {
    /// Parse the frontend string; anything unknown means centred.
    pub fn parse(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "min" | "start" | "left" | "bottom" => Self::Min,
            "max" | "end" | "right" | "top" => Self::Max,
            _ => Self::Center,
        }
    }

    /// Place a span of `size` inside `[lo, hi]`.
    fn place(self, lo: f64, hi: f64, size: f64) -> (f64, f64) {
        match self {
            Self::Min => (lo, lo + size),
            Self::Max => (hi - size, hi),
            Self::Center => {
                let c = (lo + hi) * 0.5;
                (c - size * 0.5, c + size * 0.5)
            }
        }
    }
}

/// How the plate's edges are rounded.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum CornerStyle {
    /// Sharp box — no fillet.
    Sharp,
    /// Fillet the four edges parallel to the given prism axis.  For the plate's
    /// own axis this rounds its outline; for `PrismAxis::Z` it rounds the
    /// vertical edges (the legacy `"vertical"` mode).
    Prism(PrismAxis),
    /// Minkowski sphere sum — every edge and corner rounded.
    Full,
}

// ── Envelope ──────────────────────────────────────────────────────────────────

/// The scaffold's physical (surface) bounding box — what a plate must be flush
/// with.  Per world axis, each face is either the swept-tube surface
/// (centre-line ± filament radius) or a trim plane where the scaffold was cut.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Envelope {
    /// Low corner, indexed by world axis.
    pub lo: [f64; 3],
    /// High corner, indexed by world axis.
    pub hi: [f64; 3],
}

impl Envelope {
    /// Extent along a world axis.
    pub fn size(&self, axis: usize) -> f64 {
        self.hi[axis] - self.lo[axis]
    }
}

/// Centre-line bounding box of the swept filaments, skipping the sacrificial
/// sections (skirt / brim / raft) that are never part of the exported part.
fn centreline_bbox(tps: &[&Toolpath]) -> Option<([f64; 3], [f64; 3])> {
    let mut lo = [f64::MAX; 3];
    let mut hi = [f64::MIN; 3];
    for tp in tps {
        match tp.feature {
            SectionType::Skirt | SectionType::Brim | SectionType::Raft => continue,
            _ => {}
        }
        for p in &tp.points {
            for a in 0..3 {
                lo[a] = lo[a].min(p[a]);
                hi[a] = hi[a].max(p[a]);
            }
        }
    }
    if lo[0].is_finite() && hi[0].is_finite() && lo[0] <= hi[0] {
        Some((lo, hi))
    } else {
        None
    }
}

/// Effective trim inset for one axis: the requested offset, raised to
/// `line_path_radius` (a cut mid-arc would leave an angled cap face) and capped
/// so the two planes always leave at least one filament diameter of material.
fn trim_inset(params: &BrepParams, span: f64) -> f64 {
    let base = params.trim_offset.max(params.line_path_radius);
    let min_slab = params.radius * 2.0;
    base.min((span - min_slab) * 0.5).max(0.0)
}

/// Contact faces along one axis, given the structural extent for that axis
/// (`0` when unknown, e.g. imported G-code) and the centre-line span.
///
/// * **Structural extent known** — the face is the structural boundary,
///   widened only where the centre-line genuinely runs past it.  Reading the
///   overshoot off the *centre-line* rather than off the swept surface is
///   deliberate: a serpentine's two free ends carry round caps that reach one
///   filament radius beyond the boundary once `extend_leg_ends` is on, and an
///   even leg count puts **both** of those ends on the same side.  A face that
///   followed the surface bbox would be dragged out on that side alone and a
///   centred plate would land half a radius off the grid.
/// * **Unknown** — fall back to the filament *surface*, the centre-line span
///   expanded by one tube radius.  Anchoring to the bare centre-line instead
///   would bury the plate a full radius inside the outermost row; nothing
///   downstream unions these solids (terminals are cut and the plate is placed
///   by hand in SpaceClaim), so an overlap is simply wrong geometry.
fn contact_faces(structural: f64, radius: f64, c_lo: f64, c_hi: f64) -> (f64, f64) {
    if structural > 0.0 {
        (c_lo.min(0.0), structural.max(c_hi))
    } else {
        (c_lo - radius, c_hi + radius)
    }
}

/// Y positions of the electrode contact faces — [`contact_faces`] on the Y
/// axis, moved inward by the trim inset when the terminals are cut.
pub fn electrode_y_bounds(params: &BrepParams, tps: &[&Toolpath]) -> (f64, f64) {
    let (c_lo, c_hi) = match centreline_bbox(tps) {
        Some((lo, hi)) => (lo[1], hi[1]),
        None => (0.0, params.structure_width.max(20.0)),
    };
    let (y_lo, y_hi) = contact_faces(params.structure_width, params.radius, c_lo, c_hi);

    if params.trim_enabled {
        let eff_y = trim_inset(params, y_hi - y_lo);
        (y_lo + eff_y, y_hi - eff_y)
    } else {
        (y_lo, y_hi)
    }
}

/// Build the scaffold envelope the plates snap to.
///
/// Returns `None` for a degenerate scaffold (no non-sacrificial points) — the
/// caller then skips the electrodes instead of emitting a box with garbage
/// `f64::MAX` extents.
pub fn scaffold_envelope(params: &BrepParams, tps: &[&Toolpath]) -> Option<Envelope> {
    let (c_lo, c_hi) = centreline_bbox(tps)?;
    let r = params.radius;

    // Z has no structural extent to anchor to, so it is always the swept-tube
    // surface; X and Y prefer the structural box (see `contact_faces`).
    let mut lo = [0.0, 0.0, c_lo[2] - r];
    let mut hi = [0.0, 0.0, c_hi[2] + r];
    (lo[0], hi[0]) = contact_faces(params.structure_length, r, c_lo[0], c_hi[0]);

    // Y keeps its dedicated solver — it is the axis the trim cuts by default.
    let (y_lo, y_hi) = electrode_y_bounds(params, tps);
    lo[1] = y_lo;
    hi[1] = y_hi;

    // X faces follow the X trim planes when those are active.
    if params.trim_enabled {
        let trim_side = params.trim_side.as_deref().unwrap_or("both");
        let cuts_x_min = matches!(trim_side, "both_x" | "front" | "all");
        let cuts_x_max = matches!(trim_side, "both_x" | "back" | "all");
        if cuts_x_min || cuts_x_max {
            let inset = trim_inset(params, c_hi[0] - c_lo[0]);
            if cuts_x_min {
                lo[0] = c_lo[0] + inset;
            }
            if cuts_x_max {
                hi[0] = c_hi[0] - inset;
            }
        }
    }

    Some(Envelope { lo, hi })
}

// ── Plates ────────────────────────────────────────────────────────────────────

/// One electrode plate, ready to be built as a solid.
#[derive(Clone, Debug, PartialEq)]
pub struct Plate {
    /// Low corner (world XYZ).
    pub lo: [f64; 3],
    /// High corner (world XYZ).
    pub hi: [f64; 3],
    /// Corner-fillet radius (mm); `0` = sharp.
    pub corner_radius: f64,
    /// How the edges are rounded.
    pub corners: CornerStyle,
    /// Solid name written into the STEP file.
    pub label: String,
}

/// Resolved placement settings — the parsed, validated form of the electrode
/// half of [`BrepParams`].
#[derive(Clone, Debug, PartialEq)]
pub struct ElectrodeSpec {
    /// Which pair of faces carries the plates.
    pub axis: ElectrodeAxis,
    /// Which of those two faces.
    pub sides: ElectrodeSides,
    /// Plate thickness along the axis (mm).
    pub thickness: f64,
    /// Explicit footprint width (mm); `0` = follow the envelope.
    pub width: f64,
    /// Explicit footprint height (mm); `0` = follow the envelope.
    pub height: f64,
    /// Uniform in-plane grow (+) / shrink (−) of the envelope footprint (mm).
    pub margin: f64,
    /// Alignment of the footprint along the width axis.
    pub align_width: Align,
    /// Alignment of the footprint along the height axis.
    pub align_height: Align,
    /// Manual nudge along the width axis (mm).
    pub offset_width: f64,
    /// Manual nudge along the height axis (mm).
    pub offset_height: f64,
    /// Stand-off along the plate normal (mm): `0` = flush, `> 0` = air gap,
    /// `< 0` = pressed into the scaffold.
    pub gap: f64,
    /// Corner-fillet radius (mm).
    pub corner_radius: f64,
    /// Corner-rounding mode string as sent by the frontend.
    pub corner_mode: String,
}

impl ElectrodeSpec {
    /// Read the electrode settings out of [`BrepParams`].
    pub fn from_params(params: &BrepParams) -> Self {
        Self {
            axis: ElectrodeAxis::parse(&params.electrode_axis),
            sides: ElectrodeSides::parse(&params.electrode_sides, params.trim_side.as_deref()),
            thickness: params.electrode_thickness,
            width: params.electrode_width,
            height: params.electrode_height,
            margin: params.electrode_margin,
            align_width: Align::parse(&params.electrode_align_width),
            align_height: Align::parse(&params.electrode_align_height),
            offset_width: params.electrode_offset_width,
            offset_height: params.electrode_offset_height,
            gap: params.electrode_gap,
            corner_radius: params.electrode_corner_radius,
            corner_mode: params.electrode_corner_mode.clone(),
        }
    }

    /// How the plate's edges get rounded, given its axis.
    fn corner_style(&self) -> CornerStyle {
        if self.corner_radius <= 0.0 {
            return CornerStyle::Sharp;
        }
        match self.corner_mode.trim().to_ascii_lowercase().as_str() {
            "full" => CornerStyle::Full,
            // Legacy mode: fillet the edges parallel to world Z regardless of
            // which faces the plate sits on.
            "vertical" => CornerStyle::Prism(PrismAxis::Z),
            // Default — fillet the plate outline.
            _ => CornerStyle::Prism(self.axis.prism()),
        }
    }

    /// Human-readable name for the plate on one side of the axis.
    fn label(&self, max_side: bool) -> String {
        // The Y plates keep their historical names so downstream tooling that
        // greps the STEP for `electrode_left` / `electrode_right` still matches.
        let suffix = match (self.axis, max_side) {
            (ElectrodeAxis::Y, false) => "left",
            (ElectrodeAxis::Y, true) => "right",
            (ElectrodeAxis::X, false) => "front",
            (ElectrodeAxis::X, true) => "back",
            (ElectrodeAxis::Z, false) => "bottom",
            (ElectrodeAxis::Z, true) => "top",
        };
        format!("electrode_{suffix}")
    }
}

/// Work out where the plates go.
///
/// Returns one AABB per requested side, already flush / aligned / offset.  A
/// side is dropped (with a reason on stderr) when its footprint or thickness
/// would collapse to nothing.
pub fn plan_electrodes(spec: &ElectrodeSpec, env: &Envelope) -> Vec<Plate> {
    let mut plates = Vec::new();
    if spec.thickness <= 0.0 || matches!(spec.sides, ElectrodeSides::None) {
        return plates;
    }

    let (na, wa, ha) = (
        spec.axis.index(),
        spec.axis.width_index(),
        spec.axis.height_index(),
    );

    // ── In-plane footprint ───────────────────────────────────────────────────
    // Reference = the envelope face grown by the margin; an explicit size then
    // sits inside that reference according to the alignment.
    let plan_span = |axis: usize, explicit: f64, align: Align, offset: f64| -> Option<(f64, f64)> {
        let ref_lo = env.lo[axis] - spec.margin;
        let ref_hi = env.hi[axis] + spec.margin;
        let size = if explicit > 0.0 {
            explicit
        } else {
            ref_hi - ref_lo
        };
        if size <= 0.0 {
            return None;
        }
        let (lo, hi) = align.place(ref_lo, ref_hi, size);
        Some((lo + offset, hi + offset))
    };

    let Some((w_lo, w_hi)) = plan_span(wa, spec.width, spec.align_width, spec.offset_width) else {
        eprintln!(
            "[brep] electrodes: footprint width collapsed (envelope {:.3} mm, margin {:.3} mm) — skipped",
            env.size(wa),
            spec.margin,
        );
        return plates;
    };
    let Some((h_lo, h_hi)) = plan_span(ha, spec.height, spec.align_height, spec.offset_height)
    else {
        eprintln!(
            "[brep] electrodes: footprint height collapsed (envelope {:.3} mm, margin {:.3} mm) — skipped",
            env.size(ha),
            spec.margin,
        );
        return plates;
    };

    // ── One plate per requested side ─────────────────────────────────────────
    let corners = spec.corner_style();
    let mut push = |max_side: bool| {
        let (n_lo, n_hi) = if max_side {
            let inner = env.hi[na] + spec.gap;
            (inner, inner + spec.thickness)
        } else {
            let inner = env.lo[na] - spec.gap;
            (inner - spec.thickness, inner)
        };
        let mut lo = [0.0; 3];
        let mut hi = [0.0; 3];
        lo[na] = n_lo;
        hi[na] = n_hi;
        lo[wa] = w_lo;
        hi[wa] = w_hi;
        lo[ha] = h_lo;
        hi[ha] = h_hi;
        plates.push(Plate {
            lo,
            hi,
            corner_radius: spec.corner_radius,
            corners,
            label: spec.label(max_side),
        });
    };

    if spec.sides.has_min() {
        push(false);
    }
    if spec.sides.has_max() {
        push(true);
    }
    plates
}

// ── Tests ─────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    /// A 20 × 10 × 4 mm envelope, easy to eyeball.
    fn env() -> Envelope {
        Envelope {
            lo: [0.0, 0.0, 0.0],
            hi: [20.0, 10.0, 4.0],
        }
    }

    fn spec(axis: ElectrodeAxis) -> ElectrodeSpec {
        ElectrodeSpec {
            axis,
            sides: ElectrodeSides::Both,
            thickness: 0.5,
            width: 0.0,
            height: 0.0,
            margin: 0.0,
            align_width: Align::Center,
            align_height: Align::Center,
            offset_width: 0.0,
            offset_height: 0.0,
            gap: 0.0,
            corner_radius: 0.0,
            corner_mode: String::new(),
        }
    }

    /// Auto sizing on every axis covers the envelope face exactly and grows
    /// outward, so the plate touches the scaffold without entering it.
    #[test]
    fn auto_footprint_is_flush_on_every_axis() {
        for axis in [ElectrodeAxis::X, ElectrodeAxis::Y, ElectrodeAxis::Z] {
            let e = env();
            let plates = plan_electrodes(&spec(axis), &e);
            assert_eq!(plates.len(), 2, "{axis:?}: expected both plates");
            let (na, wa, ha) = (axis.index(), axis.width_index(), axis.height_index());
            for p in &plates {
                assert!((p.lo[wa] - e.lo[wa]).abs() < 1e-12, "{axis:?}: width not flush");
                assert!((p.hi[wa] - e.hi[wa]).abs() < 1e-12, "{axis:?}: width not flush");
                assert!((p.lo[ha] - e.lo[ha]).abs() < 1e-12, "{axis:?}: height not flush");
                assert!((p.hi[ha] - e.hi[ha]).abs() < 1e-12, "{axis:?}: height not flush");
                assert!(
                    (p.hi[na] - p.lo[na] - 0.5).abs() < 1e-12,
                    "{axis:?}: wrong thickness"
                );
            }
            // Low plate below the envelope, high plate above it — never inside.
            assert!((plates[0].hi[na] - e.lo[na]).abs() < 1e-12);
            assert!((plates[1].lo[na] - e.hi[na]).abs() < 1e-12);
        }
    }

    /// Width / height are the *face-on* extents: horizontal then vertical for a
    /// side plate, X then Y for a top/bottom plate.
    #[test]
    fn width_and_height_map_to_the_face_on_axes() {
        let cases = [
            (ElectrodeAxis::X, 1usize, 2usize), // left/right plate: width = Y, height = Z
            (ElectrodeAxis::Y, 0, 2),           // front/back plate: width = X, height = Z
            (ElectrodeAxis::Z, 0, 1),           // top/bottom plate: width = X, "height" = Y
        ];
        for (axis, wa, ha) in cases {
            assert_eq!(axis.width_index(), wa, "{axis:?}: wrong width axis");
            assert_eq!(axis.height_index(), ha, "{axis:?}: wrong height axis");
            let mut s = spec(axis);
            s.width = 3.0;
            s.height = 2.0;
            let p = &plan_electrodes(&s, &env())[0];
            assert!((p.hi[wa] - p.lo[wa] - 3.0).abs() < 1e-12);
            assert!((p.hi[ha] - p.lo[ha] - 2.0).abs() < 1e-12);
        }
    }

    /// An explicit size defaults to centred inside the envelope face — the
    /// behaviour the plate had before alignment existed.
    #[test]
    fn explicit_size_defaults_to_centred() {
        let mut s = spec(ElectrodeAxis::Y);
        s.width = 10.0;
        let p = &plan_electrodes(&s, &env())[0];
        assert!((p.lo[0] - 5.0).abs() < 1e-12, "lo = {}", p.lo[0]);
        assert!((p.hi[0] - 15.0).abs() < 1e-12, "hi = {}", p.hi[0]);
    }

    /// Min / max alignment pins the footprint to one edge of the envelope face.
    #[test]
    fn alignment_pins_the_footprint_to_an_edge() {
        let mut s = spec(ElectrodeAxis::Y);
        s.width = 10.0;

        s.align_width = Align::Min;
        let p = &plan_electrodes(&s, &env())[0];
        assert!((p.lo[0] - 0.0).abs() < 1e-12 && (p.hi[0] - 10.0).abs() < 1e-12);

        s.align_width = Align::Max;
        let p = &plan_electrodes(&s, &env())[0];
        assert!((p.lo[0] - 10.0).abs() < 1e-12 && (p.hi[0] - 20.0).abs() < 1e-12);
    }

    /// The offset shifts the finished footprint, whatever the alignment.
    #[test]
    fn offset_shifts_the_footprint() {
        let mut s = spec(ElectrodeAxis::Y);
        s.width = 10.0;
        s.align_width = Align::Min;
        s.offset_width = 2.5;
        let p = &plan_electrodes(&s, &env())[0];
        assert!((p.lo[0] - 2.5).abs() < 1e-12 && (p.hi[0] - 12.5).abs() < 1e-12);
    }

    /// A margin grows (or shrinks) the auto footprint symmetrically — an
    /// overhanging contact pad, or a plate held back off the scaffold edges.
    #[test]
    fn margin_grows_and_shrinks_the_auto_footprint() {
        let mut s = spec(ElectrodeAxis::Y);
        s.margin = 1.0;
        let p = &plan_electrodes(&s, &env())[0];
        assert!((p.lo[0] + 1.0).abs() < 1e-12 && (p.hi[0] - 21.0).abs() < 1e-12);
        assert!((p.lo[2] + 1.0).abs() < 1e-12 && (p.hi[2] - 5.0).abs() < 1e-12);

        s.margin = -1.0;
        let p = &plan_electrodes(&s, &env())[0];
        assert!((p.lo[0] - 1.0).abs() < 1e-12 && (p.hi[0] - 19.0).abs() < 1e-12);
    }

    /// A margin that eats the whole face drops the plates instead of emitting an
    /// inverted box.
    #[test]
    fn collapsing_margin_drops_the_plates() {
        let mut s = spec(ElectrodeAxis::Y);
        s.margin = -3.0; // Z span is 4 mm → −3 mm per side leaves −2 mm
        assert!(plan_electrodes(&s, &env()).is_empty());
    }

    /// The gap moves the plate along its normal: positive lifts it off the
    /// scaffold, negative presses it in.  Thickness always grows outward.
    #[test]
    fn gap_stands_the_plate_off_the_face() {
        let mut s = spec(ElectrodeAxis::Y);
        s.gap = 0.25;
        let plates = plan_electrodes(&s, &env());
        assert!((plates[0].hi[1] + 0.25).abs() < 1e-12, "min plate not lifted");
        assert!((plates[1].lo[1] - 10.25).abs() < 1e-12, "max plate not lifted");

        s.gap = -0.25;
        let plates = plan_electrodes(&s, &env());
        assert!((plates[0].hi[1] - 0.25).abs() < 1e-12, "min plate not pressed in");
        assert!((plates[1].lo[1] - 9.75).abs() < 1e-12, "max plate not pressed in");
    }

    /// Sides select which faces get a plate, and the labels say which is which.
    #[test]
    fn sides_select_the_faces() {
        let mut s = spec(ElectrodeAxis::Z);
        s.sides = ElectrodeSides::Min;
        let plates = plan_electrodes(&s, &env());
        assert_eq!(plates.len(), 1);
        assert_eq!(plates[0].label, "electrode_bottom");

        s.sides = ElectrodeSides::Max;
        assert_eq!(plan_electrodes(&s, &env())[0].label, "electrode_top");

        s.sides = ElectrodeSides::None;
        assert!(plan_electrodes(&s, &env()).is_empty());

        let mut y = spec(ElectrodeAxis::Y);
        y.sides = ElectrodeSides::Both;
        let labels: Vec<_> = plan_electrodes(&y, &env())
            .into_iter()
            .map(|p| p.label)
            .collect();
        assert_eq!(labels, vec!["electrode_left", "electrode_right"]);
    }

    /// With no explicit sides the legacy rule applies: plates follow the Y trim
    /// sides, which is how the feature behaved before it had its own control.
    #[test]
    fn empty_sides_falls_back_to_the_trim_side() {
        assert_eq!(ElectrodeSides::parse("", Some("both")), ElectrodeSides::Both);
        assert_eq!(ElectrodeSides::parse("", Some("left")), ElectrodeSides::Min);
        assert_eq!(ElectrodeSides::parse("", Some("right")), ElectrodeSides::Max);
        assert_eq!(ElectrodeSides::parse("", Some("front")), ElectrodeSides::None);
        // An explicit choice always wins over the trim side.
        assert_eq!(
            ElectrodeSides::parse("both", Some("front")),
            ElectrodeSides::Both
        );
    }

    /// Corner mode maps to the right fillet axis: the plate outline by default,
    /// world-Z for the legacy "vertical" mode.
    #[test]
    fn corner_mode_picks_the_fillet_axis() {
        let mut s = spec(ElectrodeAxis::X);
        s.corner_radius = 0.0;
        assert_eq!(s.corner_style(), CornerStyle::Sharp);

        s.corner_radius = 0.2;
        assert_eq!(s.corner_style(), CornerStyle::Prism(PrismAxis::X));

        s.corner_mode = "vertical".into();
        assert_eq!(s.corner_style(), CornerStyle::Prism(PrismAxis::Z));

        s.corner_mode = "full".into();
        assert_eq!(s.corner_style(), CornerStyle::Full);
    }
}
