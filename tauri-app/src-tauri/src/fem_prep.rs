//! Shared FEM-preparation primitives used by every command that touches the
//! scaffold geometry (mesh preview, B-Rep preview, STEP export).
//!
//! Putting trim/fuse here means there is **one** place that decides the
//! cutting planes and **one** place that drops/clips segments — the viewport
//! mesh, the capsule-union preview, and the cadcore B-Rep export all observe
//! the same boundary.  That is the only way the UI can honour the
//! "WYSIWYG export" contract.
//!
//! # Coordinate convention
//!
//! `y_start / y_end` and `x_start / x_end` are the **centreline** extents of
//! the printed extrusion segments (skirt/brim excluded).  Filaments physically
//! extend half a diameter past these.  Trim planes are positioned at
//!
//! ```text
//!   y_min = y_start + offset
//!   y_max = y_end   - offset
//! ```
//!
//! so `offset = 0` puts the plane on the centreline of the outermost filament
//! and `offset = filament_diameter` removes the entire outermost row.  This
//! matches the user-facing spec: "trim distance ≈ half the filament diameter
//! removes the rounded terminal ends".

use gcode_parser::{Segment, SectionType};

// ── Bounds ───────────────────────────────────────────────────────────────────

/// Axis-aligned centreline bounds for a scaffold's printed extrusion segments.
///
/// Skirt / brim / raft are excluded — they are decorative and would extend
/// beyond the scaffold structure boundary, corrupting the trim reference.
#[derive(Debug, Clone, Copy)]
pub struct ScaffoldBounds {
    pub x_start: f32,
    pub x_end:   f32,
    pub y_start: f32,
    pub y_end:   f32,
}

impl ScaffoldBounds {
    /// Compute the centreline bounding box of all extrusion segments in
    /// `segments` (skirt/brim/raft excluded).  Returns a safe fallback if no
    /// usable segment is found, so downstream code never sees `f32::MAX`.
    pub fn from_segments(segments: &[Segment]) -> Self {
        let mut x_min = f32::MAX;
        let mut x_max = f32::MIN;
        let mut y_min = f32::MAX;
        let mut y_max = f32::MIN;

        for seg in segments {
            if !seg.is_extrusion {
                continue;
            }
            match seg.section {
                SectionType::Skirt | SectionType::Brim | SectionType::Raft => continue,
                _ => {}
            }
            for p in [seg.start, seg.end] {
                x_min = x_min.min(p[0]);
                x_max = x_max.max(p[0]);
                y_min = y_min.min(p[1]);
                y_max = y_max.max(p[1]);
            }
        }

        if x_min == f32::MAX || y_min == f32::MAX {
            Self {
                x_start: 0.0, x_end: 20.0,
                y_start: 0.0, y_end: 20.0,
            }
        } else {
            Self {
                x_start: x_min, x_end: x_max,
                y_start: y_min, y_end: y_max,
            }
        }
    }
}

// ── Trim ─────────────────────────────────────────────────────────────────────

/// Which terminal sides to clip.  Mirrors the React `TrimSide` enum.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrimSide {
    None,
    /// Y-axis (legacy): both Y terminals.
    Both,
    Left,
    Right,
    /// X-axis: both X terminals.
    BothX,
    Front,
    Back,
    /// All four terminals (X + Y).
    All,
}

impl TrimSide {
    pub fn parse(s: Option<&str>) -> Self {
        match s.unwrap_or("both") {
            "both"   => Self::Both,
            "left"   => Self::Left,
            "right"  => Self::Right,
            "both_x" => Self::BothX,
            "front"  => Self::Front,
            "back"   => Self::Back,
            "all"    => Self::All,
            _        => Self::Both,
        }
    }

    pub fn cut_y_left(self)  -> bool { matches!(self, Self::Both | Self::Left  | Self::All) }
    pub fn cut_y_right(self) -> bool { matches!(self, Self::Both | Self::Right | Self::All) }
    pub fn cut_x_front(self) -> bool { matches!(self, Self::BothX | Self::Front | Self::All) }
    pub fn cut_x_back(self)  -> bool { matches!(self, Self::BothX | Self::Back  | Self::All) }
}

/// Half-spaces that survive the trim — anything outside `[*_min, *_max]` is
/// discarded.  `OPEN` means "no clip on that side".
#[derive(Debug, Clone, Copy)]
pub struct TrimPlanes {
    pub y_min: f32,
    pub y_max: f32,
    pub x_min: f32,
    pub x_max: f32,
}

const OPEN: f32 = 1.0e6;

impl TrimPlanes {
    pub const fn open() -> Self {
        Self { y_min: -OPEN, y_max: OPEN, x_min: -OPEN, x_max: OPEN }
    }

    /// Resolve the four cutting planes, preferring scaffold structure dimensions.
    ///
    /// ## Reference boundary selection
    ///
    /// When `structure_width` / `structure_length` are provided (scaffold-generator
    /// context) the trim planes are anchored to the **structural face**:
    ///
    /// ```text
    ///   y_max_trim = structure_width - offset
    ///   y_min_trim = 0              + offset
    /// ```
    ///
    /// This is correct because P-shape scaffold legs start at y = 0 and the
    /// U-turn arcs go up to y = structure_width.  The arcs are *not* terminals
    /// — they are internal joints.  The straight leg ends at
    /// `y = structure_width - line_path_radius`, so:
    ///
    /// * `offset ≥ line_path_radius` removes the entire arc → clean flat cap on
    ///   the straight-leg endpoint.
    /// * `offset = filament_diameter / 2` (the old default) only nicks the arc
    ///   tip — visually the scaffold still looks rounded.
    ///
    /// When structure dims are *not* available (imported G-code) the fallback
    /// uses the segment centreline bounds ± filament_radius.  This replicates
    /// the old behaviour for non-scaffold models.
    /// `arc_radius`: `line_path_radius` from scaffold params.  When > 0 the
    /// effective offset is raised to at least this value so the cut never lands
    /// inside the U-turn arc (which would produce a segment-level approximation
    /// artefact in the mesh preview, analogous to the angled-cap bug in the BRep
    /// export).
    pub fn from_params(
        bounds:           ScaffoldBounds,
        filament_radius:  f32,
        offset:           f32,
        side:             TrimSide,
        structure_width:  Option<f32>,
        structure_length: Option<f32>,
        arc_radius:       f32,   // line_path_radius; 0 = no arc correction
    ) -> Self {
        if side == TrimSide::None {
            return Self::open();
        }

        // ── Reference bounds ──────────────────────────────────────────────────
        let (y_lo, y_hi) = match structure_width {
            Some(w) => (bounds.y_start.min(0.0), w.max(bounds.y_end)),
            None    => (bounds.y_start - filament_radius,
                        bounds.y_end   + filament_radius),
        };
        let (x_lo, x_hi) = match structure_length {
            Some(l) => (bounds.x_start.min(0.0), l.max(bounds.x_end)),
            None    => (bounds.x_start - filament_radius,
                        bounds.x_end   + filament_radius),
        };

        // ── Effective offset (mirrors logic in brep::pipeline::build_trim_planes)
        //
        // • Raise to arc_radius so the cut is always on the straight leg
        // • Clamp so planes can't invert (kept slab ≥ 2×filament_radius)
        let base   = offset.max(arc_radius);
        let min_sl = filament_radius * 2.0;
        let eff_y  = base.min(((y_hi - y_lo) - min_sl) * 0.5).max(0.0);
        let eff_x  = base.min(((x_hi - x_lo) - min_sl) * 0.5).max(0.0);

        Self {
            y_min: if side.cut_y_left()  { y_lo + eff_y } else { -OPEN },
            y_max: if side.cut_y_right() { y_hi - eff_y } else {  OPEN },
            x_min: if side.cut_x_front() { x_lo + eff_x } else { -OPEN },
            x_max: if side.cut_x_back()  { x_hi - eff_x } else {  OPEN },
        }
    }
}

/// Sutherland–Hodgman style clip on a single axis.  `axis = 0` → x, `axis = 1` → y.
///
/// A segment that starts EXACTLY on the trim boundary and then exits the kept
/// slab (e.g. an arc segment starting at y=trim_hi and going upward) would
/// produce t0=t1=0 → a zero-length degenerate result.  We return `None` for
/// these: they contribute nothing to the mesh and would add a duplicate point
/// to the polyline, confusing the tube mesh cap direction or causing
/// `SweepError::CoincidentWaypoints` in the BRep pipeline.
fn clip_segment_axis(
    p1: [f32; 3], p2: [f32; 3], axis: usize, lo: f32, hi: f32, filament_radius: f32,
) -> Option<([f32; 3], [f32; 3])> {
    let d = p2[axis] - p1[axis];
    let margin = filament_radius * 0.99;
    let relaxed_lo = lo - margin;
    let relaxed_hi = hi + margin;

    if d.abs() < 1.0e-5 {
        // Axis-aligned filament perpendicular to this trim direction:
        // keep when its physical envelope intersects the kept slab.
        return if p1[axis] >= relaxed_lo && p1[axis] <= relaxed_hi {
            Some((p1, p2))
        } else {
            None
        };
    }
    let (r0, r1) = if d > 0.0 {
        ((relaxed_lo - p1[axis]) / d, (relaxed_hi - p1[axis]) / d)
    } else {
        ((relaxed_hi - p1[axis]) / d, (relaxed_lo - p1[axis]) / d)
    };
    let t0 = r0.max(0.0);
    let t1 = r1.min(1.0);
    // Reject degenerate zero-length results (t0 ≥ t1 or both == 0).
    if t1 - t0 < 1.0e-7 {
        return None;
    }
    let lerp = |t: f32| [
        p1[0] + (p2[0] - p1[0]) * t,
        p1[1] + (p2[1] - p1[1]) * t,
        p1[2] + (p2[2] - p1[2]) * t,
    ];
    Some((lerp(t0), lerp(t1)))
}


/// Apply trim planes to the segment stream.
///
/// Returns the kept segment list **and** counters useful for diagnostics:
/// dropped segments (fully outside) and clipped segments (straddling a plane).
pub struct TrimReport {
    pub kept:    Vec<Segment>,
    pub dropped: usize,
    pub clipped: usize,
}

pub fn trim_segments(segments: &[Segment], planes: TrimPlanes, filament_radius: f32) -> TrimReport {
    let mut kept    = Vec::with_capacity(segments.len());
    let mut dropped = 0usize;
    let mut clipped = 0usize;

    for seg in segments {
        if !seg.is_extrusion {
            // Travel moves pass through untouched — they carry no geometry.
            kept.push(seg.clone());
            continue;
        }
        let orig_start = seg.start;
        let orig_end   = seg.end;

        let after_x = match clip_segment_axis(orig_start, orig_end, 0, planes.x_min, planes.x_max, filament_radius) {
            Some(pair) => pair,
            None => { dropped += 1; continue; }
        };
        let after_y = match clip_segment_axis(after_x.0, after_x.1, 1, planes.y_min, planes.y_max, filament_radius) {
            Some(pair) => pair,
            None => { dropped += 1; continue; }
        };

        if after_y.0 != orig_start || after_y.1 != orig_end {
            clipped += 1;
        }
        let mut new_seg = seg.clone();
        new_seg.start = after_y.0;
        new_seg.end   = after_y.1;
        kept.push(new_seg);
    }

    TrimReport { kept, dropped, clipped }
}

// ── Tests ────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use gcode_parser::SectionType;

    fn ex_seg(start: [f32; 3], end: [f32; 3]) -> Segment {
        Segment { start, end, section: SectionType::Infill, layer: 0, is_extrusion: true }
    }

    #[test]
    fn bounds_skip_skirt() {
        let segs = vec![
            Segment { start: [-50.0, -50.0, 0.0], end: [-40.0, -50.0, 0.0],
                section: SectionType::Skirt, layer: 0, is_extrusion: true },
            ex_seg([0.0, 0.0, 0.0], [10.0, 0.0, 0.0]),
            ex_seg([0.0, 5.0, 0.0], [10.0, 5.0, 0.0]),
        ];
        let b = ScaffoldBounds::from_segments(&segs);
        assert!((b.x_start - 0.0).abs() < 1e-5, "got x_start={}", b.x_start);
        assert!((b.x_end   - 10.0).abs() < 1e-5);
        assert!((b.y_start - 0.0).abs() < 1e-5);
        assert!((b.y_end   - 5.0).abs() < 1e-5);
    }

    #[test]
    fn trim_open_keeps_all() {
        let segs = vec![
            ex_seg([0.0, 0.0, 0.0], [10.0, 0.0, 0.0]),
            ex_seg([0.0, 5.0, 0.0], [10.0, 5.0, 0.0]),
        ];
        let report = trim_segments(&segs, TrimPlanes::open(), 0.2);
        assert_eq!(report.kept.len(),  segs.len());
        assert_eq!(report.dropped, 0);
        assert_eq!(report.clipped, 0);
    }

    #[test]
    fn trim_drops_outer_axis_aligned_row() {
        // X-direction filament whose centreline is on the trim plane should be
        // dropped — that is the only way to avoid the half-cylinder protruding
        // past the cut face.
        //
        // With structure_width=5, offset=0.5:
        //   y_max_trim = 5.0 - 0.5 = 4.5
        // Row at y=5.0 → dropped.
        // Row at y=1.2 → kept.
        let segs = vec![
            ex_seg([0.0, 0.0, 0.0],  [10.0, 0.0, 0.0]),   // outermost low row → dropped
            ex_seg([0.0, 1.2, 0.0],  [10.0, 1.2, 0.0]),   // next row → kept
            ex_seg([0.0, 5.0, 0.0],  [10.0, 5.0, 0.0]),   // outermost high row → dropped
        ];
        let bounds = ScaffoldBounds::from_segments(&segs);
        let planes = TrimPlanes::from_params(
            bounds,
            /* filament_radius = */ 0.2,
            /* offset = */ 0.5,
            TrimSide::Both,
            /* structure_width = */ Some(5.0),   // y_max_trim = 5.0 - 0.5 = 4.5
            /* structure_length = */ None,
            /* arc_radius = */ 0.0,
        );
        let report = trim_segments(&segs, planes, 0.2);
        assert!(report.dropped >= 1,
                "expected at least one row dropped, got dropped={} clipped={}",
                report.dropped, report.clipped);
        // The kept segments must all have centrelines within [y_min_trim, y_max_trim].
        for s in &report.kept {
            assert!(s.start[1] >= planes.y_min - 1e-3 && s.start[1] <= planes.y_max + 1e-3,
                    "kept segment y={} outside trim [{},{}]",
                    s.start[1], planes.y_min, planes.y_max);
        }
    }

    #[test]
    fn trim_clips_perpendicular_filament_and_records_it() {
        // Y-direction filament crossing the trim plane should be shortened
        // to end exactly at the plane and the `clipped` counter must fire.
        let segs = vec![ex_seg([0.0, -1.0, 0.0], [0.0, 5.0, 0.0])];
        let planes = TrimPlanes {
            y_min: 0.0, y_max: 4.0, x_min: -10.0, x_max: 10.0,
        };
        let report = trim_segments(&segs, planes, 0.2);
        assert_eq!(report.kept.len(), 1);
        let seg = &report.kept[0];
        assert!((seg.start[1] - (-0.198)).abs() < 1e-5, "start y not on relaxed plane: {:?}", seg.start);
        assert!((seg.end[1]   - 4.198).abs() < 1e-5, "end y not on relaxed plane: {:?}",   seg.end);
        assert_eq!(report.clipped, 1);
        assert_eq!(report.dropped, 0);
    }

    impl std::fmt::Debug for TrimReport {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.debug_struct("TrimReport")
                .field("kept", &self.kept.len())
                .field("dropped", &self.dropped)
                .field("clipped", &self.clipped)
                .finish()
        }
    }
}
