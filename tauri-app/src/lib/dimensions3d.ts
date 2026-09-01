/**
 * What to dimension, and where — the pure half of the 3-D annotation feature.
 *
 * This module answers "which spans matter and where do their leaders sit" in
 * plain millimetres.  It touches no three.js and no DOM, so the layout rules
 * stay readable and testable; `dimensionLayer.ts` turns the result into
 * geometry and labels.
 *
 * Every span is measured on the **physical envelope** — the swept-filament
 * surface, the same box the silver plates snap to — so a dimension in the
 * viewport is a dimension of the part that gets exported, not of an idealised
 * parameter.
 *
 * All coordinates here are in the **part's own frame** (X = L, Y = W, Z = H),
 * never the bed's: `L` is the part's length whichever way it has been turned for
 * printing.  `dimensionLayer.ts` carries the placement, so the callouts ride
 * round with the model.  See `partFrame.ts` for why the two frames are kept
 * apart.
 */

import { builtLinePitch, coreWidth } from "@/lib/dimensionVars";
import type { Box3Tuple, ElectrodePlate } from "@/lib/electrodes";
import { normalIndex, widthIndex, heightIndex } from "@/lib/electrodes";
import type { PShapeScaffoldParams } from "@/lib/types";

export type Vec3 = [number, number, number];

/** Identifier of a dimension — also the key its visibility toggle uses. */
export type DimId =
  | "L"
  | "W"
  | "H"
  | "hl"
  | "hp"
  | "d"
  | "plate_t"
  | "plate_w"
  | "plate_h"
  | "plate_gap";

/** Colour group.  Axis dimensions take the axis colour; details and plate
 *  dimensions get their own so they never read as a part envelope. */
export type DimTone = "x" | "y" | "z" | "detail" | "plate";

export interface DimSpec {
  id: DimId;
  /** Span start (part-frame mm).  Equal to `b` for a leader. */
  a: Vec3;
  /** Span end (part-frame mm). */
  b: Vec3;
  /** Unit direction the dimension line is pushed along, away from the part. */
  out: Vec3;
  /** Distance along `out` from the measured span to the dimension line (mm). */
  offset: number;
  /** Symbol shown in the label, e.g. `hℓ`. */
  symbol: string;
  /** Measured value (mm). */
  value: number;
  tone: DimTone;
  /** A leader points at one spot instead of measuring between two. */
  leader?: boolean;
}

/** A face badge telling the reader which side they are looking at. */
export interface SideMarker {
  id: "front" | "back" | "left" | "right" | "top" | "bottom";
  /** Anchor on the face (world mm), already pushed out along the normal. */
  at: Vec3;
  /** Outward face normal — used to fade badges that face away. */
  normal: Vec3;
  /** i18n key for the caption. */
  labelKey: string;
}

/** Which dimensions are drawn, and how far the leaders stand off. */
export interface Dim3dOptions {
  items: Record<DimId, boolean>;
  sides: boolean;
  /** Leader stand-off multiplier (1 = the tuned default). */
  spread: number;
}

export const DIM_IDS: DimId[] = [
  "L",
  "W",
  "H",
  "hl",
  "hp",
  "d",
  "plate_t",
  "plate_w",
  "plate_h",
  "plate_gap",
];

/**
 * The symbol each dimension is labelled with — notation, not prose, so it is
 * the same in every language.  Shared by the 3-D labels and the picker chips so
 * the two can never drift apart.
 */
export const DIM_SYMBOLS: Record<DimId, string> = {
  L: "L",
  W: "W",
  H: "H",
  hl: "hℓ",
  hp: "hp",
  d: "⌀d",
  plate_t: "t",
  plate_w: "Wₑ",
  plate_h: "Hₑ",
  plate_gap: "g",
};

/** Sensible starting set: the three envelope dimensions plus the layer height. */
export const DIM_DEFAULT_ITEMS: Record<DimId, boolean> = {
  L: true,
  W: true,
  H: true,
  hl: true,
  hp: true,
  d: false,
  plate_t: true,
  plate_w: false,
  plate_h: false,
  plate_gap: false,
};

const add = (p: Vec3, q: Vec3, k = 1): Vec3 => [
  p[0] + q[0] * k,
  p[1] + q[1] * k,
  p[2] + q[2] * k,
];

const EPS = 1e-6;

/**
 * Base stand-off for a dimension line: proportional to the part so it never
 * collides with the model and never flies off to infinity on a tiny one.
 */
function baseOffset(env: Box3Tuple): number {
  const dx = env.hi[0] - env.lo[0];
  const dy = env.hi[1] - env.lo[1];
  const dz = env.hi[2] - env.lo[2];
  const diag = Math.sqrt(dx * dx + dy * dy + dz * dz);
  return Math.max(1.5, diag * 0.055);
}

/**
 * Build the dimension set for a scaffold.
 *
 * `env` is the physical envelope, `plates` the silver plates as planned (may be
 * empty).  Anything the parameters make meaningless — a single-layer stack has
 * no layer height to show, a one-leg layer no pitch — is simply left out rather
 * than drawn as a zero-length span.
 */
export function buildDimensions(
  p: PShapeScaffoldParams,
  env: Box3Tuple,
  plates: ElectrodePlate[],
  opts: Dim3dOptions,
): DimSpec[] {
  const out: DimSpec[] = [];
  const k = baseOffset(env) * (opts.spread || 1);
  const fine = k * 0.55;
  const on = (id: DimId) => opts.items[id] !== false;

  const [x0, y0, z0] = env.lo;
  const [x1, y1, z1] = env.hi;
  const d = p.filament_diameter;

  // ── Envelope: length, width, height ──────────────────────────────────────
  if (on("L") && x1 - x0 > EPS) {
    out.push({
      id: "L",
      a: [x0, y0, z0],
      b: [x1, y0, z0],
      out: [0, -1, 0],
      offset: k,
      symbol: DIM_SYMBOLS.L,
      value: x1 - x0,
      tone: "x",
    });
  }
  if (on("W") && y1 - y0 > EPS) {
    out.push({
      id: "W",
      a: [x1, y0, z0],
      b: [x1, y1, z0],
      out: [1, 0, 0],
      offset: k,
      symbol: DIM_SYMBOLS.W,
      value: y1 - y0,
      tone: "y",
    });
  }
  if (on("H") && z1 - z0 > EPS) {
    out.push({
      id: "H",
      a: [x0, y0, z0],
      b: [x0, y0, z1],
      out: [-1, 0, 0],
      offset: k,
      symbol: DIM_SYMBOLS.H,
      value: z1 - z0,
      tone: "z",
    });
  }

  // ── Layer height: between the first two layer centre-lines ───────────────
  // Layer centres sit one filament radius above the envelope floor, then every
  // `hℓ` after that.
  if (on("hl") && p.layer_count > 1 && p.layer_spacing > EPS) {
    const zc = z0 + d / 2;
    out.push({
      id: "hl",
      a: [x1, y1, zc],
      b: [x1, y1, zc + p.layer_spacing],
      out: [1, 0, 0],
      offset: fine,
      symbol: DIM_SYMBOLS.hl,
      value: p.layer_spacing,
      tone: "detail",
    });
  }

  // ── Line pitch: between the first two centre-lines ───────────────────────
  // The *built* pitch, which under flush edge-fit differs from the entered one.
  // A raster's legs are pitched across X; a honeycomb's rows stack across the
  // other axis (X once the pattern is turned), so the callout follows them.
  const layout = builtLinePitch(p);
  if (on("hp") && layout.count > 1 && layout.pitch > EPS) {
    const acrossX = p.pattern !== "honeycomb" || p.honeycomb_rotate_90;
    const c0 = (acrossX ? x0 : y0) + d / 2;
    out.push({
      id: "hp",
      a: acrossX ? [c0, y0, z1] : [x0, c0, z1],
      b: acrossX ? [c0 + layout.pitch, y0, z1] : [x0, c0 + layout.pitch, z1],
      out: [0, 0, 1],
      offset: fine,
      symbol: DIM_SYMBOLS.hp,
      value: layout.pitch,
      tone: "detail",
    });
  }

  // ── Filament diameter: a leader onto the top layer's first leg ───────────
  if (on("d") && d > EPS) {
    const xc = x0 + d / 2;
    const yMid = y0 + Math.min(coreWidth(p) * 0.25, (y1 - y0) * 0.35);
    out.push({
      id: "d",
      a: [xc, yMid, z1],
      b: [xc, yMid, z1],
      out: [-0.6, -0.5, 0.62],
      offset: k * 0.9,
      symbol: DIM_SYMBOLS.d,
      value: d,
      tone: "detail",
      leader: true,
    });
  }

  // ── Silver plate ─────────────────────────────────────────────────────────
  // Measured on the first plate only: the pair is symmetric, and two identical
  // stacks of leaders would just fight for space.
  const plate = plates[0];
  if (plate) {
    const axis = p.electrode_axis ?? "y";
    const na = normalIndex(axis);
    const wa = widthIndex(axis);
    const ha = heightIndex(axis);
    const size = (ax: number) => plate.hi[ax] - plate.lo[ax];
    const corner = (pick: (ax: number) => number): Vec3 => [pick(0), pick(1), pick(2)];
    // Draw on the plate's outer face so the leaders never cross the scaffold.
    const outerFace = plate.lo[na] < env.lo[na] ? plate.lo[na] : plate.hi[na];
    const outDir: Vec3 = [0, 0, 0];
    outDir[na] = plate.lo[na] < env.lo[na] ? -1 : 1;

    if (on("plate_t") && size(na) > EPS) {
      const at = corner((ax) =>
        ax === na ? plate.lo[ax] : ax === wa ? plate.hi[ax] : plate.lo[ax],
      );
      const to = corner((ax) =>
        ax === na ? plate.hi[ax] : ax === wa ? plate.hi[ax] : plate.lo[ax],
      );
      const perp: Vec3 = [0, 0, 0];
      perp[wa] = 1;
      out.push({
        id: "plate_t",
        a: at,
        b: to,
        out: perp,
        offset: fine,
        symbol: DIM_SYMBOLS.plate_t,
        value: size(na),
        tone: "plate",
      });
    }
    if (on("plate_w") && size(wa) > EPS) {
      const at = corner((ax) =>
        ax === na ? outerFace : ax === wa ? plate.lo[ax] : plate.lo[ax],
      );
      const to = corner((ax) =>
        ax === na ? outerFace : ax === wa ? plate.hi[ax] : plate.lo[ax],
      );
      const perp: Vec3 = [0, 0, 0];
      perp[ha] = -1;
      out.push({
        id: "plate_w",
        a: at,
        b: to,
        out: perp,
        offset: fine,
        symbol: DIM_SYMBOLS.plate_w,
        value: size(wa),
        tone: "plate",
      });
    }
    if (on("plate_h") && size(ha) > EPS) {
      const at = corner((ax) =>
        ax === na ? outerFace : ax === ha ? plate.lo[ax] : plate.hi[ax],
      );
      const to = corner((ax) =>
        ax === na ? outerFace : ax === ha ? plate.hi[ax] : plate.hi[ax],
      );
      const perp: Vec3 = [0, 0, 0];
      perp[wa] = 1;
      out.push({
        id: "plate_h",
        a: at,
        b: to,
        out: perp,
        offset: fine,
        symbol: DIM_SYMBOLS.plate_h,
        value: size(ha),
        tone: "plate",
      });
    }
    // The contact gap only exists when the plate was deliberately stood off.
    const gap = p.electrode_gap ?? 0;
    if (on("plate_gap") && Math.abs(gap) > EPS) {
      const inner = plate.lo[na] < env.lo[na] ? plate.hi[na] : plate.lo[na];
      const face = plate.lo[na] < env.lo[na] ? env.lo[na] : env.hi[na];
      const at = corner((ax) => (ax === na ? inner : ax === wa ? plate.hi[ax] : plate.lo[ax]));
      const to = corner((ax) => (ax === na ? face : ax === wa ? plate.hi[ax] : plate.lo[ax]));
      const perp: Vec3 = [0, 0, 0];
      perp[ha] = -1;
      out.push({
        id: "plate_gap",
        a: at,
        b: to,
        out: perp,
        offset: fine * 1.6,
        symbol: DIM_SYMBOLS.plate_gap,
        value: gap,
        tone: "plate",
      });
    }
  }

  return out;
}

/** Face badges, pushed just clear of the envelope. */
export function buildSideMarkers(env: Box3Tuple): SideMarker[] {
  const c: Vec3 = [
    (env.lo[0] + env.hi[0]) / 2,
    (env.lo[1] + env.hi[1]) / 2,
    (env.lo[2] + env.hi[2]) / 2,
  ];
  const pad = baseOffset(env) * 0.42;
  const faces: [SideMarker["id"], Vec3, Vec3][] = [
    ["front", [c[0], env.lo[1], c[2]], [0, -1, 0]],
    ["back", [c[0], env.hi[1], c[2]], [0, 1, 0]],
    ["left", [env.lo[0], c[1], c[2]], [-1, 0, 0]],
    ["right", [env.hi[0], c[1], c[2]], [1, 0, 0]],
    ["top", [c[0], c[1], env.hi[2]], [0, 0, 1]],
    ["bottom", [c[0], c[1], env.lo[2]], [0, 0, -1]],
  ];
  return faces.map(([id, at, normal]) => ({
    id,
    at: add(at, normal, pad),
    normal,
    labelKey: `side.${id}`,
  }));
}
