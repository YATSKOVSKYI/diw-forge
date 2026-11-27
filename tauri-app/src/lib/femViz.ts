// FEM field visualization — builds THREE objects from the solver payloads.
//
// Pure builders (no React, no scene state): each returns a THREE.Object3D that
// the caller parents under the scene's FEM overlay group (see
// ThreeScene.setFemOverlay).  Geometry is built from the compact SoA arrays the
// Rust side ships (node_positions / potential / glyph_* / surface_indices), so
// there's no per-vertex object churn.
//
// Layers:
//   • potential rainbow surface  (scalar V on the scaffold boundary)
//   • current-density glyphs      (J vectors as colored line segments)
//   • streamlines                 (integrated along the sampled J field)
//   • cut plane                   (scalar + vectors sampled on a slab)

import * as THREE from "three";
import { buildFlatArrows } from "@/lib/flatArrows";
import { fieldSurfaceMaterial, linearizeColours } from "@/lib/fieldColour";
import type {
  VisualizationPayload,
  CutPlanePayload,
  StreamlinePayload,
  MeshGeometry,
  CurrentAxis,
} from "@/lib/fem";

// ── Colormaps ───────────────────────────────────────────────────────────────────

/** Rainbow colormap: t∈[0,1] → blue→cyan→green→yellow→red (hue 240°→0°). */
export function rainbow(t: number): [number, number, number] {
  const tt = Math.min(1, Math.max(0, t));
  const h = (1 - tt) * 240; // degrees
  return hslToRgb(h / 360, 1.0, 0.5);
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  if (s === 0) return [l, l, l];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hk = (n: number) => {
    let t = h + n;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [hk(1 / 3), hk(0), hk(-1 / 3)];
}

/** Colour of a vertex the field could not be sampled at. */
const NO_VALUE: [number, number, number] = [0.62, 0.63, 0.65];

function norm(v: number, lo: number, hi: number): number {
  if (hi <= lo) return 0.5;
  return (v - lo) / (hi - lo);
}

// ── Display options ───────────────────────────────────────────────────────────

export type VectorColorMode = "magnitude" | "fixed" | "direction";
export type LineColorMode = "magnitude" | "potential" | "fixed";
/** Line segments with barbs, or the flat ANSYS arrow (see `lib/flatArrows.ts`). */
export type FemVectorStyle = "line" | "flat";

export interface FemVizOptions {
  elementSize: number;

  showMesh: boolean;
  meshOpacity: number;

  showPotential: boolean;
  potentialOpacity: number;

  showVectors: boolean;
  vectorDensity: number; // keep 1 of every N glyphs
  vectorScale: number; // length multiplier (× elementSize)
  vectorNormalize: boolean; // all arrows same length
  vectorColorMode: VectorColorMode;
  vectorColor: string;
  /** How each vector is drawn. `flat` is the ANSYS glyph — a hairline shaft
   *  with a filled head, billboarded and unlit, so the arrow's colour is
   *  exactly the legend's colour. `line` is the barbed line segment this view
   *  has always drawn. */
  vectorStyle: FemVectorStyle;

  showStreamlines: boolean;
  streamlineSeeds: number; // target number of seed lines
  streamlineLength: number; // max integration steps
  streamlineStep: number; // step length (× elementSize)
  streamlineDir: "forward" | "backward" | "both";
  streamlineColorMode: LineColorMode;
  streamlineColor: string;
  streamlineRadius: number; // tube radius (× elementSize)
  streamlineAnimate: boolean; // animate current flow along tubes
  streamlineSeedMode: "source_face" | "volume";
  streamlineSubdiv: number; // seeds per cell across a filament cross-section
}

export const DEFAULT_VIZ_OPTIONS: FemVizOptions = {
  elementSize: 0.2,
  showMesh: false,
  meshOpacity: 0.5,
  showPotential: true,
  potentialOpacity: 1.0,
  showVectors: true,
  vectorDensity: 4,
  vectorScale: 1.5,
  vectorNormalize: false,
  vectorColorMode: "magnitude",
  vectorColor: "#ffdd33",
  vectorStyle: "line",
  showStreamlines: false,
  streamlineSeeds: 60,
  streamlineLength: 300,
  streamlineStep: 0.4,
  streamlineDir: "both",
  streamlineColorMode: "magnitude",
  streamlineColor: "#33ddff",
  streamlineRadius: 0.18,
  streamlineAnimate: true,
  streamlineSeedMode: "source_face",
  streamlineSubdiv: 2,
};

// ── FEM mesh wireframe ──────────────────────────────────────────────────────────

/**
 * Wireframe of the generated voxel/hex mesh, drawn from the boundary quad faces
 * (clean voxel grid lines — one segment per quad edge).  Lets the user toggle
 * the generated mesh on/off and dial its opacity.
 */
export function buildMeshWireframe(geo: MeshGeometry, opacity: number): THREE.LineSegments | null {
  const pos = geo.node_positions;
  const out: number[] = [];
  const push = (a: number, b: number) => {
    out.push(pos[a * 3], pos[a * 3 + 1], pos[a * 3 + 2], pos[b * 3], pos[b * 3 + 1], pos[b * 3 + 2]);
  };

  if (geo.boundary_quads.length > 0) {
    // Voxel mesh: clean quad edges.
    const quads = geo.boundary_quads;
    const faceCount = quads.length / 4;
    const MAX_FACES = 150_000;
    const stride = faceCount > MAX_FACES ? Math.ceil(faceCount / MAX_FACES) : 1;
    for (let f = 0; f < faceCount; f += stride) {
      const q = f * 4;
      const a = quads[q], b = quads[q + 1], c = quads[q + 2], d = quads[q + 3];
      push(a, b);
      push(b, c);
      push(c, d);
      push(d, a);
    }
  } else if (geo.surface_tris.length > 0) {
    // Tet mesh: triangle edges of the conformal surface.
    const tris = geo.surface_tris;
    const triCount = tris.length / 3;
    const MAX_TRIS = 300_000;
    const stride = triCount > MAX_TRIS ? Math.ceil(triCount / MAX_TRIS) : 1;
    for (let f = 0; f < triCount; f += stride) {
      const q = f * 3;
      const a = tris[q], b = tris[q + 1], c = tris[q + 2];
      push(a, b);
      push(b, c);
      push(c, a);
    }
  } else {
    return null;
  }
  if (out.length === 0) return null;
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(out, 3));
  const mat = new THREE.LineBasicMaterial({
    color: 0x8aa0b8,
    transparent: opacity < 1,
    opacity,
  });
  const lines = new THREE.LineSegments(g, mat);
  lines.renderOrder = 2;
  return lines;
}

// ── Potential rainbow surface ───────────────────────────────────────────────────

/**
 * Smooth, contour-accurate rainbow: colours a **clone of the real scaffold
 * geometry** (not the blocky voxel boundary) with the FEM potential sampled at
 * each vertex.  `values` is the per-vertex potential (NaN outside the body),
 * `[lo,hi]` the colour range.  Shaded by a fixed headlight (fieldColour.ts)
 * so the filament relief reads without changing the colour the legend shows.
 */
export function buildPotentialMesh(
  source: THREE.BufferGeometry,
  values: number[],
  range: [number, number],
  opacity: number,
): THREE.Mesh {
  const geo = source.clone();
  const [lo, hi] = range;
  const count = geo.getAttribute("position").count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const v = values[i];
    // A vertex with no value is drawn neutral grey: as the bottom of the scale
    // it read as "0 V" in the middle of the part.
    const c = Number.isFinite(v) ? rainbow(norm(v, lo, hi)) : NO_VALUE;
    colors[i * 3] = c[0];
    colors[i * 3 + 1] = c[1];
    colors[i * 3 + 2] = c[2];
  }
  geo.setAttribute("color", new THREE.Float32BufferAttribute(linearizeColours(colors), 3));
  if (!geo.getAttribute("normal")) geo.computeVertexNormals();

  const mat = fieldSurfaceMaterial({
    vertexColors: true,
    transparent: opacity < 1,
    opacity,
    side: THREE.DoubleSide,
    // Win the depth test against the coincident scaffold mesh.
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.renderOrder = 1;
  return mesh;
}

// ── Current-density glyphs (J vectors) ──────────────────────────────────────────

export function buildVectorGlyphs(
  p: VisualizationPayload,
  o: FemVizOptions,
): THREE.LineSegments | THREE.Mesh | null {
  return o.vectorStyle === "flat" ? buildFlatVectorGlyphs(p, o) : buildLineVectorGlyphs(p, o);
}

/**
 * The same vectors as flat ANSYS arrows.
 *
 * Same sampling, same length rule, same colour rule as the line style — only
 * the primitive differs, so switching is a legibility decision and never
 * changes what the picture claims. Three triangles per arrow.
 */
function buildFlatVectorGlyphs(p: VisualizationPayload, o: FemVizOptions): THREE.Mesh | null {
  const n = p.glyph_magnitude.length;
  if (n === 0) return null;
  const [, jmax] = p.j_magnitude_range;
  const stride = Math.max(1, Math.floor(o.vectorDensity));
  const baseLen = o.vectorScale * o.elementSize;
  const fixed = new THREE.Color(o.vectorColor);

  const cap = Math.ceil(n / stride);
  const positions = new Float32Array(cap * 3);
  const directions = new Float32Array(cap * 3);
  const lengths = new Float32Array(cap);
  const colors = new Float32Array(cap * 3);
  let w = 0;

  for (let i = 0; i < n; i += stride) {
    const mag = p.glyph_magnitude[i];
    if (mag <= 0) continue;
    const jx = p.glyph_vectors[i * 3];
    const jy = p.glyph_vectors[i * 3 + 1];
    const jz = p.glyph_vectors[i * 3 + 2];

    const ux = jx / mag;
    const uy = jy / mag;
    const uz = jz / mag;

    let r: number, g: number, b: number;
    if (o.vectorColorMode === "fixed") {
      [r, g, b] = [fixed.r, fixed.g, fixed.b];
    } else if (o.vectorColorMode === "direction") {
      [r, g, b] = [Math.abs(ux), Math.abs(uy), Math.abs(uz)];
    } else {
      [r, g, b] = rainbow(jmax > 0 ? mag / jmax : 0);
    }

    positions[w * 3] = p.glyph_positions[i * 3];
    positions[w * 3 + 1] = p.glyph_positions[i * 3 + 1];
    positions[w * 3 + 2] = p.glyph_positions[i * 3 + 2];
    directions[w * 3] = ux;
    directions[w * 3 + 1] = uy;
    directions[w * 3 + 2] = uz;
    lengths[w] = o.vectorNormalize ? baseLen : baseLen * (jmax > 0 ? mag / jmax : 1);
    colors[w * 3] = r;
    colors[w * 3 + 1] = g;
    colors[w * 3 + 2] = b;
    w++;
  }

  if (w === 0) return null;
  const mesh = buildFlatArrows({
    count: w,
    positions: positions.subarray(0, w * 3),
    directions: directions.subarray(0, w * 3),
    lengths: lengths.subarray(0, w),
    colors: colors.subarray(0, w * 3),
  });
  if (mesh) mesh.renderOrder = 3;
  return mesh;
}

function buildLineVectorGlyphs(
  p: VisualizationPayload,
  o: FemVizOptions,
): THREE.LineSegments | null {
  const n = p.glyph_magnitude.length;
  if (n === 0) return null;
  const [, jmax] = p.j_magnitude_range;
  const stride = Math.max(1, Math.floor(o.vectorDensity));
  const baseLen = o.vectorScale * o.elementSize;
  const fixed = new THREE.Color(o.vectorColor);

  const pos: number[] = [];
  const col: number[] = [];

  for (let i = 0; i < n; i += stride) {
    const px = p.glyph_positions[i * 3];
    const py = p.glyph_positions[i * 3 + 1];
    const pz = p.glyph_positions[i * 3 + 2];
    let jx = p.glyph_vectors[i * 3];
    let jy = p.glyph_vectors[i * 3 + 1];
    let jz = p.glyph_vectors[i * 3 + 2];
    const mag = p.glyph_magnitude[i];
    if (mag <= 0) continue;

    // Length: normalized (all equal) or proportional to |J|.
    const len = o.vectorNormalize ? baseLen : baseLen * (jmax > 0 ? mag / jmax : 1);
    const inv = len / mag;
    jx *= inv;
    jy *= inv;
    jz *= inv;

    let r: number, g: number, b: number;
    if (o.vectorColorMode === "fixed") {
      [r, g, b] = [fixed.r, fixed.g, fixed.b];
    } else if (o.vectorColorMode === "direction") {
      // RGB ← |normalized direction| per axis.
      [r, g, b] = [Math.abs(jx) / len, Math.abs(jy) / len, Math.abs(jz) / len];
    } else {
      [r, g, b] = rainbow(jmax > 0 ? mag / jmax : 0);
    }

    // Tail → head, plus two short barbs to read as an arrow.
    const hx = px + jx, hy = py + jy, hz = pz + jz;
    pos.push(px, py, pz, hx, hy, hz);
    col.push(r, g, b, r, g, b);

    // Arrowhead barbs (cheap): step back along the vector and offset sideways.
    const back = 0.25;
    const side = 0.12 * len;
    // pick a perpendicular axis
    const ax = Math.abs(jz) < len * 0.9 ? [0, 0, 1] : [0, 1, 0];
    // perp = dir × ax
    const perp = [
      jy * ax[2] - jz * ax[1],
      jz * ax[0] - jx * ax[2],
      jx * ax[1] - jy * ax[0],
    ];
    const pl = Math.hypot(perp[0], perp[1], perp[2]) || 1;
    const bx = (px + jx * (1 - back)), by = (py + jy * (1 - back)), bz = (pz + jz * (1 - back));
    pos.push(hx, hy, hz, bx + (perp[0] / pl) * side, by + (perp[1] / pl) * side, bz + (perp[2] / pl) * side);
    col.push(r, g, b, r, g, b);
    pos.push(hx, hy, hz, bx - (perp[0] / pl) * side, by - (perp[1] / pl) * side, bz - (perp[2] / pl) * side);
    col.push(r, g, b, r, g, b);
  }

  if (pos.length === 0) return null;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute("color", new THREE.Float32BufferAttribute(linearizeColours(col), 3));
  const mat = new THREE.LineBasicMaterial({ vertexColors: true, toneMapped: false });
  const seg = new THREE.LineSegments(geo, mat);
  seg.renderOrder = 3;
  return seg;
}

// ── Streamlines ─────────────────────────────────────────────────────────────────
//
// Streamlines are integrated on the Rust side over the structured voxel grid
// (nodal-averaged, trilinearly-interpolated J) and terminate at the conductive
// boundary, so they stay strictly inside the filaments.  Here we just expand the
// packed polylines into a single colored LineSegments object.

/**
 * Smooth tube streamlines: each polyline is fitted with a Catmull-Rom curve and
 * swept into a thin `TubeGeometry`, giving rounded, high-quality flow lines (far
 * nicer than 1-px line segments).  All tubes are merged into one geometry so the
 * GPU draws thousands of lines in a single call.  A `flow` shader uniform
 * animates a travelling highlight along the tubes to show current direction.
 */
export function buildStreamTubes(
  sl: StreamlinePayload,
  o: FemVizOptions,
): { object: THREE.Mesh; flow: { uniforms: { uTime: { value: number } } } } | null {
  if (sl.counts.length === 0) return null;
  const [lo, hi] = sl.scalar_range;
  const fixed = new THREE.Color(o.streamlineColor);
  const radius = Math.max(0.004, o.streamlineRadius * o.elementSize);

  const positions: number[] = [];
  const colors: number[] = [];
  const params: number[] = []; // 0..1 arc parameter along each tube (for flow)
  const indices: number[] = [];
  let vbase = 0;

  // Cap the number of tubes so a dense seed/subdiv setting can't OOM the GPU.
  const MAX_TUBES = 6000;
  const lineStride = sl.counts.length > MAX_TUBES ? Math.ceil(sl.counts.length / MAX_TUBES) : 1;

  let v = 0; // running vertex index into sl.positions/sl.scalar
  for (let line = 0; line < sl.counts.length; line++) {
    const c = sl.counts[line];
    if (c >= 2 && line % lineStride === 0) {
      // Drop consecutive duplicate points — a centripetal Catmull-Rom curve
      // divides by their spacing and yields NaN geometry on duplicates.
      const pts: THREE.Vector3[] = [];
      const scalarIdx: number[] = [];
      for (let s = 0; s < c; s++) {
        const a = v + s;
        const p = new THREE.Vector3(sl.positions[a * 3], sl.positions[a * 3 + 1], sl.positions[a * 3 + 2]);
        if (pts.length === 0 || pts[pts.length - 1].distanceToSquared(p) > 1e-12) {
          pts.push(p);
          scalarIdx.push(a);
        }
      }
      if (pts.length >= 2) {
        const curve = new THREE.CatmullRomCurve3(pts, false, "centripetal");
        const tubularSegments = Math.min(160, Math.max(4, pts.length * 2));
        const radialSegments = 6;
        const tube = new THREE.TubeGeometry(curve, tubularSegments, radius, radialSegments, false);
        const tp = tube.getAttribute("position");
        for (let i = 0; i < tp.count; i++) {
          const x = tp.getX(i);
          if (!Number.isFinite(x)) continue; // skip any degenerate ring
          positions.push(x, tp.getY(i), tp.getZ(i));
          const ring = Math.floor(i / (radialSegments + 1));
          const t = ring / tubularSegments; // 0..1 along the tube
          params.push(t);
          let col: [number, number, number];
          if (o.streamlineColorMode === "fixed") {
            col = [fixed.r, fixed.g, fixed.b];
          } else {
            const si = scalarIdx[Math.min(scalarIdx.length - 1, Math.round(t * (scalarIdx.length - 1)))];
            col = rainbow(norm(sl.scalar[si], lo, hi));
          }
          colors.push(col[0], col[1], col[2]);
        }
        // Only emit indices if the whole ring set was finite (keeps it simple
        // and avoids dangling indices on the rare degenerate tube).
        if (positions.length / 3 - vbase === tp.count) {
          const tIdx = tube.getIndex()!;
          for (let i = 0; i < tIdx.count; i++) indices.push(vbase + tIdx.getX(i));
          vbase += tp.count;
        } else {
          // Roll back this tube's vertices to stay consistent.
          positions.length = vbase * 3;
          colors.length = vbase * 3;
          params.length = vbase;
        }
        tube.dispose();
      }
    }
    v += c;
  }

  if (positions.length === 0 || indices.length === 0) return null;

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute("color", new THREE.Float32BufferAttribute(linearizeColours(colors), 3));
  geo.setAttribute("aParam", new THREE.Float32BufferAttribute(params, 1));
  geo.setIndex(indices);
  geo.computeVertexNormals();

  const uniforms = { uTime: { value: 0 }, uAnimate: { value: o.streamlineAnimate ? 1 : 0 } };
  const mat = fieldSurfaceMaterial({ vertexColors: true });
  // Inject a travelling brightness pulse along aParam to animate current flow.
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
  mesh.renderOrder = 4;
  return { object: mesh, flow: { uniforms } };
}

// ── Cut plane ───────────────────────────────────────────────────────────────────

export function buildCutPlane(
  cut: CutPlanePayload,
  o: FemVizOptions,
  showScalar: boolean,
  showVectors: boolean,
): THREE.Group | null {
  const n = cut.magnitude.length;
  if (n === 0) return null;
  const group = new THREE.Group();
  group.renderOrder = 5;

  if (showScalar) {
    const [lo, hi] = cut.potential_range;
    const colors = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const c = rainbow(norm(cut.potential[i], lo, hi));
      colors[i * 3] = c[0];
      colors[i * 3 + 1] = c[1];
      colors[i * 3 + 2] = c[2];
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(cut.positions, 3));
    geo.setAttribute("color", new THREE.Float32BufferAttribute(linearizeColours(colors), 3));
    const mat = new THREE.PointsMaterial({
      vertexColors: true,
      toneMapped: false,
      size: Math.max(0.05, o.elementSize * 1.4),
      sizeAttenuation: true,
    });
    const pts = new THREE.Points(geo, mat);
    pts.userData.noClip = true; // the slice samples must stay visible at the cut
    group.add(pts);
  }

  if (showVectors) {
    const [, jmax] = cut.j_magnitude_range;
    const len = o.vectorScale * o.elementSize;
    const pos: number[] = [];
    const col: number[] = [];
    for (let i = 0; i < n; i++) {
      const px = cut.positions[i * 3];
      const py = cut.positions[i * 3 + 1];
      const pz = cut.positions[i * 3 + 2];
      const mag = cut.magnitude[i];
      if (mag <= 0) continue;
      const inv = len / mag;
      const jx = cut.current_density[i * 3] * inv;
      const jy = cut.current_density[i * 3 + 1] * inv;
      const jz = cut.current_density[i * 3 + 2] * inv;
      const c = rainbow(jmax > 0 ? mag / jmax : 0);
      pos.push(px, py, pz, px + jx, py + jy, pz + jz);
      col.push(c[0], c[1], c[2], c[0], c[1], c[2]);
    }
    if (pos.length) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute("color", new THREE.Float32BufferAttribute(linearizeColours(col), 3));
      const seg = new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ vertexColors: true, toneMapped: false }));
      seg.userData.noClip = true;
      group.add(seg);
    }
  }

  return group.children.length ? group : null;
}

// ── Assemble the full overlay ───────────────────────────────────────────────────

export interface FemOverlayResult {
  group: THREE.Group;
  /** Present when animated streamline tubes were built. */
  flow: { uniforms: { uTime: { value: number } } } | null;
}

export function buildFemOverlay(
  payload: VisualizationPayload | null,
  potentialMesh: THREE.Mesh | null,
  meshGeom: MeshGeometry | null,
  streamlines: StreamlinePayload | null,
  cut: CutPlanePayload | null,
  o: FemVizOptions,
  cutShowScalar: boolean,
  cutShowVectors: boolean,
): FemOverlayResult {
  const group = new THREE.Group();
  group.name = "femLayers";
  let flow: FemOverlayResult["flow"] = null;

  if (o.showMesh && meshGeom) {
    const w = buildMeshWireframe(meshGeom, o.meshOpacity);
    if (w) group.add(w);
  }
  if (o.showPotential && potentialMesh) {
    group.add(potentialMesh);
  }
  if (o.showVectors && payload) {
    const g = buildVectorGlyphs(payload, o);
    if (g) group.add(g);
  }
  if (o.showStreamlines && streamlines) {
    const t = buildStreamTubes(streamlines, o);
    if (t) {
      group.add(t.object);
      flow = t.flow;
    }
  }
  if (cut) {
    const c = buildCutPlane(cut, o, cutShowScalar, cutShowVectors);
    if (c) group.add(c);
  }
  return { group, flow };
}

export function axisIndex(a: CurrentAxis): number {
  return a === "x" ? 0 : a === "y" ? 1 : 2;
}
