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
}

function layerLength(l: LayerLayout, p: PShapeScaffoldParams): number {
  const N = l.uCount;
  if (N === 0) return 0;
  const d = p.filament_diameter;
  const legLen = Math.max(0, l.uLength - d);
  let len = N * legLen;
  if (N > 1) {
    len += (N - 1) * p.filament_spacing;
    if (p.line_path_radius > 1e-6) {
      const R = Math.min(p.line_path_radius, Math.min(legLen, p.filament_spacing) * 0.45);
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

  const yLay: LayerLayout = {
    uLength: p.fit_to_structure ? usableY : p.u_shape_length,
    uCount: Math.floor(Math.max(0, usableX - d) / spacing) + 1,
  };
  const xLay: LayerLayout = p.alternate_layer_rotation
    ? {
        uLength: p.fit_to_structure ? usableX : p.u_shape_length,
        uCount: Math.floor(Math.max(0, usableY - d) / spacing) + 1,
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
