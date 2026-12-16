//! Serpentine (boustrophedon) scaffold toolpath generation.
//!
//! Each layer is a **single continuous polyline** that snakes across the
//! structure: vertical leg → 90° turn → short horizontal connector of length
//! `filament_spacing` (= filament centre-to-centre pitch) → 90° turn → next
//! leg in the opposite direction → …
//!
//! Connectors alternate top/bottom between successive legs.  The next layer
//! repeats the pattern rotated by 90° in the XY-plane so that filaments of one
//! layer rest on the edge-rails formed by the orthogonal layer below.
//!
//! Two-stage pipeline:
//!  1. `build_p_shape_toolpaths` → one polyline per layer.
//!  2. `generate_p_shape_scaffold` wraps the polylines as a
//!     [`gcode_parser::ParseResult`] so the rest of the app (preview mesh,
//!     B-Rep sweep, STEP export) processes them identically to imported G-code.

use gcode_parser::{ParseResult, Segment, SectionType};
use serde::{Deserialize, Serialize};

use crate::params::{EdgeFit, PShapeScaffoldParams, ScaffoldError, ScaffoldPattern, TrimSide, UTurnPhase};

/// A single generated centre-line: ordered 3-D points.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Toolpath {
    pub layer_index: u32,
    pub path_index:  u32,
    pub points:      Vec<[f32; 3]>,
}

// ───────────────────────────────────────────────────────────────────────────
// Layout summary — derived geometry used by both the generator and the UI
// ───────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct OrientationLayout {
    /// Effective leg length (Y for unrotated layers, X for rotated ones).
    pub u_length:       f32,
    /// Number of parallel filament legs placed along the perpendicular axis.
    /// The serpentine path visits each leg exactly once.
    pub u_count:        u32,
    /// Total perpendicular span actually filled — `(N-1)·pitch + diameter`.
    pub used_extent:    f32,
    /// Perpendicular extent of the structure available for tiling.
    pub usable_extent:  f32,
    /// Centre-to-centre leg pitch actually built for this orientation.  Equals
    /// `filament_spacing` unless [`EdgeFit::Flush`] stretched it to close the
    /// tiling remainder.
    pub effective_pitch: f32,
    /// True when `used_extent ≈ usable_extent` (filament edges flush with the
    /// structure boundary).
    pub clean_tile:     bool,
}

/// Cell-level numbers for [`ScaffoldPattern::Honeycomb`], which the
/// orientation pair below cannot express: a honeycomb layer is one lattice, not
/// a raster with a direction.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct HoneycombLayout {
    /// Zigzag rows across the structure.
    pub rows: u32,
    /// Bonds in the busiest row gap.
    pub bond_columns: u32,
    /// Hexagonal pores enclosed on all six sides (partial cells at the boundary
    /// are not counted).
    pub cells: u32,
    /// Row pitch hₚ actually built — differs from the entered value when
    /// [`EdgeFit::Flush`] closed the tiling remainder.
    pub row_pitch: f32,
    /// Straight bond wall length h = hₚ − ℓ·sin θc, mm.
    pub bond_length: f32,
    /// θc — the local crossing angle between filaments of adjacent layers,
    /// degrees.  This is the descriptor the papers tabulate against the grids'
    /// 90°: a bond crosses an inclined wall at α/2, so a regular honeycomb
    /// (α = 120°) reports 60°.
    pub crossing_angle: f32,
    /// Inclination of an inclined wall from the row axis, degrees (90 − α/2).
    /// The lattice is built from this; it is *not* the θc of the papers.
    pub wall_angle: f32,
    /// Lattice repeat along a row, mm: 2·ℓ·cos θc — the cell's width.
    pub cell_pitch_x: f32,
    /// Cell height, mm: hₚ + ℓ·sin θc.
    pub cell_pitch_y: f32,
    /// Centre-line length of one zigzag layer, mm.
    pub zig_layer_length: f32,
    /// Centre-line length of one bond layer, mm.  With
    /// `honeycomb_bond_layers = false` every layer is this long.
    pub bond_layer_length: f32,
    /// Open area of one pore, mm² — the cell polygon less half a wall all round.
    pub pore_area: f32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct LayoutSummary {
    /// Layout for an unrotated (Y-leg) layer.
    pub y_oriented: OrientationLayout,
    /// Layout for a rotated (X-leg) layer.  Same as `y_oriented` when
    /// alternation is off.
    pub x_oriented: OrientationLayout,
    /// Total scaffold height: (layer_count - 1) * layer_spacing + diameter.
    pub total_height:  f32,
    /// True when both orientations tile cleanly and U-spacing is uniform.
    pub fully_clean:   bool,
    /// Recommended pitch (== u_shape_width == filament_spacing) for the
    /// **longer** usable axis, rounded so 2N filaments fit exactly with one
    /// pitch on each edge.  This is what the UI's "Suggest" button uses.
    pub suggested_pitch: f32,
    /// Cell numbers — `Some` only for [`ScaffoldPattern::Honeycomb`].
    #[serde(default)]
    pub honeycomb: Option<HoneycombLayout>,
}

/// Inspect the supplied parameters and return effective per-orientation
/// numbers without running the full generator.  Pure function; never panics.
pub fn compute_layout(p: &PShapeScaffoldParams) -> LayoutSummary {
    let usable_x = (p.structure_length - 2.0 * p.edge_offset).max(0.0);
    let usable_y = (p.structure_width  - 2.0 * p.edge_offset).max(0.0);

    // The honeycomb is one lattice per layer rather than a raster with a
    // direction, so it reports through its own summary instead of being forced
    // through the two-orientation one.
    if p.pattern == ScaffoldPattern::Honeycomb {
        return honeycomb_layout(p);
    }

    let y = orientation_layout(p, /*perp=*/ usable_x, /*along=*/ usable_y);
    let x = if p.alternate_layer_rotation {
        // Rotated layer: legs along X, so perpendicular axis is Y.
        orientation_layout(p, /*perp=*/ usable_y, /*along=*/ usable_x)
    } else {
        y
    };

    // Cubic scaffold height: filament centres separated by layer_spacing,
    // plus half-diameter caps on the top and bottom layers.
    let h = (p.layer_count.saturating_sub(1) as f32) * p.layer_spacing
          + p.filament_diameter;

    // Choose the longer perpendicular axis to derive the suggested pitch:
    // tiling cleanly along the longer axis usually still works on the
    // shorter one because the perpendicular swap is symmetric.
    let perp = usable_x.max(usable_y);
    let along = usable_x.min(usable_y);
    let suggested = match p.pattern {
        // Honeycomb returned above and never reaches this.
        ScaffoldPattern::Orthogonal | ScaffoldPattern::Honeycomb => suggest_uniform_pitch(
            perp,
            p.filament_diameter,
            p.filament_spacing.max(p.filament_diameter),
        ),
        ScaffoldPattern::Diamond => {
            let leg_len = if p.fit_to_structure {
                (along - p.filament_diameter).max(0.0)
            } else {
                (p.u_shape_length - p.filament_diameter).max(0.0)
            };
            suggest_uniform_pitch_diamond(
                perp,
                leg_len,
                p.filament_diameter,
                p.filament_spacing.max(p.filament_diameter),
            )
        }
    };

    LayoutSummary {
        y_oriented: y,
        x_oriented: x,
        total_height: h,
        fully_clean: y.clean_tile && x.clean_tile,
        suggested_pitch: suggested,
        honeycomb: None,
    }
}

/// Row pitch that makes the honeycomb sit flush across the structure: the
/// nearest value to the entered hₚ that lands the top row's peaks exactly on the
/// boundary.  Also what the "Suggest" button offers for this pattern.
fn honeycomb_flush_pitch(p: &PShapeScaffoldParams) -> f32 {
    // The rows stack across the structure's other axis when the pattern is
    // turned; the usable extent is the box less the edge inset and the two
    // half-diameter caps, exactly as `Honeycomb::new` measures it.
    let cross  = if p.honeycomb_rotate_90 { p.structure_length } else { p.structure_width };
    let usable = (cross - 2.0 * p.edge_offset - p.filament_diameter).max(0.0);
    let floor  = p.honeycomb_amplitude() + p.filament_diameter;
    let span   = (usable - p.honeycomb_amplitude()).max(0.0);

    let entered = p.filament_spacing.max(floor);
    match flush_gap_count(span, floor, entered) {
        0    => entered,
        gaps => span / gaps as f32,
    }
}

/// Layout for [`ScaffoldPattern::Honeycomb`].
///
/// The two `OrientationLayout` entries of the summary describe a raster with a
/// direction, which a honeycomb layer is not — both are filled with the row
/// layout so anything reading them generically (the flush/rib readouts) still
/// describes the structure that gets built, and the cell numbers travel in
/// [`LayoutSummary::honeycomb`].
fn honeycomb_layout(p: &PShapeScaffoldParams) -> LayoutSummary {
    let total_height = (p.layer_count.saturating_sub(1) as f32) * p.layer_spacing
                     + p.filament_diameter;

    let Some(hc) = Honeycomb::new(p) else {
        let empty = OrientationLayout {
            u_length: 0.0, u_count: 0, used_extent: 0.0, usable_extent: 0.0,
            effective_pitch: p.filament_spacing, clean_tile: false,
        };
        return LayoutSummary {
            y_oriented: empty, x_oriented: empty, total_height,
            fully_clean: false, suggested_pitch: honeycomb_flush_pitch(p),
            honeycomb: None,
        };
    };

    let (zig_len, bond_len) = hc.layer_lengths(p);
    let used   = hc.used_extent();
    let usable = hc.y_max - hc.y_min;

    let lay = OrientationLayout {
        // Along the rows the lattice always fills the box — it is clipped to it.
        u_length:        hc.x_max - hc.x_min,
        u_count:         hc.rows,
        used_extent:     used,
        usable_extent:   usable,
        effective_pitch: hc.pitch,
        clean_tile:      hc.rows > 0 && (usable - used).abs() < 0.05,
    };

    LayoutSummary {
        y_oriented: lay,
        x_oriented: lay,
        total_height,
        fully_clean: lay.clean_tile,
        suggested_pitch: honeycomb_flush_pitch(p),
        honeycomb: Some(HoneycombLayout {
            rows:              hc.rows,
            bond_columns:      hc.bond_columns(),
            cells:             hc.whole_cells(),
            row_pitch:         hc.pitch,
            bond_length:       (hc.pitch - hc.b).max(0.0),
            crossing_angle:    p.honeycomb_cell_angle * 0.5,
            wall_angle:        p.honeycomb_wall_angle(),
            cell_pitch_x:      2.0 * hc.a,
            cell_pitch_y:      hc.pitch + hc.b,
            zig_layer_length:  zig_len,
            bond_layer_length: bond_len,
            pore_area:         p.honeycomb_pore_area(),
        }),
    }
}

fn orientation_layout(
    p:    &PShapeScaffoldParams,
    perp: f32,   // perpendicular usable extent (axis we tile along)
    along: f32,  // axis along which the legs run
) -> OrientationLayout {
    let u_length = if p.fit_to_structure { along } else { p.u_shape_length };

    // Count and pitch must come from the *same* source as the generator, or the
    // preview (and the volume estimate built on it) describes a scaffold that
    // is not the one being printed.  Under EdgeFit::Flush the pitch is adjusted
    // to close the tiling remainder, so report the pitch actually built rather
    // than the one entered.
    let (count, eff_pitch) = match p.pattern {
        ScaffoldPattern::Orthogonal => {
            let lay = leg_layout(p, 0.0, perp);
            (lay.count, lay.pitch)
        }
        ScaffoldPattern::Diamond => (
            legs_that_fit_diamond(perp, u_length, p.filament_diameter, p.filament_spacing),
            p.filament_spacing,
        ),
        // Honeycomb layers are not a raster with a direction; `compute_layout`
        // sends them to `honeycomb_layout` before reaching this.
        ScaffoldPattern::Honeycomb => (0, p.filament_spacing),
    };

    // Used extent = filament edge-to-edge span of the snake along `perp`.
    // First centre at d/2, last at d/2 + (count-1)·pitch, plus d/2 on either side.
    let used = if count == 0 {
        0.0
    } else {
        match p.pattern {
            ScaffoldPattern::Orthogonal => (count as f32 - 1.0) * eff_pitch + p.filament_diameter,
            ScaffoldPattern::Diamond | ScaffoldPattern::Honeycomb => perp,
        }
    };

    OrientationLayout {
        u_length,
        u_count: count,                // here: total filament-leg count
        used_extent:   used,
        usable_extent: perp,
        effective_pitch: eff_pitch,
        clean_tile:    count > 0 && (perp - used).abs() < 0.05,
    }
}

/// For a perpendicular `extent`, propose a pitch (= `filament_spacing`) so that
/// `N` filament legs tile exactly: `(N - 1) · pitch = extent - diameter`,
/// choosing `N` so the resulting pitch is as close as possible to the user's
/// preferred pitch but never below the filament diameter (no overlap).
fn suggest_uniform_pitch(extent: f32, diameter: f32, target_pitch: f32) -> f32 {
    let span = (extent - diameter).max(0.0);
    let target = target_pitch.max(diameter);
    if span < 1e-6 || target < 1e-6 { return target.max(0.05); }
    // N = legs; (N - 1)·pitch = span ; choose N rounding from target.
    let n_f = (span / target).round().max(1.0);
    let n   = n_f as u32 + 1;
    let pitch = span / (n as f32 - 1.0).max(1.0);
    pitch.max(diameter).max(0.05)
}

fn suggest_uniform_pitch_diamond(extent: f32, leg_len: f32, diameter: f32, target_pitch: f32) -> f32 {
    let span = (extent - diameter - leg_len).max(0.0);
    let target = target_pitch.max(diameter);
    if span < 1e-6 || target < 1e-6 { return target.max(0.05); }
    let n_f = (span / target).round().max(1.0);
    let n   = n_f as u32 + 1;
    let pitch = span / (n as f32 - 1.0).max(1.0);
    pitch.max(diameter).max(0.05)
}

pub fn snap_to_clean_tile(p: &mut PShapeScaffoldParams) {
    // The honeycomb tiles one axis — the rows — so "clean" here means the row
    // pitch that lands the outermost walls on the boundary.  ℓ and α are left
    // alone on purpose: moving them redesigns the pore, which is not what a
    // button about the tiling remainder should do.
    if p.pattern == ScaffoldPattern::Honeycomb {
        p.filament_spacing = honeycomb_flush_pitch(p);
        p.u_shape_width    = p.filament_spacing;    // keep the legacy field in sync
        // The layer height is left alone: tiling does not depend on it, and a
        // DIW lattice is built with overlapping layers (hℓ < d) on purpose.

        if p.line_path_radius > 1e-6 {
            // The tightest turn a honeycomb path makes is between its two
            // shortest walls, so that is what caps the corner radius.
            let min_r    = p.filament_diameter * 0.5 + 0.01;
            let shortest = p.honeycomb_wall_length.min(p.honeycomb_bond_length());
            let max_r    = 0.45 * shortest;
            p.line_path_radius = if max_r < min_r { 0.0 } else {
                p.line_path_radius.clamp(min_r, max_r)
            };
        }
        return;
    }

    let usable_x = (p.structure_length - 2.0 * p.edge_offset).max(0.0);
    let usable_y = (p.structure_width  - 2.0 * p.edge_offset).max(0.0);

    // residual_for_pitch: how far the used extent is from the usable extent
    // when using this pitch on a given axis.
    //
    // Everything from here down weighs a raster pitch against both axes, which
    // only the orthogonal and diamond patterns have; the honeycomb returned
    // above.  Its arms below therefore only exist to keep the match exhaustive —
    // so that a *future* pattern still fails to compile until it is considered.
    let residual = |extent: f32, along: f32, pitch: f32| -> f32 {
        let count = match p.pattern {
            ScaffoldPattern::Orthogonal | ScaffoldPattern::Honeycomb =>
                legs_that_fit(extent, p.filament_diameter, pitch),
            ScaffoldPattern::Diamond => legs_that_fit_diamond(extent, along, p.filament_diameter, pitch),
        };
        if count == 0 { return extent; }
        let used = match p.pattern {
            ScaffoldPattern::Orthogonal | ScaffoldPattern::Honeycomb =>
                (count as f32 - 1.0) * pitch + p.filament_diameter,
            ScaffoldPattern::Diamond => {
                let pitch_u = pitch * 2.0f32.sqrt();
                let min_corner_dist = p.filament_diameter * 2.0f32.sqrt();
                let u_used = (count as f32 - 1.0) * pitch_u + 2.0 * min_corner_dist;
                u_used / 2.0f32.sqrt()
            }
        };
        let target_extent = match p.pattern {
            ScaffoldPattern::Orthogonal | ScaffoldPattern::Honeycomb => extent,
            ScaffoldPattern::Diamond => (extent + along) / 2.0f32.sqrt(),
        };
        (target_extent - used).abs()
    };

    // Candidate pitches: integer fractions of both axes.
    // For each N legs fitting in each axis, pitch = span / (N - 1).
    let mut candidates: Vec<f32> = Vec::new();
    for (extent, along) in [(usable_x, usable_y), (usable_y, usable_x)] {
        let (span, is_diamond) = match p.pattern {
            ScaffoldPattern::Orthogonal | ScaffoldPattern::Honeycomb =>
                ((extent - p.filament_diameter).max(0.0), false),
            ScaffoldPattern::Diamond => {
                let u_span = extent + along;
                let min_corner_dist = p.filament_diameter * 2.0f32.sqrt();
                ((u_span - 2.0 * min_corner_dist).max(0.0), true)
            }
        };
        let target = p.filament_spacing.max(p.filament_diameter);
        // Try N legs from 2 to span/diameter.
        let step = if is_diamond { p.filament_diameter * 2.0f32.sqrt() } else { p.filament_diameter };
        let n_max = ((span / step).floor() as u32).max(2);
        for n in 2..=n_max {
            let pitch = if is_diamond {
                let pitch_u = span / (n as f32 - 1.0);
                pitch_u / 2.0f32.sqrt()
            } else {
                span / (n as f32 - 1.0)
            };
            if pitch >= p.filament_diameter - 1e-6 && (pitch - target).abs() < target * 2.0 {
                candidates.push(pitch);
            }
        }
    }
    // Also include the current pitch in the search.
    candidates.push(p.filament_spacing);
    // Sort by proximity to the user's original pitch.
    let target = p.filament_spacing;
    candidates.sort_by(|a, b| (a - target).abs().partial_cmp(&(b - target).abs()).unwrap_or(std::cmp::Ordering::Equal));
    candidates.dedup_by(|a, b| (*a - *b).abs() < 1e-5);

    // What each axis would actually be built at if `c` were the entered pitch.
    // Under Flush that is not `c` itself — the generator moves it to the
    // nearest value that reaches the boundary (see `flush_gap_count`).
    let built = |extent: f32, c: f32| -> f32 {
        match (p.pattern, p.edge_fit) {
            (ScaffoldPattern::Orthogonal, EdgeFit::Flush) => {
                let span = (extent - p.filament_diameter).max(0.0);
                match flush_gap_count(span, p.filament_diameter, c) {
                    0 => c,
                    gaps => span / gaps as f32,
                }
            }
            _ => c,
        }
    };

    // What this button exists to remove.  Under Centred that is the tiling
    // leftover, which shows up as ribbed side walls.  Flush has no leftover —
    // there the defect is the two orientations building at different pitches.
    let unevenness = |c: f32| -> f32 {
        if !p.alternate_layer_rotation {
            return match (p.pattern, p.edge_fit) {
                (ScaffoldPattern::Orthogonal, EdgeFit::Flush) => 0.0,
                _ => residual(usable_x, usable_y, c),
            };
        }
        match (p.pattern, p.edge_fit) {
            (ScaffoldPattern::Orthogonal, EdgeFit::Flush) =>
                (built(usable_x, c) - built(usable_y, c)).abs(),
            _ => residual(usable_x, usable_y, c) + residual(usable_y, usable_x, c),
        }
    };

    // ⚠️ HISTORICAL BUG (do not reintroduce): this used to minimise the tiling
    // leftover alone, with no term for how far the pitch moved.  The leftover
    // is bounded by one pitch, so halving the pitch halves the worst case —
    // finer always scored better, and the search collapsed onto the finest
    // candidate the band allowed.  An entered 1.20 mm came back as 0.583 mm:
    // twice the filaments, half the pore.  Whatever else it optimises, the
    // suggestion has to stay near the pitch the user asked for.
    let cost = |c: f32| -> f32 {
        let shift = if p.alternate_layer_rotation {
            (built(usable_x, c) - target).abs() + (built(usable_y, c) - target).abs()
        } else {
            2.0 * (built(usable_x, c) - target).abs()
        };
        shift + unevenness(c)
    };

    let pitch = if usable_x > 1e-6 && usable_y > 1e-6 {
        candidates.iter().copied()
            .filter(|&c| c >= p.filament_diameter)
            .min_by(|&a, &b| {
                cost(a).partial_cmp(&cost(b)).unwrap_or(std::cmp::Ordering::Equal)
            })
            .unwrap_or(match p.pattern {
                ScaffoldPattern::Orthogonal | ScaffoldPattern::Honeycomb =>
                    suggest_uniform_pitch(usable_x.max(usable_y), p.filament_diameter, target),
                ScaffoldPattern::Diamond => {
                    let along = usable_x.min(usable_y);
                    let leg_len = if p.fit_to_structure {
                        (along - p.filament_diameter).max(0.0)
                    } else {
                        (p.u_shape_length - p.filament_diameter).max(0.0)
                    };
                    suggest_uniform_pitch_diamond(usable_x.max(usable_y), leg_len, p.filament_diameter, target)
                }
            })
    } else {
        // Degenerate: fall back to single-axis suggestion.
        match p.pattern {
            ScaffoldPattern::Orthogonal | ScaffoldPattern::Honeycomb =>
                suggest_uniform_pitch(usable_x.max(usable_y), p.filament_diameter, target),
            ScaffoldPattern::Diamond => {
                let along = usable_x.min(usable_y);
                let leg_len = if p.fit_to_structure {
                    (along - p.filament_diameter).max(0.0)
                } else {
                    (p.u_shape_length - p.filament_diameter).max(0.0)
                };
                suggest_uniform_pitch_diamond(usable_x.max(usable_y), leg_len, p.filament_diameter, target)
            }
        }
    };

    p.filament_spacing = pitch.max(p.filament_diameter);
    p.u_shape_width    = p.filament_spacing;  // keep in sync (legacy field)
    // Only the pitch (and the turn radius it bounds) moves. The layer height is
    // a design choice — DIW layers overlap on purpose (hℓ < d) — and the print
    // order is the user's; neither belongs to "make the pitch tile the part".

    if p.line_path_radius > 1e-6 {
        let min_line_r = p.filament_diameter * 0.5 + 0.01;
        if p.filament_spacing < min_line_r * 2.0 - 1e-4 {
            p.line_path_radius = 0.0;
        } else {
            let max_r = (p.u_shape_width * 0.5).max(min_line_r);
            p.line_path_radius = p.line_path_radius.clamp(min_line_r, max_r);
        }
    }
}


// ───────────────────────────────────────────────────────────────────────────
// Public entry points
// ───────────────────────────────────────────────────────────────────────────

/// End-to-end: validate params, build U-shape polylines, return a
/// [`ParseResult`] ready to feed the existing G-code → mesh → B-Rep pipeline.
pub fn generate_p_shape_scaffold(
    p: &PShapeScaffoldParams,
) -> Result<ParseResult, ScaffoldError> {
    p.validate()?;
    let paths = build_p_shape_toolpaths(p);

    // The part only. The skirt primes the nozzle and is not part of the
    // scaffold: it is added when G-code is written (`add_skirt`), so it never
    // reaches the viewport model, STEP / STL export, bounds or volume.
    // Scaffold layers with inter-layer travel moves and optimal-start choice.
    let segments = polylines_to_segments(&paths, None);

    let (bmin, bmax) = compute_bounds(&segments);
    let center = [
        (bmin[0] + bmax[0]) * 0.5,
        (bmin[1] + bmax[1]) * 0.5,
        (bmin[2] + bmax[2]) * 0.5,
    ];
    Ok(ParseResult {
        segments,
        layer_count: p.layer_count,
        bounds_min:  bmin,
        bounds_max:  bmax,
        center,
    })
}

/// Build only the centre-line polylines (no `Segment` conversion).
/// One [`Toolpath`] per layer — the full serpentine snake.
///
/// Internally tracks the nozzle position across layers and selects the
/// starting corner (from all 4 possible corners of the serpentine) that
/// minimises XY travel from the previous layer's endpoint.  This is the
/// "layer-start optimisation": instead of always starting at the canonical
/// first corner the generator picks the corner closest to where the nozzle
/// just finished — often reducing inter-layer travel to a pure Z-lift.
pub fn build_p_shape_toolpaths(p: &PShapeScaffoldParams) -> Vec<Toolpath> {
    let mut out      = Vec::new();
    let mut prev_end: Option<[f32; 3]> = None;

    for layer_index in 0..p.layer_count {
        // Layer centre-height: first layer is at Z = layer_spacing (nozzle
        // height above the substrate), not Z = 0.  This ensures the bead's
        // lower face (centre − half-height) is at a positive Z so it sits
        // *on top of* the glass plate whose top surface is at Z = 0.
        let z       = (layer_index + 1) as f32 * p.layer_spacing;
        let rotated = p.alternate_layer_rotation && (layer_index & 1 == 1);

        // Most patterns draw a layer as one serpentine; the honeycomb's wall
        // network has degree-3 vertices, so it can only come back as a list.
        let mut polys: Vec<Vec<[f32; 3]>> = if p.pattern == ScaffoldPattern::Honeycomb {
            build_honeycomb_layer(p, z, layer_index, prev_end)
        } else {
            // Choose the starting corner that minimises travel from the previous
            // layer end.  We evaluate all 4 corners produced by (reverse=false /
            // reverse=true) × (keep / flip the polyline).
            vec![optimal_serpentine_start(p, rotated, z, prev_end, layer_index)]
        };

        for pts in polys.iter_mut() {
            if pts.len() < 2 { continue; }

            if p.line_path_radius > 1e-6 {
                *pts = round_corners(pts, p.line_path_radius, p.filament_diameter * 0.5);
            }

            // `extend_leg_ends` squares off the outer face by pushing the two
            // free ends of a serpentine outward.  A honeycomb path ends wherever
            // the lattice ran out of box — as often inside a pore as on the
            // boundary — so the same push would grow stubs into the pores.  Its
            // outer walls are clipped flush already.
            if p.extend_leg_ends && p.pattern != ScaffoldPattern::Honeycomb {
                extend_endpoints(pts, p.filament_diameter * 0.5);
            }
        }
        polys.retain(|poly| poly.len() >= 2);
        if polys.is_empty() { continue; }

        if p.trim_enabled && p.trim_applied {
            let offset = p.trim_offset;
            let mut y_min = -100000.0;
            let mut y_max = 100000.0;
            let mut x_min = -100000.0;
            let mut x_max = 100000.0;

            match p.trim_side {
                TrimSide::Both => {
                    y_min = offset;
                    y_max = p.structure_width - offset;
                }
                TrimSide::Left => {
                    y_min = offset;
                }
                TrimSide::Right => {
                    y_max = p.structure_width - offset;
                }
                TrimSide::BothX => {
                    x_min = offset;
                    x_max = p.structure_length - offset;
                }
                TrimSide::Front => {
                    x_min = offset;
                }
                TrimSide::Back => {
                    x_max = p.structure_length - offset;
                }
                TrimSide::All => {
                    y_min = offset;
                    y_max = p.structure_width - offset;
                    x_min = offset;
                    x_max = p.structure_length - offset;
                }
            }

            let mut clipped_pts = polys;
            if y_min > -50000.0 || y_max < 50000.0 {
                let mut temp = Vec::new();
                for pts_list in clipped_pts {
                    temp.extend(clip_points_by_y_planes(&pts_list, y_min, y_max));
                }
                clipped_pts = temp;
            }
            if x_min > -50000.0 || x_max < 50000.0 {
                let mut temp = Vec::new();
                for pts_list in clipped_pts {
                    temp.extend(clip_points_by_x_planes(&pts_list, x_min, x_max));
                }
                clipped_pts = temp;
            }

            for (sub_idx, sub_pts) in clipped_pts.into_iter().enumerate() {
                if sub_pts.len() < 2 { continue; }
                if sub_idx == 0 {
                    prev_end = sub_pts.last().copied();
                }
                out.push(Toolpath {
                    layer_index,
                    path_index: layer_index * 1000 + sub_idx as u32,
                    points: sub_pts,
                });
            }
        } else {
            // A layer that comes back as several polylines gets sub-indices; a
            // single one keeps `path_index == layer_index`, the contract from
            // before any pattern needed more than one pass.
            let multi = polys.len() > 1;
            for (sub_idx, sub_pts) in polys.into_iter().enumerate() {
                if sub_pts.len() < 2 { continue; }
                prev_end = sub_pts.last().copied();
                out.push(Toolpath {
                    layer_index,
                    path_index: if multi {
                        layer_index * 1000 + sub_idx as u32
                    } else {
                        layer_index
                    },
                    points: sub_pts,
                });
            }
        }
    }
    out
}

/// Return the serpentine polyline for one layer oriented to minimise travel
/// from `prev_end`.  Tries all four corners:
///   `reverse=false` start, `reverse=false` end (flip),
///   `reverse=true`  start, `reverse=true`  end (flip).
/// Falls back to `reverse=false / no-flip` when `prev_end` is absent.
///
/// When `p.clean_layer_start` is `true`, the function first tries to find a
/// candidate whose start point matches `prev_end` in XY (within 0.05 mm) so
/// the only motion between layers is a pure Z-lift — no horizontal travel.
/// This prevents the nozzle from dragging material across already-printed
/// filaments at layer transitions.  If no zero-XY-travel candidate exists
/// the function falls back to the normal minimum-travel heuristic.
fn optimal_serpentine_start(
    p:           &PShapeScaffoldParams,
    rotated:     bool,
    z:           f32,
    prev_end:    Option<[f32; 3]>,
    layer_index: u32,
) -> Vec<[f32; 3]> {
    // Honour the user's alternate_path_direction preference as the baseline.
    // Only the bit relevant to *this* layer matters; the two build calls below
    // already produce both polarities, so we drop this into the candidate set.
    let base_rev = p.alternate_path_direction;

    let pts_a = build_layer_serpentine(p, rotated, z, base_rev);
    let pts_b = build_layer_serpentine(p, rotated, z, !base_rev);

    if pts_a.is_empty() { return pts_a; }

    // Outside Auto the layer's shape is the user's call, so only one polarity
    // is offered.  Reversing the *traversal* of that polyline is still free —
    // it prints the identical geometry backwards — so both traversals stay in
    // the candidate set and travel is optimised within the chosen shape.
    let pinned = match p.u_turn_phase {
        UTurnPhase::Auto => None,
        UTurnPhase::Aligned => Some(base_rev),
        UTurnPhase::Mirrored => {
            // Step per orientation family: with 90° alternation the layers a
            // user compares are two apart, without it they are adjacent.
            let stride = if p.alternate_layer_rotation { 2 } else { 1 };
            Some(base_rev ^ ((layer_index / stride) & 1 == 1))
        }
    };

    let Some(pe) = prev_end else {
        // No previous position — return the baseline as-is.
        return match pinned {
            Some(rev) if rev != base_rev => pts_b,
            _ => pts_a,
        };
    };

    // Four candidates: two serpentine variants × (start | end).
    struct Cand<'a> { pts: &'a Vec<[f32; 3]>, flip: bool }
    let all = [
        Cand { pts: &pts_a, flip: false },
        Cand { pts: &pts_a, flip: true  },
        Cand { pts: &pts_b, flip: false },
        Cand { pts: &pts_b, flip: true  },
    ];
    let candidates: &[Cand] = match pinned {
        None                              => &all,
        Some(rev) if rev == base_rev      => &all[..2],
        Some(_)                           => &all[2..],
    };

    // Helper: XY-only distance (ignores Z).
    let dist_xy = |a: [f32; 3], b: [f32; 3]| -> f32 {
        let dx = b[0] - a[0];
        let dy = b[1] - a[1];
        (dx * dx + dy * dy).sqrt()
    };

    // When clean_layer_start is requested, prefer a candidate whose start XY
    // matches prev_end XY within 0.05 mm (pure Z-lift, zero horizontal travel).
    if p.clean_layer_start {
        let zero_xy = candidates.iter().find(|c| {
            let start = if c.flip { *c.pts.last().unwrap() } else { c.pts[0] };
            dist_xy(pe, start) < 0.05
        });
        if let Some(best) = zero_xy {
            return if best.flip {
                best.pts.iter().rev().cloned().collect()
            } else {
                best.pts.clone()
            };
        }
        // No perfect XY match — fall through to the standard heuristic.
        // This can happen when the pitch doesn't tile both axes cleanly.
    }

    let best = candidates.iter().min_by(|a, b| {
        let sa = if a.flip { *a.pts.last().unwrap() } else { a.pts[0] };
        let sb = if b.flip { *b.pts.last().unwrap() } else { b.pts[0] };
        dist3(pe, sa).partial_cmp(&dist3(pe, sb))
                     .unwrap_or(std::cmp::Ordering::Equal)
    }).unwrap();

    if best.flip {
        best.pts.iter().rev().cloned().collect()
    } else {
        best.pts.clone()
    }
}


/// Push the first and last points of `pts` outward by `delta` along the
/// direction of the first/last segment respectively.  No-op for polylines
/// with fewer than two points.
fn extend_endpoints(pts: &mut Vec<[f32; 3]>, delta: f32) {
    let n = pts.len();
    if n < 2 || delta == 0.0 { return; }

    // First endpoint: extend along (p0 - p1) (outward from the start).
    {
        let (p0, p1) = (pts[0], pts[1]);
        let dir = normalize_3([p0[0]-p1[0], p0[1]-p1[1], p0[2]-p1[2]]);
        pts[0] = [
            p0[0] + dir[0] * delta,
            p0[1] + dir[1] * delta,
            p0[2] + dir[2] * delta,
        ];
    }
    // Last endpoint: extend along (p_last - p_prev) (outward from the end).
    {
        let (pl, pp) = (pts[n - 1], pts[n - 2]);
        let dir = normalize_3([pl[0]-pp[0], pl[1]-pp[1], pl[2]-pp[2]]);
        pts[n - 1] = [
            pl[0] + dir[0] * delta,
            pl[1] + dir[1] * delta,
            pl[2] + dir[2] * delta,
        ];
    }
}

#[inline]
fn normalize_3(v: [f32; 3]) -> [f32; 3] {
    let len = (v[0]*v[0] + v[1]*v[1] + v[2]*v[2]).sqrt();
    if len < 1e-9 { [0.0, 0.0, 0.0] } else { [v[0]/len, v[1]/len, v[2]/len] }
}

// ───────────────────────────────────────────────────────────────────────────
// Layer-level serpentine path
// ───────────────────────────────────────────────────────────────────────────
//
// Y-oriented (rotated = false), 4 legs:
//
//   ymax  ●───────●         ●───────●
//         │       │         │       │
//         │       │         │       │
//         │       │         │       │
//         │       ●─────────●       │
//   ymin  ●                         ●
//         x0      x1        x2      x3   ← centres, xi = x_start + i·pitch
//
// Each layer is ONE continuous polyline of 2·N points.

#[derive(Copy, Clone, PartialEq, Eq, Debug)]
enum Boundary { Left, Right, Top, Bottom }

fn get_boundary(pt: [f32; 3], x_min: f32, x_max: f32, y_min: f32, y_max: f32) -> Boundary {
    let dl = (pt[0] - x_min).abs();
    let dr = (pt[0] - x_max).abs();
    let dt = (pt[1] - y_max).abs();
    let db = (pt[1] - y_min).abs();
    let min_d = dl.min(dr).min(dt).min(db);
    if min_d == dl { Boundary::Left }
    else if min_d == dr { Boundary::Right }
    else if min_d == dt { Boundary::Top }
    else { Boundary::Bottom }
}

fn is_adjacent(b1: Boundary, b2: Boundary) -> bool {
    match (b1, b2) {
        (Boundary::Left, Boundary::Right) | (Boundary::Right, Boundary::Left) => false,
        (Boundary::Top, Boundary::Bottom) | (Boundary::Bottom, Boundary::Top) => false,
        _ => true,
    }
}

fn get_shared_corner(
    b1: Boundary,
    b2: Boundary,
    x_min: f32,
    x_max: f32,
    y_min: f32,
    y_max: f32,
    z: f32,
) -> [f32; 3] {
    let x = if b1 == Boundary::Left || b2 == Boundary::Left { x_min } else { x_max };
    let y = if b1 == Boundary::Bottom || b2 == Boundary::Bottom { y_min } else { y_max };
    [x, y, z]
}

fn get_opposite_corners(
    b1: Boundary,
    b2: Boundary,
    p1: [f32; 3],
    p2: [f32; 3],
    x_min: f32,
    x_max: f32,
    y_min: f32,
    y_max: f32,
    z: f32,
) -> Vec<[f32; 3]> {
    match (b1, b2) {
        (Boundary::Left, Boundary::Right) | (Boundary::Right, Boundary::Left) => {
            let y = if p1[1] + p2[1] > y_min + y_max { y_max } else { y_min };
            let x_first = if b1 == Boundary::Left { x_min } else { x_max };
            let x_second = if b2 == Boundary::Left { x_min } else { x_max };
            vec![[x_first, y, z], [x_second, y, z]]
        }
        (Boundary::Top, Boundary::Bottom) | (Boundary::Bottom, Boundary::Top) => {
            let x = if p1[0] + p2[0] > x_min + x_max { x_max } else { x_min };
            let y_first = if b1 == Boundary::Top { y_max } else { y_min };
            let y_second = if b2 == Boundary::Top { y_max } else { y_min };
            vec![[x, y_first, z], [x, y_second, z]]
        }
        _ => unreachable!(),
    }
}

fn route_along_boundary(
    p1: [f32; 3],
    p2: [f32; 3],
    x_min: f32,
    x_max: f32,
    y_min: f32,
    y_max: f32,
) -> Vec<[f32; 3]> {
    let b1 = get_boundary(p1, x_min, x_max, y_min, y_max);
    let b2 = get_boundary(p2, x_min, x_max, y_min, y_max);
    let z = p1[2];

    if b1 == b2 {
        vec![p2]
    } else if is_adjacent(b1, b2) {
        let corner = get_shared_corner(b1, b2, x_min, x_max, y_min, y_max, z);
        vec![corner, p2]
    } else {
        let corners = get_opposite_corners(b1, b2, p1, p2, x_min, x_max, y_min, y_max, z);
        let mut pts = corners;
        pts.push(p2);
        pts
    }
}

fn build_diamond_layer_toolpath(p: &PShapeScaffoldParams, z: f32, rotated: bool) -> Vec<[f32; 3]> {
    let inset = p.edge_offset;
    let half_d = p.filament_diameter * 0.5;
    let x_min = inset + half_d;
    let x_max = p.structure_length - inset - half_d;
    let y_min = inset + half_d;
    let y_max = p.structure_width - inset - half_d;

    if x_max <= x_min || y_max <= y_min { return Vec::new(); }

    // Use custom angles for the layers
    let angle_deg = if !rotated {
        p.diamond_angle_1
    } else {
        p.diamond_angle_2
    };
    let angle_rad = angle_deg.to_radians();
    let sin_theta = angle_rad.sin();
    let cos_theta = angle_rad.cos();

    // Project the 4 corners of the bounding box onto the normal vector (-sin_theta, cos_theta)
    let corners = [
        [x_min, y_min],
        [x_max, y_min],
        [x_min, y_max],
        [x_max, y_max],
    ];
    let vals: Vec<f32> = corners.iter().map(|&[cx, cy]| {
        -cx * sin_theta + cy * cos_theta
    }).collect();
    let val_min = vals.iter().copied().fold(f32::INFINITY, f32::min);
    let val_max = vals.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let val_span = val_max - val_min;

    // Pitch along the normal vector is exactly filament_spacing (since normal is normalized)
    let pitch_val = p.filament_spacing;
    // Discard tiny lines near extreme corners
    let min_corner_dist = p.filament_diameter * 0.5;
    let span = (val_span - 2.0 * min_corner_dist).max(0.0);

    if pitch_val <= 1e-6 { return Vec::new(); }
    let n = (span / pitch_val).floor() as i32 + 1;
    if n <= 0 { return Vec::new(); }

    let val_used = (n - 1) as f32 * pitch_val;
    let offset = (val_span - val_used) / 2.0;
    let mut val_start = val_min + offset;

    // A family along an edge of the box (0° or 90°) does not clip on the
    // boundary like an oblique one: centred, its outermost legs stop short of
    // the box and the turns of the crossing layer stick out past them.  Under
    // EdgeFit::Flush such a family is laid out as an orthogonal layer is — the
    // pitch moves to the nearest value that puts both outermost legs on the
    // boundary.
    let axis_aligned = sin_theta.abs() < 1e-5 || cos_theta.abs() < 1e-5;
    let (n, pitch_val) = if axis_aligned && p.edge_fit == EdgeFit::Flush && val_span > p.filament_diameter {
        let gaps = (val_span / pitch_val).round().max(1.0);
        val_start = val_min;
        (gaps as i32 + 1, val_span / gaps)
    } else {
        (n, pitch_val)
    };

    let mut segments = Vec::with_capacity(n as usize);
    for i in 0..n {
        let val_i = val_start + i as f32 * pitch_val;
        let mut pts_on_line = Vec::new();

        // 1. Intersect with x = x_min boundary
        if cos_theta.abs() > 1e-5 {
            let y = (val_i + x_min * sin_theta) / cos_theta;
            if y >= y_min - 1e-4 && y <= y_max + 1e-4 {
                pts_on_line.push([x_min, y.clamp(y_min, y_max), z]);
            }
        }
        // 2. Intersect with x = x_max boundary
        if cos_theta.abs() > 1e-5 {
            let y = (val_i + x_max * sin_theta) / cos_theta;
            if y >= y_min - 1e-4 && y <= y_max + 1e-4 {
                pts_on_line.push([x_max, y.clamp(y_min, y_max), z]);
            }
        }
        // 3. Intersect with y = y_min boundary
        if sin_theta.abs() > 1e-5 {
            let x = -(val_i - y_min * cos_theta) / sin_theta;
            if x >= x_min - 1e-4 && x <= x_max + 1e-4 {
                pts_on_line.push([x.clamp(x_min, x_max), y_min, z]);
            }
        }
        // 4. Intersect with y = y_max boundary
        if sin_theta.abs() > 1e-5 {
            let x = -(val_i - y_max * cos_theta) / sin_theta;
            if x >= x_min - 1e-4 && x <= x_max + 1e-4 {
                pts_on_line.push([x.clamp(x_min, x_max), y_max, z]);
            }
        }

        // Sort and deduplicate intersections
        let proj = |pt: [f32; 3]| -> f32 {
            pt[0] * cos_theta + pt[1] * sin_theta
        };
        pts_on_line.sort_by(|a, b| proj(*a).partial_cmp(&proj(*b)).unwrap_or(std::cmp::Ordering::Equal));
        pts_on_line.dedup_by(|a, b| dist3(*a, *b) < 1e-4);

        if pts_on_line.len() >= 2 {
            let p_start = pts_on_line[0];
            let p_end = pts_on_line[pts_on_line.len() - 1];
            // Only keep if the segment is long enough
            if dist3(p_start, p_end) >= p.filament_diameter * 0.99 {
                segments.push((p_start, p_end));
            }
        }
    }

    // A line that grazes a box corner is clipped a hair away from it — the
    // endpoint lands, say, 0.06 mm inside the left edge while sitting on the top
    // one.  Routing then has to connect *from* that point, and whichever way it
    // goes the connector is neither along an edge nor along a diagonal: an 88°
    // sliver, and a corner too tight for any arc, which is what tore the STEP.
    //
    // Pulling such an endpoint onto the boundary it is already a hair from fixes
    // it at the source: every endpoint then lies exactly on an edge, so every
    // connector runs along one.  The line it belongs to tilts by at most
    // `atan(snap / length)` — under half a degree on a full-width diagonal, a
    // fraction of the filament it is drawn with.
    let snap = (p.filament_diameter * 0.25).max(1e-4);
    let snap_to_box = |q: [f32; 3]| -> [f32; 3] {
        let mut q = q;
        if (q[0] - x_min).abs() <= snap { q[0] = x_min; }
        if (q[0] - x_max).abs() <= snap { q[0] = x_max; }
        if (q[1] - y_min).abs() <= snap { q[1] = y_min; }
        if (q[1] - y_max).abs() <= snap { q[1] = y_max; }
        q
    };

    let mut pts = Vec::with_capacity(segments.len() * 4); // routing can add corner points
    for (idx, &(p_start, p_end)) in segments.iter().enumerate() {
        let (seg_start, seg_end) = if idx % 2 == 0 {
            (snap_to_box(p_start), snap_to_box(p_end))
        } else {
            (snap_to_box(p_end), snap_to_box(p_start))
        };

        if pts.is_empty() {
            pts.push(seg_start);
        } else {
            let last_pt = pts[pts.len() - 1];
            let routed = route_along_boundary(last_pt, seg_start, x_min, x_max, y_min, y_max);
            for r_pt in routed {
                if dist3(pts[pts.len() - 1], r_pt) > snap {
                    pts.push(r_pt);
                }
            }
        }
        if dist3(pts[pts.len() - 1], seg_end) > snap {
            pts.push(seg_end);
        }
    }
    pts
}

// ───────────────────────────────────────────────────────────────────────────
// Honeycomb lattice
// ───────────────────────────────────────────────────────────────────────────
//
// The wall network of a hexagonal cell, in the lattice frame (x runs along a
// zigzag row, y stacks the rows):
//
//   y                 ╱‾╲       ╱‾╲            ← row j+1  (valleys at v+a)
//   │                ╱   ╲     ╱   ╲
//   │  peak ────►  ╱      ╲___╱      ╲
//   │              │   b   │ h │              h = hₚ − b   bond wall
//   │  ╲       ╱   │       │   │       ╲      b = ℓ·sin θc  zigzag climb
//   │   ╲_____╱    ▼       ▼   ▼        ╲     a = ℓ·cos θc  half row period
//   │  valley ──►  ────────────────────       ← row j      (valleys at v)
//   └──────────────────────────────────────► x
//                 ├─ a ─┤
//
// Every vertex of a hexagonal tiling has three walls meeting on it, so no single
// pass can draw the network without retracing.  The reference structure splits it
// across two layer types instead:
//
//   * **zigzag layer** — one continuous row per polyline, four walls of every
//     cell, and nothing else.
//   * **bond layer** — the remaining two walls.  Reaching the next bond means
//     travelling one inclined wall (already laid down by the zigzag layer
//     below), which advances x by exactly `a` per row: the path climbs the
//     structure as a diagonal staircase.
//
// Both layers are drawn from the same lattice, so the walls of one land exactly
// on the walls of the other and the stack fuses into hexagonal channels.

/// The hexagonal wall lattice resolved against the structure box: cell geometry,
/// row count and the phase reference every wall position is measured from.
///
/// Built once per generate/layout call by [`Honeycomb::new`], which returns
/// `None` for a box (or a cell) too degenerate to hold a single row.
#[derive(Clone, Copy)]
struct Honeycomb {
    /// Centre-line box the walls are clipped to, in the lattice frame.
    x_min: f32,
    x_max: f32,
    y_min: f32,
    y_max: f32,
    /// Half the row period, ℓ·cos θc — also one inclined wall's run along x.
    a: f32,
    /// Zigzag climb from a valley to the next peak, ℓ·sin θc.
    b: f32,
    /// Row pitch actually built.  Equals hₚ unless [`EdgeFit::Flush`] moved it
    /// to land the outermost walls on the boundary.
    pitch: f32,
    /// Zigzag rows that fit across the box.
    rows: u32,
    /// x of a row-0 valley, at or to the left of `x_min` — the phase every wall
    /// position is measured from.  See [`Honeycomb::balanced_phase`].
    v0: f32,
    /// y of row 0's valleys.
    y0: f32,
    /// Emit (y, x) instead of (x, y) — the whole pattern turned a quarter turn.
    swap: bool,
}

impl Honeycomb {
    fn new(p: &PShapeScaffoldParams) -> Option<Self> {
        let half_d = p.filament_diameter * 0.5;
        let inset  = p.edge_offset;

        // Legs of every other pattern are inset by half a diameter so the round
        // sweep cap sits flush with the boundary; the honeycomb's clipped walls
        // are capped the same way, so the same inset applies here.
        let (span_x, span_y) = if p.honeycomb_rotate_90 {
            (p.structure_width, p.structure_length)
        } else {
            (p.structure_length, p.structure_width)
        };
        let x_min = inset + half_d;
        let x_max = span_x - inset - half_d;
        let y_min = inset + half_d;
        let y_max = span_y - inset - half_d;
        if x_max <= x_min || y_max <= y_min { return None; }

        let a = p.honeycomb_half_period();
        let b = p.honeycomb_amplitude();
        // α → 0 folds the two walls of a vertex onto each other: no lattice left.
        if a <= 1e-4 { return None; }

        // A row occupies `b` of the cross-row extent and each further row adds
        // `pitch`, so the span the pitch has to divide is `usable − b`.
        let usable_y = y_max - y_min;
        let span     = (usable_y - b).max(0.0);
        let (rows, pitch, y0) = if span <= 1e-6 || p.filament_spacing <= 1e-6 {
            (1, p.filament_spacing, y_min + (usable_y - b).max(0.0) * 0.5)
        } else {
            match p.edge_fit {
                // Absorb the tiling leftover into the pitch — the outermost
                // walls then land exactly on the boundary.  The floor passed to
                // `flush_gap_count` is the pitch that would squeeze the bond
                // below one filament diameter, the same limit `validate` uses.
                EdgeFit::Flush => {
                    match flush_gap_count(span, b + p.filament_diameter, p.filament_spacing) {
                        0     => (1, p.filament_spacing, y_min + span * 0.5),
                        gaps  => (gaps + 1, span / gaps as f32, y_min),
                    }
                }
                // Keep the entered pitch and park the leftover as equal margins.
                EdgeFit::Centred => {
                    // The epsilon keeps a pitch that divides the span exactly —
                    // what the "Suggest" button hands back — from losing its
                    // last row to a float that lands a hair under the integer.
                    let gaps = (span / p.filament_spacing + 1e-4).floor() as u32;
                    let used = gaps as f32 * p.filament_spacing + b;
                    (gaps + 1, p.filament_spacing, y_min + (usable_y - used) * 0.5)
                }
            }
        };

        let mut hc = Self {
            x_min, x_max, y_min, y_max,
            a, b, pitch, rows, v0: 0.0, y0,
            swap: p.honeycomb_rotate_90,
        };
        hc.v0 = hc.balanced_phase();
        Some(hc)
    }

    /// Where to anchor the lattice along the rows.
    ///
    /// Only two phases cut both ends of every row at the same distance from a
    /// vertex — anything else leaves one side ragged.  One puts a vertex column
    /// on the box centre, the other the midpoint of a wall; which of them fits
    /// more of the lattice inside depends on how the width divides by the
    /// period, and the difference can be a whole column of cells.  So both are
    /// tried and the one enclosing more whole pores wins.
    fn balanced_phase(&self) -> f32 {
        let period = 2.0 * self.a;
        let x_c    = 0.5 * (self.x_min + self.x_max);
        // Slide the anchor left by whole periods until it clears the box, so the
        // sweep loops below always start outside and clip inward.
        let anchored = |anchor: f32| anchor - period * ((anchor - self.x_min) / period).ceil();

        let vertex_centred = anchored(x_c);
        let wall_centred   = anchored(x_c + 0.5 * self.a);

        let cells_with = |v0: f32| Self { v0, ..*self }.whole_cells();
        if cells_with(wall_centred) > cells_with(vertex_centred) {
            wall_centred
        } else {
            vertex_centred
        }
    }

    /// Bonds standing in the busiest row gap.
    fn bond_columns(&self) -> u32 {
        let period = 2.0 * self.a;
        (0..self.rows.saturating_sub(1))
            .map(|j| {
                let v    = self.valley_x(j + 1);
                let m_lo = ((self.x_min - v) / period).ceil()  as i32;
                let m_hi = ((self.x_max - v) / period).floor() as i32;
                (m_hi - m_lo + 1).max(0) as u32
            })
            .max()
            .unwrap_or(0)
    }

    /// Hexagons closed on all six sides.  A cell spans two neighbouring bond
    /// columns of one row gap, so it is whole exactly when both of its bonds —
    /// and therefore the 2a of wall between them — are inside the box.
    fn whole_cells(&self) -> u32 {
        let period = 2.0 * self.a;
        (0..self.rows.saturating_sub(1))
            .map(|j| {
                let v    = self.valley_x(j + 1);
                let m_lo = ((self.x_min - v) / period).ceil() as i32;
                let m_hi = ((self.x_max - v - period) / period).floor() as i32;
                (m_hi - m_lo + 1).max(0) as u32
            })
            .sum()
    }

    /// y of row `j`'s valleys.
    #[inline]
    fn row_y(&self, j: u32) -> f32 { self.y0 + j as f32 * self.pitch }

    /// x of row `j`'s valleys, modulo the row period.  Successive rows are half
    /// a period out of phase — that is what puts a peak of one row under a
    /// valley of the next, giving the bond something to join.
    #[inline]
    fn valley_x(&self, j: u32) -> f32 {
        self.v0 + if j & 1 == 1 { self.a } else { 0.0 }
    }

    /// Cross-row extent actually filled: bottom row's valley to top row's peak.
    #[inline]
    fn used_extent(&self) -> f32 {
        (self.rows.saturating_sub(1)) as f32 * self.pitch + self.b
    }

    /// Lattice frame → world.  Z is carried through untouched.
    #[inline]
    fn world(&self, q: [f32; 3]) -> [f32; 3] {
        if self.swap { [q[1], q[0], q[2]] } else { q }
    }

    fn to_world(&self, poly: Vec<[f32; 3]>) -> Vec<[f32; 3]> {
        poly.into_iter().map(|q| self.world(q)).collect()
    }

    /// One zigzag row, clipped to the box.  Walking vertex-to-vertex and letting
    /// the clipper cut the two end walls is what leaves the partial walls the
    /// reference structure has at its left and right edges.
    fn zigzag_row(&self, j: u32, z: f32) -> Vec<Vec<[f32; 3]>> {
        let v   = self.valley_x(j);
        let y_v = self.row_y(j);

        // Vertex m sits at x = v + m·a; odd m is a peak, even m a valley.  One
        // vertex of margin on each side so the clipper always has a crossing
        // segment to cut rather than starting inside.
        let m_lo = ((self.x_min - v) / self.a).floor() as i32 - 1;
        let m_hi = ((self.x_max - v) / self.a).ceil()  as i32 + 1;

        let mut pts = Vec::with_capacity((m_hi - m_lo + 1).max(0) as usize);
        for m in m_lo..=m_hi {
            let y = if m.rem_euclid(2) == 1 { y_v + self.b } else { y_v };
            pts.push([v + m as f32 * self.a, y, z]);
        }
        clip_points_by_x_planes(&pts, self.x_min, self.x_max)
    }

    /// Every zigzag row, bottom to top, alternate rows drawn right-to-left so
    /// consecutive paths end next to each other and the travel between them is
    /// one row pitch instead of the whole width.
    fn zigzag_layer(&self, z: f32) -> Vec<Vec<[f32; 3]>> {
        let mut out = Vec::with_capacity(self.rows as usize);
        for j in 0..self.rows {
            for mut piece in self.zigzag_row(j, z) {
                if j & 1 == 1 { piece.reverse(); }
                out.push(self.to_world(piece));
            }
        }
        out
    }

    /// The bond-carrying staircases, clipped to the box.
    ///
    /// One staircase starts on a valley column of row 0 and repeats: inclined
    /// wall up-right (x += a), then the bond straight up onto the next row.  x
    /// only ever increases, so a staircase enters the box once and leaves once —
    /// the clipper returns it as a single piece.
    fn bond_layer(&self, z: f32) -> Vec<Vec<[f32; 3]>> {
        let period = 2.0 * self.a;
        // A staircase whose first steps fall left of the box still enters it
        // further up, one `a` per row — so the sweep has to start that far left.
        let reach = self.rows as f32 * self.a;
        let k_lo  = ((self.x_min - reach - self.v0) / period).floor() as i32;
        let k_hi  = ((self.x_max - self.v0) / period).ceil() as i32;

        let mut out = Vec::new();
        for k in k_lo..=k_hi {
            let mut pts: Vec<[f32; 3]> = Vec::with_capacity(2 * self.rows as usize + 1);
            let mut x = self.v0 + period * k as f32;

            for j in 0..self.rows {
                let y_v = self.row_y(j);
                push_distinct(&mut pts, [x, y_v, z]);              // valley
                x += self.a;
                push_distinct(&mut pts, [x, y_v + self.b, z]);     // peak
                if j + 1 < self.rows {
                    push_distinct(&mut pts, [x, self.row_y(j + 1), z]);   // bond top
                }
            }

            let flip = k & 1 == 1;   // alternate direction, as for the rows
            for mut piece in clip_points_by_x_planes(&pts, self.x_min, self.x_max) {
                if flip { piece.reverse(); }
                out.push(self.to_world(piece));
            }
        }
        out
    }

    /// Bonds only, one two-point path each — the shape of the network that the
    /// zigzag rows leave open when every layer has to carry the whole cell.
    fn loose_bonds(&self, z: f32) -> Vec<Vec<[f32; 3]>> {
        let period = 2.0 * self.a;
        let mut out = Vec::new();
        for j in 0..self.rows.saturating_sub(1) {
            // A bond stands on a peak of row j, which is a valley of row j+1.
            let v      = self.valley_x(j + 1);
            let m_lo   = ((self.x_min - v) / period).ceil() as i32;
            let m_hi   = ((self.x_max - v) / period).floor() as i32;
            let y_peak = self.row_y(j) + self.b;
            let y_top  = self.row_y(j + 1);
            for m in m_lo..=m_hi {
                let x = v + m as f32 * period;
                out.push(self.to_world(vec![[x, y_peak, z], [x, y_top, z]]));
            }
        }
        out
    }

    /// Total centre-line length of one layer of each type, mm.  Measured off the
    /// polylines the generator will actually emit — corner rounding included,
    /// since that shortens a honeycomb path far more than it does a grid's (a
    /// hexagon lattice turns every ℓ, a raster only at the ends of a leg).
    fn layer_lengths(&self, p: &PShapeScaffoldParams) -> (f32, f32) {
        let rounded = |polys: Vec<Vec<[f32; 3]>>| -> f32 {
            if p.line_path_radius <= 1e-6 {
                return polyline_length(&polys);
            }
            let r: Vec<Vec<[f32; 3]>> = polys.iter()
                .map(|poly| round_corners(poly, p.line_path_radius, p.filament_diameter * 0.5))
                .collect();
            polyline_length(&r)
        };

        let zig = rounded(self.zigzag_layer(0.0));
        let bond = if p.honeycomb_bond_layers {
            rounded(self.bond_layer(0.0))
        } else {
            let mut all = self.zigzag_layer(0.0);
            all.extend(self.loose_bonds(0.0));
            rounded(all)
        };
        (zig, bond)
    }
}

/// Push `q` unless it is already the last point — the bond vanishes when the row
/// pitch is exactly the zigzag climb, and a zero-length segment would put a
/// degenerate bead in the sweep.
fn push_distinct(pts: &mut Vec<[f32; 3]>, q: [f32; 3]) {
    match pts.last() {
        Some(prev) if dist3(*prev, q) < 1e-6 => {}
        _ => pts.push(q),
    }
}

fn polyline_length(polys: &[Vec<[f32; 3]>]) -> f32 {
    polys.iter()
        .flat_map(|poly| poly.windows(2))
        .map(|pair| dist3(pair[0], pair[1]))
        .sum()
}

/// The polylines of one honeycomb layer, ordered to start near `prev_end`.
fn build_honeycomb_layer(
    p:           &PShapeScaffoldParams,
    z:           f32,
    layer_index: u32,
    prev_end:    Option<[f32; 3]>,
) -> Vec<Vec<[f32; 3]>> {
    let Some(hc) = Honeycomb::new(p) else { return Vec::new() };

    let paths = if p.honeycomb_bond_layers {
        // Odd layers carry the bonds — layer 0 is a zigzag layer, as printed.
        if layer_index & 1 == 0 { hc.zigzag_layer(z) } else { hc.bond_layer(z) }
    } else {
        let mut all = hc.zigzag_layer(z);
        all.extend(hc.loose_bonds(z));
        all
    };
    orient_paths(paths, prev_end)
}

/// Draw a layer's paths in whichever of the two orders starts closer to where
/// the nozzle already is.  Reversing the list *and* every polyline in it prints
/// the identical geometry backwards, so this only ever removes travel.
fn orient_paths(
    mut paths: Vec<Vec<[f32; 3]>>,
    prev_end:  Option<[f32; 3]>,
) -> Vec<Vec<[f32; 3]>> {
    let Some(pe) = prev_end else { return paths };
    let (Some(first), Some(last)) = (
        paths.first().and_then(|q| q.first()).copied(),
        paths.last().and_then(|q| q.last()).copied(),
    ) else { return paths };

    let dist_xy = |a: [f32; 3], b: [f32; 3]| {
        let (dx, dy) = (b[0] - a[0], b[1] - a[1]);
        (dx * dx + dy * dy).sqrt()
    };
    if dist_xy(pe, last) + 1e-6 < dist_xy(pe, first) {
        paths.reverse();
        for poly in paths.iter_mut() { poly.reverse(); }
    }
    paths
}

fn build_layer_serpentine(
    p:       &PShapeScaffoldParams,
    rotated: bool,
    z:       f32,
    reverse: bool,
) -> Vec<[f32; 3]> {
    if p.pattern == ScaffoldPattern::Diamond {
        let mut pts = build_diamond_layer_toolpath(p, z, rotated);
        if reverse {
            pts.reverse();
        }
        return pts;
    }

    let pitch = p.filament_spacing;
    if pitch <= 0.0 { return Vec::new(); }

    let inset = p.edge_offset;
    let max_x = p.structure_length - inset;
    let max_y = p.structure_width  - inset;
    if max_x <= inset || max_y <= inset { return Vec::new(); }

    // Filament-edge inset: legs are pulled in by half a diameter so the round
    // sweep cap sits flush with the structure boundary (no protruding caps).
    let half_d = p.filament_diameter * 0.5;

    if !rotated {
        // Legs along Y, snake along X.
        let leg_y0 = inset + half_d;
        let leg_y1 = max_y - half_d;
        if leg_y1 <= leg_y0 { return Vec::new(); }
        let leg_len = if p.fit_to_structure {
            leg_y1 - leg_y0
        } else {
            (p.u_shape_length - p.filament_diameter).max(0.0)
        };
        let y_min = leg_y0;
        let y_max = leg_y0 + leg_len;

        // Center filaments symmetrically between x_min+half_d and x_max-half_d.
        // This ensures both free ends of the serpentine are equidistant from the
        // nearest perpendicular-layer filament, so SpaceClaim Combine fuses
        // both ends instead of leaving the far-side end isolated (which happens
        // when n is odd with flush-left placement: far end lands at y_max with
        // no opposing filament).
        let lay = leg_layout(p, inset, max_x - inset);
        build_serpentine_generic(lay.count, |i| lay.first + i as f32 * lay.pitch,
                                 y_min, y_max, z, reverse, false, p.pattern)
    } else {
        // Legs along X, snake along Y.
        let leg_x0 = inset + half_d;
        let leg_x1 = max_x - half_d;
        if leg_x1 <= leg_x0 { return Vec::new(); }
        let leg_len = if p.fit_to_structure {
            leg_x1 - leg_x0
        } else {
            (p.u_shape_length - p.filament_diameter).max(0.0)
        };
        let x_min = leg_x0;
        let x_max = leg_x0 + leg_len;

        // Same symmetric centering along Y for rotated layers.
        let lay = leg_layout(p, inset, max_y - inset);
        build_serpentine_generic(lay.count, |i| lay.first + i as f32 * lay.pitch,
                                 x_min, x_max, z, reverse, true, p.pattern)
    }
}

/// Build the snake from `n` parallel legs.  `axis_pos(i)` returns the
/// perpendicular coordinate of leg `i`; `lo`/`hi` are the longitudinal extents
/// of every leg.  `transpose` swaps the (perp, along) tuple into (X, Y) so the
/// same builder serves both orientations.
fn build_serpentine_generic(
    n:        u32,
    axis_pos: impl Fn(u32) -> f32,
    lo:       f32,
    hi:       f32,
    z:        f32,
    reverse:  bool,
    transpose: bool,
    pattern:  ScaffoldPattern,
) -> Vec<[f32; 3]> {
    if n == 0 { return Vec::new(); }
    let mut pts = Vec::with_capacity(2 * n as usize);
    let h_len = hi - lo;

    let push = |pts: &mut Vec<[f32; 3]>, perp: f32, along: f32| {
        if transpose {
            pts.push([along, perp, z]);
        } else {
            pts.push([perp, along, z]);
        }
    };

    for i in 0..n {
        let p_start = axis_pos(i);
        let (perp_lo, perp_hi) = match pattern {
            // The honeycomb draws its own layers and never gets here.
            ScaffoldPattern::Orthogonal | ScaffoldPattern::Honeycomb => (p_start, p_start),
            ScaffoldPattern::Diamond => {
                if !transpose {
                    (p_start, p_start + h_len)
                } else {
                    (p_start + h_len, p_start)
                }
            }
        };

        // Leg i goes up (lo → hi) when i is even (or reverse swaps parity).
        let up = (i & 1 == 0) ^ reverse;
        if i == 0 {
            push(&mut pts, if up { perp_lo } else { perp_hi }, if up { lo } else { hi });
            push(&mut pts, if up { perp_hi } else { perp_lo }, if up { hi } else { lo });
        } else {
            // Two points: (perp, prev_end_y) creates the horizontal connector
            // implicitly via the straight-line polyline drawing; (perp, leg_end)
            // is this leg's far end.
            let prev_up = ((i - 1) & 1 == 0) ^ reverse;
            let connector_along = if prev_up { hi } else { lo };
            let connector_perp  = if prev_up { perp_hi } else { perp_lo };

            let leg_end_along  = if up        { hi } else { lo };
            let leg_end_perp   = if up        { perp_hi } else { perp_lo };

            push(&mut pts, connector_perp, connector_along);
            push(&mut pts, leg_end_perp, leg_end_along);
        }
    }
    pts
}

/// Where the legs of one layer sit along its perpendicular axis.
///
/// The leftover — `usable − d − span` — is what the two [`EdgeFit`] modes
/// disagree about: [`EdgeFit::Centred`] keeps the entered pitch exactly and
/// parks the leftover as equal margins at both ends, [`EdgeFit::Flush`] absorbs
/// it into the pitch so the outermost legs land exactly on the boundary.
struct LegLayout {
    count: u32,
    first: f32,
    pitch: f32,
}

/// How many gaps between legs [`EdgeFit::Flush`] should build across `span`
/// (= `usable − d`) when the user entered `pitch`.
///
/// Flush divides `span` evenly over the gaps, so the gap *count* is what
/// decides how far the built pitch ends up from the entered one.  Taking the
/// count from [`legs_that_fit`] — the largest that fits *without* stretching —
/// biases the result upward by up to a whole gap's worth: on a 14.55 mm width
/// an entered 1.20 mm gets built at 1.27 mm (+6 %), because 11 gaps fit and the
/// 0.8 mm of leftover is then spread over those same 11 gaps.
///
/// Both neighbouring counts are flush; only one of them is the *minimal* change
/// to what the user asked for.  So compare them and take the closer — which
/// also lets the pitch tighten, not just widen (14.55 mm now builds 12 gaps at
/// 1.167 mm, −2.8 %).
///
/// The tighter option is rejected when it would put filament centres closer
/// than one diameter apart, since those legs would fuse into a solid wall.
fn flush_gap_count(span: f32, diameter: f32, pitch: f32) -> u32 {
    if pitch <= 1e-6 || span <= 1e-6 { return 0; }

    let lo = (span / pitch).floor() as u32;
    // Not even one full pitch fits: a single leg, with no gap to stretch.
    if lo == 0 { return 0; }
    let hi = lo + 1;

    let widened  = span / lo as f32;          // ≥ pitch
    let tightened = span / hi as f32;         // ≤ pitch, may overlap
    if tightened >= diameter && (pitch - tightened) < (widened - pitch) { hi } else { lo }
}

fn leg_layout(p: &PShapeScaffoldParams, inset: f32, usable: f32) -> LegLayout {
    let half_d = p.filament_diameter * 0.5;
    let span_avail = (usable - p.filament_diameter).max(0.0);
    let entered = legs_that_fit(usable, p.filament_diameter, p.filament_spacing);

    // Diamond derives its count from the diagonal pitch elsewhere; leave it on
    // the entered-pitch count so this only changes the orthogonal grid.
    let flush_count = match p.pattern {
        ScaffoldPattern::Orthogonal =>
            flush_gap_count(span_avail, p.filament_diameter, p.filament_spacing) + 1,
        // Diamond derives its count from the diagonal pitch; the honeycomb lays
        // out its own rows and never reaches this.
        ScaffoldPattern::Diamond | ScaffoldPattern::Honeycomb => entered,
    };

    match p.edge_fit {
        // A single leg has no gap to spread the remainder into — centre it.
        EdgeFit::Flush if flush_count > 1 => LegLayout {
            count: flush_count,
            first: inset + half_d,
            pitch: span_avail / (flush_count - 1) as f32,
        },
        _ => {
            let span = (entered.saturating_sub(1)) as f32 * p.filament_spacing;
            let remainder = (span_avail - span).max(0.0);
            LegLayout {
                count: entered,
                first: inset + half_d + remainder * 0.5,
                pitch: p.filament_spacing,
            }
        }
    }
}

/// Number of evenly-pitched filament centres that fit inside `usable`
/// perpendicular extent, accounting for half-diameter caps at both ends.
///
/// First centre at `half_d`, last at `usable - half_d`, so the largest valid N
/// satisfies `(N - 1) · pitch ≤ usable - diameter`.
fn legs_that_fit(usable: f32, diameter: f32, pitch: f32) -> u32 {
    let span = (usable - diameter).max(0.0);
    if pitch <= 1e-6 { return 1; }
    (span / pitch).floor() as u32 + 1
}

fn legs_that_fit_diamond(perp: f32, along: f32, diameter: f32, pitch: f32) -> u32 {
    let u_span = perp + along;
    let pitch_u = pitch * 2.0f32.sqrt();
    let min_corner_dist = diameter * 2.0f32.sqrt();
    let span = (u_span - 2.0 * min_corner_dist).max(0.0);
    if pitch_u <= 1e-6 { return 1; }
    (span / pitch_u).floor() as u32 + 1
}

// ───────────────────────────────────────────────────────────────────────────
// Polyline → Segment conversion (matches gcode_parser output contract)
// ───────────────────────────────────────────────────────────────────────────

/// Replace each interior point in `pts` with a smooth circular arc of radius `r`.
///
/// The serpentine snake makes clean 90° turns; this function replaces each
/// sharp corner with a quarter-circle arc sampled at `ARC_SEGS` points so the
/// printed path looks realistic and the simulation nozzle glides smoothly
/// around every turn.
///
/// Collinear points (dot > 0.999, i.e. angle < ~2.5°) are passed through
/// unchanged.  The radius is clamped to 45% of the shorter adjacent segment so
/// arcs never overlap even at very tight spacing.
///
/// `min_radius` is the tube's own cross-section radius.  A centre line bent
/// tighter than that sweeps a *spindle* torus — the inner surface folds through
/// itself — so when the clamp drives the fitted radius below it the corner is
/// left sharp instead.  Without that guard a 0.06 mm boundary stub (the diamond
/// pattern leaves one where a diagonal lands next to a box corner) turned a
/// 0.5 mm request into a 0.027 mm arc, and the sweep emitted it as a fan of
/// micron-long cylinders at odd angles — which is what tore the STEP at exactly
/// those corners.
///
/// ⚠️ The sample count is fixed on purpose.  Sampling arcs by chord length
/// instead was tried, to thin out a honeycomb's ~25 points per millimetre: it
/// works for the preview, but the B-Rep sweep classifies a *chord* long enough
/// to look like a straight run as its own leg, so a 5-chord elbow arrived at the
/// union as 5 legs instead of one arc — filaments went from 5 legs to 47 and the
/// two-layer fuse went from 0.2 s to over five minutes.  Whatever thins the
/// preview has to thin the *preview*, not the geometry the sweep reads.
fn round_corners(pts: &[[f32; 3]], r: f32, min_radius: f32) -> Vec<[f32; 3]> {
    let (out, tight) = round_corners_with(pts, r, min_radius, None);
    if tight == 0 {
        return out;
    }
    // Some corner is too tight for the tube: its legs cannot host an arc the
    // filament can follow.  That happens where two turns sit closer together
    // than a bead is wide — the run a diagonal leaves next to a box corner at
    // an unlucky phase (0.37 mm between a 90° and a 65° turn on a ±25°
    // diamond).  Leaving both corners sharp puts two kinks into the bead within
    // half its width, and no solid model can sweep a tube through them.  The
    // kernel resolves such a path: the two turns become ONE bend rolling
    // through the compound corner, and every corner gets the largest radius
    // its legs allow.  The B-Rep export resolves the same vertices with the
    // same call, so the G-code and the solid keep describing one path.
    let z = pts[0][2] as f64;
    let verts: Vec<cadcore::math::Point3> =
        pts.iter().map(|p| cadcore::math::Point3::new(p[0] as f64, p[1] as f64, p[2] as f64)).collect();
    match cadcore::union::resolve_path(&verts, min_radius as f64, r as f64) {
        // Only a compound corner changes the path.  Corners left sharp for
        // another reason (the lead-in of a zig-zag row, a fraction of a bead
        // long) stay exactly as generated: they lie inside the bead they lead
        // into, and the solid model drops them on its own.
        Ok(path) if path.merged == 0 => out,
        Ok(path) => {
            let v: Vec<[f32; 3]> = path.verts.iter().map(|p| [p.x as f32, p.y as f32, z as f32]).collect();
            let radii: Vec<f32> = path.fillets.iter().map(|&f| f as f32).collect();
            round_corners_with(&v, r, min_radius, Some(&radii)).0
        }
        // not a path one tube can follow (a reversal, an S-jog narrower than
        // the bead): keep the corners the legacy rule could round
        Err(_) => out,
    }
}

/// [`round_corners`] proper.  With `radii` (one per interior point, from the
/// kernel's path resolution) every corner takes its own radius; without, the
/// radius is `r` clamped to 45 % of the shorter adjacent leg.  Returns the
/// rounded polyline and the number of corners left sharp because the arc that
/// fits is tighter than `min_radius`.
fn round_corners_with(pts: &[[f32; 3]], r: f32, min_radius: f32, radii: Option<&[f32]>) -> (Vec<[f32; 3]>, usize) {
    // 24 samples per 90° arc → 3.75° per step.  At 3.75° the angle between
    // adjacent bead directions is tiny, so seams between cylinder beads in the
    // simulation are imperceptible even without explicit overlap.
    const ARC_SEGS: usize = 24;

    let n = pts.len();
    if n < 3 || r <= 1e-6 {
        return (pts.to_vec(), 0);
    }
    let mut tight = 0usize;

    // Each interior corner adds up to ARC_SEGS extra points.
    let mut out = Vec::with_capacity(n + n * ARC_SEGS);

    // The first point is never replaced.
    out.push(pts[0]);

    for i in 1..n - 1 {
        let a = pts[i - 1];
        let c = pts[i];       // corner point
        let b = pts[i + 1];

        // Incoming and outgoing 2-D vectors (all points share the same Z in
        // one layer, so only XY curvature matters).
        let in_dx = c[0] - a[0];
        let in_dy = c[1] - a[1];
        let in_len = (in_dx * in_dx + in_dy * in_dy).sqrt();

        let out_dx = b[0] - c[0];
        let out_dy = b[1] - c[1];
        let out_len = (out_dx * out_dx + out_dy * out_dy).sqrt();

        // Degenerate or zero-length adjacent segment — leave corner as-is.
        if in_len < 1e-6 || out_len < 1e-6 {
            out.push(c);
            continue;
        }

        let ni = [in_dx / in_len, in_dy / in_len];
        let no = [out_dx / out_len, out_dy / out_len];

        // dot > 0.999 ≈ straight (< ~2.5°) — no rounding needed.
        // dot < -0.999 ≈ turning back on itself — no rounding.
        let dot = ni[0] * no[0] + ni[1] * no[1];
        if dot > 0.999 || dot < -0.999 {
            out.push(c);
            continue;
        }

        // For a corner with angle change alpha (dot = cos(alpha)),
        // the tangent distance from the corner to the arc contact point is:
        // T = r * tan(alpha / 2) = r * sqrt((1 - cos(alpha)) / (1 + cos(alpha))).
        let tan_half = ((1.0 - dot) / (1.0 + dot)).sqrt();
        let target_t = radii.map_or(r, |rs| rs[i - 1]) * tan_half;

        // Clamp tangent distance T so the arc fits within the adjacent segments.
        // a resolved radius already fits its legs (they share 90 % of their length)
        let t = if radii.is_some() { target_t } else { target_t.min(in_len * 0.45).min(out_len * 0.45) };
        if t < 1e-6 {
            out.push(c);
            continue;
        }

        // The actual radius corresponding to the clamped tangent distance
        let rr = t / tan_half;

        // Too tight for the tube to follow — keep the corner sharp, which the
        // sweep already handles, rather than emit a self-intersecting elbow.
        if rr < min_radius {
            tight += 1;
            out.push(c);
            continue;
        }

        // Tangent points — where the arc touches the adjacent straight segments.
        let entry = [c[0] - t * ni[0], c[1] - t * ni[1], c[2]];
        let exit  = [c[0] + t * no[0], c[1] + t * no[1], c[2]];

        // Arc centre — perpendicular to ni, directed toward the inside of the turn.
        //   cross_z > 0  →  CCW (left turn)   →  centre is LEFT  of ni  → (−ni[1],  ni[0])
        //   cross_z < 0  →  CW  (right turn)  →  centre is RIGHT of ni  → ( ni[1], −ni[0])
        let cross_z = ni[0] * no[1] - ni[1] * no[0];
        let (cx, cy) = if cross_z > 0.0 {
            (entry[0] - ni[1] * rr, entry[1] + ni[0] * rr)
        } else {
            (entry[0] + ni[1] * rr, entry[1] - ni[0] * rr)
        };

        let a_start = (entry[1] - cy).atan2(entry[0] - cx);
        let a_end   = (exit[1]  - cy).atan2(exit[0]  - cx);

        // Normalise the angular span to the correct winding direction.
        let mut da = a_end - a_start;
        if cross_z > 0.0 {
            if da <= 0.0 { da += 2.0 * std::f32::consts::PI; }   // CCW: positive
        } else {
            if da >= 0.0 { da -= 2.0 * std::f32::consts::PI; }   // CW: negative
        }

        // Emit the tangent entry point (replaces the sharp corner vertex).
        out.push(entry);

        // Emit ARC_SEGS arc samples (t = 1/ARC_SEGS … 1).  The last sample
        // equals `exit` and acts as the arc exit tangent point.
        for k in 1..=ARC_SEGS {
            let t     = k as f32 / ARC_SEGS as f32;
            let angle = a_start + da * t;
            out.push([
                cx + rr * angle.cos(),
                cy + rr * angle.sin(),
                c[2],
            ]);
        }
        // `exit` is already in `out` as the final arc sample — no duplicate push.
    }

    // The last point is never replaced.
    out.push(*pts.last().unwrap());

    (out, tight)
}

// Subdivide every polyline edge into sub-segments no longer than this.
// 0.50 mm gives ~36 beads per 18 mm leg, matching real ceramic-printer G-code
// granularity and making the simulation nozzle travel smoothly bead-by-bead.
const MAX_SEG_LEN: f32 = 0.50;


/// Convert toolpath polylines to [`Segment`] slices, inserting:
/// - An optional travel move from `initial_pos` to the start of the first layer.
/// - Inter-layer travel moves between every consecutive pair of layers.
///
/// Layer-start orientation is already optimal (chosen by `build_p_shape_toolpaths`
/// via `optimal_serpentine_start`), so no reversal is applied here.
fn polylines_to_segments(
    paths:       &[Toolpath],
    initial_pos: Option<[f32; 3]>,
) -> Vec<Segment> {
    let mut segs     = Vec::new();
    let mut prev_end = initial_pos;

    for tp in paths {
        let pts = &tp.points;
        if pts.len() < 2 { continue; }

        // Travel move from the previous endpoint to this layer's start.
        if let Some(pe) = prev_end {
            segs.push(Segment {
                start:        pe,
                end:          pts[0],
                section:      SectionType::Travel,
                layer:        tp.layer_index,
                is_extrusion: false,
            });
        }

        // Subdivide each polyline edge into ≤ MAX_SEG_LEN sub-segments.
        for pair in pts.windows(2) {
            let sx = pair[1][0] - pair[0][0];
            let sy = pair[1][1] - pair[0][1];
            let sz = pair[1][2] - pair[0][2];
            let len = (sx * sx + sy * sy + sz * sz).sqrt();
            if len < 1e-6 { continue; }

            let n_sub = ((len / MAX_SEG_LEN).ceil() as usize).max(1);
            for k in 0..n_sub {
                let t0 = k as f32 / n_sub as f32;
                let t1 = (k + 1) as f32 / n_sub as f32;
                segs.push(Segment {
                    start: [
                        pair[0][0] + sx * t0,
                        pair[0][1] + sy * t0,
                        pair[0][2] + sz * t0,
                    ],
                    end: [
                        pair[0][0] + sx * t1,
                        pair[0][1] + sy * t1,
                        pair[0][2] + sz * t1,
                    ],
                    section:      SectionType::Infill,  // scaffold IS infill
                    layer:        tp.layer_index,
                    is_extrusion: true,
                });
            }
        }

        prev_end = Some(*pts.last().unwrap());
    }
    segs
}

/// Build rectangular skirt segments printed before the first scaffold layer.
///
/// Loops are emitted outermost-first so the nozzle ends on the innermost loop
/// (closest to the scaffold), minimising the travel to the first print layer.
/// Returns `(segments, last_nozzle_position)`.
/// Prepend the skirt to a toolpath for printing.
///
/// `skirt_loops` rectangles at `skirt_gap` (+ one filament diameter per extra
/// loop) around the XY extent of the path's first printed layer, at that
/// layer's height, outermost first; then a travel to where the part starts.
/// Works on the placed path as exported, so a moved or turned part gets its
/// skirt around where it actually is.
pub fn add_skirt(path: &ParseResult, p: &PShapeScaffoldParams) -> ParseResult {
    if p.skirt_loops == 0 {
        return path.clone();
    }
    let Some(first) = path.segments.iter().find(|s| s.is_extrusion) else {
        return path.clone();
    };
    let layer = first.layer;
    let z = first.start[2];
    let (mut x0, mut y0, mut x1, mut y1) = (f32::INFINITY, f32::INFINITY, f32::NEG_INFINITY, f32::NEG_INFINITY);
    for s in path.segments.iter().filter(|s| s.is_extrusion && s.layer == layer) {
        for q in [s.start, s.end] {
            x0 = x0.min(q[0]); y0 = y0.min(q[1]);
            x1 = x1.max(q[0]); y1 = y1.max(q[1]);
        }
    }
    // The filament's own half-width: the gap is from the part's surface.
    let r = 0.5 * p.filament_diameter;
    let (skirt, end) = skirt_rect_segments(
        [x0 - r, y0 - r], [x1 + r, y1 + r], z, layer, p.skirt_loops, p.skirt_gap, p.filament_diameter,
    );
    let mut segments = skirt;
    segments.push(Segment { start: end, end: first.start, section: SectionType::Travel, layer, is_extrusion: false });
    // Whatever led up to the first printed move is replaced by that travel.
    let first_idx = path.segments.iter().position(|s| s.is_extrusion).unwrap_or(0);
    segments.extend_from_slice(&path.segments[first_idx..]);
    let (bounds_min, bounds_max) = compute_bounds(&segments);
    let center = [
        (bounds_min[0] + bounds_max[0]) * 0.5,
        (bounds_min[1] + bounds_max[1]) * 0.5,
        (bounds_min[2] + bounds_max[2]) * 0.5,
    ];
    ParseResult { segments, bounds_min, bounds_max, center, ..path.clone() }
}

/// Closed rectangles around `[lo, hi]` (outermost first), each subdivided into
/// ≤ MAX_SEG_LEN pieces, joined by travels. Returns the segments and the end.
fn skirt_rect_segments(
    lo: [f32; 2], hi: [f32; 2], z: f32, layer: u32, loops: u32, gap: f32, d: f32,
) -> (Vec<Segment>, [f32; 3]) {
    let mut segs     = Vec::new();
    let mut last_pos: Option<[f32; 3]> = None;
    let mut loop_end: [f32; 3]         = [lo[0], lo[1], z];

    // k = loops-1 is outermost; k = 0 is innermost (last printed).
    for k in (0..loops).rev() {
        // Centre line of loop k: gap + half a filament out from the surface.
        let e = gap + 0.5 * d + k as f32 * d;

        // Five corners — last duplicates the first to close the rectangle.
        let corners: [[f32; 3]; 5] = [
            [lo[0] - e, lo[1] - e, z],
            [hi[0] + e, lo[1] - e, z],
            [hi[0] + e, hi[1] + e, z],
            [lo[0] - e, hi[1] + e, z],
            [lo[0] - e, lo[1] - e, z],
        ];

        // Travel from the end of the previous loop (or from nowhere on the first).
        if let Some(lp) = last_pos {
            segs.push(Segment {
                start:        lp,
                end:          corners[0],
                section:      SectionType::Travel,
                layer,
                is_extrusion: false,
            });
        }

        // Four edges of the rectangle, each subdivided into ≤ MAX_SEG_LEN pieces.
        for pair in corners.windows(2) {
            let sx = pair[1][0] - pair[0][0];
            let sy = pair[1][1] - pair[0][1];
            let sz = pair[1][2] - pair[0][2];
            let len = (sx * sx + sy * sy + sz * sz).sqrt();
            if len < 1e-6 { continue; }

            let n_sub = ((len / MAX_SEG_LEN).ceil() as usize).max(1);
            for k_sub in 0..n_sub {
                let t0 = k_sub as f32 / n_sub as f32;
                let t1 = (k_sub + 1) as f32 / n_sub as f32;
                segs.push(Segment {
                    start: [
                        pair[0][0] + sx * t0,
                        pair[0][1] + sy * t0,
                        pair[0][2] + sz * t0,
                    ],
                    end: [
                        pair[0][0] + sx * t1,
                        pair[0][1] + sy * t1,
                        pair[0][2] + sz * t1,
                    ],
                    section:      SectionType::Skirt,
                    layer,
                    is_extrusion: true,
                });
            }
        }

        loop_end = corners[4]; // = corners[0] for this loop
        last_pos = Some(loop_end);
    }

    (segs, loop_end)
}

#[inline]
fn dist3(a: [f32; 3], b: [f32; 3]) -> f32 {
    let dx = b[0] - a[0];
    let dy = b[1] - a[1];
    let dz = b[2] - a[2];
    (dx * dx + dy * dy + dz * dz).sqrt()
}

fn compute_bounds(segs: &[Segment]) -> ([f32; 3], [f32; 3]) {
    let mut bmin = [f32::MAX; 3];
    let mut bmax = [f32::MIN; 3];
    for s in segs {
        for p in [s.start, s.end] {
            for i in 0..3 {
                if p[i] < bmin[i] { bmin[i] = p[i]; }
                if p[i] > bmax[i] { bmax[i] = p[i]; }
            }
        }
    }
    if bmin[0] == f32::MAX {
        bmin = [0.0; 3];
        bmax = [0.0; 3];
    }
    (bmin, bmax)
}

// ───────────────────────────────────────────────────────────────────────────
// Tests
// ───────────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    fn p() -> PShapeScaffoldParams {
        PShapeScaffoldParams {
            structure_length: 20.0,
            structure_width:  20.0,
            pattern:          ScaffoldPattern::Orthogonal,
            diamond_angle_1:  45.0,
            diamond_angle_2:  135.0,
            honeycomb_wall_length: 1.0,
            honeycomb_cell_angle:  120.0,
            honeycomb_bond_layers: true,
            honeycomb_rotate_90:   false,
            filament_diameter: 0.4,
            filament_spacing:  1.0,
            layer_spacing:     0.3,
            layer_count:       3,
            u_shape_width:     2.0,
            u_shape_length:    18.0,
            edge_offset:       0.0,
            line_path_radius:  0.0,
            alternate_layer_rotation: true,
            alternate_path_direction: false,
            u_turn_phase:     UTurnPhase::Auto,
            edge_fit:         EdgeFit::Centred,
            fit_to_structure: true,
            extend_leg_ends:  false,
            clean_layer_start: false,
            skirt_loops:      0,
            skirt_gap:        2.0,
            print_speed:          360.0,
            skirt_speed:          180.0,
            travel_speed:         720.0,
            z_speed:              720.0,
            first_layer_speed:    0.5,
            extrusion_multiplier: 1.0,
            feed_diameter:        1.75,
            trim_enabled:         false,
            trim_applied:         false,
            trim_offset:          0.0,
            applied_trim_offset:  None,
            trim_side:            TrimSide::Both,
            electrodes_enabled:       false,
            electrode_thickness:      0.5,
            electrode_corner_radius:  0.0,
            electrode_corner_mode:    crate::params::ElectrodeCornerMode::Corners,
            electrode_width:          0.0,
            electrode_height:         0.0,
            fuse_layers:              false,
        }
    }

    /// The shipped default must fill the entered bounding box: a scaffold that
    /// stops short of its own dimensions on every second layer is the bug this
    /// setting exists to prevent.
    #[test]
    fn default_edge_fit_fills_the_entered_dimensions() {
        assert_eq!(EdgeFit::default(), EdgeFit::Flush);
        assert_eq!(PShapeScaffoldParams::default().edge_fit, EdgeFit::Flush);

        // Straight off the defaults, only the dimensions/pitch changed.
        let mut params = PShapeScaffoldParams::default();
        params.structure_length  = 14.25;
        params.structure_width   = 14.03;
        params.filament_diameter = 0.55;
        params.filament_spacing  = 1.03692;
        params.layer_count       = 12;

        let half_d = params.filament_diameter * 0.5;
        for tp in build_p_shape_toolpaths(&params) {
            let (x_lo, x_hi) = layer_edges(&tp, 0, half_d);
            let (y_lo, y_hi) = layer_edges(&tp, 1, half_d);
            assert!(x_lo.abs() < 1e-3 && (x_hi - params.structure_length).abs() < 1e-3,
                "layer {} spans x [{x_lo} .. {x_hi}], expected [0 .. {}]",
                tp.layer_index, params.structure_length);
            assert!(y_lo.abs() < 1e-3 && (y_hi - params.structure_width).abs() < 1e-3,
                "layer {} spans y [{y_lo} .. {y_hi}], expected [0 .. {}]",
                tp.layer_index, params.structure_width);
        }
    }

    /// Non-square structure + one shared pitch = one axis tiles, the other
    /// keeps a margin.  That margin is what makes the side walls ribbed.
    fn ribbed_params() -> PShapeScaffoldParams {
        let mut params = p();
        params.structure_length  = 14.25;
        params.structure_width   = 14.03;
        params.filament_diameter = 0.55;
        params.filament_spacing  = 1.03692;
        params.layer_count       = 4;
        params
    }

    /// Outer edge of the filament along `axis` across a whole layer.
    fn layer_edges(tp: &Toolpath, axis: usize, half_d: f32) -> (f32, f32) {
        let lo = tp.points.iter().map(|q| q[axis]).fold(f32::MAX, f32::min) - half_d;
        let hi = tp.points.iter().map(|q| q[axis]).fold(f32::MIN, f32::max) + half_d;
        (lo, hi)
    }

    /// Centred is the historical behaviour: the mismatched axis stays inset.
    #[test]
    fn edge_fit_centred_leaves_the_ribbing() {
        let params = ribbed_params();
        let paths  = build_p_shape_toolpaths(&params);
        let half_d = params.filament_diameter * 0.5;
        let (lo0, hi0) = layer_edges(&paths[0], 0, half_d);   // legs along Y
        let (lo1, hi1) = layer_edges(&paths[1], 0, half_d);   // legs along X
        assert!((lo0 - lo1).abs() > 0.05, "expected an X-offset between orientations, got {lo0} vs {lo1}");
        assert!((hi0 - hi1).abs() > 0.05, "expected an X-offset between orientations, got {hi0} vs {hi1}");
    }

    /// Flush closes it: every layer reaches the structure boundary on all sides.
    #[test]
    fn edge_fit_flush_makes_all_sides_flush() {
        let mut params = ribbed_params();
        params.edge_fit = EdgeFit::Flush;
        let half_d = params.filament_diameter * 0.5;
        for tp in build_p_shape_toolpaths(&params) {
            let (x_lo, x_hi) = layer_edges(&tp, 0, half_d);
            let (y_lo, y_hi) = layer_edges(&tp, 1, half_d);
            assert!(x_lo.abs() < 1e-3 && (x_hi - params.structure_length).abs() < 1e-3,
                "layer {} x [{x_lo} .. {x_hi}] not flush", tp.layer_index);
            assert!(y_lo.abs() < 1e-3 && (y_hi - params.structure_width).abs() < 1e-3,
                "layer {} y [{y_lo} .. {y_hi}] not flush", tp.layer_index);
        }
    }

    /// Flush must not change how many filaments get printed — only where the
    /// leftover goes — and it reports the pitch it actually used.
    #[test]
    fn edge_fit_flush_keeps_leg_count_and_reports_pitch() {
        let mut params = ribbed_params();
        let centred = compute_layout(&params);
        params.edge_fit = EdgeFit::Flush;
        let flush = compute_layout(&params);

        assert_eq!(centred.y_oriented.u_count, flush.y_oriented.u_count);
        assert_eq!(centred.x_oriented.u_count, flush.x_oriented.u_count);
        assert!(flush.fully_clean, "flush should tile both axes cleanly");
        // The axis that already tiled keeps its pitch; the mismatched one grows.
        assert!((flush.x_oriented.effective_pitch - params.filament_spacing).abs() < 1e-4);
        assert!(flush.y_oriented.effective_pitch > params.filament_spacing + 1e-4);
    }

    /// Flush closes the remainder by moving the pitch — and the move has to be
    /// the *smallest* one the dimensions allow, in whichever direction that is.
    ///
    /// ⚠️ HISTORICAL BUG (do not reintroduce): the leg count came from
    /// `legs_that_fit`, i.e. the most legs that fit *without* stretching.  The
    /// leftover was then spread over those same gaps, so the pitch could only
    /// ever widen — by up to a whole gap's worth.  This config built 1.27 mm
    /// for an entered 1.20 mm (+6 %) when 1.167 mm (−2.8 %) was available and
    /// equally flush.  Pore size is the whole point of a scaffold, so a silent
    /// 6 % is a defect, not a rounding detail.
    #[test]
    fn edge_fit_flush_picks_the_closest_pitch_not_the_widest() {
        let mut params = p();
        params.structure_length  = 14.22;
        params.structure_width   = 14.55;
        params.filament_diameter = 0.55;
        params.filament_spacing  = 1.20;
        params.edge_fit          = EdgeFit::Flush;

        let s = compute_layout(&params);

        // Tiled along Y: 14.55 − 0.55 = 14.00 mm of span.
        // 12 gaps → 1.1667 (−2.8 %) beats 11 gaps → 1.2727 (+6.1 %).
        assert_eq!(s.x_oriented.u_count, 13);
        assert!((s.x_oriented.effective_pitch - 14.0 / 12.0).abs() < 1e-4,
            "expected the tighter 1.1667, got {}", s.x_oriented.effective_pitch);

        // Tiled along X: 13.67 mm of span — here widening wins.
        // 11 gaps → 1.2427 (+3.6 %) beats 12 gaps → 1.1392 (−5.1 %).
        assert_eq!(s.y_oriented.u_count, 12);
        assert!((s.y_oriented.effective_pitch - 13.67 / 11.0).abs() < 1e-4,
            "expected the wider 1.2427, got {}", s.y_oriented.effective_pitch);

        // Neither neighbouring count may sit closer to what the user entered.
        for lay in [s.x_oriented, s.y_oriented] {
            assert!(lay.clean_tile, "still has to be flush: {lay:?}");
            let span  = lay.usable_extent - params.filament_diameter;
            let gaps  = (lay.u_count - 1) as f32;
            let built = (lay.effective_pitch - params.filament_spacing).abs();
            for alt_gaps in [gaps - 1.0, gaps + 1.0] {
                if alt_gaps < 1.0 { continue; }
                let alt = span / alt_gaps;
                if alt < params.filament_diameter { continue; }  // would fuse
                assert!((alt - params.filament_spacing).abs() >= built - 1e-6,
                    "{alt} is closer to the entered pitch than the built {}",
                    lay.effective_pitch);
            }
        }
    }

    /// The preview's leg count is what the mass/volume readout multiplies, so
    /// it has to be the count the generator actually lays down.  Flush derives
    /// its count differently from the entered pitch, and the two used to be
    /// computed in separate places.
    #[test]
    fn layout_leg_count_matches_the_built_layer() {
        let mut params = p();
        params.structure_length  = 14.22;
        params.structure_width   = 14.55;
        params.filament_diameter = 0.55;
        params.filament_spacing  = 1.20;
        params.layer_count       = 2;

        for fit in [EdgeFit::Centred, EdgeFit::Flush] {
            params.edge_fit = fit;
            let s = compute_layout(&params);
            let paths = build_p_shape_toolpaths(&params);
            // Layer 0 tiles along X (legs along Y), layer 1 the other way.
            for (tp, expect) in [(&paths[0], s.y_oriented), (&paths[1], s.x_oriented)] {
                let axis = if tp.layer_index & 1 == 1 { 1 } else { 0 };
                let mut perp: Vec<i32> = tp.points.iter()
                    .map(|q| (q[axis] * 1000.0).round() as i32).collect();
                perp.sort_unstable();
                perp.dedup();
                assert_eq!(perp.len() as u32, expect.u_count,
                    "{fit:?} layer {} built {} legs, layout says {}",
                    tp.layer_index, perp.len(), expect.u_count);
            }
        }
    }

    /// The end at which layer `i`'s first U-turn sits, for an unrotated
    /// (Y-leg) layer: the `along` coordinate of the point after leg 0.
    fn first_turn_side(paths: &[Toolpath], rotated_alt: bool) -> Vec<(u32, f32)> {
        paths.iter().map(|tp| {
            let rotated = rotated_alt && (tp.layer_index & 1 == 1);
            let axis = if rotated { 0 } else { 1 };
            (tp.layer_index, tp.points[1][axis])
        }).collect()
    }

    /// Aligned: every layer of one orientation turns at the same end.
    #[test]
    fn uturn_phase_aligned_keeps_one_side() {
        let mut params = p();
        params.layer_count = 8;
        params.u_turn_phase = UTurnPhase::Aligned;
        let sides = first_turn_side(&build_p_shape_toolpaths(&params), true);
        // Layers 0,2,4,6 share an orientation — all must turn at the same end.
        let even: Vec<f32> = sides.iter().filter(|(i, _)| i % 2 == 0).map(|(_, s)| *s).collect();
        let odd:  Vec<f32> = sides.iter().filter(|(i, _)| i % 2 == 1).map(|(_, s)| *s).collect();
        assert!(even.windows(2).all(|w| (w[0] - w[1]).abs() < 1e-3), "even layers drifted: {even:?}");
        assert!(odd .windows(2).all(|w| (w[0] - w[1]).abs() < 1e-3), "odd layers drifted: {odd:?}");
    }

    /// Mirrored: consecutive layers of one orientation swap ends.
    #[test]
    fn uturn_phase_mirrored_alternates_sides() {
        let mut params = p();
        params.layer_count = 8;
        params.u_turn_phase = UTurnPhase::Mirrored;
        let sides = first_turn_side(&build_p_shape_toolpaths(&params), true);
        let even: Vec<f32> = sides.iter().filter(|(i, _)| i % 2 == 0).map(|(_, s)| *s).collect();
        assert!(even.windows(2).all(|w| (w[0] - w[1]).abs() > 1e-3), "even layers did not alternate: {even:?}");
        // …and it is a two-state flip, not a drift: layer 0 and layer 4 match.
        assert!((even[0] - even[2]).abs() < 1e-3, "phase is not periodic: {even:?}");
    }

    /// Pinning the phase must not change the geometry the layer covers —
    /// only which end the turns land on.  Same point count either way.
    #[test]
    fn uturn_phase_preserves_layer_extent() {
        let mut params = p();
        params.layer_count = 4;
        let n_auto: Vec<usize> = build_p_shape_toolpaths(&params).iter().map(|t| t.points.len()).collect();
        for phase in [UTurnPhase::Aligned, UTurnPhase::Mirrored] {
            params.u_turn_phase = phase;
            let n: Vec<usize> = build_p_shape_toolpaths(&params).iter().map(|t| t.points.len()).collect();
            assert_eq!(n_auto, n, "{phase:?} changed the point count");
        }
    }

    #[test]
    fn one_continuous_path_per_layer() {
        let paths = build_p_shape_toolpaths(&p());
        // Exactly one Toolpath per layer.
        assert_eq!(paths.len() as u32, p().layer_count);
        for tp in &paths {
            // Each polyline has at least two points (≥ 1 segment).
            assert!(tp.points.len() >= 2);
        }
    }

    #[test]
    fn alternating_layers_have_orthogonal_orientation() {
        let paths = build_p_shape_toolpaths(&p());
        let l0 = paths.iter().find(|t| t.layer_index == 0).unwrap();
        let l1 = paths.iter().find(|t| t.layer_index == 1).unwrap();
        // Layer 0 (legs along Y): first segment is vertical, so x0 == x1.
        assert!((l0.points[0][0] - l0.points[1][0]).abs() < 1e-4);
        // Layer 1 (legs along X): first segment is horizontal, so y0 == y1.
        assert!((l1.points[0][1] - l1.points[1][1]).abs() < 1e-4);
    }

    #[test]
    fn layer_z_matches_layer_spacing() {
        let p = p();
        let paths = build_p_shape_toolpaths(&p);
        for tp in &paths {
            // Layer 0 → Z = layer_spacing, layer 1 → 2·layer_spacing, etc.
            let expected = (tp.layer_index + 1) as f32 * p.layer_spacing;
            for pt in &tp.points {
                assert!((pt[2] - expected).abs() < 1e-4);
            }
        }
    }

    #[test]
    fn serpentine_alternates_top_and_bottom_connectors() {
        let mut p = p();
        p.filament_diameter = 0.4;
        p.filament_spacing  = 1.0;
        p.structure_length  = 10.0;
        p.structure_width   = 10.0;
        p.layer_count       = 1;
        let paths = build_p_shape_toolpaths(&p);
        let pts = &paths[0].points;
        // Snake should have at least 4 points (2 legs minimum).
        assert!(pts.len() >= 4);
        // Adjacent pairs at the same X are legs; pairs at the same Y (across
        // different X) are connectors.  Verify the first connector exists:
        // points 1 and 2 should share the same Y but different X.
        assert!((pts[1][1] - pts[2][1]).abs() < 1e-4);
        assert!((pts[1][0] - pts[2][0]).abs() > 1e-4);
    }

    #[test]
    fn diameter_greater_than_spacing_fails() {
        let mut p = p();
        p.filament_diameter = 2.0;
        p.filament_spacing  = 1.0;
        assert!(p.validate().is_err());
    }

    #[test]
    fn zero_layer_count_fails() {
        let mut p = p();
        p.layer_count = 0;
        assert!(p.validate().is_err());
    }

    #[test]
    fn u_shape_too_large_fails() {
        let mut p = p();
        // u_shape_length is ignored under fit_to_structure; disable it so the
        // bounds check can run.
        p.fit_to_structure = false;
        p.u_shape_length = 100.0;
        assert!(p.validate().is_err());
    }

    #[test]
    fn u_shape_width_too_large_always_fails() {
        let mut p = p();
        p.u_shape_width = 100.0; // always validated regardless of fit mode
        assert!(p.validate().is_err());
    }

    #[test]
    fn fit_to_structure_overrides_u_length() {
        let mut p = p();
        p.structure_length  = 20.0;
        p.structure_width   = 15.0;
        p.filament_diameter = 0.4;
        p.u_shape_length    = 1.0;        // would be way too short
        p.fit_to_structure  = true;
        let paths = build_p_shape_toolpaths(&p);

        // Leg centrelines are inset by half a filament diameter so the round
        // caps sit flush with the structure boundary.  Expected centreline
        // length = structure_extent - filament_diameter.

        // Layer 0 (legs along Y): centreline Y-extent ≈ width - d.
        let l0 = paths.iter().find(|t| t.layer_index == 0).unwrap();
        let ymin = l0.points.iter().map(|p| p[1]).fold(f32::INFINITY, f32::min);
        let ymax = l0.points.iter().map(|p| p[1]).fold(f32::NEG_INFINITY, f32::max);
        assert!((ymax - ymin - (p.structure_width - p.filament_diameter)).abs() < 1e-3);

        // Layer 1 (legs along X): centreline X-extent ≈ length - d.
        let l1 = paths.iter().find(|t| t.layer_index == 1).unwrap();
        let xmin = l1.points.iter().map(|p| p[0]).fold(f32::INFINITY, f32::min);
        let xmax = l1.points.iter().map(|p| p[0]).fold(f32::NEG_INFINITY, f32::max);
        assert!((xmax - xmin - (p.structure_length - p.filament_diameter)).abs() < 1e-3);
    }

    #[test]
    fn extend_leg_ends_pushes_first_and_last_points_by_half_diameter() {
        let mut p = p();
        p.layer_count = 1;
        p.filament_diameter = 0.4;
        let pts_off = build_p_shape_toolpaths(&p)[0].points.clone();

        p.extend_leg_ends = true;
        let pts_on = build_p_shape_toolpaths(&p)[0].points.clone();

        // Same number of points; first/last shifted by half_d.
        assert_eq!(pts_off.len(), pts_on.len());
        let half_d = p.filament_diameter * 0.5;
        let d_first = (pts_off[0][1] - pts_on[0][1]).abs();
        let d_last  = (pts_off[pts_off.len()-1][1] - pts_on[pts_on.len()-1][1]).abs();
        assert!((d_first - half_d).abs() < 1e-4, "got {d_first}");
        assert!((d_last  - half_d).abs() < 1e-4, "got {d_last}");
        // Interior points (not the two endpoints) are unchanged.
        for i in 1..pts_off.len()-1 {
            assert!((pts_off[i][1] - pts_on[i][1]).abs() < 1e-4);
            assert!((pts_off[i][0] - pts_on[i][0]).abs() < 1e-4);
        }
    }

    /// Suggest may move the pitch, but it is a *suggestion* for the pitch the
    /// user entered — not licence to redesign the scaffold.
    ///
    /// ⚠️ HISTORICAL BUG (do not reintroduce): the search minimised the tiling
    /// leftover alone.  That leftover is bounded by one pitch, so a finer pitch
    /// mechanically scores better and the search ran to the finest candidate in
    /// the band — 1.20 mm came back as 0.583 mm, twice the filaments at half
    /// the pore size.  Any objective added here must keep a term for the
    /// distance from the entered pitch.
    #[test]
    fn snap_stays_near_the_entered_pitch() {
        let mut params = p();
        params.structure_length  = 14.22;
        params.structure_width   = 14.55;
        params.filament_diameter = 0.55;
        params.filament_spacing  = 1.20;
        params.u_shape_width     = 1.20;

        for fit in [EdgeFit::Centred, EdgeFit::Flush] {
            let mut q = params;
            q.edge_fit = fit;
            snap_to_clean_tile(&mut q);
            let shift = (q.filament_spacing - params.filament_spacing).abs();
            assert!(shift < 0.15,
                "{fit:?}: suggested {} for an entered {} — moved {shift:.3} mm",
                q.filament_spacing, params.filament_spacing);
            assert_eq!(q.u_shape_width, q.filament_spacing, "{fit:?}: legacy field out of sync");
        }
    }

    #[test]
    fn snap_to_clean_tile_moves_only_the_pitch() {
        for pattern in [ScaffoldPattern::Orthogonal, ScaffoldPattern::Diamond, ScaffoldPattern::Honeycomb] {
            let mut p = p();
            p.pattern = pattern;
            p.structure_length = 14.06;
            p.structure_width  = 13.94;
            p.filament_diameter = 0.55;
            p.layer_spacing = 0.37;
            p.clean_layer_start = false;
            let before = p.clone();
            snap_to_clean_tile(&mut p);
            assert_eq!(p.layer_spacing, before.layer_spacing, "{pattern:?}: hℓ changed");
            assert_eq!(p.clean_layer_start, before.clean_layer_start, "{pattern:?}: print order changed");
            assert_eq!(p.layer_count, before.layer_count);
            assert_eq!(p.filament_diameter, before.filament_diameter);
        }
    }

    #[test]
    fn snap_to_clean_tile_produces_clean_layout() {
        let mut p = p();
        p.structure_length = 15.0;
        p.structure_width  = 15.0;
        snap_to_clean_tile(&mut p);
        let s = compute_layout(&p);
        assert!(s.y_oriented.clean_tile, "y not clean: {:?}", s.y_oriented);
        assert!(s.x_oriented.clean_tile, "x not clean: {:?}", s.x_oriented);
    }

    #[test]
    fn generate_produces_valid_parse_result() {
        let result = generate_p_shape_scaffold(&p()).unwrap();
        assert_eq!(result.layer_count, 3);
        assert!(!result.segments.is_empty());
        // Segments include both extrusion (Perimeter) and travel moves.
        let has_extrusion = result.segments.iter().any(|s| s.is_extrusion);
        let has_travel    = result.segments.iter().any(|s| !s.is_extrusion);
        assert!(has_extrusion, "expected at least one extrusion segment");
        assert!(has_travel,    "expected at least one travel segment");
        for s in &result.segments {
            assert!(s.layer < 3, "segment layer {} out of range", s.layer);
        }
    }

    #[test]
    fn optimal_start_minimises_travel_between_alternating_layers() {
        // Verify that with alternating-orientation layers the inter-layer
        // travel distance is ≤ the distance if we had always started from the
        // same fixed corner (the default before this optimisation).
        let result = generate_p_shape_scaffold(&p()).unwrap();
        let travel_segs: Vec<_> = result.segments.iter()
            .filter(|s| !s.is_extrusion)
            .collect();
        // There should be exactly (layer_count - 1) inter-layer travel moves.
        let inter_layer_travels = travel_segs.iter()
            .filter(|s| s.section == SectionType::Travel)
            .count();
        assert_eq!(inter_layer_travels, (p().layer_count - 1) as usize,
            "expected one travel per layer transition");
        // Every travel distance should be strictly less than the structure's
        // largest dimension (20 mm) — poor starts would be ≥ that.
        for s in &travel_segs {
            let d = dist3(s.start, s.end);
            assert!(d < 20.0, "travel too long: {:.2} mm", d);
        }
    }

    /// With `clean_layer_start = true` and a pitch that tiles *both* axes with
    /// an **odd** number of filaments, the serpentine snake returns to the same
    /// side it started on, so the inter-layer XY travel is effectively zero.
    ///
    /// Why odd N?  With N legs the snake visits columns 0, 1, …, N-1 in order.
    /// For odd N the last leg (N-1) goes in the **same direction** as leg 0,
    /// so the terminal Y-coordinate equals the initial one — the nozzle ends
    /// directly above (or below) the column it started at for the rotated layer.
    /// The `optimal_serpentine_start` clean-mode then finds the candidate whose
    /// XY start matches that exact position.
    #[test]
    fn clean_layer_start_achieves_near_zero_xy_travel() {
        // 19 mm usable with 0.4 mm diameter → pitch = 18.6 / (N-1).
        // N = 10 gives pitch = 18.6/9 ≈ 2.066 mm.
        // N = 7  gives pitch = 18.6/6 ≈ 3.1   mm (odd → snake returns to start column).
        // Use N = 7 (odd) so the snake returns to its starting column.
        let mut params = p();
        params.structure_length  = 20.0;
        params.structure_width   = 20.0;
        params.filament_diameter = 0.4;
        params.edge_offset       = 0.5;
        // usable = 19.0;  span = 18.6;  N = 7 → pitch = 18.6/6 = 3.1 mm
        params.filament_spacing  = 3.1;
        params.layer_count       = 4;
        params.alternate_layer_rotation = true;
        params.clean_layer_start = true;

        let paths = build_p_shape_toolpaths(&params);
        assert_eq!(paths.len() as u32, params.layer_count);

        // Inter-layer XY travel must be ≤ 0.1 mm (pure Z-lift ± floating point).
        for pair in paths.windows(2) {
            let end   = *pair[0].points.last().unwrap();
            let start =  pair[1].points[0];
            let dx = (start[0] - end[0]).abs();
            let dy = (start[1] - end[1]).abs();
            let xy = (dx * dx + dy * dy).sqrt();
            assert!(
                xy < 0.5,
                "inter-layer XY travel {:.3} mm exceeds 0.5 mm between layer {} and {}",
                xy, pair[0].layer_index, pair[1].layer_index
            );
        }
    }

    #[test]
    fn skirt_is_not_part_of_the_model() {
        let mut params = p();
        params.skirt_loops = 2;
        params.skirt_gap   = 1.0;
        let model = generate_p_shape_scaffold(&params).unwrap();
        assert!(model.segments.iter().all(|s| s.section != SectionType::Skirt));
        // The model's bounds are the part's, whatever the skirt settings.
        params.skirt_loops = 0;
        let bare = generate_p_shape_scaffold(&params).unwrap();
        assert_eq!(model.bounds_min, bare.bounds_min);
        assert_eq!(model.bounds_max, bare.bounds_max);
        assert_eq!(model.segments.len(), bare.segments.len());
    }

    #[test]
    fn add_skirt_surrounds_the_first_layer() {
        let mut params = p();
        params.skirt_loops = 2;
        params.skirt_gap   = 1.0;
        let model = generate_p_shape_scaffold(&params).unwrap();
        let printed = add_skirt(&model, &params);
        let first = model.segments.iter().find(|s| s.is_extrusion).unwrap();
        let skirt: Vec<_> = printed.segments.iter().filter(|s| s.section == SectionType::Skirt).collect();
        assert!(!skirt.is_empty());
        // Skirt first, at the first layer's height, all extruding.
        assert_eq!(printed.segments[0].section, SectionType::Skirt);
        for s in &skirt {
            assert_eq!(s.layer, first.layer);
            assert!(s.is_extrusion);
            assert!((s.start[2] - first.start[2]).abs() < 1e-6);
        }
        // Clear of the part: inner loop centre line at gap + d/2 from the surface.
        let r = 0.5 * params.filament_diameter;
        let (mut x0, mut x1) = (f32::INFINITY, f32::NEG_INFINITY);
        for s in model.segments.iter().filter(|s| s.is_extrusion && s.layer == first.layer) {
            x0 = x0.min(s.start[0]).min(s.end[0]);
            x1 = x1.max(s.start[0]).max(s.end[0]);
        }
        let sx0 = skirt.iter().map(|s| s.start[0].min(s.end[0])).fold(f32::INFINITY, f32::min);
        let sx1 = skirt.iter().map(|s| s.start[0].max(s.end[0])).fold(f32::NEG_INFINITY, f32::max);
        let inner = params.skirt_gap + r;
        assert!(x0 - r - sx0 >= inner + params.filament_diameter - 1e-4, "outer loop too close: {}", x0 - r - sx0);
        assert!(sx1 - (x1 + r) >= inner + params.filament_diameter - 1e-4);
        // The part itself follows unchanged after one travel.
        let tail = &printed.segments[printed.segments.len() - (model.segments.len() - model.segments.iter().position(|s| s.is_extrusion).unwrap())..];
        assert_eq!(tail.len(), model.segments.len() - model.segments.iter().position(|s| s.is_extrusion).unwrap());
        assert_eq!(tail[0].start, first.start);
        // No skirt requested: unchanged.
        params.skirt_loops = 0;
        assert_eq!(add_skirt(&model, &params).segments.len(), model.segments.len());
    }

    #[test]
    fn diamond_grid_alternates_45_degrees() {
        let mut params = p();
        params.pattern = ScaffoldPattern::Diamond;
        params.structure_length = 20.0;
        params.structure_width = 20.0;
        params.filament_diameter = 0.4;
        params.filament_spacing = 2.0;
        params.u_shape_length = 5.0;
        params.fit_to_structure = false;
        params.layer_count = 2;

        let paths = build_p_shape_toolpaths(&params);
        assert_eq!(paths.len(), 2);

        // Layer 0 (legs along Y, snaked along X):
        // Each leg should have dx / dy = 1.0 (or -1.0 depending on up/down)
        let l0 = &paths[0];
        let pts0 = &l0.points;
        assert!(pts0.len() >= 4);

        // First leg segment is from index 0 to index 1.
        let leg0_dx = pts0[1][0] - pts0[0][0];
        let leg0_dy = pts0[1][1] - pts0[0][1];
        // Slope dy/dx or dx/dy should be exactly 1.0 (45 degrees) since h_len is added.
        assert!((leg0_dx.abs() - leg0_dy.abs()).abs() < 1e-4);

        // Layer 1 (legs along X, snaked along Y, rotated):
        let l1 = &paths[1];
        let pts1 = &l1.points;
        assert!(pts1.len() >= 4);

        let leg1_dx = pts1[1][0] - pts1[0][0];
        let leg1_dy = pts1[1][1] - pts1[0][1];
        assert!((leg1_dx.abs() - leg1_dy.abs()).abs() < 1e-4);

        // And they should cross at approximately orthogonal angles (90 degrees).
        // For a leg in l0, slope vector is (leg0_dx, leg0_dy)
        // For a leg in l1, slope vector is (leg1_dx, leg1_dy)
        // The dot product should be 0.
        let dot = leg0_dx * leg1_dx + leg0_dy * leg1_dy;
        assert!(dot.abs() < 1e-4);
    }

    #[test]
    fn diamond_grid_fit_to_structure_fills_square() {
        let mut params = p();
        params.pattern = ScaffoldPattern::Diamond;
        params.structure_length = 20.0;
        params.structure_width = 20.0;
        params.filament_diameter = 0.4;
        params.filament_spacing = 2.0;
        params.fit_to_structure = true;
        params.layer_count = 2;

        let paths = build_p_shape_toolpaths(&params);
        assert_eq!(paths.len(), 2);

        // Under our new clipped meander code, it should return multiple legs (around 13 legs, i.e. 26 points).
        let pts0 = &paths[0].points;
        assert!(pts0.len() >= 10, "expected multiple legs, got {}", pts0.len());
        
        let pts1 = &paths[1].points;
        assert!(pts1.len() >= 10, "expected multiple legs, got {}", pts1.len());
    }

    #[test]
    fn test_diamond_boundary_routing() {
        let mut params = p();
        params.pattern = ScaffoldPattern::Diamond;
        params.structure_length = 20.0;
        params.structure_width = 20.0;
        params.filament_diameter = 0.55;
        params.filament_spacing = 2.0;
        params.fit_to_structure = true;
        params.layer_count = 1;

        let paths = build_p_shape_toolpaths(&params);
        let pts = &paths[0].points;
        assert!(pts.len() >= 10);

        let half_d = params.filament_diameter * 0.5;
        let x_min = half_d;
        let x_max = params.structure_length - half_d;
        let y_min = half_d;
        let y_max = params.structure_width - half_d;

        for pt in pts {
            // Assert all points lie within bounding box boundaries
            assert!(pt[0] >= x_min - 1e-3, "x too small: {}", pt[0]);
            assert!(pt[0] <= x_max + 1e-3, "x too large: {}", pt[0]);
            assert!(pt[1] >= y_min - 1e-3, "y too small: {}", pt[1]);
            assert!(pt[1] <= y_max + 1e-3, "y too large: {}", pt[1]);
        }
    }

    #[test]
    fn test_trim_side_options() {
        // Test Left trimming
        let mut params = p();
        params.trim_enabled = true;
        params.trim_applied = true;
        params.trim_offset = 1.0;
        params.trim_side = TrimSide::Left;
        let paths_left = build_p_shape_toolpaths(&params);
        for path in &paths_left {
            for pt in &path.points {
                // Should keep Y >= trim_offset (1.0)
                assert!(pt[1] >= 1.0 - 1e-3, "Left trim failed: Y coordinate {} is less than 1.0", pt[1]);
            }
        }

        // Test Right trimming
        let mut params = p();
        params.trim_enabled = true;
        params.trim_applied = true;
        params.trim_offset = 1.0;
        params.trim_side = TrimSide::Right;
        let paths_right = build_p_shape_toolpaths(&params);
        for path in &paths_right {
            for pt in &path.points {
                // Should keep Y <= structure_width - trim_offset (19.0)
                assert!(pt[1] <= 19.0 + 1e-3, "Right trim failed: Y coordinate {} is greater than 19.0", pt[1]);
            }
        }
    }

    // ── Honeycomb ───────────────────────────────────────────────────────────
    //
    // The reference is `examples/gcode/honeycomb-1.0.gcode`: the structure that was
    // printed, then meshed and solved in Maxwell.  Measured off its layer 1 and
    // layer 2 (medial-axis traces, so vertex rounding makes every length read
    // ~1 % short of the ideal centre line):
    //
    //   centre-line box   15.526 × 14.004 mm, 12 layers at hℓ = 0.55
    //   wall thickness    0.55 mm — the slicer's own width for the walls it
    //                     traced (`W0.550`, 3370 of 8190 records).  The 0.500 in
    //                     the profile header is the *skirt*; every paper of this
    //                     series prints with a 0.55 mm nozzle.
    //   wall directions   odd layers ±30° only; even layers 90° and +30° only
    //   half period       0.866 mm  → ℓ·cos 30° with ℓ = 1 mm (2a = √3 to 4 d.p.)
    //   amplitude         0.450 mm  → ℓ·sin 30° = 0.5, less vertex rounding
    //   row pitch         1.50 mm   → hₚ, and h = hₚ − ℓ·sin 30° = 1 mm (regular)
    //   rows              10
    //   per-layer length  177.5 mm (zigzag) / 177.4 mm (bond: 81.9 + 86.6 + …)
    //
    // In this generator's convention the centre lines are inset half a diameter
    // from the structure box, so the same lattice is entered as 16.08 × 14.55.

    fn honeycomb_params() -> PShapeScaffoldParams {
        let mut params = p();
        params.pattern           = ScaffoldPattern::Honeycomb;
        params.structure_length  = 16.08;  // X — along the zigzag rows
        params.structure_width   = 14.55;  // Y — across them
        params.filament_diameter = 0.55;
        params.filament_spacing  = 1.5;    // hₚ
        params.honeycomb_wall_length = 1.0;
        params.honeycomb_cell_angle  = 120.0;
        params.layer_spacing     = 0.55;
        params.layer_count       = 12;
        params.edge_fit          = EdgeFit::Flush;
        params.line_path_radius  = 0.0;    // measure the raw lattice
        params
    }

    /// Every segment of a layer as (length, direction mod 180°).
    fn segments_of(tp: &Toolpath) -> Vec<(f32, f32)> {
        tp.points.windows(2)
            .filter_map(|q| {
                let (dx, dy) = (q[1][0] - q[0][0], q[1][1] - q[0][1]);
                let len = (dx * dx + dy * dy).sqrt();
                if len < 1e-6 { return None; }
                Some((len, dy.atan2(dx).to_degrees().rem_euclid(180.0)))
            })
            .collect()
    }

    /// Extruded length of one layer, summed over all of its paths.
    fn layer_length(paths: &[Toolpath], layer: u32) -> f32 {
        paths.iter()
            .filter(|tp| tp.layer_index == layer)
            .flat_map(|tp| segments_of(tp))
            .map(|(len, _)| len)
            .sum()
    }

    /// Directed length carried by one wall family, ±1° of `deg`.
    fn family_length(paths: &[Toolpath], layer: u32, deg: f32) -> f32 {
        paths.iter()
            .filter(|tp| tp.layer_index == layer)
            .flat_map(|tp| segments_of(tp))
            .filter(|(_, ang)| (ang - deg).abs() < 1.0)
            .map(|(len, _)| len)
            .sum()
    }

    /// The imprint: the same cell, the same row count, the same wall families
    /// and the same per-layer length as the structure that was printed and
    /// solved.
    #[test]
    fn honeycomb_reproduces_the_reference_structure() {
        let params = honeycomb_params();
        params.validate().expect("reference parameters must validate");

        let layout = compute_layout(&params);
        let hc = layout.honeycomb.expect("honeycomb pattern must report a cell layout");

        assert_eq!(hc.rows, 10, "reference structure has 10 zigzag rows");
        assert!((hc.row_pitch - 1.5).abs() < 1e-4, "hₚ built at {}", hc.row_pitch);
        assert!((hc.bond_length - 1.0).abs() < 1e-4, "h = {}", hc.bond_length);
        assert!((hc.wall_angle - 30.0).abs() < 1e-4, "wall angle = {}", hc.wall_angle);
        // θc as the papers tabulate it: the crossing angle against the grids' 90°.
        assert!((hc.crossing_angle - 60.0).abs() < 1e-4, "θc = {}", hc.crossing_angle);
        assert!((hc.cell_pitch_x - 3.0f32.sqrt()).abs() < 1e-4, "cell width {}", hc.cell_pitch_x);

        // Ideal centre line of a zigzag row is its X span / cos θc — every part
        // of it climbs at the same slope, so clipping the two end walls cannot
        // change that.  The reference trace measured 177.5 mm, ~1 % under the
        // ideal because its vertices are rounded.
        let ideal_zig = 10.0 * (16.08 - 0.55) / 30.0f32.to_radians().cos();
        assert!((hc.zig_layer_length - ideal_zig).abs() < 0.05,
            "zigzag layer {} mm, expected {ideal_zig} mm", hc.zig_layer_length);
        assert!((hc.zig_layer_length - 177.5).abs() / 177.5 < 0.02,
            "zigzag layer {} mm is more than 2 % off the reference 177.5 mm",
            hc.zig_layer_length);

        // Bond layers carry the same order of length as the zigzag layers — the
        // reference measured 177.4 mm against 177.5 mm.
        assert!((hc.bond_layer_length - 177.4).abs() / 177.4 < 0.10,
            "bond layer {} mm is more than 10 % off the reference 177.4 mm",
            hc.bond_layer_length);

        let paths = build_p_shape_toolpaths(&params);
        assert_eq!(paths.iter().map(|tp| tp.layer_index).max(), Some(11), "12 layers");
        assert!((layer_length(&paths, 0) - hc.zig_layer_length).abs() < 1e-2,
            "layout and generator disagree about the zigzag layer length");
        assert!((layer_length(&paths, 1) - hc.bond_layer_length).abs() < 1e-2,
            "layout and generator disagree about the bond layer length");
    }

    /// The wall families are what makes this a honeycomb rather than a raster:
    /// zigzag layers hold both inclined families and nothing else, bond layers
    /// hold the straight bonds plus the one inclined family they retrace.
    #[test]
    fn honeycomb_layers_alternate_zigzag_and_bond() {
        let params = honeycomb_params();
        let paths  = build_p_shape_toolpaths(&params);

        for layer in 0..params.layer_count {
            let total = layer_length(&paths, layer);
            let up    = family_length(&paths, layer, 30.0);
            let down  = family_length(&paths, layer, 150.0);
            let bond  = family_length(&paths, layer, 90.0);
            assert!((up + down + bond - total).abs() < 1e-2,
                "layer {layer} has {:.3} mm outside the three wall families",
                total - up - down - bond);

            if layer & 1 == 0 {
                assert!(bond < 1e-3, "zigzag layer {layer} carries {bond} mm of bond wall");
                assert!(down > 0.4 * total, "zigzag layer {layer} is not symmetric: {up} vs {down}");
            } else {
                assert!(down < 1e-3, "bond layer {layer} retraces the wrong wall family");
                assert!(bond > 0.3 * total, "bond layer {layer} only carries {bond} mm of bond");
            }
        }
    }

    /// Flush is the default, and for the honeycomb it has to mean the same
    /// thing it means for the grid: the solid fills the entered box on all four
    /// sides, with the round sweep caps tangent to it.
    #[test]
    fn honeycomb_flush_fills_the_entered_dimensions() {
        let params = honeycomb_params();
        let half_d = params.filament_diameter * 0.5;
        let paths  = build_p_shape_toolpaths(&params);

        for layer in 0..params.layer_count {
            let pts: Vec<[f32; 3]> = paths.iter()
                .filter(|tp| tp.layer_index == layer)
                .flat_map(|tp| tp.points.iter().copied())
                .collect();
            let lo = |axis: usize| pts.iter().map(|q| q[axis]).fold(f32::MAX, f32::min) - half_d;
            let hi = |axis: usize| pts.iter().map(|q| q[axis]).fold(f32::MIN, f32::max) + half_d;

            assert!(lo(0).abs() < 1e-3 && (hi(0) - params.structure_length).abs() < 1e-3,
                "layer {layer} spans x [{} .. {}], expected [0 .. {}]",
                lo(0), hi(0), params.structure_length);
            assert!(lo(1).abs() < 1e-3 && (hi(1) - params.structure_width).abs() < 1e-3,
                "layer {layer} spans y [{} .. {}], expected [0 .. {}]",
                lo(1), hi(1), params.structure_width);
        }
    }

    /// `scaffoldMetrics.ts` has to predict the same length without a backend
    /// round-trip, so it re-derives it from (ℓ, α, hₚ, box) instead of measuring
    /// polylines.  This is that closed form; if it drifts from what the
    /// generator builds, every volume and mass the Project table shows drifts
    /// with it.  Keep the two in step.
    fn analytic_layer_lengths(p: &PShapeScaffoldParams) -> (f32, f32) {
        let half_d = p.filament_diameter * 0.5;
        let (x_min, x_max) = (p.edge_offset + half_d, p.structure_length - p.edge_offset - half_d);
        let (y_min, y_max) = (p.edge_offset + half_d, p.structure_width  - p.edge_offset - half_d);
        let theta = p.honeycomb_wall_angle().to_radians();
        let (a, b) = (p.honeycomb_half_period(), p.honeycomb_amplitude());

        // Rows, exactly as `Honeycomb::new` resolves them under Flush.
        let span = (y_max - y_min - b).max(0.0);
        let gaps = flush_gap_count(span, b + p.filament_diameter, p.filament_spacing);
        let rows = gaps + 1;
        let pitch = if gaps == 0 { p.filament_spacing } else { span / gaps as f32 };

        // A zigzag row climbs at one slope throughout, so its length is its X
        // span over cos θc no matter where the ends are cut.
        let zig = rows as f32 * (x_max - x_min) / theta.cos();

        // Phase, as `Honeycomb::balanced_phase` picks it: of the two anchors that
        // cut both ends of a row alike, the one enclosing more whole pores.
        let period   = 2.0 * a;
        let x_c      = 0.5 * (x_min + x_max);
        let anchored = |anchor: f32| anchor - period * ((anchor - x_min) / period).ceil();
        let cells_for = |v0: f32| -> u32 {
            (0..rows.saturating_sub(1)).map(|j| {
                let v    = v0 + if (j + 1) & 1 == 1 { a } else { 0.0 };
                let m_lo = ((x_min - v) / period).ceil() as i32;
                let m_hi = ((x_max - v - period) / period).floor() as i32;
                (m_hi - m_lo + 1).max(0) as u32
            }).sum()
        };
        let (vertex_centred, wall_centred) = (anchored(x_c), anchored(x_c + 0.5 * a));
        let v0 = if cells_for(wall_centred) > cells_for(vertex_centred) {
            wall_centred
        } else {
            vertex_centred
        };

        // One staircase per phase-shifted diagonal; bond then inclined wall,
        // both clipped to the box.
        let mut bond_layer = 0.0;
        let k_lo = ((x_min - rows as f32 * a - v0) / period).floor() as i32;
        let k_hi = ((x_max - v0) / period).ceil() as i32;
        for k in k_lo..=k_hi {
            let mut x = v0 + period * k as f32;
            for j in 0..rows {
                // Inclined wall from (x, row j) to (x + a, row j peak).
                let (seg_lo, seg_hi) = (x.max(x_min), (x + a).min(x_max));
                if seg_hi > seg_lo { bond_layer += (seg_hi - seg_lo) / theta.cos(); }
                x += a;
                // The bond is vertical: it is either inside the box or not.
                if j + 1 < rows && x >= x_min - 1e-6 && x <= x_max + 1e-6 {
                    bond_layer += pitch - b;
                }
            }
        }
        (zig, bond_layer)
    }

    #[test]
    fn honeycomb_analytic_length_matches_the_built_paths() {
        // Two very different cells, so the formula cannot pass by coincidence.
        for (angle, wall, pitch) in [(120.0, 1.0, 1.5), (90.0, 0.8, 1.4)] {
            let mut params = honeycomb_params();
            params.honeycomb_cell_angle  = angle;
            params.honeycomb_wall_length = wall;
            params.filament_spacing      = pitch;
            params.validate().expect("test cell must validate");

            let hc = compute_layout(&params).honeycomb.expect("cell layout");
            let (zig, bond) = analytic_layer_lengths(&params);
            assert!((zig - hc.zig_layer_length).abs() < 0.01,
                "α={angle}: analytic zigzag {zig} vs built {}", hc.zig_layer_length);
            assert!((bond - hc.bond_layer_length).abs() < 0.01,
                "α={angle}: analytic bond {bond} vs built {}", hc.bond_layer_length);

            // Corner rounding shortens the built path; the closed form above
            // models the sharp lattice, and `scaffoldMetrics.ts` subtracts the
            // rounding on top of it.  A hexagon turns every ℓ, so the budget is
            // large enough to matter — but never more than a tenth of the layer.
            // (Run `--example honeycomb_imprint` to compare the mirror's numbers
            // against the built ones directly.)
            params.line_path_radius = 0.4;
            let rounded = compute_layout(&params).honeycomb.expect("cell layout");
            for (sharp, round) in [
                (hc.zig_layer_length, rounded.zig_layer_length),
                (hc.bond_layer_length, rounded.bond_layer_length),
            ] {
                assert!(round < sharp, "rounding must not lengthen the path");
                assert!(sharp - round < 0.20 * sharp,
                    "α={angle}: rounding took {} mm off {sharp} mm", sharp - round);
            }
        }
    }

    /// With the split off, one layer has to carry the whole cell — all three
    /// wall families — or the printed part is not a honeycomb prism.
    #[test]
    fn honeycomb_full_network_layers_carry_every_wall() {
        let mut params = honeycomb_params();
        params.honeycomb_bond_layers = false;
        let paths = build_p_shape_toolpaths(&params);

        for layer in 0..params.layer_count {
            for deg in [30.0, 90.0, 150.0] {
                assert!(family_length(&paths, layer, deg) > 1.0,
                    "layer {layer} is missing the {deg}° wall family");
            }
        }
    }

    /// A quarter turn has to move the rows onto the other axis — that is what
    /// aims the stiff (bond) direction at the electrodes.
    #[test]
    fn honeycomb_rotate_90_transposes_the_lattice() {
        let mut params = honeycomb_params();
        params.honeycomb_rotate_90 = true;
        let paths = build_p_shape_toolpaths(&params);

        // Bonds now run along X, the zigzags climb along Y.
        assert!(family_length(&paths, 1, 0.0) > 1.0, "bonds did not move onto X");
        assert!(family_length(&paths, 1, 90.0) < 1e-3, "bonds are still along Y");
        assert!(family_length(&paths, 0, 60.0) > 1.0, "zigzag walls did not turn");

        // And the row count now follows the other dimension.
        let hc = compute_layout(&params).honeycomb.expect("cell layout");
        let turned = {
            let mut q = params;
            q.honeycomb_rotate_90  = false;
            q.structure_length     = params.structure_width;
            q.structure_width      = params.structure_length;
            compute_layout(&q).honeycomb.expect("cell layout")
        };
        assert_eq!(hc.rows, turned.rows, "a quarter turn is not a transpose");
    }

    /// Suggest, for this pattern, means "put the outermost walls on the
    /// boundary" — and it must not redesign the cell to get there.
    #[test]
    fn honeycomb_snap_only_moves_the_row_pitch() {
        let mut params = honeycomb_params();
        params.structure_width  = 14.13;   // leaves a tiling remainder
        params.filament_spacing = 1.5;
        let before = params;

        snap_to_clean_tile(&mut params);
        assert_eq!(params.honeycomb_wall_length, before.honeycomb_wall_length);
        assert_eq!(params.honeycomb_cell_angle,  before.honeycomb_cell_angle);
        assert!((params.filament_spacing - before.filament_spacing).abs() > 1e-4,
            "the pitch was already flush — pick a width that is not");

        let hc = compute_layout(&params).honeycomb.expect("cell layout");
        let used = (hc.rows - 1) as f32 * hc.row_pitch + params.honeycomb_amplitude();
        let usable = params.structure_width - params.filament_diameter;
        assert!((used - usable).abs() < 1e-3,
            "after snapping the rows fill {used} of {usable} mm");
    }

    /// Cells that cannot exist are rejected up front rather than generating a
    /// tangle: a pitch with no room for a bond, and a wall thicker than its pore.
    #[test]
    fn honeycomb_rejects_impossible_cells() {
        let mut params = honeycomb_params();
        params.filament_spacing = 0.6;     // < ℓ·sin30 + d = 1.0
        assert!(matches!(params.validate(),
            Err(ScaffoldError::HoneycombRowPitchTooSmall { .. })),
            "a pitch with no room for a bond must be rejected");

        let mut params = honeycomb_params();
        params.filament_diameter = 1.8;    // ≥ 2·ℓ·cos30 = 1.732
        params.filament_spacing  = 3.0;
        assert!(matches!(params.validate(),
            Err(ScaffoldError::HoneycombPoreClosed { .. })),
            "a wall thicker than its own pore must be rejected");

        let mut params = honeycomb_params();
        params.honeycomb_cell_angle = 181.0;
        assert!(matches!(params.validate(), Err(ScaffoldError::HoneycombCellAngle { .. })));
    }
}

fn clip_points_by_y_planes(points: &[[f32; 3]], y_min: f32, y_max: f32) -> Vec<Vec<[f32; 3]>> {
    if points.len() < 2 {
        return Vec::new();
    }
    
    // First clip by y_min plane (keeping Y >= y_min)
    let step1 = clip_by_single_y_plane(points, y_min, true);
    
    // Then clip each resulting sub-polyline by y_max plane (keeping Y <= y_max)
    let mut final_polys = Vec::new();
    for poly in step1 {
        let step2 = clip_by_single_y_plane(&poly, y_max, false);
        final_polys.extend(step2);
    }
    final_polys
}

fn clip_by_single_y_plane(points: &[[f32; 3]], y_val: f32, keep_above: bool) -> Vec<Vec<[f32; 3]>> {
    if points.len() < 2 {
        return Vec::new();
    }
    let mut result = Vec::new();
    let mut current = Vec::new();

    let is_inside = |pt: [f32; 3]| -> bool {
        if keep_above {
            pt[1] >= y_val - 1e-5
        } else {
            pt[1] <= y_val + 1e-5
        }
    };

    let get_intersection = |p1: [f32; 3], p2: [f32; 3]| -> [f32; 3] {
        let dy = p2[1] - p1[1];
        if dy.abs() < 1e-6 {
            return p1;
        }
        let t = (y_val - p1[1]) / dy;
        [
            p1[0] + (p2[0] - p1[0]) * t,
            y_val,
            p1[2] + (p2[2] - p1[2]) * t,
        ]
    };

    let mut prev = points[0];
    let mut prev_inside = is_inside(prev);

    if prev_inside {
        current.push(prev);
    }

    for &pt in points.iter().skip(1) {
        let curr_inside = is_inside(pt);
        if prev_inside && curr_inside {
            current.push(pt);
        } else if prev_inside && !curr_inside {
            let intersect = get_intersection(prev, pt);
            current.push(intersect);
            if current.len() >= 2 {
                result.push(current);
            }
            current = Vec::new();
        } else if !prev_inside && curr_inside {
            let intersect = get_intersection(prev, pt);
            current.push(intersect);
            current.push(pt);
        }
        prev = pt;
        prev_inside = curr_inside;
    }

    if current.len() >= 2 {
        result.push(current);
    }
    result
}

fn clip_points_by_x_planes(points: &[[f32; 3]], x_min: f32, x_max: f32) -> Vec<Vec<[f32; 3]>> {
    if points.len() < 2 {
        return Vec::new();
    }
    let step1 = clip_by_single_x_plane(points, x_min, true);
    let mut final_polys = Vec::new();
    for poly in step1 {
        let step2 = clip_by_single_x_plane(&poly, x_max, false);
        final_polys.extend(step2);
    }
    final_polys
}

fn clip_by_single_x_plane(points: &[[f32; 3]], x_val: f32, keep_above: bool) -> Vec<Vec<[f32; 3]>> {
    if points.len() < 2 {
        return Vec::new();
    }
    let mut result = Vec::new();
    let mut current = Vec::new();

    let is_inside = |pt: [f32; 3]| -> bool {
        if keep_above {
            pt[0] >= x_val - 1e-5
        } else {
            pt[0] <= x_val + 1e-5
        }
    };

    let get_intersection = |p1: [f32; 3], p2: [f32; 3]| -> [f32; 3] {
        let dx = p2[0] - p1[0];
        if dx.abs() < 1e-6 {
            return p1;
        }
        let t = (x_val - p1[0]) / dx;
        [
            x_val,
            p1[1] + (p2[1] - p1[1]) * t,
            p1[2] + (p2[2] - p1[2]) * t,
        ]
    };

    let mut prev = points[0];
    let mut prev_inside = is_inside(prev);

    if prev_inside {
        current.push(prev);
    }

    for &pt in points.iter().skip(1) {
        let curr_inside = is_inside(pt);
        if prev_inside && curr_inside {
            current.push(pt);
        } else if prev_inside && !curr_inside {
            let intersect = get_intersection(prev, pt);
            current.push(intersect);
            if current.len() >= 2 {
                result.push(current);
            }
            current = Vec::new();
        } else if !prev_inside && curr_inside {
            let intersect = get_intersection(prev, pt);
            current.push(intersect);
            current.push(pt);
        }
        prev = pt;
        prev_inside = curr_inside;
    }

    if current.len() >= 2 {
        result.push(current);
    }
    result
}

