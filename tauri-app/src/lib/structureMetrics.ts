// Unified per-structure metrics for the Project comparison table.
//
// A structure is either *generated* (its numbers follow analytically from the
// scaffold parameter set) or *imported* (a G-code file was loaded, so the
// generator parameters describe nothing at all).  For imported structures the
// same quantities are **measured** from the parsed toolpath instead, so the
// table always describes the model that is actually on screen.

import { type ParseResult, type Structure } from "@/lib/types";
import { scaffoldMetrics, DEFAULT_DENSITY } from "@/lib/scaffoldMetrics";
import { modelParams } from "@/lib/generatedParams";

export type StructureSource = "generated" | "imported";

export interface StructureMetrics {
  source: StructureSource;
  /** true when the numbers were measured from the toolpath, not derived from
   *  the generator parameters. */
  measured: boolean;
  /** null = the quantity cannot be recovered for this structure. */
  pattern:   string | null;
  L:         number | null;   // mm — overall X extent of the solid
  W:         number | null;   // mm — overall Y extent
  H:         number | null;   // mm — overall Z extent
  d:         number | null;   // mm — filament diameter
  hp:        number | null;   // mm — in-plane line spacing
  hl:        number | null;   // mm — layer spacing
  N:         number | null;   // layers
  Rp:        number | null;   // mm — line path (corner) radius
  lengthMm:  number;
  volumeCm3: number;
  surfaceCm2: number;
  massG:     number;
}

/**
 * Where a structure's geometry came from.
 *
 * Projects saved before the explicit `source` tag existed are classified with
 * the same heuristic `setLoaded` uses for imported-part mode: generated
 * geometry is always tagged `Scaffold …`, an imported file keeps its own name.
 */
export function structureSource(s: Structure): StructureSource {
  if (s.source) return s.source;
  if (s.parsed && s.fileName && !s.fileName.startsWith("Scaffold")) return "imported";
  return "generated";
}

// ── Toolpath measurement ────────────────────────────────────────────────────

interface ToolpathMeasure {
  /** Extruded centre-line length (mm) — travel moves excluded. */
  lengthMm: number;
  /** Centre-line bounding box extents (mm). */
  ext: [number, number, number];
  /** Distinct printed layers. */
  N: number;
  /** Median gap between consecutive layer Z levels (null if a single layer). */
  hl: number | null;
  /** Median gap between neighbouring parallel lines in the busiest layer. */
  hp: number | null;
}

// Measuring walks every segment, so results are memoised per `ParseResult`
// object (the table re-renders far more often than geometry changes).  Nothing
// here depends on the filament diameter, so the cache needs no other key.
const MEASURE_CACHE = new WeakMap<ParseResult, ToolpathMeasure>();

/** Gaps below this (mm) are collinear/duplicate lines, not real spacing. */
const MIN_GAP_MM = 0.05;

function median(sorted: number[]): number | null {
  if (sorted.length === 0) return null;
  const mid = sorted.length >> 1;
  return sorted.length % 2
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Median gap between consecutive values, ignoring near-duplicates. */
function medianGap(values: number[]): number | null {
  const sorted = [...values].sort((a, b) => a - b);
  const gaps: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const g = sorted[i] - sorted[i - 1];
    if (g > MIN_GAP_MM) gaps.push(g);
  }
  gaps.sort((a, b) => a - b);
  return median(gaps);
}

/**
 * Median centre-to-centre distance between neighbouring parallel lines of one
 * layer.
 *
 * Extrusion directions are binned into 10° families (mod 180°); the family
 * carrying the most extruded length is the layer's raster direction.  Every
 * long segment of that family is projected onto the family normal, and the
 * median gap between the resulting offsets is the line spacing.  Short chords
 * (corner arcs, seam stitches) are dropped so u-turns don't pollute the set.
 */
function layerLineSpacing(segments: ParseResult["segments"], layer: number): number | null {
  const BINS = 18;                      // 10° per bin over 0..180°
  const binWidth = Math.PI / BINS;
  const binLength = new Float64Array(BINS);

  interface Line { bin: number; ang: number; len: number; mx: number; my: number }
  const lines: Line[] = [];
  let maxLen = 0;

  for (const seg of segments) {
    if (!seg.is_extrusion || seg.layer !== layer) continue;
    const dx = seg.end[0] - seg.start[0];
    const dy = seg.end[1] - seg.start[1];
    const len = Math.sqrt(dx * dx + dy * dy);
    if (len < 1e-6) continue;
    let ang = Math.atan2(dy, dx);
    if (ang < 0) ang += Math.PI;        // direction is unsigned (mod 180°)
    if (ang >= Math.PI) ang -= Math.PI;
    const bin = Math.min(BINS - 1, Math.floor(ang / binWidth));
    binLength[bin] += len;
    lines.push({
      bin, ang, len,
      mx: (seg.start[0] + seg.end[0]) / 2,
      my: (seg.start[1] + seg.end[1]) / 2,
    });
    if (len > maxLen) maxLen = len;
  }
  if (lines.length < 2) return null;

  let best = 0;
  for (let i = 1; i < BINS; i++) if (binLength[i] > binLength[best]) best = i;

  // Exact raster direction: length-weighted circular mean of the bin's angles.
  // (Doubling the angle makes the mean well-defined for unsigned directions;
  // using the bin centre instead would tilt the normal by up to half a bin and
  // shrink every measured gap by that cosine.)
  const minLen = maxLen * 0.25;
  let sumSin = 0;
  let sumCos = 0;
  for (const l of lines) {
    if (l.bin !== best || l.len < minLen) continue;
    sumSin += l.len * Math.sin(2 * l.ang);
    sumCos += l.len * Math.cos(2 * l.ang);
  }
  const theta = sumSin === 0 && sumCos === 0
    ? (best + 0.5) * binWidth
    : Math.atan2(sumSin, sumCos) / 2;
  const nx = -Math.sin(theta);
  const ny = Math.cos(theta);

  const offsets: number[] = [];
  for (const l of lines) {
    if (l.bin !== best || l.len < minLen) continue;
    offsets.push(l.mx * nx + l.my * ny);
  }
  if (offsets.length < 2) return null;
  return medianGap(offsets);
}

/** Printed (extrusion) path length of a toolpath, mm. */
export function extrusionLengthMm(parsed: ParseResult): number {
  return measureToolpath(parsed).lengthMm;
}

function measureToolpath(parsed: ParseResult): ToolpathMeasure {
  const cached = MEASURE_CACHE.get(parsed);
  if (cached) return cached;

  let lengthMm = 0;
  const layerZ = new Map<number, number>();
  const layerSegs = new Map<number, number>();

  for (const seg of parsed.segments) {
    if (!seg.is_extrusion) continue;
    const dx = seg.end[0] - seg.start[0];
    const dy = seg.end[1] - seg.start[1];
    const dz = seg.end[2] - seg.start[2];
    lengthMm += Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (!layerZ.has(seg.layer)) layerZ.set(seg.layer, seg.end[2]);
    layerSegs.set(seg.layer, (layerSegs.get(seg.layer) ?? 0) + 1);
  }

  // Busiest layer = most representative raster for the spacing estimate.
  let busiest = -1;
  let busiestCount = 0;
  for (const [layer, count] of layerSegs) {
    if (count > busiestCount) { busiest = layer; busiestCount = count; }
  }

  const m: ToolpathMeasure = {
    lengthMm,
    ext: [
      Math.max(0, parsed.bounds_max[0] - parsed.bounds_min[0]),
      Math.max(0, parsed.bounds_max[1] - parsed.bounds_min[1]),
      Math.max(0, parsed.bounds_max[2] - parsed.bounds_min[2]),
    ],
    N: layerZ.size,
    hl: medianGap([...layerZ.values()]),
    hp: busiest >= 0 ? layerLineSpacing(parsed.segments, busiest) : null,
  };
  MEASURE_CACHE.set(parsed, m);
  return m;
}

// ── Public API ──────────────────────────────────────────────────────────────

/**
 * Metrics for one structure — analytic for generated scaffolds, measured from
 * the toolpath for imported G-code.
 *
 * Imported extents are centre-line bounds widened by one filament diameter, so
 * L/W/H stay the extents of the *solid* (the same convention the generator
 * uses, where H = (N−1)·hₗ + d).
 */
export function structureMetrics(
  s: Structure,
  density = s.material?.density ?? DEFAULT_DENSITY,
): StructureMetrics {
  const source = structureSource(s);

  if (source === "imported") {
    // Geometry was dropped (e.g. an old project file) — nothing to report.
    if (!s.parsed) {
      return {
        source, measured: true,
        pattern: null, L: null, W: null, H: null, d: null,
        hp: null, hl: null, N: null, Rp: null,
        lengthMm: 0, volumeCm3: 0, surfaceCm2: 0, massG: 0,
      };
    }
    const g = measureToolpath(s.parsed);
    // G-code carries no filament diameter — use the tube diameter the model is
    // rendered (and exported) with, which is what the user controls.
    const d = s.tubeDiameter > 0 ? s.tubeDiameter : s.scaffold.filament_diameter;
    const r = d / 2;
    const volumeCm3 = (Math.PI * r * r * g.lengthMm) / 1000;
    return {
      source,
      measured: true,
      pattern: null,
      L: g.ext[0] + d,
      W: g.ext[1] + d,
      H: g.ext[2] + d,
      d,
      hp: g.hp,
      hl: g.hl,
      N: g.N || s.parsed.layer_count,
      Rp: null,
      lengthMm:   g.lengthMm,
      volumeCm3,
      surfaceCm2: (Math.PI * d * g.lengthMm) / 100,
      massG:      volumeCm3 * density,
    };
  }

  // The structure as built, not its unapplied draft.
  const p = modelParams(s.scaffold, s.built ?? null);
  const m = scaffoldMetrics(p, density);
  // Measured on the generated toolpath when there is one (exact for every
  // topology); the analytic estimate only for a structure never built.
  const measuredLen = s.builtLengthMm ?? (s.built && s.parsed ? measureToolpath(s.parsed).lengthMm : null);
  const lengthMm = measuredLen ?? m.lengthMm;
  const d = p.filament_diameter;
  const volumeCm3 = measuredLen != null ? (Math.PI * d * d / 4 * measuredLen) / 1000 : m.volumeCm3;
  return {
    source,
    measured: false,
    pattern: p.pattern === "diamond" ? "Diamond"
           : p.pattern === "honeycomb" ? "Honeycomb"
           : "Orthogonal",
    L:  p.structure_length,
    W:  p.structure_width,
    H:  m.H,
    d:  p.filament_diameter,
    hp: p.filament_spacing,
    hl: p.layer_spacing,
    N:  p.layer_count,
    Rp: p.line_path_radius > 0 ? p.line_path_radius : null,
    lengthMm,
    volumeCm3,
    surfaceCm2: measuredLen != null ? (Math.PI * d * measuredLen) / 100 : m.surfaceCm2,
    massG:      volumeCm3 * density,
  };
}

/** True when any structure in the project reports measured (imported) numbers. */
export function hasImported(structures: Structure[]): boolean {
  return structures.some((s) => structureSource(s) === "imported");
}
