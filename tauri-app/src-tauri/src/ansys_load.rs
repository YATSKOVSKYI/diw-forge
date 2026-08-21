//! Streaming loader: AEDT grid export file -> `GridField`.
//!
//! One pass, line by line, never materialising the file as a `String` (a
//! 0.025 mm export runs to several GB and would blow both the Tauri IPC buffer
//! and V8's ~512 MB string cap -- see the crash history in `ansys.rs`).
//!
//! Unlike the scattered importer this one **does not decimate**. The full
//! lattice is kept in the process registry at native resolution; only the small
//! render payloads (glyphs, streamlines, slices) ever cross to the frontend, so
//! statistics, percentiles and integrals are computed over every node the
//! solver produced rather than over a subsample of it.

use std::fs::File;
use std::io::{BufReader, Read};

use crate::ansys_grid::{
    parse_grid_spec, GridField, GridParts, GridSpec, FIELD_CURRENT_DENSITY, FIELD_CURRENT_MAGNITUDE,
    FIELD_ELECTRIC, FIELD_VOLTAGE,
};

const MAXCOL: usize = 12;

/// Split a data line on commas OR ASCII whitespace, parsing up to `MAXCOL`
/// floats without allocating per line. Returns how many were filled.
/// A `Nan` token (any case) and any malformed cell both yield NaN, which the
/// caller reads as "no solution here" -- i.e. outside the conductor.
fn parse_floats(line: &[u8], out: &mut [f64; MAXCOL]) -> usize {
    let mut n = 0;
    let mut i = 0;
    while i < line.len() && n < MAXCOL {
        while i < line.len() && (line[i] == b',' || line[i].is_ascii_whitespace()) {
            i += 1;
        }
        if i >= line.len() {
            break;
        }
        let start = i;
        while i < line.len() && line[i] != b',' && !line[i].is_ascii_whitespace() {
            i += 1;
        }
        let tok = &line[start..i];
        out[n] = std::str::from_utf8(tok)
            .ok()
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(f64::NAN);
        n += 1;
    }
    n
}

fn has_word(hay: &str, tok: &str) -> bool {
    let hb = hay.as_bytes();
    let tb = tok.as_bytes();
    let mut i = 0;
    while let Some(p) = hay[i..].find(tok) {
        let s = i + p;
        let e = s + tb.len();
        let before_ok = s == 0 || !hb[s - 1].is_ascii_alphanumeric();
        let after_ok = e >= hb.len() || !hb[e].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
        i = s + 1;
        if i >= hay.len() {
            break;
        }
    }
    false
}

/// What the column header says the payload is.
struct ColumnSpec {
    has_vectors: bool,
    field_type: u32,
}

fn parse_columns(line: &str) -> ColumnSpec {
    let low = line.to_ascii_lowercase();
    let has_vectors = (has_word(&low, "jx") && has_word(&low, "jy") && has_word(&low, "jz"))
        || (has_word(&low, "ex") && has_word(&low, "ey") && has_word(&low, "ez"))
        || low.contains("vector data");

    let field_type = if low.contains("voltage") || low.contains("potential") {
        FIELD_VOLTAGE
    } else if low.contains("current_magnitude")
        || low.contains("j_mag")
        || low.contains("j_total")
        || low.contains("|j|")
    {
        FIELD_CURRENT_MAGNITUDE
    } else if has_word(&low, "ex") || low.contains("e_field") || low.contains("electric") {
        FIELD_ELECTRIC
    } else if has_vectors {
        FIELD_CURRENT_DENSITY
    } else {
        FIELD_VOLTAGE
    };

    ColumnSpec {
        has_vectors,
        field_type,
    }
}

/// Outcome of loading a grid export.
pub struct LoadedGrid {
    pub field: GridField,
    /// Rows read from the file (excluding the two header lines).
    pub rows: usize,
    /// Rows whose coordinates did not land on a lattice node. A nonzero count
    /// means the header preamble disagrees with the data; the loader reports it
    /// instead of silently scrambling the field.
    pub off_lattice: usize,
    /// Rows that fell outside the declared box.
    pub out_of_box: usize,
}

/// Read the first two lines of a file without consuming it.
pub fn peek_header(path: &str) -> Result<(String, String), String> {
    let f = File::open(path).map_err(|e| format!("cannot open {path}: {e}"))?;
    let mut r = BufReader::new(f);
    let mut buf = vec![0u8; 8192];
    let n = r.read(&mut buf).map_err(|e| e.to_string())?;
    buf.truncate(n);
    let text = String::from_utf8_lossy(&buf);
    let mut lines = text.split('\n');
    let l1 = lines.next().unwrap_or("").trim_end_matches('\r').to_string();
    let l2 = lines.next().unwrap_or("").trim_end_matches('\r').to_string();
    Ok((l1, l2))
}

/// Does this file look like an AEDT *grid* export we can load as a lattice?
pub fn grid_spec_of(path: &str) -> Option<GridSpec> {
    let (l1, _) = peek_header(path).ok()?;
    parse_grid_spec(&l1)
}

/// Decide the coordinate scale by testing it against the declared lattice
/// rather than guessing from the header text.
///
/// AEDT annotates the preamble in mm but writes the data rows in metres, and
/// nothing in the file says so. Instead of hard-coding that, try both scales on
/// the first real data rows and keep whichever puts the coordinates on lattice
/// nodes inside the declared box. A file that matches neither is rejected
/// loudly rather than imported wrong.
fn detect_scale(samples: &[[f64; 3]], g: &GridSpec) -> Option<f64> {
    let score = |scale: f64| -> usize {
        let mut hits = 0;
        for s in samples {
            let mut ok = true;
            for a in 0..3 {
                let v = s[a] * scale;
                let f = (v - g.min[a]) / g.step[a];
                // Within 1 % of a step of a node, and inside the box.
                if f < -0.01 || f > (g.dims[a] - 1) as f64 + 0.01 || (f - f.round()).abs() > 0.01 {
                    ok = false;
                    break;
                }
            }
            if ok {
                hits += 1;
            }
        }
        hits
    };
    let need = (samples.len() * 9) / 10;
    // Metres first: that is what AEDT actually writes.
    for scale in [1000.0, 1.0, 10.0, 0.001] {
        if score(scale) >= need.max(1) {
            return Some(scale);
        }
    }
    None
}

/// Load a grid export into a `GridField`. `report(fraction)` is called
/// periodically so the caller can drive a progress bar.
#[allow(unused_assignments)] // the final header-line counter bump is a dead store by construction
pub fn load_grid<F: Fn(f32)>(path: &str, report: F) -> Result<LoadedGrid, String> {
    let meta = std::fs::metadata(path).map_err(|e| format!("cannot stat {path}: {e}"))?;
    let file_len = meta.len();
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);

    let (l1, l2) = peek_header(path)?;
    let spec = parse_grid_spec(&l1)
        .ok_or_else(|| "not an AEDT grid export (no `Grid Output Min/Max/Size` preamble)".to_string())?;
    let cols = parse_columns(&l2);

    let cells = spec.dims[0] * spec.dims[1] * spec.dims[2];
    if cells == 0 {
        return Err("grid preamble declares an empty lattice".into());
    }

    let f = File::open(path).map_err(|e| format!("cannot open {path}: {e}"))?;
    let mut reader = BufReader::with_capacity(1 << 20, f);

    // Streaming state.
    let mut chunk = vec![0u8; 1 << 20];
    let mut pending: Vec<u8> = Vec::with_capacity(256);
    let mut header_lines_seen = 0usize;
    let mut scale: Option<f64> = None;
    let mut samples: Vec<[f64; 3]> = Vec::with_capacity(64);

    let mut li_list: Vec<u32> = Vec::new();
    let mut vals: Vec<f32> = Vec::new(); // 3 per row when vectors, else 1
    let mut rows = 0usize;
    let mut off_lattice = 0usize;
    let mut out_of_box = 0usize;
    let mut read_total: u64 = 0;
    let mut last_report = 0u64;

    let ncomp = if cols.has_vectors { 3 } else { 1 };
    li_list.reserve(1 << 16);
    vals.reserve(1 << 16);

    let mut buf = [0f64; MAXCOL];
    // Rows seen before the scale was settled, replayed once it is. Declared
    // ahead of the macro: `macro_rules!` resolves free identifiers in its
    // definition scope, so anything the body touches must already be bound.
    let mut early: Vec<([f64; 3], [f32; 3])> = Vec::with_capacity(64);

    // Body of the per-line work, shared by the chunk loop and the tail.
    macro_rules! handle_line {
        ($line:expr) => {{
            let line: &[u8] = $line;
            if header_lines_seen < 2 {
                if !line.iter().all(|c| c.is_ascii_whitespace()) {
                    header_lines_seen += 1;
                }
            } else {
                let n = parse_floats(line, &mut buf);
                if n >= 3 + ncomp {
                    rows += 1;
                    let raw = [buf[0], buf[1], buf[2]];
                    if scale.is_none() {
                        samples.push(raw);
                        if samples.len() >= 32 {
                            scale = Some(detect_scale(&samples, &spec).ok_or_else(|| {
                                "grid coordinates do not line up with the declared lattice \
                                 (mixed units or a non-uniform export)"
                                    .to_string()
                            })?);
                        }
                    }
                    // Field components: NaN anywhere means "no solution" -> air.
                    let mut valid = true;
                    for c in 0..ncomp {
                        if !buf[3 + c].is_finite() {
                            valid = false;
                            break;
                        }
                    }
                    if valid {
                        // Cannot place the node until the scale is known; the
                        // first 32 rows are replayed below once it is.
                        if let Some(sc) = scale {
                            match place(&raw, sc, &spec) {
                                Ok(li) => {
                                    li_list.push(li);
                                    for c in 0..ncomp {
                                        vals.push(buf[3 + c] as f32);
                                    }
                                }
                                Err(true) => out_of_box += 1,
                                Err(false) => off_lattice += 1,
                            }
                        } else {
                            // Stash: re-parsed on the replay pass below.
                            early.push((raw, {
                                let mut v = [0f32; 3];
                                for c in 0..ncomp {
                                    v[c] = buf[3 + c] as f32;
                                }
                                v
                            }));
                        }
                    }
                }
            }
        }};
    }

    loop {
        let n = reader
            .read(&mut chunk)
            .map_err(|e| format!("read error on {path}: {e}"))?;
        if n == 0 {
            break;
        }
        read_total += n as u64;
        let mut start = 0usize;
        for i in 0..n {
            if chunk[i] == b'\n' {
                if pending.is_empty() {
                    handle_line!(&chunk[start..i]);
                } else {
                    pending.extend_from_slice(&chunk[start..i]);
                    let owned = std::mem::take(&mut pending);
                    handle_line!(&owned);
                    pending = owned;
                    pending.clear();
                }
                start = i + 1;
            }
        }
        pending.extend_from_slice(&chunk[start..n]);

        if file_len > 0 && read_total - last_report > (file_len / 100).max(1 << 22) {
            last_report = read_total;
            report(read_total as f32 / file_len as f32);
        }
    }
    if !pending.is_empty() {
        let owned = std::mem::take(&mut pending);
        handle_line!(&owned);
    }

    // Settle the scale from however many samples we got (short files).
    let sc = match scale {
        Some(s) => s,
        None => detect_scale(&samples, &spec).ok_or_else(|| {
            "grid coordinates do not line up with the declared lattice \
             (mixed units or a non-uniform export)"
                .to_string()
        })?,
    };
    // Replay the rows buffered before the scale was known, in front of the rest
    // so the packed order still matches file order.
    if !early.is_empty() {
        let mut li_early: Vec<u32> = Vec::with_capacity(early.len());
        let mut v_early: Vec<f32> = Vec::with_capacity(early.len() * ncomp);
        for (raw, v) in &early {
            match place(raw, sc, &spec) {
                Ok(li) => {
                    li_early.push(li);
                    for c in 0..ncomp {
                        v_early.push(v[c]);
                    }
                }
                Err(true) => out_of_box += 1,
                Err(false) => off_lattice += 1,
            }
        }
        li_early.extend_from_slice(&li_list);
        v_early.extend_from_slice(&vals);
        li_list = li_early;
        vals = v_early;
    }

    if li_list.is_empty() {
        return Err(format!(
            "no solved nodes in {path}: all {rows} rows were Nan (the field was \
             exported over a region that misses the body, or the solution was empty)"
        ));
    }

    report(1.0);
    Ok(build_field(
        li_list, vals, ncomp, spec, cols, path, file_len, mtime, rows, off_lattice, out_of_box,
    ))
}

/// Map a raw coordinate triple onto a lattice index.
/// `Err(true)` = outside the declared box, `Err(false)` = off-node.
#[inline]
fn place(raw: &[f64; 3], scale: f64, g: &GridSpec) -> Result<u32, bool> {
    let mut idx = [0usize; 3];
    for a in 0..3 {
        let v = raw[a] * scale;
        let f = (v - g.min[a]) / g.step[a];
        let r = f.round();
        if r < -0.5 || r > (g.dims[a] - 1) as f64 + 0.5 {
            return Err(true);
        }
        if (f - r).abs() > 0.05 {
            return Err(false);
        }
        idx[a] = r.clamp(0.0, (g.dims[a] - 1) as f64) as usize;
    }
    Ok(((idx[0] * g.dims[1] + idx[1]) * g.dims[2] + idx[2]) as u32)
}

#[allow(clippy::too_many_arguments)]
fn build_field(
    li_list: Vec<u32>,
    vals: Vec<f32>,
    ncomp: usize,
    spec: GridSpec,
    cols: ColumnSpec,
    path: &str,
    file_len: u64,
    mtime: u64,
    rows: usize,
    off_lattice: usize,
    out_of_box: usize,
) -> LoadedGrid {
    let cells = spec.dims[0] * spec.dims[1] * spec.dims[2];
    let words = cells.div_ceil(64);

    // AEDT writes the grid in axis-nested loops with Z innermost, which is the
    // same order as our linear index, so `li_list` arrives already sorted and
    // the permutation below is the identity. Sorting anyway keeps the loader
    // correct for exports written in any other order.
    let mut order: Vec<u32> = (0..li_list.len() as u32).collect();
    let sorted = li_list.windows(2).all(|w| w[0] < w[1]);
    if !sorted {
        order.sort_unstable_by_key(|&i| li_list[i as usize]);
    }

    let n = li_list.len();
    let mut mask = vec![0u64; words];
    let mut scalars = Vec::with_capacity(n);
    let mut vectors = if cols.has_vectors {
        Vec::with_capacity(n * 3)
    } else {
        Vec::new()
    };
    let mut last_li: i64 = -1;

    for &oi in &order {
        let li = li_list[oi as usize] as usize;
        // A duplicate node (same cell written twice) keeps the first value.
        if li as i64 == last_li {
            continue;
        }
        last_li = li as i64;
        mask[li >> 6] |= 1u64 << (li & 63);

        let base = oi as usize * ncomp;
        let s = if cols.has_vectors {
            let jx = vals[base];
            let jy = vals[base + 1];
            let jz = vals[base + 2];
            vectors.push(jx);
            vectors.push(jy);
            vectors.push(jz);
            (jx * jx + jy * jy + jz * jz).sqrt()
        } else {
            vals[base]
        };
        scalars.push(s);
    }

    let field = GridField::from_parts(GridParts {
        origin: [spec.min[0] as f32, spec.min[1] as f32, spec.min[2] as f32],
        step: [spec.step[0] as f32, spec.step[1] as f32, spec.step[2] as f32],
        dims: spec.dims,
        field_type: cols.field_type,
        has_vectors: cols.has_vectors,
        path: path.to_string(),
        file_len,
        mtime,
        mask,
        vectors,
        scalars,
    });

    LoadedGrid {
        field,
        rows,
        off_lattice,
        out_of_box,
    }
}
