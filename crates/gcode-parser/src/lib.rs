//! Fast, single-pass G-code parser.
//!
//! Supports Marlin, Klipper, PrusaSlicer, Simplify3D, and Bambu Studio dialects.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(usize)]
#[serde(rename_all = "snake_case")]
pub enum SectionType {
    Perimeter      = 0,
    InnerPerimeter = 1,
    Infill         = 2,
    /// Top/bottom 100 % solid fill (e.g. Simplify3D `; solid layer`,
    /// PrusaSlicer `; TYPE:Solid infill`).
    /// Kept separate from sparse `Infill` so users can toggle caps independently.
    SolidInfill    = 3,
    Support        = 4,
    Skirt          = 5,
    Brim           = 6,
    Bridge         = 7,
    Raft           = 8,
    Travel         = 9,
    Unknown        = 10,
}

impl SectionType {
    pub const COUNT: usize = 11;

    pub fn label(self) -> &'static str {
        match self {
            Self::Perimeter      => "Perimeter",
            Self::InnerPerimeter => "Inner Wall",
            Self::Infill         => "Infill",
            Self::SolidInfill    => "Solid Fill",
            Self::Support        => "Support",
            Self::Skirt          => "Skirt",
            Self::Brim           => "Brim",
            Self::Bridge         => "Bridge",
            Self::Raft           => "Raft",
            Self::Travel         => "Travel",
            Self::Unknown        => "Other",
        }
    }

    fn from_comment(s: &str) -> Option<Self> {
        // Skip Simplify3D settings-block lines which have "key,value" format
        // (e.g. "useSkirt,1", "infillPercentage,0").  Real section-marker
        // comments like "feature skirt" or "TYPE:Solid infill" never contain
        // a comma, so this check is safe across all supported slicer dialects.
        if s.contains(',') { return None; }

        // Work on uppercase bytes to avoid allocation
        let u = s.as_bytes();
        let contains = |pat: &[u8]| {
            u.windows(pat.len()).any(|w| {
                w.iter().zip(pat).all(|(a, b)| a.to_ascii_uppercase() == *b)
            })
        };
        if contains(b"BRIDGE")                                         { return Some(Self::Bridge); }
        // Outer wall / perimeter — includes Simplify3D "external single extrusion"
        if contains(b"OUTER WALL") || contains(b"OUTER PERIMETER")
            || contains(b"EXTERNAL SINGLE")                            { return Some(Self::Perimeter); }
        // Inner wall / perimeter — includes Simplify3D "inner single extrusion"
        if contains(b"INNER WALL") || contains(b"INNER PERIMETER")
            || contains(b"INNER SINGLE")                               { return Some(Self::InnerPerimeter); }
        if contains(b"PERIMETER")                                      { return Some(Self::Perimeter); }
        // Solid infill (top/bottom caps) — checked BEFORE generic FILL/INFILL
        // so "SOLID INFILL" also lands here rather than in sparse Infill.
        // Simplify3D: "; solid layer"
        // PrusaSlicer: "; TYPE:Solid infill"
        // Bambu Studio: "; FEATURE: Internal solid infill"
        if contains(b"SOLID")                                          { return Some(Self::SolidInfill); }
        if contains(b"INFILL") || contains(b"FILL")                   { return Some(Self::Infill); }
        if contains(b"SUPPORT")                                        { return Some(Self::Support); }
        if contains(b"BRIM")                                           { return Some(Self::Brim); }
        if contains(b"SKIRT")                                          { return Some(Self::Skirt); }
        if contains(b"RAFT")                                           { return Some(Self::Raft); }
        None
    }
}

/// A single extruded or travel move.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Segment {
    pub start:        [f32; 3],
    pub end:          [f32; 3],
    pub section:      SectionType,
    pub layer:        u32,
    pub is_extrusion: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ParseResult {
    pub segments:    Vec<Segment>,
    pub layer_count: u32,
    pub bounds_min:  [f32; 3],
    pub bounds_max:  [f32; 3],
    /// Centre of the extrusion bounding box (good camera target).
    pub center:      [f32; 3],
}

// ---------------------------------------------------------------------------
// Parser internals
// ---------------------------------------------------------------------------

/// Extract the value of a named axis from a G-code token string.
/// Handles both `X1.23` and `X = 1.23` styles.
fn axis_value(line: &str, axis: u8) -> Option<f32> {
    let bytes = line.as_bytes();
    let pos = bytes.iter().position(|&b| b.to_ascii_uppercase() == axis)?;
    let rest = &line[pos + 1..];
    // Skip optional whitespace / '='
    let rest = rest.trim_start_matches(|c: char| c == '=' || c == ' ' || c == '\t');
    let end = rest
        .find(|c: char| c == ' ' || (c.is_ascii_alphabetic() && c != 'e' && c != 'E' && c != '-'))
        .unwrap_or(rest.len());
    rest[..end].parse().ok()
}

/// Tessellate a G2/G3 arc (in the XY plane) from `(sx, sy)` to `(ex, ey)` into
/// a list of chord endpoints (including both ends).
///
/// The centre is taken from `I`/`J` (offset from the start point); if those are
/// absent it falls back to `R` (signed radius — negative selects the major
/// arc).  `cw` is true for G2 (clockwise), false for G3 (counter-clockwise).
///
/// The chord count is chosen so each chord deviates from the true arc by less
/// than ~0.02 mm (sagitta), clamped to a sane range.  Returns just the two
/// endpoints if the arc parameters are degenerate.
fn arc_points(sx: f32, sy: f32, ex: f32, ey: f32, cmd: &str, cw: bool) -> Vec<(f32, f32)> {
    let (cx, cy) = if let (Some(i), Some(j)) = (axis_value(cmd, b'I'), axis_value(cmd, b'J')) {
        (sx + i, sy + j)
    } else if let Some(r) = axis_value(cmd, b'R') {
        match arc_center_from_radius(sx, sy, ex, ey, r, cw) {
            Some(c) => c,
            None => return vec![(sx, sy), (ex, ey)],
        }
    } else {
        return vec![(sx, sy), (ex, ey)];
    };

    let radius = ((sx - cx).powi(2) + (sy - cy).powi(2)).sqrt();
    if radius < 1e-6 {
        return vec![(sx, sy), (ex, ey)];
    }

    let a0 = (sy - cy).atan2(sx - cx);
    let a1 = (ey - cy).atan2(ex - cx);
    let two_pi = std::f32::consts::TAU;

    // Sweep angle in the travel direction.
    let mut sweep = a1 - a0;
    if cw {
        // Clockwise → decreasing angle.
        while sweep > 0.0 { sweep -= two_pi; }
        while sweep <= -two_pi { sweep += two_pi; }
    } else {
        while sweep < 0.0 { sweep += two_pi; }
        while sweep >= two_pi { sweep -= two_pi; }
    }
    // Full circle when start == end (common for closed loops emitted as one arc).
    if sweep.abs() < 1e-4 {
        sweep = if cw { -two_pi } else { two_pi };
    }

    // Pick the chord count from the chord-deviation target.
    const MAX_SAG: f32 = 0.02;
    let max_step = if radius > MAX_SAG {
        2.0 * (1.0 - MAX_SAG / radius).clamp(-1.0, 1.0).acos()
    } else {
        sweep.abs()
    };
    let n = if max_step > 1e-4 {
        (sweep.abs() / max_step).ceil() as usize
    } else {
        1
    };
    let n = n.clamp(1, 512);

    let mut out = Vec::with_capacity(n + 1);
    for k in 0..=n {
        let a = a0 + sweep * (k as f32 / n as f32);
        out.push((cx + radius * a.cos(), cy + radius * a.sin()));
    }
    // Snap the final point to the exact commanded end.
    if let Some(last) = out.last_mut() {
        *last = (ex, ey);
    }
    out
}

/// Compute an arc centre from the signed-radius (`R`) form.  A positive `R`
/// selects the minor arc (≤ 180°); a negative `R` selects the major arc.
fn arc_center_from_radius(
    sx: f32, sy: f32, ex: f32, ey: f32, r: f32, cw: bool,
) -> Option<(f32, f32)> {
    let mx = (sx + ex) * 0.5;
    let my = (sy + ey) * 0.5;
    let dx = ex - sx;
    let dy = ey - sy;
    let half_chord = (dx * dx + dy * dy).sqrt() * 0.5;
    if half_chord < 1e-6 || r.abs() < half_chord - 1e-4 {
        return None;
    }
    let h = (r * r - half_chord * half_chord).max(0.0).sqrt();
    // Unit normal to the chord.
    let len = (dx * dx + dy * dy).sqrt();
    let (nx, ny) = (-dy / len, dx / len);
    // Sign selection: combine travel direction and major/minor (sign of R).
    let s = if (r >= 0.0) == cw { 1.0 } else { -1.0 };
    Some((mx + s * h * nx, my + s * h * ny))
}

/// Parse the complete G-code string and return all move segments + metadata.
pub fn parse(gcode: &str) -> ParseResult {
    let mut segments: Vec<Segment> = Vec::with_capacity(gcode.len() / 30);

    let mut x = 0_f32;
    let mut y = 0_f32;
    let mut z = 0_f32;
    let mut e = 0_f32;
    let mut abs_e   = true;
    let mut layer   = 0_u32;
    let mut prev_z  = f32::NEG_INFINITY;
    let mut section = SectionType::Unknown;
    // Suppress pre-print travel segments (homing moves before the first real
    // extrusion).  After G28 the parser doesn't know the actual machine
    // position, so any travel before the first E move would draw spurious
    // lines from the assumed (0,0,0) origin through the model.
    let mut first_extrusion_seen = false;

    let mut bmin = [f32::MAX;    3];
    let mut bmax = [f32::MIN;    3];

    for raw in gcode.lines() {
        let line = raw.trim();
        if line.is_empty() { continue; }

        // --- Comment / slicer tag ---
        if line.starts_with(';') {
            let tag = line[1..].trim();
            // ";TYPE:WALL-OUTER" (PrusaSlicer/OrcaSlicer)
            let content = tag.strip_prefix("TYPE:").unwrap_or(tag);
            if let Some(s) = SectionType::from_comment(content) {
                section = s;
            }
            continue;
        }

        // Strip inline comment, then work on the command part
        let cmd = match line.find(';') {
            Some(i) => line[..i].trim(),
            None    => line,
        };
        if cmd.is_empty() { continue; }

        // Mode switches
        if cmd.eq_ignore_ascii_case("M82") { abs_e = true;  continue; }
        if cmd.eq_ignore_ascii_case("M83") { abs_e = false; continue; }

        // Reset extruder reference (G92 E0 is very common)
        if cmd.len() >= 3
            && cmd[..3].eq_ignore_ascii_case("G92")
            && axis_value(cmd, b'E').is_some()
        {
            e = axis_value(cmd, b'E').unwrap_or(0.0);
            continue;
        }

        // Process motion commands: G0/G1 (linear), G2/G3 (arc, CW/CCW).
        let upper_start = cmd.as_bytes().get(..2).unwrap_or(&[]);
        let is_g = upper_start[0].to_ascii_uppercase() == b'G';
        let g_digit = upper_start.get(1).copied().unwrap_or(0);
        let is_linear = is_g && (g_digit == b'0' || g_digit == b'1');
        // Guard against G10/G11/G17… matching on the first digit alone: an arc
        // command is exactly "G2"/"G3" followed by a space or end-of-token.
        let is_arc = is_g
            && (g_digit == b'2' || g_digit == b'3')
            && cmd.as_bytes().get(2).map_or(true, |c| !c.is_ascii_digit());
        if !is_linear && !is_arc { continue; }

        let nx = axis_value(cmd, b'X').unwrap_or(x);
        let ny = axis_value(cmd, b'Y').unwrap_or(y);
        let nz = axis_value(cmd, b'Z').unwrap_or(z);

        let ne_raw = axis_value(cmd, b'E');
        let ne = match ne_raw {
            Some(v) if abs_e  => v,
            Some(v)           => e + v,
            None              => e,
        };

        let is_extrusion = ne > e + 1e-6;
        if is_extrusion { first_extrusion_seen = true; }

        // Detect layer change on Z-hop
        if nz > prev_z + 0.001 {
            if prev_z > f32::NEG_INFINITY { layer += 1; }
            prev_z = nz;
        }

        let seg_section = if is_extrusion { section } else { SectionType::Travel };

        // Arc moves (G2 CW / G3 CCW) are tessellated into chord segments so the
        // downstream sweep / mesh sees the same point list as for G1 polylines.
        // I/J give the centre relative to the start; R gives the radius.
        if is_arc && (is_extrusion || first_extrusion_seen) {
            let cw = g_digit == b'2';
            let pts = arc_points(x, y, nx, ny, cmd, cw);
            // Distribute the extrusion amount evenly across the chords.
            let n = pts.len().saturating_sub(1).max(1);
            let mut px = x;
            let mut py = y;
            let mut pz = z;
            for (k, &(ax, ay)) in pts.iter().enumerate().skip(1) {
                // Linear Z interpolation along the arc (arcs are usually planar).
                let t = k as f32 / n as f32;
                let az = z + (nz - z) * t;
                let dx = ax - px;
                let dy = ay - py;
                let dz = az - pz;
                if dx * dx + dy * dy + dz * dz > 1e-8 {
                    if is_extrusion {
                        for (i, &v) in [ax, ay, az].iter().enumerate() {
                            bmin[i] = bmin[i].min(v);
                            bmax[i] = bmax[i].max(v);
                        }
                    }
                    segments.push(Segment {
                        start:        [px, py, pz],
                        end:          [ax, ay, az],
                        section:      seg_section,
                        layer,
                        is_extrusion,
                    });
                }
                px = ax; py = ay; pz = az;
            }
            x = nx; y = ny; z = nz; e = ne;
            continue;
        }

        // Skip zero-length moves.
        // Also skip pre-print travel segments (before the very first extrusion)
        // — the parser doesn't know the real machine position after G28, so
        // travels from the assumed (0,0,0) origin would draw spurious lines.
        let dx = nx - x;
        let dy = ny - y;
        let dz = nz - z;
        if dx * dx + dy * dy + dz * dz > 1e-8 && (is_extrusion || first_extrusion_seen) {
            // Update bounds for extrusion moves only
            if is_extrusion {
                for (i, &v) in [nx, ny, nz].iter().enumerate() {
                    bmin[i] = bmin[i].min(v);
                    bmax[i] = bmax[i].max(v);
                }
            }
            segments.push(Segment {
                start:        [x,  y,  z ],
                end:          [nx, ny, nz],
                section:      seg_section,
                layer,
                is_extrusion,
            });
        }

        x = nx; y = ny; z = nz; e = ne;
    }

    // Fallback if no extrusion found
    if bmin[0] == f32::MAX { bmin = [0.0; 3]; bmax = [0.0; 3]; }

    let center = [
        (bmin[0] + bmax[0]) * 0.5,
        (bmin[1] + bmax[1]) * 0.5,
        (bmin[2] + bmax[2]) * 0.5,
    ];

    ParseResult {
        layer_count: layer + 1,
        segments,
        bounds_min: bmin,
        bounds_max: bmax,
        center,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn g2_arc_is_tessellated_into_extrusion_chords() {
        // Quarter circle, radius 10, centre at (0,0): (10,0) → (0,10), CCW (G3).
        let gc = "\
G1 X10 Y0 E0.1\n\
G3 X0 Y10 I-10 J0 E2.0\n";
        let r = parse(gc);
        let arc_segs: Vec<&Segment> = r
            .segments
            .iter()
            .filter(|s| s.is_extrusion && s.section != SectionType::Travel)
            .collect();
        // Many chords, not a single straight segment.
        assert!(
            arc_segs.len() > 5,
            "arc should tessellate into many chords, got {}",
            arc_segs.len()
        );
        // Every chord endpoint must sit on the radius-10 circle.
        for s in &arc_segs {
            let [x, y, _] = s.end;
            let rr = (x * x + y * y).sqrt();
            assert!((rr - 10.0).abs() < 0.05, "point off arc: r={rr}");
        }
        // The path actually ends at the commanded endpoint.
        let last = arc_segs.last().unwrap().end;
        assert!((last[0]).abs() < 1e-3 && (last[1] - 10.0).abs() < 1e-3);
    }

    #[test]
    fn g2_clockwise_curves_the_other_way() {
        // (10,0) → (0,10) CW (G2) bulges through +x/+y far side; midpoint x>10·cos45.
        let cc = parse("G1 X10 Y0 E0.1\nG3 X0 Y10 I-10 J0 E2\n");
        let cw = parse("G1 X10 Y0 E0.1\nG2 X0 Y10 I-10 J0 E2\n");
        let mid_cc = cc.segments[cc.segments.len() / 2].end;
        let mid_cw = cw.segments[cw.segments.len() / 2].end;
        // CW major-arc midpoint lies farther from the origin than the CCW minor arc.
        let d_cc = (mid_cc[0] * mid_cc[0] + mid_cc[1] * mid_cc[1]).sqrt();
        let d_cw = (mid_cw[0] * mid_cw[0] + mid_cw[1] * mid_cw[1]).sqrt();
        assert!((d_cc - 10.0).abs() < 0.1 && (d_cw - 10.0).abs() < 0.1);
        // They must differ in shape (different midpoints).
        assert!((mid_cc[0] - mid_cw[0]).abs() + (mid_cc[1] - mid_cw[1]).abs() > 1.0);
    }
}
