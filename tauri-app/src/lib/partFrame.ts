/**
 * The part's own frame — the one place that answers "which way does L point?".
 *
 * `L`, `W` and `H` are properties of the **part**, not of the world.  The
 * generator always lays the length along local +X, the width along local +Y and
 * the layer stack along local +Z, and every parameter in
 * `PShapeScaffoldParams` is written in that frame: `structure_length` is an X
 * span, `electrode_axis: "y"` names a width face, `layer_spacing` climbs Z.
 *
 * The `rx / ry / rz / xy / place_on_bed` transform is **not** part of that
 * frame.  It is a *placement*: where the part is put on the bed for viewing,
 * printing and export.  Turning a part a quarter turn changes nothing about the
 * part — its length is still its length — it only changes which world axis that
 * length happens to run along.
 *
 * Before this module the two frames were conflated: a dimension called `L` was
 * simply "the world-X span", so as soon as the part was turned 90° the figure
 * annotations read the width as the length and vice versa, and the kernel was
 * handed `structure_length` for a body whose length now ran along world Y.
 * Anything that *names* a dimension must measure in the part frame and only map
 * into world space to draw; anything that hands an axis-bound parameter to code
 * working on placed geometry must map it through {@link placedStructureSpans} /
 * {@link placedElectrodeAxis}.
 *
 * The module is deliberately free of three.js so it stays testable and usable
 * from the pure layout code; {@link Mat4} is laid out column-major, exactly like
 * `THREE.Matrix4.elements`, so `new THREE.Matrix4().fromArray(m)` works.
 */

import type { ElectrodeAxis, TransformState } from "@/lib/types";

export type Vec3 = [number, number, number];
export interface Box3 { min: Vec3; max: Vec3 }

/** A 4x4 matrix, column-major — `THREE.Matrix4.elements` order. */
export type Mat4 = number[];

/** The part's own axes, in the order the parameters are written in. */
export type PartAxis = "L" | "W" | "H";

export const PART_AXES: readonly PartAxis[] = ["L", "W", "H"];

/** Local axis index each part axis runs along: L→X, W→Y, H→Z. */
export const PART_AXIS_INDEX: Record<PartAxis, 0 | 1 | 2> = { L: 0, W: 1, H: 2 };

export const IDENTITY4: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** A direction component this close to 0 or ±1 counts as exactly that. */
const AXIS_EPS = 1e-6;

// ── Small matrix algebra ────────────────────────────────────────────────────

/** `a · b`, both column-major. */
export function multiply(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16);
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) sum += a[k * 4 + row] * b[col * 4 + k];
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

export function translation(t: Vec3): Mat4 {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, t[0], t[1], t[2], 1];
}

/** Map a point through `m`. */
export function applyMat4(m: Mat4, p: Vec3): Vec3 {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
}

/** Map a direction through `m` — translation ignored. */
export function applyMat4Dir(m: Mat4, v: Vec3): Vec3 {
  return [
    m[0] * v[0] + m[4] * v[1] + m[8] * v[2],
    m[1] * v[0] + m[5] * v[1] + m[9] * v[2],
    m[2] * v[0] + m[6] * v[1] + m[10] * v[2],
  ];
}

/**
 * AABB of `box` mapped through `m`.
 *
 * Exact whenever `m` keeps the part axis-aligned (every quarter turn); a
 * conservative over-estimate at any other angle, the way a bounding box always
 * is.
 */
export function transformBox(m: Mat4, box: Box3): Box3 {
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const x of [box.min[0], box.max[0]]) {
    for (const y of [box.min[1], box.max[1]]) {
      for (const z of [box.min[2], box.max[2]]) {
        const p = applyMat4(m, [x, y, z]);
        for (let i = 0; i < 3; i += 1) {
          if (p[i] < min[i]) min[i] = p[i];
          if (p[i] > max[i]) max[i] = p[i];
        }
      }
    }
  }
  return { min, max };
}

/** Inverse of a rigid transform (rotation + translation only). */
export function invertRigid(m: Mat4): Mat4 {
  const r: Mat4 = [
    m[0], m[4], m[8], 0,
    m[1], m[5], m[9], 0,
    m[2], m[6], m[10], 0,
    0, 0, 0, 1,
  ];
  const t = applyMat4Dir(r, [m[12], m[13], m[14]]);
  r[12] = -t[0];
  r[13] = -t[1];
  r[14] = -t[2];
  return r;
}

export function boxCenter(b: Box3): Vec3 {
  return [
    (b.min[0] + b.max[0]) * 0.5,
    (b.min[1] + b.max[1]) * 0.5,
    (b.min[2] + b.max[2]) * 0.5,
  ];
}

// ── The placement ───────────────────────────────────────────────────────────

const deg = (d: number) => (d * Math.PI) / 180;

/**
 * Rotation part→world, `Rz · Ry · Rx` — the order the transform panel's three
 * angles have always composed in.  It lives here and nowhere else: the viewport
 * and the toolpath rewriter used to spell it out separately, which is exactly
 * how two views of one part drift apart.
 */
export function placementRotation(t: TransformState): Mat4 {
  const cx = Math.cos(deg(t.rx)), sx = Math.sin(deg(t.rx));
  const cy = Math.cos(deg(t.ry)), sy = Math.sin(deg(t.ry));
  const cz = Math.cos(deg(t.rz)), sz = Math.sin(deg(t.rz));
  const rotX: Mat4 = [1, 0, 0, 0, 0, cx, sx, 0, 0, -sx, cx, 0, 0, 0, 0, 1];
  const rotY: Mat4 = [cy, 0, -sy, 0, 0, 1, 0, 0, sy, 0, cy, 0, 0, 0, 0, 1];
  const rotZ: Mat4 = [cz, sz, 0, 0, -sz, cz, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  return multiply(rotZ, multiply(rotY, rotX));
}

/**
 * The full part→world placement: turn about `pivot`, then drop the result onto
 * the bed and park it where `xy` asks.
 *
 * `box` is the part's own envelope — the thing being placed.  `pivot` defaults
 * to its centre; the toolpath rewriter passes the centre it already carries so
 * its numbers stay what they were.  `lift` raises the bed plane (the substrate
 * slab) and applies only while `place_on_bed` is on, matching the viewport.
 */
export function placementMatrix(
  t: TransformState,
  box: Box3,
  opts: { pivot?: Vec3; lift?: number } = {},
): Mat4 {
  const pivot = opts.pivot ?? boxCenter(box);
  const lift = opts.lift ?? 0;

  const aboutPivot = multiply(
    translation(pivot),
    multiply(placementRotation(t), translation([-pivot[0], -pivot[1], -pivot[2]])),
  );
  const turned = transformBox(aboutPivot, box);

  const tx = t.xy === "center"
    ? -(turned.min[0] + turned.max[0]) * 0.5
    : t.xy === "corner" ? -turned.min[0] : 0;
  const ty = t.xy === "center"
    ? -(turned.min[1] + turned.max[1]) * 0.5
    : t.xy === "corner" ? -turned.min[1] : 0;
  const tz = t.place_on_bed ? -turned.min[2] + lift : 0;

  return multiply(translation([tx, ty, tz]), aboutPivot);
}

/** True when the placement leaves the part unturned. */
export function isUnrotated(t: TransformState): boolean {
  return t.rx === 0 && t.ry === 0 && t.rz === 0;
}

// ── Which world axis is which part axis ─────────────────────────────────────

/** Unit world direction the part's `axis` currently points along. */
export function partAxisDirection(t: TransformState, axis: PartAxis): Vec3 {
  const r = placementRotation(t);
  const i = PART_AXIS_INDEX[axis];
  return [r[i * 4], r[i * 4 + 1], r[i * 4 + 2]];
}

/**
 * The world axis a part axis lands on, or `null` when the placement turned the
 * part off the world axes (any angle that is not a quarter turn).
 *
 * `null` is not a failure — it is the honest answer that "the world-X span" has
 * stopped being a dimension of the part at all, and it is what tells the callers
 * that hand axis-bound numbers to the kernel to fall back to measuring.
 */
export function partToWorldAxis(
  t: TransformState,
  axis: PartAxis,
): { index: 0 | 1 | 2; sign: 1 | -1 } | null {
  const d = partAxisDirection(t, axis);
  let index: 0 | 1 | 2 | null = null;
  for (let i = 0; i < 3; i += 1) {
    const a = Math.abs(d[i]);
    if (a > 1 - AXIS_EPS) index = i as 0 | 1 | 2;
    else if (a > AXIS_EPS) return null;
  }
  if (index === null) return null;
  return { index, sign: d[index] > 0 ? 1 : -1 };
}

/** True when every part axis still lies along a world axis. */
export function isAxisAligned(t: TransformState): boolean {
  return PART_AXES.every((a) => partToWorldAxis(t, a) !== null);
}

/** The part axis that currently runs along world axis `index`, if any. */
export function partAxisAlongWorld(
  t: TransformState,
  index: 0 | 1 | 2,
): PartAxis | null {
  for (const a of PART_AXES) {
    if (partToWorldAxis(t, a)?.index === index) return a;
  }
  return null;
}

// ── Axis-bound parameters, expressed in the placed frame ────────────────────

/**
 * `structure_length` / `structure_width` as the **kernel** must read them for a
 * body that has already been placed.
 *
 * The kernel treats them as "the structural span along world X / world Y,
 * anchored at the origin" (`contact_faces`, `build_trim_planes` in
 * `crates/brep/src`): it is how the electrode plates find the real contact faces
 * and how the trim planes are anchored.  That reading only holds while the part
 * is corner-placed and still axis-aligned, so anything else returns `0` — the
 * value the kernel documents as "measure it off the toolpath instead", which is
 * a right answer rather than a confidently wrong one.
 */
export function placedStructureSpans(
  t: TransformState,
  spans: Record<PartAxis, number>,
): { length: number; width: number } {
  // The kernel anchors its reference faces at 0, so only a corner placement can
  // be described by a single span at all.
  if (t.xy !== "corner" || !isAxisAligned(t)) return { length: 0, width: 0 };
  const alongX = partAxisAlongWorld(t, 0);
  const alongY = partAxisAlongWorld(t, 1);
  return {
    length: alongX ? spans[alongX] : 0,
    width: alongY ? spans[alongY] : 0,
  };
}

/**
 * The part's envelope box as the **kernel** must read it for a body that has
 * already been placed: its extent along world X and Y and the world position
 * of its low corner.
 *
 * `place` is the map the placement applied to the toolpath
 * (`toolpathPlacement` in `transform.ts`); the box is sent through the same
 * map, so the trim planes and the electrode plates are anchored to where the
 * part really is, for a corner, a centred or an untouched placement alike.
 * A part turned off the quarter turns has no axis-aligned box: the spans come
 * back as `0`, which the kernel documents as "measure the body instead".
 */
export function placedStructureBox(
  t: TransformState,
  spans: Record<PartAxis, number>,
  place: (p: Vec3) => Vec3,
): { length: number; width: number; origin: [number, number] } {
  if (!isAxisAligned(t)) return { length: 0, width: 0, origin: [0, 0] };
  const min: Vec3 = [Infinity, Infinity, Infinity];
  const max: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (const x of [0, spans.L]) {
    for (const y of [0, spans.W]) {
      for (const z of [0, spans.H]) {
        const q = place([x, y, z]);
        for (let i = 0; i < 3; i += 1) {
          min[i] = Math.min(min[i], q[i]);
          max[i] = Math.max(max[i], q[i]);
        }
      }
    }
  }
  return {
    length: max[0] - min[0],
    width: max[1] - min[1],
    origin: [min[0], min[1]],
  };
}

/** Part axis letter to the part axis it names: x→L, y→W, z→H. */
const AXIS_LETTER_TO_PART: Record<ElectrodeAxis, PartAxis> = { x: "L", y: "W", z: "H" };
const WORLD_INDEX_TO_LETTER: readonly ElectrodeAxis[] = ["x", "y", "z"];

/**
 * `electrode_axis` as the kernel must read it for placed geometry.
 *
 * The setting names a *part* face ("the width faces"); the kernel builds plates
 * on a *world* axis.  Off the quarter turns no world axis names the same pair of
 * faces, so the value passes through unchanged — plates on a freely-turned part
 * are wrong either way, and silently picking a different face would only hide
 * it.
 */
export function placedElectrodeAxis(
  t: TransformState,
  axis: ElectrodeAxis,
): ElectrodeAxis {
  const mapped = partToWorldAxis(t, AXIS_LETTER_TO_PART[axis]);
  return mapped ? WORLD_INDEX_TO_LETTER[mapped.index] : axis;
}
