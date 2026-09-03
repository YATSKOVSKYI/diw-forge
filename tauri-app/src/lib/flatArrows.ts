// Flat, camera-facing vector arrows — the glyph ANSYS Electronics Desktop draws.
//
// Why a separate primitive at all, when `ansysGridViz` already has solid arrows
// and line segments: neither of those can produce the picture an AEDT field plot
// produces, and that picture is the one that ends up in a paper.
//
// What was actually measured, rather than remembered. `C:\Paper1V2\1.0mm\1.0mm.aedt`
// stores the plot that made the published J figure:
//
//     Arrow3DSettings   ArrowType=2  ArrowMapSize=false  ArrowMapColor=true
//                       ShowArrowTail=true  ArrowSize=0.00891
//                       ArrowMagnitudeFilteringFlag=true (threshold 4.44 A/m²)
//     Arrow3DSpacing    ArrowUniform=false  ArrowSpacing=0.844 mm
//                       Min 0.084 mm  Max 1.603 mm
//     ColorMapSettings  Spectrum / Rainbow,  Scale3D log=true, 6 levels
//
// and the exported figure itself (`Figs-frist_paperV3.pptx`, image20.png) was
// read back pixel by pixel. Three things fell out of that, and they are the
// three things this file exists to reproduce:
//
//   1. The glyph is **flat**: a hairline shaft ~1 px wide and a filled
//      triangular head about four times that, roughly 30 % of the length. Not a
//      shaded cylinder-and-cone. Three triangles instead of ~48, so the count
//      that fits in a frame is a different order of magnitude.
//   2. The colour is **flat and exact** — no lighting, no tone mapping. Every
//      arrow head in the figure lands on one of ten discrete rainbow values;
//      the pale tails are nothing but antialiasing of a sub-pixel line
//      (verified: the tints are 0.75/0.50/0.25 coverage composited in *linear*
//      light, which is the only blend that reproduces all three channels).
//      A lit arrow cannot do this: shading moves the colour off the legend, and
//      a colour that is not the legend's colour cannot be read against it.
//   3. Length is **not** the magnitude channel by default (`ArrowMapSize=false`).
//      Direction is the geometry, magnitude is the colour.
//
// Rendering notes:
//   • Instanced: one 5-vertex template, per-arrow position/direction/length/
//     colour in instance attributes.
//   • Billboarded in the *lateral* axis only. The shaft keeps its true
//     three-dimensional direction — so foreshortening is preserved and an arrow
//     pointing away from the camera is honestly short — while the ribbon's width
//     is laid out in the screen plane, so no arrow is ever edge-on and invisible.
//   • Widths have a floor in screen pixels, so a hairline stays a hairline at
//     any zoom instead of dropping below one pixel and flickering out.
//
// Data-agnostic on purpose: it takes packed arrays, so both the imported-ANSYS
// pipeline (`ansysGridViz`) and the app's own FEM results (`femViz`) draw the
// same glyph from the same code.

import * as THREE from "three";

/** Where the sample point sits along the arrow. */
export type ArrowAnchor = "tail" | "centre" | "head";

export const ANCHOR_FRACTION: Record<ArrowAnchor, number> = {
  tail: 0,
  centre: 0.5,
  head: 1,
};

export interface FlatArrowOptions {
  /** Head length as a fraction of the whole arrow. AEDT's figure measures 0.30. */
  headLength: number;
  /** Head width as a fraction of the arrow's length. Measured 0.14. */
  headWidth: number;
  /** Shaft width as a fraction of the arrow's length. Measured 0.035 — a hairline. */
  shaftWidth: number;
  /** Floor on the shaft width, in CSS pixels. AEDT's shaft is exactly one. */
  minShaftPx: number;
  /** Floor on the head width, in CSS pixels. */
  minHeadPx: number;
  /** Fade the shaft toward the background, 0..1.
   *  In AEDT's own output this is an antialiasing artefact of a sub-pixel line,
   *  not a deliberate style — but it is a large part of why the picture reads,
   *  and at figure resolution the artefact disappears unless it is asked for. */
  tailFade: number;
  /** What the shaft fades toward. `"auto"` follows the viewport background, so
   *  the effect survives a theme change and a transparent figure capture. */
  fadeColor: string | "auto";
  anchor: ArrowAnchor;
  opacity: number;
  depthWrite: boolean;
  /** Leave false to keep the drawn colour equal to the legend's colour.
   *  The scene renders through AgX; putting these glyphs through it too would
   *  shift every arrow off the scale it is meant to be read against. */
  toneMapped: boolean;
}

export const DEFAULT_FLAT_ARROW: FlatArrowOptions = {
  headLength: 0.3,
  headWidth: 0.14,
  shaftWidth: 0.035,
  minShaftPx: 1.0,
  minHeadPx: 4.0,
  tailFade: 0,
  fadeColor: "auto",
  anchor: "tail",
  opacity: 1,
  depthWrite: true,
  toneMapped: false,
};

export interface FlatArrowInput {
  count: number;
  /** Sample point per arrow, xyz. */
  positions: Float32Array;
  /** Unit direction per arrow, xyz. */
  directions: Float32Array;
  /** Arrow length in model units (mm), per arrow. */
  lengths: Float32Array;
  /** Colour per arrow, rgb 0..1 in **sRGB** — the same numbers the colormap and
   *  the legend use. Converted to the renderer's working space here, once. */
  colors: Float32Array;
}

/** The unit glyph: a shaft quad and a head triangle.
 *
 *  `aAxis` is a local 0..1 within each part rather than a global 0..1, so the
 *  head/shaft split is a uniform and the head length can be dragged without
 *  rebuilding any geometry. */
function templateGeometry(): THREE.BufferGeometry {
  //             aAxis  aSide  aHead
  const verts = [
    [0, -1, 0], // shaft, tail, left
    [0, +1, 0], // shaft, tail, right
    [1, +1, 0], // shaft, head end, right
    [1, -1, 0], // shaft, head end, left
    [0, -1, 1], // head, base, left
    [0, +1, 1], // head, base, right
    [1, 0, 1], // head, tip
  ];
  const axis = new Float32Array(verts.map((v) => v[0]));
  const side = new Float32Array(verts.map((v) => v[1]));
  const head = new Float32Array(verts.map((v) => v[2]));

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("aAxis", new THREE.BufferAttribute(axis, 1));
  geo.setAttribute("aSide", new THREE.BufferAttribute(side, 1));
  geo.setAttribute("aHead", new THREE.BufferAttribute(head, 1));
  // The shader builds every vertex from the three attributes above, but three
  // and anything downstream of it assume a `position` exists; give it the same
  // template coordinates rather than leaving the standard attribute missing.
  geo.setAttribute("position", new THREE.BufferAttribute(new Float32Array(verts.flat()), 3));
  geo.setIndex([0, 1, 2, 0, 2, 3, 4, 6, 5]);
  return geo;
}

const VERT = /* glsl */ `
attribute float aAxis;
attribute float aSide;
attribute float aHead;

attribute vec3 iPos;
attribute vec3 iDir;
attribute float iLen;
attribute vec3 iColor;

uniform float uHeadLength;
uniform float uShaftHalf;
uniform float uHeadHalf;
uniform float uMinShaftPx;
uniform float uMinHeadPx;
/** World units per CSS pixel; multiplied by view depth under perspective. */
uniform float uPxScale;
uniform float uPerspective;
uniform float uAnchor;

varying vec3 vColor;
varying float vHead;

#include <clipping_planes_pars_vertex>

void main() {
  vec4 pv = modelViewMatrix * vec4(iPos, 1.0);

  // The shaft keeps its true direction in view space: an arrow pointing at the
  // camera really does shorten, which is the honest projection of a 3-D field.
  vec3 dv = (modelViewMatrix * vec4(iDir, 0.0)).xyz;
  float dvLen = length(dv);
  dv = dvLen > 1e-8 ? dv / dvLen : vec3(0.0, 0.0, 1.0);

  // Width is laid out in the screen plane, so the ribbon never turns edge-on.
  // When the arrow points straight at the camera its screen projection is a
  // point and any lateral axis will do.
  vec2 screenDir = dv.xy;
  float screenLen = length(screenDir);
  vec3 lat = screenLen > 1e-5
    ? vec3(-screenDir.y, screenDir.x, 0.0) / screenLen
    : vec3(1.0, 0.0, 0.0);

  float worldPerPx = uPxScale * (uPerspective > 0.5 ? max(-pv.z, 1e-4) : 1.0);

  // "half" is a reserved word in GLSL — do not rename this variable back.
  float halfWidth = mix(uShaftHalf, uHeadHalf, aHead) * iLen;
  float minPx = mix(uMinShaftPx, uMinHeadPx, aHead);
  halfWidth = max(halfWidth, 0.5 * minPx * worldPerPx);

  float shaftEnd = 1.0 - uHeadLength;
  float axis01 = aHead > 0.5 ? mix(shaftEnd, 1.0, aAxis) : aAxis * shaftEnd;

  // Named mvPosition because three's clipping chunk reads exactly that name:
  // the slice plane has to cut the arrows as well as the body, or a section
  // shows vectors floating in front of the cut.
  vec4 mvPosition = vec4(pv.xyz + dv * ((axis01 - uAnchor) * iLen) + lat * (aSide * halfWidth), 1.0);

  vColor = iColor;
  vHead = aHead;
  gl_Position = projectionMatrix * mvPosition;

  #include <clipping_planes_vertex>
}
`;

const FRAG = /* glsl */ `
uniform vec3 uFade;
uniform float uTailFade;
uniform float uOpacity;

varying vec3 vColor;
varying float vHead;

#include <clipping_planes_pars_fragment>

void main() {
  #include <clipping_planes_fragment>
  // Only the shaft fades; the head stays exactly the legend's colour.
  vec3 c = mix(mix(vColor, uFade, uTailFade), vColor, vHead);
  gl_FragColor = vec4(c, uOpacity);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/** Instance-attribute names, so callers can update one channel in place. */
export interface FlatArrowMesh extends THREE.Mesh {
  geometry: THREE.InstancedBufferGeometry;
  material: THREE.ShaderMaterial;
}

const _size = new THREE.Vector2();
const _fade = new THREE.Color();
const _col = new THREE.Color();

/**
 * Build one instanced mesh of flat arrows.
 *
 * Returns `null` for an empty input rather than an empty mesh, matching the
 * other builders in this codebase: a layer that draws nothing adds nothing to
 * the scene graph.
 */
export function buildFlatArrows(
  input: FlatArrowInput,
  options: Partial<FlatArrowOptions> = {},
): FlatArrowMesh | null {
  const n = input.count;
  if (n <= 0) return null;
  // Skip keys the caller left undefined rather than spreading them over the
  // defaults: a panel that has no control for one of these passes `undefined`,
  // and a plain spread would turn that into `NaN` geometry.
  const o = { ...DEFAULT_FLAT_ARROW };
  for (const [k, v] of Object.entries(options)) {
    if (v !== undefined) (o as Record<string, unknown>)[k] = v;
  }

  const geo = new THREE.InstancedBufferGeometry();
  const template = templateGeometry();
  geo.setIndex(template.getIndex());
  for (const name of ["aAxis", "aSide", "aHead", "position"]) {
    geo.setAttribute(name, template.getAttribute(name));
  }
  template.dispose();

  // Colours arrive as the colormap's own sRGB numbers. Convert once, here, so
  // the fragment shader's output conversion lands back on exactly those values.
  const colors = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    _col.setRGB(input.colors[i * 3], input.colors[i * 3 + 1], input.colors[i * 3 + 2], THREE.SRGBColorSpace);
    colors[i * 3] = _col.r;
    colors[i * 3 + 1] = _col.g;
    colors[i * 3 + 2] = _col.b;
  }

  geo.setAttribute("iPos", new THREE.InstancedBufferAttribute(input.positions, 3));
  geo.setAttribute("iDir", new THREE.InstancedBufferAttribute(input.directions, 3));
  geo.setAttribute("iLen", new THREE.InstancedBufferAttribute(input.lengths, 1));
  geo.setAttribute("iColor", new THREE.InstancedBufferAttribute(colors, 3));
  geo.instanceCount = n;

  const autoFade = o.fadeColor === "auto";
  _fade.set(autoFade ? "#000000" : o.fadeColor);

  const mat = new THREE.ShaderMaterial({
    vertexShader: VERT,
    fragmentShader: FRAG,
    uniforms: {
      uHeadLength: { value: THREE.MathUtils.clamp(o.headLength, 0.02, 0.95) },
      uShaftHalf: { value: Math.max(o.shaftWidth, 0) * 0.5 },
      uHeadHalf: { value: Math.max(o.headWidth, 0) * 0.5 },
      uMinShaftPx: { value: Math.max(o.minShaftPx, 0) },
      uMinHeadPx: { value: Math.max(o.minHeadPx, 0) },
      uPxScale: { value: 0.01 },
      uPerspective: { value: 0 },
      uAnchor: { value: ANCHOR_FRACTION[o.anchor] ?? 0 },
      uFade: { value: _fade.clone() },
      uTailFade: { value: THREE.MathUtils.clamp(o.tailFade, 0, 1) },
      uOpacity: { value: THREE.MathUtils.clamp(o.opacity, 0, 1) },
    },
    transparent: o.opacity < 1,
    depthWrite: o.depthWrite,
    side: THREE.DoubleSide,
    // A custom shader only gets `NUM_CLIPPING_PLANES` and the `clippingPlanes`
    // uniform when it says it wants them; without this the scene's slice plane
    // would cut the body and leave these arrows hanging in front of the cut.
    clipping: true,
  });
  mat.toneMapped = o.toneMapped;

  const mesh = new THREE.Mesh(geo, mat) as FlatArrowMesh;
  mesh.name = "flatArrows";
  // Every vertex is displaced in the shader, so the CPU-side bounds are wrong
  // by construction; a bounding sphere over the sample points would still cull
  // arrows whose bodies reach outside it.
  mesh.frustumCulled = false;

  mesh.onBeforeRender = (renderer, scene, camera) => {
    renderer.getSize(_size);
    const e = camera.projectionMatrix.elements;
    const perspective = (camera as THREE.PerspectiveCamera).isPerspectiveCamera === true;
    // e[5] is 2/(top-bottom) for an orthographic camera and 1/tan(fov/2) for a
    // perspective one; both give world-per-pixel from the same expression, the
    // second scaled by view depth (applied in the shader).
    const denom = e[5] * Math.max(_size.y, 1);
    mat.uniforms.uPxScale.value = denom > 1e-9 ? 2 / denom : 0;
    mat.uniforms.uPerspective.value = perspective ? 1 : 0;
    if (autoFade) {
      const bg = scene.background;
      if (bg && (bg as THREE.Color).isColor) mat.uniforms.uFade.value.copy(bg as THREE.Color);
    }
  };

  return mesh;
}

/** Triangles per arrow — for the budget warnings the panels show. */
export const FLAT_ARROW_TRIANGLES = 3;
