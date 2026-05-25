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

        // Only process G0 / G1
        let upper_start = cmd.as_bytes().get(..2).unwrap_or(&[]);
        let is_g0 = upper_start[0].to_ascii_uppercase() == b'G'
            && (upper_start.get(1).copied().unwrap_or(0) == b'0'
                || upper_start.get(1).copied().unwrap_or(0) == b'1');
        if !is_g0 { continue; }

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
                section:      if is_extrusion { section } else { SectionType::Travel },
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
