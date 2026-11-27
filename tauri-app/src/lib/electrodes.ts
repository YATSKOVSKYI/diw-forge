/**
 * Silver-plate electrode placement — the TypeScript mirror of
 * `crates/brep/src/electrodes.rs`.
 *
 * The kernel is the authority: it is what the exported STEP contains.  This
 * module exists so the viewport preview and the export agree exactly, and so the
 * electrode half of `BrepParams` is built in one place instead of being retyped
 * at every `invoke` site.  **Keep the two files in step** — every rule here has a
 * one-to-one counterpart in `electrodes.rs`.
 */

import { dimVar, formatMultiplier } from "./dimensionVars";
import type { ElectrodeAlign, ElectrodeAxis, ElectrodeSides, PShapeScaffoldParams, TrimSide } from "./types";

/**
 * Axis indices: 0 = X, 1 = Y, 2 = Z — of the **part's** frame, not the bed's.
 * Everything in this module is written in part space (X = L, Y = W, Z = H), the
 * frame the parameters and the kernel are written in; a placement is applied to
 * the result, never to the plan.  See `partFrame.ts`.
 */
export type AxisIndex = 0 | 1 | 2;

/** An axis-aligned box in the part's frame. */
export interface Box3Tuple {
  lo: [number, number, number];
  hi: [number, number, number];
}

/** One planned plate: its world AABB plus the name the kernel gives its solid. */
export interface ElectrodePlate extends Box3Tuple {
  label: string;
}

/** World axis the plates' normal runs along. */
export function normalIndex(axis: ElectrodeAxis): AxisIndex {
  return axis === "x" ? 0 : axis === "z" ? 2 : 1;
}

/** World axis the plate's *width* runs along — horizontal when seen face-on. */
export function widthIndex(axis: ElectrodeAxis): AxisIndex {
  return axis === "x" ? 1 : 0;
}

/** World axis the plate's *height* runs along — vertical when seen face-on
 *  (depth, for a top/bottom plate). */
export function heightIndex(axis: ElectrodeAxis): AxisIndex {
  return axis === "z" ? 1 : 2;
}

/** Which world axis the corner fillets run parallel to, i.e. which edges get
 *  rounded.  `corners` rounds the plate outline; the legacy `vertical` mode
 *  always rounds the world-Z edges. */
export function filletAxis(axis: ElectrodeAxis, mode: string): AxisIndex {
  return mode === "vertical" ? 2 : normalIndex(axis);
}

function place(
  lo: number,
  hi: number,
  size: number,
  align: ElectrodeAlign,
): [number, number] {
  if (align === "min") return [lo, lo + size];
  if (align === "max") return [hi - size, hi];
  const c = (lo + hi) / 2;
  return [c - size / 2, c + size / 2];
}

/**
 * Work out where the plates go, given the scaffold's physical envelope (the
 * surface bounding box the plates must be flush with).
 *
 * Returns one AABB per requested side — empty when the electrodes are off, the
 * sides are `none`, or the footprint would collapse to nothing.
 */
export function planElectrodePlates(
  s: PShapeScaffoldParams,
  env: Box3Tuple,
): ElectrodePlate[] {
  const thickness = s.electrode_thickness;
  const sides = s.electrode_sides ?? "both";
  if (!s.electrodes_enabled || thickness <= 0 || sides === "none") return [];

  const axis = s.electrode_axis ?? "y";
  const na = normalIndex(axis);
  const wa = widthIndex(axis);
  const ha = heightIndex(axis);
  const margin = s.electrode_margin ?? 0;

  const span = (
    ax: AxisIndex,
    explicit: number,
    align: ElectrodeAlign,
    offset: number,
  ): [number, number] | null => {
    const refLo = env.lo[ax] - margin;
    const refHi = env.hi[ax] + margin;
    const size = explicit > 0 ? explicit : refHi - refLo;
    if (size <= 0) return null;
    const [lo, hi] = place(refLo, refHi, size, align);
    return [lo + offset, hi + offset];
  };

  const w = span(
    wa,
    s.electrode_width,
    s.electrode_align_width ?? "center",
    s.electrode_offset_width ?? 0,
  );
  const h = span(
    ha,
    s.electrode_height,
    s.electrode_align_height ?? "center",
    s.electrode_offset_height ?? 0,
  );
  if (!w || !h) return [];

  const gap = s.electrode_gap ?? 0;
  const plates: ElectrodePlate[] = [];
  const push = (maxSide: boolean) => {
    const inner = maxSide ? env.hi[na] + gap : env.lo[na] - gap;
    const [nLo, nHi] = maxSide
      ? [inner, inner + thickness]
      : [inner - thickness, inner];
    const lo: [number, number, number] = [0, 0, 0];
    const hi: [number, number, number] = [0, 0, 0];
    lo[na] = nLo;
    hi[na] = nHi;
    lo[wa] = w[0];
    hi[wa] = w[1];
    lo[ha] = h[0];
    hi[ha] = h[1];
    plates.push({ lo, hi, label: plateLabel(axis, maxSide) });
  };

  if (sides === "min" || sides === "both") push(false);
  if (sides === "max" || sides === "both") push(true);
  return plates;
}

/** Solid name the kernel writes into the STEP file. */
export function plateLabel(axis: ElectrodeAxis, maxSide: boolean): string {
  if (axis === "y") return maxSide ? "electrode_right" : "electrode_left";
  if (axis === "x") return maxSide ? "electrode_back" : "electrode_front";
  return maxSide ? "electrode_top" : "electrode_bottom";
}

/**
 * The electrode half of `BrepParams`, exactly as the kernel expects it.
 *
 * Every `invoke` that builds B-Rep geometry must spread this in — the placement
 * fields are `#[serde(default)]` on the Rust side, so a missing one silently
 * falls back to legacy behaviour instead of erroring.
 */
export function electrodeBrepParams(s: PShapeScaffoldParams) {
  return {
    electrodes_enabled: s.electrodes_enabled,
    electrode_thickness: s.electrode_thickness,
    electrode_corner_radius: s.electrode_corner_radius ?? 0,
    electrode_corner_mode: s.electrode_corner_mode ?? "corners",
    electrode_width: s.electrode_width,
    electrode_height: s.electrode_height,
    electrode_axis: s.electrode_axis ?? "y",
    electrode_sides: s.electrode_sides ?? "both",
    electrode_margin: s.electrode_margin ?? 0,
    electrode_align_width: s.electrode_align_width ?? "center",
    electrode_align_height: s.electrode_align_height ?? "center",
    electrode_offset_width: s.electrode_offset_width ?? 0,
    electrode_offset_height: s.electrode_offset_height ?? 0,
    electrode_gap: s.electrode_gap ?? 0,
  };
}

/** i18n key suffixes for the two sides of an axis, used to label the buttons. */
export const SIDE_LABEL_KEYS: Record<ElectrodeAxis, [string, string]> = {
  x: ["front", "back"],
  y: ["left", "right"],
  z: ["bottom", "top"],
};

/** World-axis letters, for labelling the width/height controls. */
export const AXIS_LETTERS = ["X", "Y", "Z"] as const;

/** The letters of the two in-plane axes of a plate, e.g. `{width:"X",height:"Z"}`
 *  for the default front/back terminals. */
export function axisLetters(axis: ElectrodeAxis): { width: string; height: string } {
  return {
    width: AXIS_LETTERS[widthIndex(axis)],
    height: AXIS_LETTERS[heightIndex(axis)],
  };
}

/**
 * Envelope estimated from the scaffold parameters alone.
 *
 * The kernel and the viewport use the *real* swept envelope; this is only for
 * seeding the manual size fields before any geometry exists, so a parametric
 * approximation is the right amount of precision.
 */
export function estimatedEnvelope(s: PShapeScaffoldParams): Box3Tuple {
  const zTop = s.layer_spacing * Math.max(0, s.layer_count - 1) + s.filament_diameter;
  return {
    lo: [0, 0, 0],
    hi: [s.structure_length, s.structure_width, zTop],
  };
}

/** Flush footprint of a plate (mm), rounded to 0.01 mm — the value the manual
 *  width/height fields start from so switching to manual changes nothing. */
export function autoFootprint(s: PShapeScaffoldParams): {
  width: number;
  height: number;
} {
  const axis = s.electrode_axis ?? "y";
  const env = estimatedEnvelope(s);
  const margin = s.electrode_margin ?? 0;
  const size = (ax: AxisIndex) => {
    const v = env.hi[ax] - env.lo[ax] + 2 * margin;
    return Math.max(0.5, Math.round(v * 100) / 100);
  };
  return { width: size(widthIndex(axis)), height: size(heightIndex(axis)) };
}

// ── Size bound to a part dimension ────────────────────────────────────────────

/**
 * Resolve the plate's size bindings into plain millimetres.
 *
 * A bound footprint follows a named part dimension (`electrode_width_var` ×
 * `electrode_width_k`), so re-sizing the scaffold re-sizes the plate with it.
 * Rather than teach every consumer about bindings, this collapses them back
 * into `electrode_width` / `electrode_height` — the fields the preview, the
 * export and the figures already read.  Call it wherever a parameter set is
 * produced: the store does it on every edit, `parseProject` on load.
 *
 * Idempotent, so calling it twice is harmless.
 */
export function applyElectrodeBindings(s: PShapeScaffoldParams): PShapeScaffoldParams {
  const w = dimVar(s.electrode_width_var);
  const h = dimVar(s.electrode_height_var);
  if (!w && !h) return s;

  const round = (v: number) => Math.max(0, Math.round(v * 1e4) / 1e4);
  const next = { ...s };
  if (w) next.electrode_width = round(w.value(s) * (s.electrode_width_k ?? 1));
  if (h) next.electrode_height = round(h.value(s) * (s.electrode_height_k ?? 1));
  return next;
}

// ── Trimmed terminals = electrode faces ─────────────────────────────────────
//
// The terminals are cut flat so the plates sit on them, so the trim planes and
// the plates belong to the same faces. The two used to be set separately (the
// trim side under "Trimming side", the plates by the electrode axis), and a
// project could cut its Y ends while the plates sat on the X ends.
//
// Trim side names: X ends = both_x / front (x min) / back (x max);
// Y ends = both / left (y min) / right (y max); "all" = all four sides.

/** The trim side that cuts exactly the faces the plates sit on; null when the
 *  plates do not decide it (no plates, or plates on Z). */
export function trimSideForPlates(axis: ElectrodeAxis, sides: ElectrodeSides): TrimSide | null {
  if (sides === "none" || axis === "z") return null;
  if (axis === "x") return sides === "min" ? "front" : sides === "max" ? "back" : "both_x";
  return sides === "min" ? "left" : sides === "max" ? "right" : "both";
}

/** Electrode axis and sides on the faces a trim side cuts; null for "all". */
export function platesForTrimSide(side: TrimSide): { axis: ElectrodeAxis; sides: ElectrodeSides } | null {
  switch (side) {
    case "both_x": return { axis: "x", sides: "both" };
    case "front":  return { axis: "x", sides: "min" };
    case "back":   return { axis: "x", sides: "max" };
    case "both":   return { axis: "y", sides: "both" };
    case "left":   return { axis: "y", sides: "min" };
    case "right":  return { axis: "y", sides: "max" };
    default:       return null;
  }
}

/**
 * Keep the trimmed terminals on the electrode faces. An edit that sets only
 * the trim side moves the plates (and the current axis) to the faces it cuts;
 * any other change moves the trim to the plates. "All four sides" is left as
 * it is. Idempotent.
 */
export function alignTrimWithPlates(
  s: PShapeScaffoldParams,
  patch?: Partial<PShapeScaffoldParams>,
): PShapeScaffoldParams {
  if (s.trim_side === "all") return s;
  const trimOnly = !!patch && "trim_side" in patch && !("electrode_axis" in patch) && !("electrode_sides" in patch);
  if (trimOnly) {
    const plates = platesForTrimSide(s.trim_side);
    if (!plates) return s;
    const sides = s.electrode_sides === "none" ? "none" : plates.sides;
    return plates.axis === s.electrode_axis && sides === s.electrode_sides
      ? s
      : { ...s, electrode_axis: plates.axis, electrode_sides: sides };
  }
  const side = trimSideForPlates(s.electrode_axis ?? "y", s.electrode_sides ?? "both");
  return side && side !== s.trim_side ? { ...s, trim_side: side } : s;
}

/**
 * One trim state: when "Trim terminals" is on, the terminals are cut — in the
 * FEM view, in the built-in solver and in the export alike — at the current
 * offset.
 *
 * The switch used to arm only a preview, and a separate "Trim filaments" press
 * set `trim_applied`; until then the FEM tab drew and solved the uncut lattice
 * while showing the switch on, and the export (which reads the offset
 * directly) cut it. `trim_applied` / `applied_trim_offset` are kept, derived,
 * for the readers that still use them.
 */
export function syncTrimApplied(s: PShapeScaffoldParams): PShapeScaffoldParams {
  const applied = !!s.trim_enabled;
  const offset = applied ? s.trim_offset : null;
  return s.trim_applied === applied && s.applied_trim_offset === offset
    ? s
    : { ...s, trim_applied: applied, applied_trim_offset: offset };
}

/** `0.5·L` — how a binding reads in the UI.  Empty when nothing is bound. */
export function bindingLabel(
  varId: string | undefined | null,
  k: number | undefined,
): string {
  const v = dimVar(varId);
  return v ? `${formatMultiplier(k ?? 1)}${v.symbol}` : "";
}

/** Everything the "reset fit" button puts back to its default. */
export const ELECTRODE_FIT_DEFAULTS = {
  electrode_width: 0,
  electrode_height: 0,
  electrode_width_var: "",
  electrode_width_k: 1,
  electrode_height_var: "",
  electrode_height_k: 1,
  electrode_margin: 0,
  electrode_gap: 0,
  electrode_align_width: "center",
  electrode_align_height: "center",
  electrode_offset_width: 0,
  electrode_offset_height: 0,
} satisfies Partial<PShapeScaffoldParams>;

/** True when any fit/placement knob has been moved off its default — drives the
 *  visibility of the reset button. */
export function isElectrodeFitTouched(s: PShapeScaffoldParams): boolean {
  return (Object.keys(ELECTRODE_FIT_DEFAULTS) as (keyof typeof ELECTRODE_FIT_DEFAULTS)[])
    .some((k) => (s[k] ?? ELECTRODE_FIT_DEFAULTS[k]) !== ELECTRODE_FIT_DEFAULTS[k]);
}
