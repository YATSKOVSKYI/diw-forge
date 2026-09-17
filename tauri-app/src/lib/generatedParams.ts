// Which parameters a generated toolpath was built from.
//
// The Build tab edits parameters live but only regenerates on request, so the
// geometry on screen can lag behind the sliders.  Anything that draws on the
// geometry while describing the parameters (the conduction advisor) needs to
// know when the two have drifted apart.

import type { ParseResult, PShapeScaffoldParams } from "@/lib/types";

const GEOMETRY_KEYS = [
  "pattern", "structure_length", "structure_width",
  "diamond_angle_1", "diamond_angle_2",
  "honeycomb_wall_length", "honeycomb_cell_angle", "honeycomb_bond_layers", "honeycomb_rotate_90",
  "filament_diameter", "filament_spacing", "layer_spacing", "layer_count",
  "u_shape_width", "u_shape_length", "edge_offset", "line_path_radius",
  "alternate_layer_rotation", "alternate_path_direction", "u_turn_phase", "edge_fit",
  "fit_to_structure", "extend_leg_ends", "clean_layer_start",
] as const satisfies readonly (keyof PShapeScaffoldParams)[];

const generated = new WeakMap<ParseResult, string>();

/** The parameters that shape the toolpath, as a comparable key. */
export function geometrySignature(p: PShapeScaffoldParams): string {
  return JSON.stringify(GEOMETRY_KEYS.map((k) => p[k]));
}

/** Record that `parsed` was generated from `params`. */
export function rememberGenerated(parsed: ParseResult, params: PShapeScaffoldParams) {
  generated.set(parsed, geometrySignature(params));
}

/** True when `parsed` is known to come from parameters other than `params`. */
export function geometryIsStale(parsed: ParseResult | null, params: PShapeScaffoldParams): boolean {
  if (!parsed) return false;
  const sig = generated.get(parsed);
  return sig !== undefined && sig !== geometrySignature(params);
}
