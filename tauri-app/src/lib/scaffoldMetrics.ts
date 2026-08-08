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

  const widened = span / gaps;
  const tightened = span / (gaps + 1);
  // The tighter option is out when it would put centres under one diameter
  // apart — those legs fuse into a wall instead of leaving a pore.
  const built = tightened >= d && pitch - tightened < widened - pitch ? gaps + 1 : gaps;
  return { count: built + 1, pitch: span / built };
}

/** True when the generator will flush-fit this parameter set.  Matches the Rust
 *  serde default, so a project saved before the setting existed reads the same
 *  way here as it does in the backend. */
export function fitsFlush(p: PShapeScaffoldParams): boolean {
  return (p.edge_fit ?? "flush") === "flush" && p.pattern === "orthogonal";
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
  for (let layer = 0; layer < p.layer_count; layer++) {
    const rotated = p.alternate_layer_rotation && (layer & 1) === 1;
    infillMm += layerLength(rotated ? xLay : yLay, p);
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

  return {
    H,
    lengthMm,
    volumeCm3,
    surfaceCm2,
    massG,
    yCount: yLay.uCount,
    xCount: xLay.uCount,
  };
}
