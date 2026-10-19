// The look of a publication figure, independent of the viewport.
//
// The viewport is a working view: its lights, tone curve, surface texture and
// colours are whatever the user dialled in on the Look tab, and a figure that
// inherits them inherits a normal-map speckle, an AgX tone curve that washes
// hues out, and one flat grey in which a filament cannot be told from the one
// under it. A figure has other duties. It is printed, often in greyscale, it is
// read by people with colour-vision deficiencies, and every figure of a paper
// has to look like it came from the same instrument. So a figure render swaps
// in its own palette, materials and light rig for the one frame it captures,
// and puts the viewport back afterwards.
//
// What the palette encodes:
//   - filament DIRECTION, not layer number: filaments along the part's x axis
//     (the current direction of a conduction model) are one tone, filaments
//     along y the other. Adjacent layers therefore always differ, and the two
//     tones differ in lightness as well as hue, so they survive greyscale;
//   - the sacrificial terminal units that trimming removes: the one warm accent,
//     so the eye goes there first (Okabe-Ito orange, safe for all common forms
//     of colour blindness against the blue-grey scaffold). One colour, one
//     meaning: the faces a trim leaves on the lattice are not in the accent;
//   - a section: one flat tone between the two filament tones. The solved
//     lattice is one body (its layers are merged before it is cut), so its
//     section is one face, not a patchwork of filaments;
//   - silver electrodes: a real metal (PBR, environment-lit), neutral grey in
//     print;
//   - the air region and its insulating boundary: translucent washes, so the
//     model inside stays readable.

import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { SimplexNoise } from "three/examples/jsm/math/SimplexNoise.js";

export type FigureLook = "publication" | "viewport";

export interface FigurePalette {
  /** Filaments parallel to the part's x axis. */
  alongX: string;
  /** Filaments parallel to the part's y axis. */
  alongY: string;
  /** Silver electrodes (base colour of the metal). */
  silver: string;
  /** Sacrificial terminal units removed by trimming. */
  sacrificial: string;
  /** Faces a cut leaves on the lattice. */
  section: string;
  /** Air region wash. */
  air: string;
  /** Insulating outer boundary wash. */
  boundary: string;
  /** Line and text colour. */
  ink: string;
}

export type PaletteName = "steel" | "neutral";

export const FIGURE_PALETTES: Record<PaletteName, FigurePalette> = {
  // Blue-grey scaffold, two lightness levels (CIE L* about 50 and 78): distinct
  // in colour and in greyscale, calm enough to carry orange and silver accents.
  steel: {
    alongX: "#4f7294",
    alongY: "#b4c4d3",
    section: "#6d8297",
    silver: "#eef0f3",
    sacrificial: "#e69f00",
    air: "#8fbbe0",
    boundary: "#d55e00",
    ink: "#1c2530",
  },
  // Warm-neutral ceramic greys for journals that want no hue in the model.
  neutral: {
    alongX: "#5e6166",
    alongY: "#b9bbbd",
    section: "#7c7f83",
    silver: "#eef0f3",
    sacrificial: "#e69f00",
    air: "#9fb7c9",
    boundary: "#d55e00",
    ink: "#1c2530",
  },
};

/** What a mesh is in a figure. Meshes are tagged at creation (`userData.figRole`). */
export type FigureRole =
  | "scaffold"          // the lattice body (tube preview)
  | "body"              // closed B-rep bodies: direction and cut faces from attributes
  | "section"           // flat caps over faces cut by a trim or section plane
  | "sacrificial"       // terminal units removed by trimming (tube preview)
  | "sacrificialBody"   // the same, cut off the B-rep bodies
  | "sacrificialCap"    // cut faces of those units
  | "electrode"         // silver plates
  | "air"               // air region faces
  | "boundary"          // insulating boundary faces
  | "helper";           // stencil passes and other invisible machinery: untouched

/** How layers are laid out along the part's z axis. */
export interface LayerFrame {
  /** Axis height of the first layer, part frame (mm). */
  z0: number;
  /** Layer pitch (mm). */
  pitch: number;
  /** Filament radius (mm): the tube surface lies this far from its axis. */
  radius: number;
  /** The first layer runs along x (true) or along y (false). */
  firstAlongX: boolean;
  /** World → part transform (inverse of the model group's world matrix). */
  partInv: THREE.Matrix4;
}

/**
 * Standard material coloured by filament direction.
 *
 * The colour is decided per fragment from the height of the tube AXIS, not of
 * the surface point: axis z = z − r·n_z, because the normal of a swept tube is
 * radial. The surface height alone does not work: layers interpenetrate
 * (pitch < d), so the crest of every filament lies nearer to the next layer's
 * axis than to its own and would take the neighbour's colour. From the axis,
 * layer index = round((z_axis − z0) / pitch) and the direction follows from its
 * parity. No per-vertex data is needed; flat section caps (normal horizontal)
 * fall back to the surface height, which is right within half a pitch of each
 * axis.
 */
/**
 * How a surface shows where it has been cut open.
 *   "fill" - the lattice: back faces seen through a cut are painted as a flat
 *            section of the filament's own colour. A swept tube mesh is not a
 *            closed solid at its U-turns and crossings, so stencil caps miss
 *            there; the inside of the tube, painted flat, is the cross-section
 *            wherever the cut goes.
 *   "flat" - a cap plane over a cut: unlit, the same flat section colour, so
 *            capped and uncapped cuts look alike.
 *   "lit"  - no special treatment.
 */
export type CutLook = "fill" | "flat" | "lit";

export function makeDirectionMaterial(
  pal: FigurePalette,
  frame: LayerFrame,
  opts: { shade?: number; roughness?: number; cut?: CutLook; cutShade?: number } = {},
): THREE.MeshStandardMaterial {
  const cut = opts.cut ?? "fill";
  const cutShade = (opts.cutShade ?? 1.0).toFixed(3);
  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: opts.roughness ?? 0.52,
    metalness: 0.0,
    envMapIntensity: 0.15,
    side: THREE.DoubleSide,
  });
  const uniforms = {
    uColX: { value: new THREE.Color(pal.alongX).multiplyScalar(opts.shade ?? 1) },
    uColY: { value: new THREE.Color(pal.alongY).multiplyScalar(opts.shade ?? 1) },
    uZ0: { value: frame.z0 },
    uPitch: { value: Math.max(frame.pitch, 1e-6) },
    uRadius: { value: frame.radius },
    uFirstX: { value: frame.firstAlongX ? 1 : 0 },
    uPartInv: { value: frame.partInv.clone() },
  };
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        "#include <common>\nuniform mat4 uPartInv;\nvarying float vPartZ;\nvarying float vPartNz;",
      )
      .replace(
        "#include <begin_vertex>",
        [
          "#include <begin_vertex>",
          "vPartZ = (uPartInv * modelMatrix * vec4(transformed, 1.0)).z;",
          "vPartNz = normalize((uPartInv * modelMatrix * vec4(objectNormal, 0.0)).xyz).z;",
        ].join("\n"),
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        "#include <common>\nuniform vec3 uColX;\nuniform vec3 uColY;\nuniform float uZ0;\nuniform float uPitch;\nuniform float uRadius;\nuniform float uFirstX;\nvarying float vPartZ;\nvarying float vPartNz;",
      )
      .replace(
        "vec4 diffuseColor = vec4( diffuse, opacity );",
        [
          "float figAxisZ = vPartZ - uRadius * clamp(vPartNz, -1.0, 1.0);",
          "float figLayer = floor((figAxisZ - uZ0) / uPitch + 0.5);",
          "float figOdd = mod(figLayer, 2.0);",
          "float figAlongX = uFirstX > 0.5 ? 1.0 - figOdd : figOdd;",
          "vec4 diffuseColor = vec4( mix(uColY, uColX, figAlongX) * diffuse, opacity );",
        ].join("\n"),
      )
      // Before tone mapping and output conversion, so the section colour goes
      // through the same pipeline as the lit surfaces.
      .replace(
        "#include <opaque_fragment>",
        cut === "fill"
          ? `#include <opaque_fragment>\nif (!gl_FrontFacing) gl_FragColor.rgb = diffuseColor.rgb * ${cutShade};`
          : cut === "flat"
          ? `#include <opaque_fragment>\ngl_FragColor.rgb = diffuseColor.rgb * ${cutShade};`
          : "#include <opaque_fragment>",
      );
  };
  // Programs are cached by this key; the uniforms carry the per-model values.
  mat.customProgramCacheKey = () => `fig-direction-${cut}-${cutShade}`;
  return mat;
}

/**
 * Material of the B-rep bodies of a publication figure. Nothing is inferred
 * from heights here: every body knows which way its filaments run (`aFigDir`,
 * set when the bodies are merged) and every face a figure cut knows it is a cut
 * (`aFigCap`, set by figureCut.ts). Filaments take their direction tone and
 * every cut face the one section tone.
 *
 * One tone is not only the look of a CAD section, it is what the model is: the
 * layers are separate bodies here but one merged body in the solver, and where
 * two layers interpenetrate (pitch < d) their sections overlap in the same
 * plane. Two colours there would fight for the same pixels and leave ragged,
 * noisy edges; one colour makes the overlap invisible, as it is in the merged
 * solid. `solid` paints a body one colour, its sections a step darker (the
 * sacrificial units).
 */
export function makeBodyMaterial(
  pal: FigurePalette,
  opts: { roughness?: number; solid?: string; sectionShade?: number } = {},
): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: opts.roughness ?? 0.5,
    metalness: 0.0,
    envMapIntensity: 0.15,
    side: THREE.DoubleSide,
  });
  const uniforms = {
    uColX: { value: new THREE.Color(opts.solid ?? pal.alongX) },
    uColY: { value: new THREE.Color(opts.solid ?? pal.alongY) },
    uColSection: {
      value: opts.solid
        ? new THREE.Color(opts.solid).multiplyScalar(opts.sectionShade ?? 0.84)
        : new THREE.Color(pal.section),
    },
  };
  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        "#include <common>\nattribute float aFigDir;\nattribute float aFigCap;\nvarying float vFigDir;\nvarying float vFigCap;",
      )
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvFigDir = aFigDir;\nvFigCap = aFigCap;");
    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        "#include <common>\nuniform vec3 uColX;\nuniform vec3 uColY;\nuniform vec3 uColSection;\nvarying float vFigDir;\nvarying float vFigCap;",
      )
      .replace(
        "vec4 diffuseColor = vec4( diffuse, opacity );",
        [
          "vec3 figCol = mix(uColY, uColX, step(0.5, vFigDir));",
          "figCol = mix(figCol, uColSection, step(0.5, vFigCap));",
          "vec4 diffuseColor = vec4( figCol * diffuse, opacity );",
        ].join("\n"),
      );
  };
  mat.customProgramCacheKey = () => "fig-body";
  return mat;
}

export function makeSolidMaterial(
  color: string,
  opts: { roughness?: number; opacity?: number; cut?: CutLook; cutColor?: string } = {},
): THREE.MeshStandardMaterial {
  const opacity = opts.opacity ?? 1;
  const mat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(color),
    roughness: opts.roughness ?? 0.5,
    metalness: 0.0,
    envMapIntensity: 0.15,
    side: THREE.DoubleSide,
    transparent: opacity < 1,
    opacity,
    depthWrite: opacity >= 1,
  });
  const cut = opts.cut ?? "lit";
  if (cut !== "lit") {
    const c = new THREE.Color(opts.cutColor ?? color);
    const v = `vec3(${c.r.toFixed(4)}, ${c.g.toFixed(4)}, ${c.b.toFixed(4)})`;
    mat.onBeforeCompile = (shader) => {
      shader.fragmentShader = shader.fragmentShader.replace(
        "#include <opaque_fragment>",
        cut === "fill"
          ? `#include <opaque_fragment>\nif (!gl_FrontFacing) gl_FragColor.rgb = ${v};`
          : `#include <opaque_fragment>\ngl_FragColor.rgb = ${v};`,
      );
    };
    mat.customProgramCacheKey = () => `fig-solid-${cut}-${v}`;
  }
  return mat;
}

/**
 * Silver: a metal lit by the environment.
 *
 * Under an orthographic camera every point of a flat face reflects the same
 * direction, so a flat metal plate comes out one uniform grey and reads as
 * plastic. A studio photograph of a plate shows a soft gradient - the bright
 * ceiling in its upper part, the darker floor below - and that is what is
 * added here: a gentle ramp over the height of the part (zLo..zHi, part frame).
 */
export function makeSilverMaterial(
  pal: FigurePalette,
  ramp?: { zLo: number; zHi: number; partInv: THREE.Matrix4 },
): THREE.MeshPhysicalMaterial {
  const mat = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(pal.silver),
    metalness: 1.0,
    roughness: 0.28,
    clearcoat: 0.3,
    clearcoatRoughness: 0.15,
    envMapIntensity: 1.8,
    side: THREE.DoubleSide,
  });
  if (ramp) {
    const uniforms = {
      uZLo: { value: ramp.zLo },
      uZHi: { value: Math.max(ramp.zHi, ramp.zLo + 1e-6) },
      uPartInvS: { value: ramp.partInv.clone() },
    };
    mat.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, uniforms);
      shader.vertexShader = shader.vertexShader
        .replace("#include <common>", "#include <common>\nuniform mat4 uPartInvS;\nvarying float vSilverZ;")
        .replace("#include <begin_vertex>", "#include <begin_vertex>\nvSilverZ = (uPartInvS * modelMatrix * vec4(transformed, 1.0)).z;");
      shader.fragmentShader = shader.fragmentShader
        .replace("#include <common>", "#include <common>\nuniform float uZLo;\nuniform float uZHi;\nvarying float vSilverZ;")
        .replace(
          "#include <opaque_fragment>",
          "#include <opaque_fragment>\ngl_FragColor.rgb *= mix(0.78, 1.12, smoothstep(0.0, 1.0, (vSilverZ - uZLo) / (uZHi - uZLo)));",
        );
    };
    mat.customProgramCacheKey = () => "fig-silver-ramp";
  }
  return mat;
}

/**
 * One direction of a depth-aware Gaussian blur of an occlusion map.
 *
 * Screen-space occlusion is estimated with a per-pixel random rotation and
 * comes out grainy; the denoiser that follows removes most of that but leaves a
 * fine sand on flat, brightly lit faces, which in print reads as a surface
 * texture - the very thing a figure of the model should not have. Occlusion is
 * a low-frequency quantity, so it can be blurred hard, as long as the blur
 * stays on one surface: samples are weighted down by their depth difference
 * (`edgeMm`, millimetres of the part), so a crevice's shadow does not bleed
 * onto the filament in front of it.
 */
export function makeAoBlurMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      tAo: { value: null },
      tDepth: { value: null },
      resolution: { value: new THREE.Vector2(1, 1) },
      dir: { value: new THREE.Vector2(1, 0) },
      sigma: { value: 4.0 },
      depthMm: { value: 100.0 },
      edgeMm: { value: 0.05 },
    },
    vertexShader: "varying vec2 vUv;\nvoid main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }",
    fragmentShader: [
      "uniform sampler2D tAo;",
      "uniform sampler2D tDepth;",
      "uniform vec2 resolution;",
      "uniform vec2 dir;",
      "uniform float sigma;",
      "uniform float depthMm;",
      "uniform float edgeMm;",
      "varying vec2 vUv;",
      "void main() {",
      "  float d0 = texture2D(tDepth, vUv).x;",
      "  float a0 = texture2D(tAo, vUv).r;",
      "  if (d0 >= 1.0) { gl_FragColor = vec4(vec3(a0), 1.0); return; }",
      "  float sum = a0;",
      "  float wsum = 1.0;",
      "  int reach = int(ceil(2.5 * sigma));",
      "  for (int i = 1; i <= 64; i++) {",
      "    if (i > reach) break;",
      "    float g = exp(-0.5 * float(i * i) / (sigma * sigma));",
      "    for (int s = -1; s <= 1; s += 2) {",
      "      vec2 uv = vUv + dir * float(i * s) / resolution;",
      "      float d = texture2D(tDepth, uv).x;",
      "      if (d >= 1.0) continue;",
      "      float w = g * exp(-abs(d - d0) * depthMm / edgeMm);",
      "      sum += texture2D(tAo, uv).r * w;",
      "      wsum += w;",
      "    }",
      "  }",
      "  gl_FragColor = vec4(vec3(sum / wsum), 1.0);",
      "}",
    ].join("\n"),
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending,
  });
}

/**
 * The noise texture of the occlusion denoiser, from a fixed seed.
 *
 * GTAOPass builds its own from `Math.random`, so two exports of the same figure
 * came out a few grey levels apart along the crevices. A figure has to be
 * reproducible to the pixel: the same seed, the same texture (the layout of
 * GTAOPass.generateNoise).
 */
export function makeSeededAoNoise(size = 64, seed = 0x5eed): THREE.DataTexture {
  let t = seed >>> 0;
  const random = () => {
    // mulberry32
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
  const simplex = new SimplexNoise({ random } as Math);
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size; i++) {
    for (let j = 0; j < size; j++) {
      const k = (i * size + j) * 4;
      data[k] = (simplex.noise(i, j) * 0.5 + 0.5) * 255;
      data[k + 1] = (simplex.noise(i + size, j) * 0.5 + 0.5) * 255;
      data[k + 2] = (simplex.noise(i, j + size) * 0.5 + 0.5) * 255;
      data[k + 3] = (simplex.noise(i + size, j + size) * 0.5 + 0.5) * 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.needsUpdate = true;
  return tex;
}

/** A translucent wash for a face of the air region or of its boundary. */
export function makeWashMaterial(color: string, opacity: number): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    color: new THREE.Color(color),
    transparent: true,
    opacity,
    depthWrite: false,
    side: THREE.DoubleSide,
    toneMapped: false,
  });
}

/**
 * Light rig tied to the figure camera, so a top view, a front view and an
 * isometric view are lit the same way relative to the reader: key light from
 * the upper left, a soft fill from the lower right, a faint back light to part
 * neighbouring filaments, and a hemisphere for the shadowed sides.
 */
export function makeFigureLights(cam: THREE.Camera, target: THREE.Vector3): THREE.Object3D[] {
  cam.updateMatrixWorld(true);
  const e = cam.matrixWorld.elements;
  const right = new THREE.Vector3(e[0], e[1], e[2]).normalize();
  const up = new THREE.Vector3(e[4], e[5], e[6]).normalize();
  const toCam = new THREE.Vector3(e[8], e[9], e[10]).normalize();
  const place = (l: THREE.DirectionalLight, r: number, u: number, f: number) => {
    const d = new THREE.Vector3().addScaledVector(right, r).addScaledVector(up, u).addScaledVector(toCam, f).normalize();
    l.position.copy(target).addScaledVector(d, 1000);
    l.target.position.copy(target);
    l.target.updateMatrixWorld();
    return l;
  };
  // Budget: a face turned to the key light receives about 1.3x its albedo, so
  // the dark tone stays a colour instead of burning out to white on the crests
  // of the tubes, and the shadowed sides keep about a third of it.
  // The key comes from over the reader's left shoulder, so every face turned
  // to the reader (the top and both flanks of an isometric view) is lit and
  // none of them - a cut face, an electrode - drops into shadow; the fill from
  // the right keeps the right-hand faces a step darker, which is what gives
  // the solid its form.
  const key = place(new THREE.DirectionalLight(0xffffff, 0.9), -0.35, 0.65, 0.75);
  const fill = place(new THREE.DirectionalLight(0xffffff, 0.45), 0.8, -0.15, 0.55);
  const back = place(new THREE.DirectionalLight(0xffffff, 0.3), 0.2, 0.6, -0.75);
  const hemi = new THREE.HemisphereLight(0xffffff, 0xcfd5dc, 0.45);
  hemi.position.set(0, 0, 1);
  return [key, key.target, fill, fill.target, back, back.target, hemi];
}

let roomEnv: { target: THREE.WebGLRenderTarget; renderer: THREE.WebGLRenderer } | null = null;

/** Neutral studio environment for metals (built once per renderer). */
export function figureEnvironment(renderer: THREE.WebGLRenderer): THREE.Texture {
  if (roomEnv && roomEnv.renderer === renderer) return roomEnv.target.texture;
  roomEnv?.target.dispose();
  const pmrem = new THREE.PMREMGenerator(renderer);
  const room = new RoomEnvironment();
  const target = pmrem.fromScene(room, 0.04);
  room.dispose();
  pmrem.dispose();
  roomEnv = { target, renderer };
  return target.texture;
}

/**
 * Which axis the first layer runs along, read from the mesh itself: on a tube
 * running along x the normals have no x component, along y no y component.
 * Only the straight runs matter, so the U-turns barely move the averages.
 */
export function detectFirstLayerAlongX(geom: THREE.BufferGeometry, z0: number, pitch: number): boolean {
  const pos = geom.getAttribute("position");
  const nrm = geom.getAttribute("normal");
  if (!pos || !nrm) return true;
  let sx = 0;
  let sy = 0;
  // Layers interpenetrate (pitch < d), so only a thin band around the first
  // axis belongs to the first layer alone.
  const band = pitch * 0.2;
  const index = geom.getIndex();
  if (index) {
    // Area-weighted face normals: an adaptive B-rep tessellation puts most of
    // its vertices on the curved U-turns and few on the long straight runs, so
    // counting vertices would let the turns decide.
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const c = new THREE.Vector3();
    const n = new THREE.Vector3();
    const tris = index.count / 3;
    const step = Math.max(1, Math.floor(tris / 400000));
    for (let t = 0; t < tris; t += step) {
      a.fromBufferAttribute(pos, index.getX(3 * t));
      b.fromBufferAttribute(pos, index.getX(3 * t + 1));
      c.fromBufferAttribute(pos, index.getX(3 * t + 2));
      if (Math.abs((a.z + b.z + c.z) / 3 - z0) > band) continue;
      n.subVectors(b, a).cross(c.clone().sub(a)); // length = twice the area
      sx += Math.abs(n.x);
      sy += Math.abs(n.y);
    }
    return sx <= sy;
  }
  const step = Math.max(1, Math.floor(pos.count / 200000));
  for (let i = 0; i < pos.count; i += step) {
    if (Math.abs(pos.getZ(i) - z0) > band) continue;
    sx += Math.abs(nrm.getX(i));
    sy += Math.abs(nrm.getY(i));
  }
  return sx <= sy;
}
