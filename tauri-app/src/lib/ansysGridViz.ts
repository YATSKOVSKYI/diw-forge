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
import { getColormap, unitArrowGeometry, type Rgb } from "@/lib/ansysViz";
import type { ColormapPreset } from "@/lib/types";
import type { GlyphData, HotspotReport, SliceData, StreamlineData, SurfaceData } from "@/lib/ansysGrid";

export interface ColorOptions {
  colormap: ColormapPreset;
  reverse: boolean;
  /** Colour-scale window. Values outside are clamped, not hidden. */
  clampMin: number;
  clampMax: number;
  logScale: boolean;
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
  return o.reverse ? 1 - t : t;
}

// ── Vector glyphs ────────────────────────────────────────────────────────────

export type LengthMode = "linear" | "log" | "percentile" | "fixed";

export interface GlyphViewOptions extends ColorOptions {
  /** Arrow length as a fraction of the sample spacing. 1 = arrows just touch. */
  lengthScale: number;
  lengthMode: LengthMode;
  thicknessScale: number;
  headSize: number;
  colorMode: "magnitude" | "direction" | "fixed";
  fixedColor: string;
  /** Colour-scale window for the per-glyph scalar. When the scalar is a feature
   *  field this is its own range, not the |J| range — they share no scale. */
  scalarMin: number;
  scalarMax: number;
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
export function buildGlyphs(data: GlyphData, o: GlyphViewOptions): THREE.InstancedMesh | null {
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
    return o.reverse ? 1 - t : t;
  };

  const geom = unitArrowGeometry(o.headSize);
  const mat = new THREE.MeshStandardMaterial({ roughness: 0.5, metalness: 0.05 });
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
    let frac: number;
    switch (o.lengthMode) {
      case "fixed":
        frac = 1;
        break;
      case "log":
        frac = Math.min(1, Math.log1p(mag) / Math.log1p(ref));
        break;
      case "percentile":
        // 0.2 floor so the weakest arrows stay visible rather than vanishing.
        frac = 0.2 + 0.8 * rank01(mag, quantiles);
        break;
      default:
        frac = Math.min(1, mag / ref);
    }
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
    color.setRGB(rgb[0], rgb[1], rgb[2]);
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
export function buildStreamlines(
  data: StreamlineData,
  o: StreamlineViewOptions,
): StreamlineObject | null {
  if (data.meta.lineCount === 0) return null;

  const cmap = getColormap(o.colormap);
  const fixed = new THREE.Color(o.fixedColor);
  const radialSegments = 6;

  const positions: number[] = [];
  const colors: number[] = [];
  const params: number[] = [];
  const indices: number[] = [];
  let vbase = 0;
  let cursor = 0;

  for (let li = 0; li < data.meta.lineCount; li++) {
    const count = data.counts[li];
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
    const tubular = Math.min(400, Math.max(4, Math.floor(count * 0.8)));
    const tube = new THREE.TubeGeometry(curve, tubular, o.radius, radialSegments, false);
    const tp = tube.getAttribute("position");

    let ok = true;
    for (let i = 0; i < tp.count; i++) {
      const x = tp.getX(i);
      if (!Number.isFinite(x)) {
        ok = false;
        break;
      }
      positions.push(x, tp.getY(i), tp.getZ(i));
      const ring = Math.floor(i / (radialSegments + 1));
      const t = tubular > 0 ? ring / tubular : 0;
      params.push(t);

      let rgb: Rgb;
      if (o.colorMode === "fixed") {
        rgb = [fixed.r, fixed.g, fixed.b];
      } else {
        // Magnitude at the nearest traced vertex — the value the integrator
        // actually saw there, not a re-interpolation.
        const k = Math.min(count - 1, Math.round(t * (count - 1)));
        rgb = cmap(norm(data.magnitudes[cursor + k], o));
      }
      colors.push(rgb[0], rgb[1], rgb[2]);
    }

    if (ok && positions.length / 3 - vbase === tp.count) {
      const idx = tube.getIndex();
      if (idx) {
        for (let i = 0; i < idx.count; i++) indices.push(vbase + idx.getX(i));
      }
      vbase += tp.count;
    } else {
      // Discard a malformed tube rather than corrupting the merged buffer.
      positions.length = vbase * 3;
      colors.length = vbase * 3;
      params.length = vbase;
    }
    tube.dispose();
    cursor += count;
  }

  if (positions.length === 0 || indices.length === 0) return null;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geo.setAttribute("aParam", new THREE.Float32BufferAttribute(params, 1));
  geo.setIndex(indices);
  geo.computeVertexNormals();

  const uniforms = { uTime: { value: 0 }, uAnimate: { value: o.animate ? 1 : 0 } };
  const mat = new THREE.MeshLambertMaterial({ vertexColors: true });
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
  return { object: mesh, flow: { uniforms } };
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
  geo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geo.computeBoundingSphere();

  const ghost = o.style === "ghost";
  const opacity = Math.min(1, Math.max(0, o.opacity));
  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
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
  mesh.name = "ansysConductorShell";
  mesh.frustumCulled = false;
  // Draw after the opaque field layers so they show through rather than being
  // hidden behind the shell's own fragments.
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
