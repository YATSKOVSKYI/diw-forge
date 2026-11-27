// THREE builders for the structured-lattice ANSYS pipeline.
//
// Every payload here was computed in Rust over the full-resolution lattice, so
// these functions do no field reconstruction of their own — they turn arrays
// into geometry and nothing else. That separation is the point: if the picture
// is wrong, it is wrong in one place, and the analysis kernels have tests.
//
// Layers, each independently toggled:
//   • vector glyphs   — instanced arrows on a disclosed sub-lattice
//   • streamlines     — lit tubes along field lines confined to the conductor
//   • slice plane     — the field as a real texture, not a fog of points
//   • hotspot markers — boxes around the concentrations the analysis found

import * as THREE from "three";
import { getColormap, quantize01, unitArrowGeometry, type Rgb } from "@/lib/ansysViz";
import { buildFlatArrows, FLAT_ARROW_TRIANGLES, type ArrowAnchor } from "@/lib/flatArrows";
import type { AnsysGlyphStyle, ColormapPreset } from "@/lib/types";
import { fieldSurfaceMaterial, linearizeColours, setSrgb } from "@/lib/fieldColour";
import type { GlyphData, HotspotReport, SliceData, StreamlineData, SurfaceData } from "@/lib/ansysGrid";

export interface ColorOptions {
  colormap: ColormapPreset;
  reverse: boolean;
  /** Colour-scale window. Values outside are clamped, not hidden. */
  clampMin: number;
  clampMax: number;
  logScale: boolean;
  /** Discrete colour bands, endpoints included; < 2 leaves the ramp continuous.
   *  ANSYS bands its spectrum plots, and a banded scale is the only one a
   *  reader can actually match an arrow against by eye. */
  colorLevels?: number;
}

function norm(v: number, o: ColorOptions): number {
  const { clampMin: lo, clampMax: hi, logScale: log } = o;
  if (hi <= lo) return 0.5;
  let t: number;
  if (log && lo > 0 && v > 0) {
    t = (Math.log(v) - Math.log(lo)) / (Math.log(hi) - Math.log(lo));
  } else {
    t = (v - lo) / (hi - lo);
  }
  t = Math.min(1, Math.max(0, t));
  t = quantize01(t, o.colorLevels ?? 0);
  return o.reverse ? 1 - t : t;
}

// ── Vector glyphs ────────────────────────────────────────────────────────────

export type LengthMode = "linear" | "log" | "percentile" | "fixed";

/** Where solid arrows start costing real frame time.
 *
 *  Measured, not assumed — an earlier guess here was wrong by more than an
 *  order of magnitude. Instanced arrows benchmarked on an RTX 5080 through
 *  ANGLE/D3D11 (`public/glyphbench.html`, re-runnable on any machine):
 *
 *      100k …  1M arrows   ~100 fps   (vsync-capped; the GPU is not the limit)
 *              2M arrows     85 fps
 *              4M arrows     49 fps   at 128M triangles per frame
 *
 *  So the ceiling is set where the frame rate first visibly moves, with the
 *  understanding that the real panel adds a PBR material and a transparent
 *  shell on top and will run somewhat below the bare benchmark. Line glyphs
 *  remain worth having above this, and on weaker hardware well below it. */
export const ARROW_STYLE_CEILING = 1_500_000;

export interface GlyphViewOptions extends ColorOptions {
  /** Arrow length as a fraction of the sample spacing. 1 = arrows just touch. */
  lengthScale: number;
  lengthMode: LengthMode;
  thicknessScale: number;
  headSize: number;
  colorMode: "magnitude" | "direction" | "fixed";
  fixedColor: string;
  /** Solid arrow, a two-vertex line segment, or the flat ANSYS glyph. */
  style: AnsysGlyphStyle;
  /** Colour-scale window for the per-glyph scalar. When the scalar is a feature
   *  field this is its own range, not the |J| range — they share no scale. */
  scalarMin: number;
  scalarMax: number;

  // ── Flat (ANSYS) style only ────────────────────────────────────────────────
  /** Head length as a fraction of the arrow. AEDT's own figure measures 0.30. */
  flatHeadLength?: number;
  /** Head width as a fraction of the arrow's length. Measured 0.14. */
  flatHeadWidth?: number;
  /** Shaft width as a fraction of the arrow's length. Measured 0.035. */
  flatShaftWidth?: number;
  /** Floor on the shaft width in screen pixels — AEDT's shaft is exactly one. */
  flatMinShaftPx?: number;
  flatMinHeadPx?: number;
  /** Fade the shaft toward the background, 0..1. */
  flatTailFade?: number;
  /** Where the sample point sits along the arrow. */
  flatAnchor?: ArrowAnchor;
  flatOpacity?: number;
}

/** Rank of `v` within an ascending quantile table, as 0..1.
 *
 *  Arrow length normally scales with |J|, but inside a conductor |J| spans only
 *  about a factor of two between p50 and p99 — so every arrow comes out the same
 *  length and the picture says nothing. Mapping the *rank* instead spreads the
 *  available length across the distribution that is actually present. It is a
 *  monotone re-scaling, so the ordering is still truthful; it just is not
 *  proportional, which is why the panel labels it. */
function rank01(v: number, q: number[]): number {
  const n = q.length;
  if (n < 2) return 0.5;
  if (v <= q[0]) return 0;
  if (v >= q[n - 1]) return 1;
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (q[mid] <= v) lo = mid;
    else hi = mid;
  }
  const span = q[hi] - q[lo];
  const frac = span > 0 ? (v - q[lo]) / span : 0;
  return (lo + frac) / (n - 1);
}

const _dummy = new THREE.Object3D();
const _zAxis = new THREE.Vector3(0, 0, 1);

/**
 * Instanced arrows at the sampled lattice nodes.
 *
 * Arrow length is tied to `meta.sampleSpacing` — the real physical spacing of
 * the sub-lattice — so raising density shrinks the arrows automatically and the
 * field never turns into a solid mat of overlapping glyphs. Length encodes
 * magnitude against the p99 reference, not the max, so one hot cell cannot
 * shrink every other arrow to nothing.
 */
/**
 * Draw the sampled vectors, as solid arrows or as line segments.
 *
 * The two modes carry exactly the same data — same positions, same directions,
 * same colours, same length rule. Only the primitive differs, so switching is a
 * rendering-cost decision and never changes what the picture claims.
 */
export function buildGlyphs(
  data: GlyphData,
  o: GlyphViewOptions,
): THREE.InstancedMesh | THREE.LineSegments | THREE.Mesh | null {
  if (o.style === "line") return buildLineGlyphs(data, o);
  if (o.style === "flat") return buildFlatGlyphs(data, o);
  return buildArrowGlyphs(data, o);
}

/** Arrow length as a fraction of the base length, under the chosen mode.
 *
 *  Shared by all three styles on purpose: switching how a vector is *drawn*
 *  must never change what the drawing claims about its magnitude. */
function lengthFraction(mag: number, o: GlyphViewOptions, ref: number, quantiles: number[]): number {
  switch (o.lengthMode) {
    case "fixed":
      return 1;
    case "log":
      return Math.min(1, Math.log1p(mag) / Math.log1p(ref));
    case "percentile":
      // 0.2 floor so the weakest arrows stay visible rather than vanishing.
      return 0.2 + 0.8 * rank01(mag, quantiles);
    default:
      return Math.min(1, mag / ref);
  }
}

/**
 * The ANSYS glyph: a flat, camera-facing arrow, unlit, in exactly the legend's
 * colour.
 *
 * Three triangles each against the solid arrow's ~48 — sixteen times less
 * geometry per vector, which matters because the look this reproduces depends
 * on there being enough arrows to show where the flow crowds. See
 * `lib/flatArrows.ts` for what was measured out of AEDT and why.
 */
function buildFlatGlyphs(data: GlyphData, o: GlyphViewOptions): THREE.Mesh | null {
  const n = data.meta.count;
  if (n === 0) return null;

  const baseLen = data.meta.sampleSpacing * 0.85 * o.lengthScale;
  const ref = data.meta.magnitudeP99 || 1;
  const quantiles = data.meta.magnitudeQuantiles ?? [];
  const cmap = getColormap(o.colormap);
  const fixed = new THREE.Color(o.fixedColor);
  const levels = o.colorLevels ?? 0;

  const sLo = o.scalarMin;
  const sHi = o.scalarMax;
  const scalarT = (v: number) => {
    if (!(sHi > sLo)) return 0.5;
    let t = Math.min(1, Math.max(0, (v - sLo) / (sHi - sLo)));
    t = quantize01(t, levels);
    return o.reverse ? 1 - t : t;
  };

  const positions = new Float32Array(n * 3);
  const directions = new Float32Array(n * 3);
  const lengths = new Float32Array(n);
  const colors = new Float32Array(n * 3);
  let w = 0;

  for (let i = 0; i < n; i++) {
    const jx = data.vectors[i * 3];
    const jy = data.vectors[i * 3 + 1];
    const jz = data.vectors[i * 3 + 2];
    const mag = Math.sqrt(jx * jx + jy * jy + jz * jz);
    if (mag <= 0) continue;

    const ux = jx / mag;
    const uy = jy / mag;
    const uz = jz / mag;

    let rgb: Rgb;
    if (o.colorMode === "fixed") {
      rgb = [fixed.r, fixed.g, fixed.b];
    } else if (o.colorMode === "direction") {
      rgb = [Math.abs(ux), Math.abs(uy), Math.abs(uz)];
    } else {
      const sv = data.scalars[i];
      rgb = Number.isFinite(sv) ? cmap(scalarT(sv)) : [0.45, 0.45, 0.48];
    }

    positions[w * 3] = data.positions[i * 3];
    positions[w * 3 + 1] = data.positions[i * 3 + 1];
    positions[w * 3 + 2] = data.positions[i * 3 + 2];
    directions[w * 3] = ux;
    directions[w * 3 + 1] = uy;
    directions[w * 3 + 2] = uz;
    lengths[w] = baseLen * lengthFraction(mag, o, ref, quantiles);
    colors[w * 3] = rgb[0];
    colors[w * 3 + 1] = rgb[1];
    colors[w * 3 + 2] = rgb[2];
    w++;
  }

  if (w === 0) return null;

  const mesh = buildFlatArrows(
    {
      count: w,
      positions: positions.subarray(0, w * 3),
      directions: directions.subarray(0, w * 3),
      lengths: lengths.subarray(0, w),
      colors: colors.subarray(0, w * 3),
    },
    {
      headLength: o.flatHeadLength,
      headWidth: o.flatHeadWidth,
      shaftWidth: o.flatShaftWidth,
      minShaftPx: o.flatMinShaftPx,
      minHeadPx: o.flatMinHeadPx,
      tailFade: o.flatTailFade,
      anchor: o.flatAnchor,
      opacity: o.flatOpacity ?? 1,
    },
  );
  if (mesh) mesh.name = "ansysGridGlyphFlat";
  return mesh;
}

/** Triangles a style costs per vector — for the panel's budget warnings. */
export const GLYPH_TRIANGLES: Record<AnsysGlyphStyle, number> = {
  arrow: 48,
  line: 0,
  flat: FLAT_ARROW_TRIANGLES,
};

/**
 * One line segment per vector: tail at the sample point, head along the field.
 *
 * A line cannot be tapered, so direction is carried by shading instead — the
 * tail vertex is darkened and the head left at full colour, which reads as a
 * gradient pointing the way the current flows. Two vertices per glyph is what
 * puts millions of vectors within reach.
 */
function buildLineGlyphs(data: GlyphData, o: GlyphViewOptions): THREE.LineSegments | null {
  const n = data.meta.count;
  if (n === 0) return null;

  const baseLen = data.meta.sampleSpacing * 0.9 * o.lengthScale;
  const ref = data.meta.magnitudeP99 || 1;
  const quantiles = data.meta.magnitudeQuantiles ?? [];
  const cmap = getColormap(o.colormap);
  const fixed = new THREE.Color(o.fixedColor);
  const sLo = o.scalarMin;
  const sHi = o.scalarMax;
  const scalarT = (v: number) => {
    if (!(sHi > sLo)) return 0.5;
    let t = Math.min(1, Math.max(0, (v - sLo) / (sHi - sLo)));
    t = quantize01(t, o.colorLevels ?? 0);
    return o.reverse ? 1 - t : t;
  };

  const pos = new Float32Array(n * 6);
  const col = new Float32Array(n * 6);
  let w = 0;

  for (let i = 0; i < n; i++) {
    const jx = data.vectors[i * 3];
    const jy = data.vectors[i * 3 + 1];
    const jz = data.vectors[i * 3 + 2];
    const mag = Math.sqrt(jx * jx + jy * jy + jz * jz);
    if (mag <= 0) continue;

    const frac = lengthFraction(mag, o, ref, quantiles);
    const len = baseLen * frac;

    const px = data.positions[i * 3];
    const py = data.positions[i * 3 + 1];
    const pz = data.positions[i * 3 + 2];
    const ux = jx / mag;
    const uy = jy / mag;
    const uz = jz / mag;

    let rgb: Rgb;
    if (o.colorMode === "fixed") {
      rgb = [fixed.r, fixed.g, fixed.b];
    } else if (o.colorMode === "direction") {
      rgb = [Math.abs(ux), Math.abs(uy), Math.abs(uz)];
    } else {
      const sv = data.scalars[i];
      rgb = Number.isFinite(sv) ? cmap(scalarT(sv)) : [0.45, 0.45, 0.48];
    }

    // Tail
    pos[w] = px;
    pos[w + 1] = py;
    pos[w + 2] = pz;
    col[w] = rgb[0] * 0.35;
    col[w + 1] = rgb[1] * 0.35;
    col[w + 2] = rgb[2] * 0.35;
    // Head
    pos[w + 3] = px + ux * len;
    pos[w + 4] = py + uy * len;
    pos[w + 5] = pz + uz * len;
    col[w + 3] = rgb[0];
    col[w + 4] = rgb[1];
    col[w + 5] = rgb[2];
    w += 6;
  }

  if (w === 0) return null;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(pos.subarray(0, w), 3));
  geo.setAttribute("color", new THREE.BufferAttribute(linearizeColours(col.subarray(0, w)), 3));
  const mat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: false, toneMapped: false });
  const lines = new THREE.LineSegments(geo, mat);
  lines.name = "ansysGridGlyphLines";
  lines.frustumCulled = false;
  return lines;
}

function buildArrowGlyphs(data: GlyphData, o: GlyphViewOptions): THREE.InstancedMesh | null {
  const n = data.meta.count;
  if (n === 0) return null;

  const baseLen = data.meta.sampleSpacing * 0.85 * o.lengthScale;
  const baseThick = baseLen * 0.075 * o.thicknessScale;
  const ref = data.meta.magnitudeP99 || 1;
  const quantiles = data.meta.magnitudeQuantiles ?? [];
  const cmap = getColormap(o.colormap);
  const fixed = new THREE.Color(o.fixedColor);

  // The per-glyph scalar has its own units and range; normalise against those
  // rather than the |J| window, which would map curvature onto a scale it has
  // nothing to do with.
  const sLo = o.scalarMin;
  const sHi = o.scalarMax;
  const scalarT = (v: number) => {
    if (!(sHi > sLo)) return 0.5;
    let t = (v - sLo) / (sHi - sLo);
    t = Math.min(1, Math.max(0, t));
    t = quantize01(t, o.colorLevels ?? 0);
    return o.reverse ? 1 - t : t;
  };

  const geom = unitArrowGeometry(o.headSize);
  const mat = fieldSurfaceMaterial();
  const mesh = new THREE.InstancedMesh(geom, mat, n);
  mesh.name = "ansysGridGlyphs";
  mesh.frustumCulled = false;

  const dir = new THREE.Vector3();
  const color = new THREE.Color();

  for (let i = 0; i < n; i++) {
    const jx = data.vectors[i * 3];
    const jy = data.vectors[i * 3 + 1];
    const jz = data.vectors[i * 3 + 2];
    const mag = Math.sqrt(jx * jx + jy * jy + jz * jz);
    if (mag <= 0) {
      // Zero-length instance: scale it away rather than leaving a stale matrix.
      _dummy.position.set(0, 0, 0);
      _dummy.scale.set(0, 0, 0);
      _dummy.updateMatrix();
      mesh.setMatrixAt(i, _dummy.matrix);
      continue;
    }

    dir.set(jx / mag, jy / mag, jz / mag);
    const frac = lengthFraction(mag, o, ref, quantiles);
    const len = baseLen * frac;
    // Thickness follows length so weak arrows thin out instead of becoming
    // stubby cylinders, but never vanish entirely.
    const thick = baseThick * Math.max(0.35, frac);

    _dummy.position.set(data.positions[i * 3], data.positions[i * 3 + 1], data.positions[i * 3 + 2]);
    _dummy.quaternion.setFromUnitVectors(_zAxis, dir);
    _dummy.scale.set(thick, thick, Math.max(len, 1e-5));
    _dummy.updateMatrix();
    mesh.setMatrixAt(i, _dummy.matrix);

    let rgb: Rgb;
    if (o.colorMode === "fixed") {
      rgb = [fixed.r, fixed.g, fixed.b];
    } else if (o.colorMode === "direction") {
      rgb = [Math.abs(dir.x), Math.abs(dir.y), Math.abs(dir.z)];
    } else {
      const s = data.scalars[i];
      rgb = Number.isFinite(s) ? cmap(scalarT(s)) : [0.45, 0.45, 0.48];
    }
    setSrgb(color, rgb);
    mesh.setColorAt(i, color);
  }

  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  return mesh;
}

// ── Streamlines ──────────────────────────────────────────────────────────────

export interface StreamlineViewOptions extends ColorOptions {
  /** Tube radius in mm. */
  radius: number;
  colorMode: "magnitude" | "fixed";
  fixedColor: string;
  animate: boolean;
}

export interface StreamlineObject {
  object: THREE.Mesh;
  flow: { uniforms: { uTime: { value: number } } };
}

/**
 * Loft each traced polyline into a lit tube, all merged into one mesh.
 *
 * The vertices come straight from the Rust integrator, so no resampling or
 * smoothing happens here that could push a line off the path it actually
 * followed; the Catmull-Rom pass only adds tube cross-sections between existing
 * points.
 */
/** Ceiling on the geometry one streamline layer may allocate.
 *
 *  Every tube costs `(tubular+1) * (radial+1)` vertices, so the cost is
 *  quadratic in the two sliders that look independent — seed count and line
 *  length. At the seed slider's maximum the old code asked for 14 million
 *  vertices and accumulated them in plain `number[]`, which is eight bytes and
 *  a boxing allowance per component: several gigabytes, on top of one throwaway
 *  `TubeGeometry` per line. That does not throw — it kills the WebView renderer,
 *  and a dead renderer takes the window with it silently: no Rust panic, no
 *  Windows event, just a program that "vanishes".
 *
 *  Three million vertices is roughly 50 MB of packed float data and renders
 *  comfortably. */
const STREAMLINE_VERTEX_BUDGET = 3_000_000;

export interface StreamlineBuildReport {
  linesDrawn: number;
  linesRequested: number;
  vertices: number;
  radialSegments: number;
  /** True when the budget forced a coarser tube or dropped lines. */
  reduced: boolean;
}

/**
 * Loft each traced polyline into a lit tube, all merged into one mesh.
 *
 * The vertices come straight from the Rust integrator, so no resampling or
 * smoothing happens here that could push a line off the path it actually
 * followed; the Catmull-Rom pass only adds tube cross-sections between existing
 * points.
 *
 * Geometry is bounded (see `STREAMLINE_VERTEX_BUDGET`) by first coarsening the
 * cross-section, then, if that is not enough, by drawing fewer lines — and the
 * report says which happened, because a picture showing half the lines you
 * asked for must not look like a picture showing all of them.
 */
export function buildStreamlines(
  data: StreamlineData,
  o: StreamlineViewOptions,
): (StreamlineObject & { report: StreamlineBuildReport }) | null {
  if (data.meta.lineCount === 0) return null;

  // Plan the tessellation before allocating anything.
  const counts = data.counts;
  const tubularOf = (n: number, scale: number) =>
    Math.min(400, Math.max(3, Math.floor(n * scale)));

  let radial = 6;
  let scale = 0.8;
  let usable = data.meta.lineCount;

  const vertsFor = (rad: number, sc: number, lines: number) => {
    let v = 0;
    for (let i = 0; i < lines; i++) {
      const c = counts[i];
      if (c < 2) continue;
      v += (tubularOf(c, sc) + 1) * (rad + 1);
    }
    return v;
  };

  let verts = vertsFor(radial, scale, usable);
  let reduced = false;

  // A thin tube reads fine with fewer sides, so spend that before dropping data.
  for (const [r, sc] of [
    [6, 0.8],
    [5, 0.6],
    [4, 0.45],
    [3, 0.3],
  ] as const) {
    radial = r;
    scale = sc;
    verts = vertsFor(radial, scale, usable);
    if (verts <= STREAMLINE_VERTEX_BUDGET) break;
    reduced = true;
  }

  // Still over: keep whole lines until the budget runs out.
  if (verts > STREAMLINE_VERTEX_BUDGET) {
    let acc = 0;
    let keep = 0;
    for (let i = 0; i < data.meta.lineCount; i++) {
      const c = counts[i];
      if (c < 2) continue;
      const cost = (tubularOf(c, scale) + 1) * (radial + 1);
      if (acc + cost > STREAMLINE_VERTEX_BUDGET) break;
      acc += cost;
      keep = i + 1;
    }
    usable = keep;
    verts = acc;
    reduced = true;
  }

  if (verts === 0) return null;

  const cmap = getColormap(o.colormap);
  const fixed = new THREE.Color(o.fixedColor);

  // Packed buffers, sized exactly. `number[]` here costs eight bytes and a
  // boxing allowance per component, which is what made the old path fatal.
  const positions = new Float32Array(verts * 3);
  const colors = new Float32Array(verts * 3);
  const params = new Float32Array(verts);
  const indices: number[] = [];
  let vhead = 0;
  let cursor = 0;
  let linesDrawn = 0;

  for (let li = 0; li < data.meta.lineCount; li++) {
    const count = counts[li];
    if (li >= usable) break;
    if (count < 2) {
      cursor += count;
      continue;
    }

    const pts: THREE.Vector3[] = new Array(count);
    for (let i = 0; i < count; i++) {
      const b = (cursor + i) * 3;
      pts[i] = new THREE.Vector3(data.positions[b], data.positions[b + 1], data.positions[b + 2]);
    }

    const curve = new THREE.CatmullRomCurve3(pts, false, "centripetal");
    const tubular = tubularOf(count, scale);
    const tube = new THREE.TubeGeometry(curve, tubular, o.radius, radial, false);
    const tp = tube.getAttribute("position");
    const base = vhead;

    let ok = tp.count > 0 && vhead + tp.count <= verts;
    if (ok) {
      for (let i = 0; i < tp.count; i++) {
        const x = tp.getX(i);
        if (!Number.isFinite(x)) {
          ok = false;
          break;
        }
        const w = (base + i) * 3;
        positions[w] = x;
        positions[w + 1] = tp.getY(i);
        positions[w + 2] = tp.getZ(i);

        const ring = Math.floor(i / (radial + 1));
        const t = tubular > 0 ? ring / tubular : 0;
        params[base + i] = t;

        let rgb: Rgb;
        if (o.colorMode === "fixed") {
          rgb = [fixed.r, fixed.g, fixed.b];
        } else {
          // Magnitude at the nearest traced vertex — the value the integrator
          // actually saw there, not a re-interpolation.
          const k = Math.min(count - 1, Math.round(t * (count - 1)));
          rgb = cmap(norm(data.magnitudes[cursor + k], o));
        }
        colors[w] = rgb[0];
        colors[w + 1] = rgb[1];
        colors[w + 2] = rgb[2];
      }
    }

    if (ok) {
      const idx = tube.getIndex();
      if (idx) {
        for (let i = 0; i < idx.count; i++) indices.push(base + idx.getX(i));
      }
      vhead += tp.count;
      linesDrawn++;
    }
    tube.dispose();
    cursor += count;
  }

  if (vhead === 0 || indices.length === 0) return null;

  const geo = new THREE.BufferGeometry();
  // `vhead` can land below the plan when a tube comes back degenerate.
  geo.setAttribute("position", new THREE.BufferAttribute(positions.subarray(0, vhead * 3), 3));
  geo.setAttribute("color", new THREE.BufferAttribute(linearizeColours(colors.subarray(0, vhead * 3)), 3));
  geo.setAttribute("aParam", new THREE.BufferAttribute(params.subarray(0, vhead), 1));
  geo.setIndex(indices);
  geo.computeVertexNormals();

  const uniforms = { uTime: { value: 0 }, uAnimate: { value: o.animate ? 1 : 0 } };
  const mat = fieldSurfaceMaterial({ vertexColors: true });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = uniforms.uTime;
    shader.uniforms.uAnimate = uniforms.uAnimate;
    shader.vertexShader =
      "attribute float aParam;\nvarying float vParam;\n" +
      shader.vertexShader.replace("#include <begin_vertex>", "#include <begin_vertex>\n  vParam = aParam;");
    shader.fragmentShader =
      "uniform float uTime;\nuniform float uAnimate;\nvarying float vParam;\n" +
      shader.fragmentShader.replace(
        "#include <dithering_fragment>",
        "#include <dithering_fragment>\n  if (uAnimate > 0.5) {\n    float pulse = fract(vParam * 6.0 - uTime * 1.5);\n    float glow = smoothstep(0.85, 1.0, pulse);\n    gl_FragColor.rgb += glow * 0.9;\n  }",
      );
  };

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = "ansysGridStreamlines";
  mesh.frustumCulled = false;
  return {
    object: mesh,
    flow: { uniforms },
    report: {
      linesDrawn,
      linesRequested: data.meta.lineCount,
      vertices: vhead,
      radialSegments: radial,
      reduced,
    },
  };
}

// ── Slice plane ──────────────────────────────────────────────────────────────

/**
 * The slice as a real image: one texel per sampled point, coloured by the
 * colormap, with the conductor outline carried in alpha.
 *
 * Alpha comes from the same `occupancy >= 0.5` level set the rest of the
 * pipeline uses, ramped over the half-cell either side so the edge is
 * anti-aliased rather than stair-stepped. Texels outside the conductor are
 * fully transparent — never coloured as if they held a value.
 */
export function buildSlicePlane(data: SliceData, o: ColorOptions): THREE.Mesh | null {
  const { nu, nv } = data.meta;
  if (nu < 2 || nv < 2) return null;

  const cmap = getColormap(o.colormap);
  const rgba = new Uint8Array(nu * nv * 4);
  for (let i = 0; i < nu * nv; i++) {
    const s = data.scalars[i];
    const occ = data.occupancy[i];
    if (!Number.isFinite(s) || occ < 0.5) {
      rgba[i * 4 + 3] = 0;
      continue;
    }
    const [r, g, b] = cmap(norm(s, o));
    rgba[i * 4] = Math.round(r * 255);
    rgba[i * 4 + 1] = Math.round(g * 255);
    rgba[i * 4 + 2] = Math.round(b * 255);
    // Fade the outermost half-cell so the boundary reads as a smooth edge.
    rgba[i * 4 + 3] = Math.round(255 * Math.min(1, (occ - 0.5) / 0.25 + 0.25));
  }

  const tex = new THREE.DataTexture(rgba, nu, nv, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace; // colormap bytes are sRGB, like the bar
  tex.needsUpdate = true;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;

  // The plane spans (nu-1)*|du| by (nv-1)*|dv| starting at `origin`.
  const du = new THREE.Vector3(...data.meta.du).multiplyScalar(nu - 1);
  const dv = new THREE.Vector3(...data.meta.dv).multiplyScalar(nv - 1);
  const geo = new THREE.PlaneGeometry(du.length(), dv.length());

  const mat = new THREE.MeshBasicMaterial({
    map: tex,
    toneMapped: false,
    transparent: true,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = "ansysGridSlice";
  mesh.frustumCulled = false;

  // PlaneGeometry lies in XY centred on the origin; move it onto the sampled
  // plane by aligning its axes with du/dv.
  const uHat = du.clone().normalize();
  const vHat = dv.clone().normalize();
  const nHat = new THREE.Vector3().crossVectors(uHat, vHat).normalize();
  const basis = new THREE.Matrix4().makeBasis(uHat, vHat, nHat);
  mesh.quaternion.setFromRotationMatrix(basis);
  mesh.position
    .set(...data.meta.origin)
    .add(du.clone().multiplyScalar(0.5))
    .add(dv.clone().multiplyScalar(0.5));

  return mesh;
}

// ── The solved body ──────────────────────────────────────────────────────────

export type ShellStyle = "ghost" | "solid";
export type ShellColorSource = "fixed" | "field";

export interface ShellViewOptions extends ColorOptions {
  style: ShellStyle;
  colorSource: ShellColorSource;
  fixedColor: string;
  /** Face-on opacity, 0..1. */
  opacity: number;
  /** How much the silhouette firms up relative to face-on. Ghost style only. */
  rimStrength: number;
}

/** Colour for a vertex whose scalar is NaN — the mask resolved no solid there,
 *  so it gets a neutral grey rather than a value the data does not have. */
const NO_DATA: [number, number, number] = [0.45, 0.45, 0.48];

/**
 * The conductor shell: the body ANSYS actually solved on, drawn so the flow
 * inside it stays readable.
 *
 * "Ghost" style is the one that makes this work. A uniformly translucent solid
 * either hides the streamlines or dissolves into a haze with no readable form;
 * modulating alpha by a Fresnel term instead keeps the surface nearly clear
 * where you look straight through it and firm at grazing angles, so the
 * silhouette and the filament roundness read while the interior stays open.
 * `depthWrite` is off and `renderOrder` is late, so the opaque arrows and tubes
 * inside are composited underneath rather than being depth-rejected.
 */
export function buildConductorShell(data: SurfaceData, o: ShellViewOptions): THREE.Mesh | null {
  if (data.meta.triangleCount === 0) return null;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(data.positions, 3));
  geo.setAttribute("normal", new THREE.BufferAttribute(data.normals, 3));
  geo.setIndex(new THREE.BufferAttribute(data.indices, 1));

  const cmap = getColormap(o.colormap);
  const fixed = new THREE.Color(o.fixedColor);
  const colors = new Float32Array(data.meta.vertexCount * 3);
  for (let i = 0; i < data.meta.vertexCount; i++) {
    let rgb: Rgb;
    if (o.colorSource === "fixed") {
      rgb = [fixed.r, fixed.g, fixed.b];
    } else {
      const s = data.scalars[i];
      rgb = Number.isFinite(s) ? cmap(norm(s, o)) : NO_DATA;
    }
    colors[i * 3] = rgb[0];
    colors[i * 3 + 1] = rgb[1];
    colors[i * 3 + 2] = rgb[2];
  }
  geo.setAttribute("color", new THREE.BufferAttribute(linearizeColours(colors), 3));
  geo.computeBoundingSphere();

  const ghost = o.style === "ghost";
  const opacity = Math.min(1, Math.max(0, o.opacity));
  const mat = fieldSurfaceMaterial({
    vertexColors: true,
    transparent: opacity < 0.999 || ghost,
    opacity,
    side: THREE.DoubleSide,
    depthWrite: !(opacity < 0.999 || ghost),
  });

  if (ghost) {
    const rim = { value: Math.max(0, o.rimStrength) };
    const base = { value: opacity };
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uRim = rim;
      shader.uniforms.uBase = base;
      shader.vertexShader = `varying vec3 vWorldNormal;
varying vec3 vViewDir;
${shader.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
  vWorldNormal = normalize(mat3(modelMatrix) * objectNormal);
  vViewDir = normalize(cameraPosition - (modelMatrix * vec4(transformed, 1.0)).xyz);`,
      )}`;
      shader.fragmentShader = `uniform float uRim;
uniform float uBase;
varying vec3 vWorldNormal;
varying vec3 vViewDir;
${shader.fragmentShader.replace(
        "#include <dithering_fragment>",
        `#include <dithering_fragment>
  float facing = abs(dot(normalize(vWorldNormal), normalize(vViewDir)));
  float fres = pow(1.0 - facing, 2.5);
  gl_FragColor.a = clamp(uBase + uRim * fres, 0.0, 1.0);`,
      )}`;
    };
  }

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = "ansysConductorShell";
  mesh.frustumCulled = false;
  // Draw after the opaque field layers so they show through rather than being
  // hidden behind the shell's own fragments.
  mesh.renderOrder = 10;
  return mesh;
}

/**
 * The CAD body, drawn with the same shading as the mask shell.
 *
 * Deliberately shares `ShellViewOptions` and the ghost/solid treatment: the two
 * are alternative renderings of the same object, and giving the CAD its own
 * look would make a change of geometry read as a change of result. Colouring by
 * field is not offered here — the CAD carries no field values of its own, and
 * sampling them onto it would quietly reintroduce the interpolation this whole
 * pipeline exists to avoid.
 */
export function buildStepBody(
  data: { positions: Float32Array; normals: Float32Array; indices: Uint32Array },
  o: Pick<ShellViewOptions, "style" | "fixedColor" | "opacity" | "rimStrength">,
): THREE.Mesh | null {
  if (data.indices.length === 0) return null;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.BufferAttribute(data.positions, 3));
  if (data.normals.length === data.positions.length) {
    geo.setAttribute("normal", new THREE.BufferAttribute(data.normals, 3));
  }
  geo.setIndex(new THREE.BufferAttribute(data.indices, 1));
  if (data.normals.length !== data.positions.length) geo.computeVertexNormals();
  geo.computeBoundingSphere();

  const ghost = o.style === "ghost";
  const opacity = Math.min(1, Math.max(0, o.opacity));
  const mat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(o.fixedColor),
    roughness: ghost ? 0.35 : 0.55,
    metalness: 0.0,
    transparent: opacity < 0.999 || ghost,
    opacity,
    side: THREE.DoubleSide,
    depthWrite: !(opacity < 0.999 || ghost),
  });

  if (ghost) {
    const rim = { value: Math.max(0, o.rimStrength) };
    const base = { value: opacity };
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uRim = rim;
      shader.uniforms.uBase = base;
      shader.vertexShader = `varying vec3 vWorldNormal;
varying vec3 vViewDir;
${shader.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
  vWorldNormal = normalize(mat3(modelMatrix) * objectNormal);
  vViewDir = normalize(cameraPosition - (modelMatrix * vec4(transformed, 1.0)).xyz);`,
      )}`;
      shader.fragmentShader = `uniform float uRim;
uniform float uBase;
varying vec3 vWorldNormal;
varying vec3 vViewDir;
${shader.fragmentShader.replace(
        "#include <dithering_fragment>",
        `#include <dithering_fragment>
  float facing = abs(dot(normalize(vWorldNormal), normalize(vViewDir)));
  float fres = pow(1.0 - facing, 2.5);
  gl_FragColor.a = clamp(uBase + uRim * fres, 0.0, 1.0);`,
      )}`;
    };
  }

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = "ansysStepBody";
  mesh.frustumCulled = false;
  mesh.renderOrder = 10;
  return mesh;
}

// ── Hotspot markers ──────────────────────────────────────────────────────────

/**
 * A wireframe box around each concentration the analysis reported.
 *
 * Boxes rather than blobs: the box is the cluster's actual bounding box, so its
 * size is a fact from the data rather than a decorative radius.
 */
export function buildHotspotMarkers(report: HotspotReport, color = "#ff3b30"): THREE.Group | null {
  if (report.clusters.length === 0) return null;
  const group = new THREE.Group();
  group.name = "ansysGridHotspots";

  const mat = new THREE.LineBasicMaterial({ color: new THREE.Color(color), transparent: true, opacity: 0.9 });
  for (const c of report.clusters) {
    const sx = Math.max(c.bboxMax[0] - c.bboxMin[0], 1e-3);
    const sy = Math.max(c.bboxMax[1] - c.bboxMin[1], 1e-3);
    const sz = Math.max(c.bboxMax[2] - c.bboxMin[2], 1e-3);
    const box = new THREE.BoxGeometry(sx, sy, sz);
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(box), mat);
    edges.position.set(
      (c.bboxMin[0] + c.bboxMax[0]) / 2,
      (c.bboxMin[1] + c.bboxMax[1]) / 2,
      (c.bboxMin[2] + c.bboxMax[2]) / 2,
    );
    edges.frustumCulled = false;
    box.dispose();
    group.add(edges);
  }
  return group;
}

// ── Disposal ─────────────────────────────────────────────────────────────────

/** Release GPU buffers for anything this module built. */
export function disposeObject(obj: THREE.Object3D | null) {
  if (!obj) return;
  obj.traverse((o) => {
    const any = o as THREE.Mesh & { geometry?: THREE.BufferGeometry; material?: THREE.Material | THREE.Material[] };
    any.geometry?.dispose?.();
    const m = any.material;
    if (Array.isArray(m)) m.forEach((x) => x.dispose());
    else if (m) {
      const map = (m as THREE.MeshBasicMaterial).map;
      map?.dispose?.();
      m.dispose();
    }
  });
}
