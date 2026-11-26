// Which parameters a generated toolpath was built from, and how the edited
// draft relates to them (see "Draft and built parameters" below).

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

// ── Draft and built parameters ──────────────────────────────────────────────
//
// The Build tab edits a *draft*: `scaffold` in the store. The part on screen —
// and everything that describes or exports it (callouts, cards, Project table,
// FEM, Figures, STEP and G-code export) — is the one last generated, from the
// `built` parameters. Only Generate copies the draft's build keys into `built`.
// Electrode, trim and other FEM settings are not part of the build: they stay
// live, so the model view is the built geometry with the current FEM settings.
// Print settings (speeds, skirt, extrusion, feed) are not either: they are set
// in the Prepare G-code dialog, change no geometry, and apply when G-code is
// written.

/** Parameters that shape the part. */
export const BUILD_KEYS = GEOMETRY_KEYS;

export type BuildKey = (typeof BUILD_KEYS)[number];

/** Build keys whose draft value differs from the built one. */
export function changedBuildKeys(draft: PShapeScaffoldParams, built: PShapeScaffoldParams | null): BuildKey[] {
  if (!built) return [];
  return BUILD_KEYS.filter((k) => !sameValue(draft[k], built[k]));
}

function sameValue(a: unknown, b: unknown): boolean {
  // Values that went through Rust come back as f32: equal within its precision.
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));
  return a === b;
}

/** `target` with the build keys taken from `source`. */
export function withBuildKeys(target: PShapeScaffoldParams, source: PShapeScaffoldParams): PShapeScaffoldParams {
  const next = { ...target } as Record<string, unknown>;
  for (const k of BUILD_KEYS) next[k] = source[k];
  return next as unknown as PShapeScaffoldParams;
}

/** The parameters of the part on screen: built geometry, live FEM settings.
 *  Without a build (nothing generated yet, or an imported part) the draft. */
export function modelParams(draft: PShapeScaffoldParams, built: PShapeScaffoldParams | null): PShapeScaffoldParams {
  return built ? withBuildKeys(draft, built) : draft;
}
