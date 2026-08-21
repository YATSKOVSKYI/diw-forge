// Pure derived-geometry metrics for a scaffold parameter set.
//
// Mirrors the layout + volume math in ScaffoldTab (which itself mirrors the
// Rust `orientation_layout`), so the Project comparison tables show the same
// numbers as the live Build panel — without any backend round-trip.

import { type PShapeScaffoldParams } from "@/lib/types";

export interface ScaffoldMetrics {
  /** Overall height envelope (mm): (N−1)·h_ℓ + d. */
  H: number;
  /** Total extruded path length (mm), infill + skirt. */
  lengthMm: number;
  /** Solid volume (cm³ = mL). */
  volumeCm3: number;
  /** Lateral surface area (cm²). */
  surfaceCm2: number;
  /** Estimated mass at the given density (g). */
  massG: number;
  /** Filament count per Y-oriented layer. */
  yCount: number;
  /** Filament count per X-oriented layer (= yCount when not alternating). */
  xCount: number;
}

/** Default density used for the mass estimate (ceramic clay paste, g/cm³). */
export const DEFAULT_DENSITY = 1.8;

interface LayerLayout {
  uLength: number;
  uCount: number;
  /** Pitch this orientation is actually built at — see [`legLayout`]. */
  pitch: number;
}

/**
 * Leg count and the pitch actually built along one axis — a mirror of the Rust
 * `leg_layout` in scaffold-gen/src/toolpaths.rs.  Keep the two in step: every
 * volume, mass and count this app shows is only trustworthy while this
 * describes the same scaffold the backend generates.
 *
 * Under Flush the tiling leftover is absorbed into the pitch, so the gap count
 * is whichever of the two neighbours lands closest to the entered pitch — not
 * simply the most gaps that fit, which can only ever widen it (by up to a whole
 * gap's worth: an entered 1.20 mm coming out as 1.27 mm).
 */
export function legLayout(usable: number, d: number, pitch: number, flush: boolean) {
  const span = Math.max(0, usable - d);
  if (pitch <= 1e-6 || span <= 1e-6) return { count: 1, pitch };
  const gaps = Math.floor(span / pitch);
  if (!flush || gaps === 0) return { count: gaps + 1, pitch };

  const built = flushGapCount(span, d, pitch);
  return { count: built + 1, pitch: span / built };
}

/**
 * How many gaps flush-fitting divides `span` into for an entered `pitch` — the
 * mirror of `flush_gap_count` in scaffold-gen/src/toolpaths.rs.
 *
 * Both neighbouring counts land flush; only one of them is the smaller change to
 * what the user asked for, so the two are compared.  `minPitch` rejects the
 * tighter option when it would collapse what the pitch has to leave open: one
 * filament diameter between grid legs, or the bond wall of a honeycomb cell.
 */
export function flushGapCount(span: number, minPitch: number, pitch: number): number {
  if (pitch <= 1e-6 || span <= 1e-6) return 0;
  const lo = Math.floor(span / pitch);
  if (lo === 0) return 0;
  const widened = span / lo;
  const tightened = span / (lo + 1);
  return tightened >= minPitch && pitch - tightened < widened - pitch ? lo + 1 : lo;
}

/** True when the generator will flush-fit this parameter set.  Matches the Rust
 *  serde default, so a project saved before the setting existed reads the same
 *  way here as it does in the backend. */
export function fitsFlush(p: PShapeScaffoldParams): boolean {
  return (p.edge_fit ?? "flush") === "flush" && p.pattern === "orthogonal";
}

// ── Honeycomb ───────────────────────────────────────────────────────────────
//
// Mirror of the `Honeycomb` lattice in scaffold-gen/src/toolpaths.rs.  The
// backend reports the built lengths exactly (`LayoutSummary.honeycomb`), but the
// volume solver and the Project table have to predict them for parameter sets
// that were never sent to it — so the same lattice is re-derived here.
//
// `honeycomb_analytic_length_matches_the_built_paths` (Rust) is the proof that
// these formulas describe the polylines the generator emits.  Keep them in step:
// every honeycomb volume and mass this app shows rests on them.

export interface HoneycombGeometry {
  /** Zigzag rows across the structure. */
  rows: number;
  /** Row pitch actually built (flush may have moved it off hₚ). */
  pitch: number;
  /** Half the row period, ℓ·cos θc. */
  a: number;
  /** Zigzag climb, ℓ·sin θc. */
  b: number;
  /** Inclined wall angle θc, radians. */
  theta: number;
  /** Centre-line box along the rows. */
  xMin: number;
  xMax: number;
  /** Lattice phase — x of a row-0 valley at or left of `xMin`. */
  v0: number;
  /** Pores closed on all six sides. */
  cells: number;
}

/** θc — the inclined wall's angle from the row axis, degrees. */
export function honeycombWallAngle(p: PShapeScaffoldParams): number {
  return 90 - p.honeycomb_cell_angle / 2;
}

/** The zigzag's climb from a valley to the next peak, ℓ·sin θc (mm).  The row
 *  pitch has to clear this before there is any bond wall left to draw. */
export function honeycombAmplitude(p: PShapeScaffoldParams): number {
  return p.honeycomb_wall_length * Math.sin((honeycombWallAngle(p) * Math.PI) / 180);
}

/** Resolve the lattice against the structure box — mirror of `Honeycomb::new`. */
export function honeycombGeometry(p: PShapeScaffoldParams): HoneycombGeometry | null {
  const halfD = p.filament_diameter / 2;
  // A quarter turn swaps which structure dimension the rows run along.
  const spanX = p.honeycomb_rotate_90 ? p.structure_width : p.structure_length;
  const spanY = p.honeycomb_rotate_90 ? p.structure_length : p.structure_width;
  const xMin = p.edge_offset + halfD;
  const xMax = spanX - p.edge_offset - halfD;
  const yMin = p.edge_offset + halfD;
  const yMax = spanY - p.edge_offset - halfD;

  const theta = (honeycombWallAngle(p) * Math.PI) / 180;
  const a = p.honeycomb_wall_length * Math.cos(theta);
  const b = honeycombAmplitude(p);
  if (xMax <= xMin || yMax <= yMin || a <= 1e-4) return null;

  // A row occupies `b` of the cross extent and each further row adds `pitch`.
  const span = Math.max(0, yMax - yMin - b);
  let rows = 1;
  let pitch = p.filament_spacing;
  if (span > 1e-6 && p.filament_spacing > 1e-6) {
    if ((p.edge_fit ?? "flush") === "flush") {
      const gaps = flushGapCount(span, b + p.filament_diameter, p.filament_spacing);
      rows = gaps + 1;
      if (gaps > 0) pitch = span / gaps;
    } else {
      rows = Math.floor(span / p.filament_spacing + 1e-4) + 1;
    }
  }

  // Phase: of the two anchors that cut both ends of a row alike, the one that
  // encloses more whole pores — mirror of `Honeycomb::balanced_phase`.
  const period = 2 * a;
  const xc = (xMin + xMax) / 2;
  const anchored = (anchor: number) => anchor - period * Math.ceil((anchor - xMin) / period);
  const cellsFor = (v0: number) => {
    let cells = 0;
    for (let j = 0; j + 1 < rows; j++) {
      const v = v0 + (((j + 1) & 1) === 1 ? a : 0);
      const mLo = Math.ceil((xMin - v) / period);
      const mHi = Math.floor((xMax - v - period) / period);
      cells += Math.max(0, mHi - mLo + 1);
    }
    return cells;
  };
  const vertexCentred = anchored(xc);
  const wallCentred = anchored(xc + a / 2);
  const v0 = cellsFor(wallCentred) > cellsFor(vertexCentred) ? wallCentred : vertexCentred;

  return { rows, pitch, a, b, theta, xMin, xMax, v0, cells: cellsFor(v0) };
}

/**
 * How much a rounded corner cuts off a path: the two tangent runs it replaces,
 * less the arc it replaces them with.  `turn` is the direction change in
 * radians; `inLen`/`outLen` are the neighbouring segments, which cap the arc at
 * 45 % of the shorter one exactly as `round_corners` does — that clamp is what
 * a honeycomb hits at the clipped ends of every row.
 */
function cornerShortening(
  radius: number,
  turn: number,
  inLen = Infinity,
  outLen = Infinity,
): number {
  if (radius <= 1e-6 || turn <= 1e-6) return 0;
  const tanHalf = Math.tan(turn / 2);
  const t = Math.min(radius * tanHalf, 0.45 * inLen, 0.45 * outLen);
  return t <= 0 ? 0 : t * (2 - turn / tanHalf);
}

/** Centre-line length of one zigzag layer and one bond layer (mm). */
export function honeycombLayerLengths(
  p: PShapeScaffoldParams,
): { zig: number; bond: number; rows: number; pitch: number; cells: number } {
  const hc = honeycombGeometry(p);
  if (!hc) return { zig: 0, bond: 0, rows: 0, pitch: p.filament_spacing, cells: 0 };

  const { rows, pitch, a, b, theta, xMin, xMax, v0 } = hc;
  const R = p.line_path_radius > 1e-6 ? p.line_path_radius : 0;
  const bondLen = Math.max(0, pitch - b);
  const period = 2 * a;
  // Inside 1e-4 of the boundary a vertex is the path's endpoint, not a corner.
  const eps = 1e-4;

  // A zigzag row climbs at one slope throughout, so its length is its X span
  // over cos θc wherever the ends are cut.  Every lattice vertex strictly
  // inside the box is a corner, turning by 2·θc; the outermost two have a
  // clipped stub for a neighbour instead of a full wall.
  const wall = p.honeycomb_wall_length;
  const zigTurn = 2 * theta;
  let zig = 0;
  for (let j = 0; j < rows; j++) {
    const v = v0 + ((j & 1) === 1 ? a : 0);
    zig += (xMax - xMin) / Math.cos(theta);

    const mLo = Math.ceil((xMin - v + eps) / a);
    const mHi = Math.floor((xMax - v - eps) / a);
    const corners = mHi - mLo + 1;
    if (corners <= 0) continue;
    const headStub = (v + mLo * a - xMin) / Math.cos(theta);
    const tailStub = (xMax - (v + mHi * a)) / Math.cos(theta);
    if (corners === 1) {
      zig -= cornerShortening(R, zigTurn, headStub, tailStub);
    } else {
      zig -= cornerShortening(R, zigTurn, headStub, wall);
      zig -= cornerShortening(R, zigTurn, wall, tailStub);
      zig -= (corners - 2) * cornerShortening(R, zigTurn, wall, wall);
    }
  }

  // One staircase per phase-shifted diagonal: inclined wall up-right (x += a),
  // then the bond straight up onto the next row.  Both turns are 90° − θc.
  const stairTurn = Math.PI / 2 - theta;
  let bond = 0;
  const kLo = Math.floor((xMin - rows * a - v0) / period);
  const kHi = Math.ceil((xMax - v0) / period);
  for (let k = kLo; k <= kHi; k++) {
    const x0 = v0 + period * k;
    // Clipped length of the inclined wall this staircase draws on row j.
    const runLen = (j: number) => {
      const xs = x0 + j * a;
      const lo = Math.max(xs, xMin);
      const hi = Math.min(xs + a, xMax);
      return hi > lo ? (hi - lo) / Math.cos(theta) : 0;
    };
    for (let j = 0; j < rows; j++) {
      bond += runLen(j);
      const xb = x0 + (j + 1) * a;                 // the bond's column
      if (j + 1 >= rows || xb < xMin - 1e-6 || xb > xMax + 1e-6) continue;
      bond += bondLen;
      // The peak entering the bond and the valley leaving it are both corners
      // whenever they are strictly inside the box.
      if (xb > xMin + eps && xb < xMax - eps) {
        bond -= cornerShortening(R, stairTurn, runLen(j), bondLen);
        bond -= cornerShortening(R, stairTurn, bondLen, runLen(j + 1));
      }
    }
  }

  // Without the layer split every layer carries the rows and the bonds together;
  // a loose bond is a straight two-point path, so it has no corners of its own.
  if (!p.honeycomb_bond_layers) {
    let loose = 0;
    for (let j = 0; j + 1 < rows; j++) {
      const v = v0 + (((j + 1) & 1) === 1 ? a : 0);
      const mLo = Math.ceil((xMin - v) / period);
      const mHi = Math.floor((xMax - v) / period);
      loose += Math.max(0, mHi - mLo + 1) * bondLen;
    }
    bond = zig + loose;
  }

  return { zig, bond, rows, pitch, cells: hc.cells };
}

/** Total extruded infill length (mm) of a honeycomb scaffold, all layers. */
export function honeycombInfillLength(p: PShapeScaffoldParams): number {
  const { zig, bond } = honeycombLayerLengths(p);
  if (!p.honeycomb_bond_layers) return p.layer_count * bond;
  // Layer 0 is a zigzag layer, and the two types alternate from there.
  const zigLayers = Math.ceil(p.layer_count / 2);
  return zigLayers * zig + (p.layer_count - zigLayers) * bond;
}

function layerLength(l: LayerLayout, p: PShapeScaffoldParams): number {
  const N = l.uCount;
  if (N === 0) return 0;
  const d = p.filament_diameter;
  const legLen = Math.max(0, l.uLength - d);
  let len = N * legLen;
  if (N > 1) {
    len += (N - 1) * l.pitch;
    if (p.line_path_radius > 1e-6) {
      const R = Math.min(p.line_path_radius, Math.min(legLen, l.pitch) * 0.45);
      len -= 2 * (N - 1) * (2 - Math.PI / 2) * R;
    }
  }
  if (p.extend_leg_ends) len += d;
  return len;
}

/**
 * Compute derived metrics for `p`.  `density` defaults to clay paste; pass the
 * material density to get a matching mass estimate.
 */
export function scaffoldMetrics(
  p: PShapeScaffoldParams,
  density = DEFAULT_DENSITY,
): ScaffoldMetrics {
  const d = p.filament_diameter;
  const spacing = p.filament_spacing;

  const usableX = Math.max(0, p.structure_length - 2 * p.edge_offset);
  const usableY = Math.max(0, p.structure_width - 2 * p.edge_offset);

  const flush = fitsFlush(p);
  const yAxis = legLayout(usableX, d, spacing, flush);
  const xAxis = legLayout(usableY, d, spacing, flush);

  const yLay: LayerLayout = {
    uLength: p.fit_to_structure ? usableY : p.u_shape_length,
    uCount: yAxis.count,
    pitch: yAxis.pitch,
  };
  const xLay: LayerLayout = p.alternate_layer_rotation
    ? {
        uLength: p.fit_to_structure ? usableX : p.u_shape_length,
        uCount: xAxis.count,
        pitch: xAxis.pitch,
      }
    : yLay;

  let infillMm = 0;
  if (p.pattern === "honeycomb") {
    infillMm = honeycombInfillLength(p);
  } else {
    for (let layer = 0; layer < p.layer_count; layer++) {
      const rotated = p.alternate_layer_rotation && (layer & 1) === 1;
      infillMm += layerLength(rotated ? xLay : yLay, p);
    }
  }

  let skirtMm = 0;
  if (p.skirt_loops > 0) {
    for (let k = 0; k < p.skirt_loops; k++) {
      const e = p.skirt_gap + k * d;
      skirtMm += 2 * (p.structure_length + 2 * e) + 2 * (p.structure_width + 2 * e);
    }
  }

  const lengthMm = infillMm + skirtMm;
  const r = d / 2;
  const volumeCm3 = (Math.PI * r * r * lengthMm) / 1000;
  const surfaceCm2 = (Math.PI * d * lengthMm) / 100;
  const massG = volumeCm3 * density;
  const H = Math.max(0, (p.layer_count - 1) * p.layer_spacing + d);

  // The honeycomb has one layout, not two: both counts are its row count.
  const rows = p.pattern === "honeycomb" ? honeycombLayerLengths(p).rows : 0;

  return {
    H,
    lengthMm,
    volumeCm3,
    surfaceCm2,
    massG,
    yCount: p.pattern === "honeycomb" ? rows : yLay.uCount,
    xCount: p.pattern === "honeycomb" ? rows : xLay.uCount,
  };
}
