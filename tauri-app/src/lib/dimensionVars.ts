/**
 * Named part dimensions — the vocabulary shared by the 3-D callouts in the
 * viewport and by anything that wants to *follow* a part dimension instead of
 * carrying its own number (today: the silver-plate footprint).
 *
 * The symbols match the publication figures (`getDefaultDimensionConfigs`), so
 * a reader of an exported figure and a user of the viewport are looking at the
 * same letters:
 *
 * | symbol | meaning                                   |
 * |--------|-------------------------------------------|
 * | `L`    | structure length (X)                      |
 * | `W`    | structure width (Y)                       |
 * | `H`    | overall height, `(n−1)·hℓ + d`            |
 * | `hℓ`   | layer height                              |
 * | `hp`   | line pitch (as **built**, see below)      |
 * | `d`    | filament diameter                         |
 *
 * `hp` is the pitch the generator actually builds, not the entered one: under
 * flush edge-fit the tiling remainder is absorbed into the pitch, so an entered
 * 1.20 mm can come out as 1.27 mm.  A dimension that showed the entered value
 * would be measuring a part that does not exist.  On a honeycomb the same letter
 * measures the row pitch — the distance from one zigzag row to the next, which
 * is what the source figure marks it against.
 */

import { fitsFlush, honeycombGeometry, legLayout } from "@/lib/scaffoldMetrics";
import type { PShapeScaffoldParams } from "@/lib/types";

/** Identifier of a named part dimension. */
export type DimVarId = "L" | "W" | "H" | "hl" | "hp" | "d" | "Lc" | "Wc";

export interface DimVar {
  id: DimVarId;
  /** Symbol as shown in menus and 3-D labels. */
  symbol: string;
  /** i18n key for the spelled-out name. */
  labelKey: string;
  /** Value in mm for a parameter set. */
  value: (p: PShapeScaffoldParams) => number;
}

/** Usable span along X once the sacrificial edge offset is removed. */
export function coreLength(p: PShapeScaffoldParams): number {
  return Math.max(0, p.structure_length - 2 * p.edge_offset);
}

/** Usable span along Y once the sacrificial edge offset is removed. */
export function coreWidth(p: PShapeScaffoldParams): number {
  return Math.max(0, p.structure_width - 2 * p.edge_offset);
}

/** Overall height envelope: `(n−1)·hℓ + d`. */
export function overallHeight(p: PShapeScaffoldParams): number {
  return Math.max(0, (p.layer_count - 1) * p.layer_spacing + p.filament_diameter);
}

/**
 * Pitch the generator actually builds along one axis, and the leg count that
 * comes with it.  `usable` is the span the legs are laid into (`coreLength` for
 * legs running along Y, `coreWidth` for legs running along X).
 */
export function builtPitch(p: PShapeScaffoldParams, usable: number) {
  return legLayout(usable, p.filament_diameter, p.filament_spacing, fitsFlush(p));
}

/**
 * The pitch `hp` stands for on this part, whichever topology built it: the leg
 * pitch of a raster, or the row pitch of a honeycomb lattice.  `count` is how
 * many lines/rows that pitch repeats over, so a caller can tell whether there is
 * a second one to measure against at all.
 */
export function builtLinePitch(p: PShapeScaffoldParams): { pitch: number; count: number } {
  if (p.pattern === "honeycomb") {
    const hc = honeycombGeometry(p);
    return hc
      ? { pitch: hc.pitch, count: hc.rows }
      : { pitch: p.filament_spacing, count: 0 };
  }
  return builtPitch(p, coreLength(p));
}

/** The variables, in the order they are offered in the UI. */
export const DIM_VARS: DimVar[] = [
  { id: "L",  symbol: "L",  labelKey: "dimvar.L",  value: (p) => p.structure_length },
  { id: "W",  symbol: "W",  labelKey: "dimvar.W",  value: (p) => p.structure_width },
  { id: "H",  symbol: "H",  labelKey: "dimvar.H",  value: overallHeight },
  { id: "hl", symbol: "hℓ", labelKey: "dimvar.hl", value: (p) => p.layer_spacing },
  { id: "hp", symbol: "hp", labelKey: "dimvar.hp", value: (p) => builtLinePitch(p).pitch },
  { id: "d",  symbol: "d",  labelKey: "dimvar.d",  value: (p) => p.filament_diameter },
  { id: "Lc", symbol: "L′", labelKey: "dimvar.Lc", value: coreLength },
  { id: "Wc", symbol: "W′", labelKey: "dimvar.Wc", value: coreWidth },
];

const BY_ID = new Map(DIM_VARS.map((v) => [v.id, v]));

/** Look up a variable by id; `undefined` for an unknown or empty id. */
export function dimVar(id: string | undefined | null): DimVar | undefined {
  return id ? BY_ID.get(id as DimVarId) : undefined;
}

/** Current value of a variable in mm, or `null` when the id is not a variable. */
export function dimVarValue(
  id: string | undefined | null,
  p: PShapeScaffoldParams,
): number | null {
  const v = dimVar(id);
  return v ? v.value(p) : null;
}

/** `2·hℓ` reads better than `2 × hl` — format a multiplier for a label. */
export function formatMultiplier(k: number): string {
  if (Math.abs(k - 1) < 1e-9) return "";
  // Trim trailing zeros: 0.50 → 0.5, 2.00 → 2
  return `${parseFloat(k.toFixed(4))}·`;
}
