//! ANSYS field-export import — streaming parser for large AEDT Grid CSVs.
//!
//! Why this exists in Rust instead of the frontend:
//! ANSYS Electronics Desktop's "Field Calculator → Export → Grid" can emit
//! multi-gigabyte files (a 0.025 mm grid over a scaffold is ~65M rows, ~6 GB).
//! The old path read the whole file into a single JS string via
//! `readTextFile`, which is impossible: it overflows the Rust IPC buffer
//! (STATUS_STACK_BUFFER_OVERRUN), exceeds V8's ~512 MB max string length, and
//! would then `.split()` into a 65M-element array. None of that scales.
//!
//! Here we stream the file line-by-line (constant memory beyond the kept
//! nodes), drop the `Nan` rows AEDT writes for every grid point outside the
//! solved body, spatially decimate to a render budget, and hand the frontend a
//! compact little-endian binary blob (positions/scalars/vectors as f32) via a
//! raw IPC response — no JSON, no giant string.

use std::collections::HashSet;
use std::fs::File;
use std::io::{BufReader, Read};

/// Field kind inferred from the header, mirrored on the TS side.
const FIELD_VOLTAGE: u32 = 0;
const FIELD_CURRENT_DENSITY: u32 = 1;
const FIELD_CURRENT_MAGNITUDE: u32 = 2;
const FIELD_ELECTRIC: u32 = 3;

struct Header {
    unit_scale: f32,
    has_vectors: bool,
    field_type: u32,
    explicit_scalar_idx: Option<usize>,
}

/// Lower-case a byte slice cheaply for token checks.
fn lower(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).to_ascii_lowercase()
}

/// Does the (lower-cased) header line contain `tok` as a standalone token,
/// i.e. bounded by non-alphanumeric characters? Mirrors the `\btok\b` checks
/// in the TS parser so `x` doesn't match inside `max`.
fn has_word(hay: &str, tok: &str) -> bool {
    let bytes = hay.as_bytes();
    let tb = tok.as_bytes();
    let mut i = 0usize;
    while let Some(pos) = hay[i..].find(tok) {
        let start = i + pos;
        let end = start + tb.len();
        let before_ok = start == 0 || !bytes[start - 1].is_ascii_alphanumeric();
        let after_ok = end >= bytes.len() || !bytes[end].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
        i = start + 1;
        if i >= hay.len() {
            break;
        }
    }
    false
}

fn parse_header(line: &[u8]) -> Header {
    let low = lower(line);

    let has_unit = low.contains("[mm]")
        || low.contains("[cm]")
        || low.contains("[ m ]")
        || low.contains("[m]")
        || low.contains("[ mm ]");
    // AEDT Grid export has no unit suffix and writes coordinates in meters →
    // scale to mm. An annotated `[m]` header is also meters; anything else
    // (`[mm]`, `[cm]` treated as mm-ish) stays as-is.
    let unit_scale = if has_unit {
        if low.contains("[m]") || low.contains("[ m ]") {
            1000.0
        } else {
            1.0
        }
    } else {
        1000.0
    };

    let has_vectors = (has_word(&low, "jx") && has_word(&low, "jy") && has_word(&low, "jz"))
        || low.contains("vector data");

    let field_type = if low.contains("voltage") || low.contains("potential") {
        FIELD_VOLTAGE
    } else if low.contains("current_magnitude")
        || low.contains("j_mag")
        || low.contains("j_total")
        || low.contains("|j|")
    {
        FIELD_CURRENT_MAGNITUDE
    } else if has_vectors {
        FIELD_CURRENT_DENSITY
    } else if low.contains("electric_field") || has_word(&low, "ex") {
        FIELD_ELECTRIC
    } else {
        FIELD_VOLTAGE
    };

    // Explicit scalar column (clean comma-separated export variant only).
    let mut explicit_scalar_idx = None;
    for (i, tok) in low.split(',').enumerate() {
        let t = tok.trim();
        if t.contains("voltage")
            || t.contains("potential")
            || t == "v"
            || t == "v [v]"
            || t.contains("current_magnitude")
            || t.contains("j_mag")
            || t.contains("j_total")
            || t == "|j|"
        {
            explicit_scalar_idx = Some(i);
            break;
        }
    }

    Header {
        unit_scale,
        has_vectors,
        field_type,
        explicit_scalar_idx,
    }
}

/// Split a data line on commas OR ASCII whitespace, parsing up to `MAXCOL`
/// floats without allocating a Vec per line. Returns how many were filled.
const MAXCOL: usize = 12;
fn parse_floats(line: &[u8], out: &mut [f32; MAXCOL]) -> usize {
    let mut n = 0usize;
    let mut i = 0usize;
    let len = line.len();
    while i < len && n < MAXCOL {
        // Skip delimiters (comma / whitespace / CR).
        while i < len {
            let c = line[i];
            if c == b',' || c == b'"' || c.is_ascii_whitespace() {
                i += 1;
            } else {
                break;
            }
        }
        if i >= len {
            break;
        }
        let start = i;
        while i < len {
            let c = line[i];
            if c == b',' || c == b'"' || c.is_ascii_whitespace() {
                break;
            }
            i += 1;
        }
        let tok = &line[start..i];
        // Rust's f32::from_str accepts "NaN"/"nan"/"Nan"; a parse error also
        // maps to NaN so malformed cells are treated as missing.
        let v = std::str::from_utf8(tok)
            .ok()
            .and_then(|s| s.parse::<f32>().ok())
            .unwrap_or(f32::NAN);
        out[n] = v;
        n += 1;
    }
    n
}

struct Parsed {
    node_count: u32,
    has_vectors: bool,
    field_type: u32,
    bounds_min: [f32; 3],
    bounds_max: [f32; 3],
    scalar_min: f32,
    scalar_max: f32,
    positions: Vec<f32>, // node_count*3
    scalars: Vec<f32>,   // node_count
    vectors: Vec<f32>,   // node_count*3 (empty if !has_vectors)
}

/// Streaming accumulator — owns the growing arrays and running bounds so the
/// per-line hot loop is a plain method, not a many-argument closure.
struct Accum {
    header: Option<Header>,
    positions: Vec<f32>,
    scalars: Vec<f32>,
    vectors: Vec<f32>,
    bmin: [f32; 3],
    bmax: [f32; 3],
    smin: f32,
    smax: f32,
    cols: [f32; MAXCOL],
}

impl Accum {
    fn new() -> Self {
        Accum {
            header: None,
            positions: Vec::new(),
            scalars: Vec::new(),
            vectors: Vec::new(),
            bmin: [f32::INFINITY; 3],
            bmax: [f32::NEG_INFINITY; 3],
            smin: f32::INFINITY,
            smax: f32::NEG_INFINITY,
            cols: [0.0; MAXCOL],
        }
    }

    fn process_line(&mut self, line: &[u8]) {
        if line.is_empty() {
            return;
        }
        // Locate the header: first line mentioning x, y and z as tokens.
        if self.header.is_none() {
            let low = lower(line);
            if has_word(&low, "x") && has_word(&low, "y") && has_word(&low, "z") {
                self.header = Some(parse_header(line));
            }
            return;
        }
        let h = self.header.as_ref().unwrap();

        let n = parse_floats(line, &mut self.cols);
        if n < 3 {
            return;
        }
        let x = self.cols[0] * h.unit_scale;
        let y = self.cols[1] * h.unit_scale;
        let z = self.cols[2] * h.unit_scale;
        if x.is_nan() || y.is_nan() || z.is_nan() {
            return;
        }

        let (mut jx, mut jy, mut jz) = (0f32, 0f32, 0f32);
        if h.has_vectors {
            if n < 6 {
                return;
            }
            jx = self.cols[3];
            jy = self.cols[4];
            jz = self.cols[5];
            // Outside-the-body grid point → no field solution; drop node.
            if jx.is_nan() || jy.is_nan() || jz.is_nan() {
                return;
            }
        }

        let s = if let Some(idx) = h.explicit_scalar_idx {
            if idx >= n {
                return;
            }
            let v = self.cols[idx];
            if v.is_nan() {
                return;
            }
            v
        } else if h.has_vectors {
            (jx * jx + jy * jy + jz * jz).sqrt()
        } else {
            if n < 4 || self.cols[3].is_nan() {
                return;
            }
            self.cols[3]
        };

        self.positions.push(x);
        self.positions.push(y);
        self.positions.push(z);
        self.scalars.push(s);
        if h.has_vectors {
            self.vectors.push(jx);
            self.vectors.push(jy);
            self.vectors.push(jz);
        }

        if x < self.bmin[0] {
            self.bmin[0] = x;
        }
        if y < self.bmin[1] {
            self.bmin[1] = y;
        }
        if z < self.bmin[2] {
            self.bmin[2] = z;
        }
        if x > self.bmax[0] {
            self.bmax[0] = x;
        }
        if y > self.bmax[1] {
            self.bmax[1] = y;
        }
        if z > self.bmax[2] {
            self.bmax[2] = z;
        }
        if s < self.smin {
            self.smin = s;
        }
        if s > self.smax {
            self.smax = s;
        }
    }
}

fn parse_stream(path: &str) -> Result<Parsed, String> {
    let file = File::open(path).map_err(|e| format!("open failed: {e}"))?;
    let mut reader = BufReader::with_capacity(16 * 1024 * 1024, file);

    let mut acc = Accum::new();
    let mut line: Vec<u8> = Vec::with_capacity(256);
    let mut chunk = vec![0u8; 1 << 20];

    // Split on '\n' ourselves so we never materialise a String per line.
    loop {
        let read = reader
            .read(&mut chunk)
            .map_err(|e| format!("read failed: {e}"))?;
        if read == 0 {
            break;
        }
        let mut start = 0usize;
        for i in 0..read {
            if chunk[i] == b'\n' {
                line.extend_from_slice(&chunk[start..i]);
                acc.process_line(&line);
                line.clear();
                start = i + 1;
            }
        }
        line.extend_from_slice(&chunk[start..read]);
    }
    if !line.is_empty() {
        acc.process_line(&line);
    }

    let h = acc
        .header
        .ok_or_else(|| "no header with X, Y, Z columns found".to_string())?;
    let node_count = acc.scalars.len();
    if node_count == 0 {
        return Err("no valid data rows (all outside the body / NaN?)".to_string());
    }

    Ok(Parsed {
        node_count: node_count as u32,
        has_vectors: h.has_vectors,
        field_type: h.field_type,
        bounds_min: acc.bmin,
        bounds_max: acc.bmax,
        scalar_min: acc.smin,
        scalar_max: acc.smax,
        positions: acc.positions,
        scalars: acc.scalars,
        vectors: acc.vectors,
    })
}

/// Median distance between consecutive nodes in file order — the export's grid
/// spacing. AEDT writes the grid in axis-nested loops so consecutive kept nodes
/// are overwhelmingly one grid step apart; the median is robust against the
/// jumps at filament boundaries. Used to size decimation cells from the actual
/// occupied volume rather than the (mostly-empty) bounding box.
fn estimate_spacing(p: &Parsed) -> f32 {
    let n = p.node_count as usize;
    if n < 2 {
        let dx = (p.bounds_max[0] - p.bounds_min[0]).max(1e-6);
        return dx / 50.0;
    }
    let stride = ((n - 1) / 4000).max(1);
    let mut samples: Vec<f32> = Vec::new();
    let mut i = 0usize;
    while i + 1 < n {
        let dx = p.positions[(i + 1) * 3] - p.positions[i * 3];
        let dy = p.positions[(i + 1) * 3 + 1] - p.positions[i * 3 + 1];
        let dz = p.positions[(i + 1) * 3 + 2] - p.positions[i * 3 + 2];
        let d = (dx * dx + dy * dy + dz * dz).sqrt();
        if d > 1e-9 {
            samples.push(d);
        }
        i += stride;
    }
    if samples.is_empty() {
        return 1.0;
    }
    samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
    samples[samples.len() / 2]
}

/// Spatially-uniform decimation to ≈`max_points`: bin nodes into a grid and
/// keep one node per cell. Even coverage, independent of file order. Bounds and
/// range are computed over ALL nodes (the extremes survive regardless of which
/// representatives are kept).
///
/// The cell size is derived from the ACTUAL occupied volume
/// (`node_count · spacing³`), not the bounding-box volume. A scaffold fills
/// only ~half its box; sizing from the box would leave the budget badly
/// under-filled (ask for 12M, get ~6M). `cell = spacing · ∛(n / target)`
/// lands the kept count on the budget regardless of how empty the box is.
fn decimate(p: &Parsed, max_points: usize) -> Parsed {
    let n = p.node_count as usize;
    if max_points == 0 || n <= max_points {
        return Parsed {
            node_count: p.node_count,
            has_vectors: p.has_vectors,
            field_type: p.field_type,
            bounds_min: p.bounds_min,
            bounds_max: p.bounds_max,
            scalar_min: p.scalar_min,
            scalar_max: p.scalar_max,
            positions: p.positions.clone(),
            scalars: p.scalars.clone(),
            vectors: p.vectors.clone(),
        };
    }

    let spacing = estimate_spacing(p);
    let ratio = (n as f32 / max_points as f32).cbrt();
    let cell = (spacing * ratio).max(1e-6);

    // Reserve for ≈the kept count (one insert per occupied cell), capped so a
    // huge budget doesn't pre-allocate gigabytes of empty buckets.
    let mut seen: HashSet<(i32, i32, i32)> =
        HashSet::with_capacity(max_points.min(16_000_000));
    let mut pos = Vec::with_capacity(max_points * 3);
    let mut scal = Vec::with_capacity(max_points);
    let mut vec = if p.has_vectors {
        Vec::with_capacity(max_points * 3)
    } else {
        Vec::new()
    };

    for i in 0..n {
        let x = p.positions[i * 3];
        let y = p.positions[i * 3 + 1];
        let z = p.positions[i * 3 + 2];
        let key = (
            ((x - p.bounds_min[0]) / cell) as i32,
            ((y - p.bounds_min[1]) / cell) as i32,
            ((z - p.bounds_min[2]) / cell) as i32,
        );
        if seen.insert(key) {
            pos.push(x);
            pos.push(y);
            pos.push(z);
            scal.push(p.scalars[i]);
            if p.has_vectors {
                vec.push(p.vectors[i * 3]);
                vec.push(p.vectors[i * 3 + 1]);
                vec.push(p.vectors[i * 3 + 2]);
            }
        }
    }

    Parsed {
        node_count: scal.len() as u32,
        has_vectors: p.has_vectors,
        field_type: p.field_type,
        bounds_min: p.bounds_min,
        bounds_max: p.bounds_max,
        scalar_min: p.scalar_min,
        scalar_max: p.scalar_max,
        positions: pos,
        scalars: scal,
        vectors: vec,
    }
}

/// Encode to the little-endian binary layout the frontend decodes:
///   u32 node_count | u32 has_vectors | u32 field_type
///   u32 total_before_decimation
///   f32[3] bounds_min | f32[3] bounds_max | f32 scalar_min | f32 scalar_max
///   f32[node_count*3] positions | f32[node_count] scalars
///   f32[node_count*3] vectors   (only if has_vectors)
fn encode(p: &Parsed, total_before: u32) -> Vec<u8> {
    let n = p.node_count as usize;
    let vec_len = if p.has_vectors { n * 3 } else { 0 };
    let mut out = Vec::with_capacity(4 * (4 + 8) + (n * 3 + n + vec_len) * 4);

    let push_u32 = |out: &mut Vec<u8>, v: u32| out.extend_from_slice(&v.to_le_bytes());
    let push_f32 = |out: &mut Vec<u8>, v: f32| out.extend_from_slice(&v.to_le_bytes());

    push_u32(&mut out, p.node_count);
    push_u32(&mut out, p.has_vectors as u32);
    push_u32(&mut out, p.field_type);
    push_u32(&mut out, total_before);
    for v in p.bounds_min {
        push_f32(&mut out, v);
    }
    for v in p.bounds_max {
        push_f32(&mut out, v);
    }
    push_f32(&mut out, p.scalar_min);
    push_f32(&mut out, p.scalar_max);

    for &v in &p.positions {
        push_f32(&mut out, v);
    }
    for &v in &p.scalars {
        push_f32(&mut out, v);
    }
    if p.has_vectors {
        for &v in &p.vectors {
            push_f32(&mut out, v);
        }
    }
    out
}

/// Import an ANSYS field CSV, streaming and decimating in Rust. Returns a raw
/// binary blob (see `encode`) as the IPC response — never a JSON/string.
///
/// `max_points`: render budget. 0 = keep all (only safe for small files).
#[tauri::command]
pub async fn import_ansys_field(
    path: String,
    max_points: u32,
) -> Result<tauri::ipc::Response, String> {
    // Parsing a multi-GB file blocks; run it off the async runtime thread.
    let blob = tauri::async_runtime::spawn_blocking(move || {
        let parsed = parse_stream(&path)?;
        let total_before = parsed.node_count;
        let final_parsed = decimate(&parsed, max_points as usize);
        Ok::<Vec<u8>, String>(encode(&final_parsed, total_before))
    })
    .await
    .map_err(|e| format!("import task failed: {e}"))??;

    Ok(tauri::ipc::Response::new(blob))
}


#[cfg(test)]
mod tests {
    use super::*;

    fn make_half_filled_grid(spacing: f32) -> Parsed {
        // Box 15 x 14.6 x 4.6 mm, but only fill x < 7.5 (half the box empty).
        let nx = (7.5 / spacing) as usize;
        let ny = (14.6 / spacing) as usize;
        let nz = (4.6 / spacing) as usize;
        let mut positions = Vec::new();
        let mut scalars = Vec::new();
        let mut vectors = Vec::new();
        for ix in 0..nx {
            for iy in 0..ny {
                for iz in 0..nz {
                    let x = ix as f32 * spacing;
                    let y = iy as f32 * spacing;
                    let z = iz as f32 * spacing;
                    positions.push(x);
                    positions.push(y);
                    positions.push(z);
                    scalars.push((x + y + z) as f32);
                    vectors.push(1.0);
                    vectors.push(0.0);
                    vectors.push(0.0);
                }
            }
        }
        let n = scalars.len() as u32;
        Parsed {
            node_count: n,
            has_vectors: true,
            field_type: FIELD_CURRENT_DENSITY,
            bounds_min: [0.0, 0.0, 0.0],
            bounds_max: [15.0, 14.6, 4.6], // full box — half empty on purpose
            scalar_min: 0.0,
            scalar_max: 34.2,
            positions,
            scalars,
            vectors,
        }
    }

    #[test]
    fn decimation_hits_budget_in_half_empty_box() {
        let p = make_half_filled_grid(0.1);
        eprintln!("real nodes = {}", p.node_count);
        assert!(p.node_count > 400_000, "grid too small: {}", p.node_count);

        for &target in &[100_000usize, 250_000] {
            let d = decimate(&p, target);
            let ratio = d.node_count as f32 / target as f32;
            eprintln!("target={target} kept={} ratio={:.2}", d.node_count, ratio);
            // Budget must be well-filled (old box-volume cell gave ~0.5×).
            assert!(
                ratio > 0.8 && ratio < 1.25,
                "target={target} kept={} ratio={:.2} — budget not hit",
                d.node_count,
                ratio
            );
            assert_eq!(d.scalar_min, p.scalar_min);
            assert_eq!(d.scalar_max, p.scalar_max);
        }
    }
}
