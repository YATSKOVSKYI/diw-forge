// Parametric laboratory objects for process schemes.
//
// A process scheme (how a paste is prepared, how a specimen is printed, dried,
// converted and measured) needs pictures of ordinary laboratory things: jars,
// reagent bottles, vials, beakers, a magnetic stirrer. They are built here in
// real millimetres, so their proportions are those of the real objects, and
// they are made to read at a glance in print: glass looks like glass, a powder
// like a powder, a paste like a paste.
//
//   glass    - a real wall: outer and inner surface, a rolled rim, a thick
//              bottom. Almost clear face-on, denser and a little green-grey at
//              the silhouette (Fresnel), and it keeps the bright reflections of
//              the studio lights: the highlights are added to what lies behind
//              (premultiplied output), so they stay white on a clear wall.
//   liquid   - a volume that transmits and refracts the light and takes its
//              colour from how much of it the light crosses (attenuation), so
//              a solution is pale at the rim and deeper in the middle; an
//              opaque suspension is a glossy black.
//   powder   - a heap with a rough, grainy surface, a slight colour scatter and
//              loose grains on it.
//   paste    - a glossy, viscous swirl that mirrors the lights.
//   metal    - the stirrer's plate is brushed steel (anisotropic highlights).
//
// Everything stands on y = 0, y up. Names of points a scheme may point at are
// in `userData.marks` (object frame).

import * as THREE from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";

export const LAB = {
  ink: "#1c2530",
  glassTint: "#f3f8f9",
  glassEdge: "#3e5a5c",
  capBlue: "#5b7ea0",
  capDark: "#24272b",
  stirrerBody: "#ebe6da",
  stirrerPanel: "#56789a",
  knob: "#1f2226",
  barWhite: "#f7f7f3",
  powderPCS: "#efe0b1",
  powderDark: "#2a2b2e",
  paste: "#18191c",
  label: "#f5f2e9",
};

export type LiquidKind = "solution" | "solvent" | "glycerol" | "tmah" | "suspension";

// ── seeded randomness and small textures ───────────────────────────────────

/** Seeded random numbers (mulberry32): a scheme renders the same every time. */
export function rng(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

function canvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return [c, c.getContext("2d")!];
}

function texture(c: HTMLCanvasElement, srgb: boolean, repeat = 1): THREE.CanvasTexture {
  const t = new THREE.CanvasTexture(c);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(repeat, repeat);
  t.anisotropy = 8;
  t.needsUpdate = true;
  return t;
}

/** Fine grain for a powder: many small soft dots, light and dark. */
function grainTexture(seed: number): THREE.CanvasTexture {
  const [c, g] = canvas(512, 512);
  g.fillStyle = "#808080";
  g.fillRect(0, 0, 512, 512);
  const r = rng(seed);
  for (let i = 0; i < 22000; i++) {
    const x = r() * 512, y = r() * 512, s = 0.5 + r() * 1.1;
    const v = r() < 0.5 ? 40 + r() * 60 : 170 + r() * 70;
    g.fillStyle = `rgb(${v},${v},${v})`;
    g.beginPath();
    g.arc(x, y, s, 0, Math.PI * 2);
    g.fill();
  }
  return texture(c, false, 4);
}

/** Streaks of a stirred liquid, for the surface of a vortex (u: angle,
 *  v: along the profile; drawn only near the top of v). */
function swirlTexture(color: string, seed: number): THREE.CanvasTexture {
  const [c, g] = canvas(1024, 256);
  g.fillStyle = color;
  g.fillRect(0, 0, 1024, 256);
  const r = rng(seed);
  g.globalAlpha = 0.45;
  g.strokeStyle = "#ffffff";
  for (let i = 0; i < 70; i++) {
    const x0 = r() * 1024, w = 1.5 + r() * 4;
    g.lineWidth = w;
    g.beginPath();
    g.moveTo(x0, 256);
    g.bezierCurveTo(x0 + 120, 210, x0 + 260, 190, x0 + 420, 150);
    g.stroke();
  }
  return texture(c, true);
}

/** Enamel graduations of a beaker: ticks and numbers at `phi` (radians, the
 *  lathe's angle), heights as fractions of the band. */
function graduationTexture(phi: number, circumference: number, bandH: number, marks: { f: number; text?: string }[]): THREE.CanvasTexture {
  const W = 4096, H = 1024;
  const [c, g] = canvas(W, H);
  g.clearRect(0, 0, W, H);
  const pxU = W / circumference; // px per mm around
  const pxV = H / bandH; // px per mm up
  const u0 = ((phi / (Math.PI * 2)) % 1 + 1) % 1 * W;
  const tick = (f: number, lenMm: number, wMm: number) => {
    const y = H - f * H;
    g.fillRect(u0 - lenMm * pxU, y - (wMm * pxV) / 2, lenMm * pxU, wMm * pxV);
  };
  g.fillStyle = "rgba(255,255,255,0.96)";
  g.shadowColor = "rgba(40,50,60,0.55)";
  g.shadowBlur = 3;
  for (const m of marks) {
    tick(m.f, m.text ? 7.0 : 4.2, 0.55);
    if (m.text) {
      g.font = `bold ${Math.round(3.4 * pxV)}px Arial`;
      g.textBaseline = "middle";
      g.fillText(m.text, u0 + 1.2 * pxU, H - m.f * H);
    }
  }
  const t = texture(c, true);
  t.wrapT = THREE.ClampToEdgeWrapping;
  return t;
}

/** A paper label with a line of text. */
function labelTexture(text: string): THREE.CanvasTexture {
  const [c, g] = canvas(2048, 512);
  g.fillStyle = LAB.label;
  g.fillRect(0, 0, 2048, 512);
  g.fillStyle = "rgba(0,0,0,0.06)";
  for (let i = 0; i < 2048; i += 7) g.fillRect(i, 0, 1, 512);
  // Along the bottle's axis, reading towards the neck (as on a tipped bottle
  // in a drawing), on the side turned to the reader (u = 0.5).
  g.fillStyle = "#1b1c1f";
  g.font = "bold 70px Arial";
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.save();
  g.translate(1024, 256);
  g.rotate(-Math.PI / 2);
  g.fillText(text, 0, 0);
  g.restore();
  return texture(c, true);
}

/** Brushed metal: fine lines along one direction (a bump map). */
function brushedTexture(): THREE.CanvasTexture {
  const [c, g] = canvas(1024, 1024);
  g.fillStyle = "#808080";
  g.fillRect(0, 0, 1024, 1024);
  const r = rng(99);
  for (let i = 0; i < 2600; i++) {
    const y = r() * 1024;
    const v = 100 + r() * 60;
    g.strokeStyle = `rgba(${v},${v},${v},0.35)`;
    g.lineWidth = 0.6 + r();
    g.beginPath();
    g.moveTo(0, y);
    g.lineTo(1024, y + (r() - 0.5) * 3);
    g.stroke();
  }
  return texture(c, false, 1);
}

// ── materials ──────────────────────────────────────────────────────────────

/** Glass wall. Opacity grows from `a0` face-on to `a1` at the silhouette; the
 *  colour moves towards the edge tint there; highlights are added on top. */
export function glassMaterial(o: { a0?: number; a1?: number; edgeMix?: number; spec?: number; pow?: number } = {}): THREE.MeshPhysicalMaterial {
  const m = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(LAB.glassTint),
    roughness: 0.02,
    metalness: 0,
    envMapIntensity: 2.1,
    specularIntensity: 1,
    transparent: true,
    premultipliedAlpha: true,
    depthWrite: false,
    side: THREE.FrontSide,
  });
  const u = {
    uA0: { value: o.a0 ?? 0.025 },
    uA1: { value: o.a1 ?? 0.66 },
    uEdge: { value: new THREE.Color(LAB.glassEdge) },
    uEdgeMix: { value: o.edgeMix ?? 0.72 },
    uSpec: { value: o.spec ?? 1.0 },
    uPow: { value: o.pow ?? 2.6 },
  };
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, u);
    sh.fragmentShader = sh.fragmentShader
      .replace(
        "#include <common>",
        "#include <common>\nuniform float uA0;\nuniform float uA1;\nuniform vec3 uEdge;\nuniform float uEdgeMix;\nuniform float uSpec;\nuniform float uPow;",
      )
      .replace(
        "#include <opaque_fragment>",
        "float labFr = pow(1.0 - clamp(abs(dot(normalize(normal), normalize(vViewPosition))), 0.0, 1.0), uPow);\n" +
          "float labA = mix(uA0, uA1, labFr);\n" +
          "vec3 labBody = mix(totalDiffuse, uEdge, labFr * uEdgeMix);\n" +
          "vec3 labSpec = max(outgoingLight - totalDiffuse, vec3(0.0));\n" +
          "gl_FragColor = vec4(labBody * labA + labSpec * uSpec, labA);",
      )
      .replace("#include <premultiplied_alpha_fragment>", "");
  };
  m.customProgramCacheKey = () => `lab-glass2-${u.uA0.value}-${u.uA1.value}-${u.uEdgeMix.value}-${u.uSpec.value}-${u.uPow.value}`;
  return m;
}

/** A liquid of a given kind. Drawn as a lit, partly transparent volume of its
 *  own colour, denser towards its outline, with the highlights added on top
 *  (as the glass): a coloured filter cannot be carried by one alpha channel,
 *  and a scheme is read on a light page. `thickness` (mm) is kept for callers. */
export function liquidMaterial(kind: LiquidKind, thickness: number): THREE.MeshPhysicalMaterial {
  void thickness;
  if (kind === "suspension") {
    return new THREE.MeshPhysicalMaterial({
      color: new THREE.Color("#141518"),
      roughness: 0.1,
      metalness: 0,
      clearcoat: 1,
      clearcoatRoughness: 0.05,
      envMapIntensity: 1.4,
    });
  }
  const k = {
    solution: { color: "#9bcde9", a0: 0.3, a1: 0.62 },
    solvent: { color: "#d2ebf8", a0: 0.18, a1: 0.45 },
    glycerol: { color: "#2a82d0", a0: 0.82, a1: 0.95 },
    tmah: { color: "#7f8891", a0: 0.7, a1: 0.9 },
  }[kind];
  const m = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(k.color),
    roughness: 0.08,
    metalness: 0,
    clearcoat: 1,
    clearcoatRoughness: 0.04,
    envMapIntensity: 1.2,
    transparent: true,
    premultipliedAlpha: true,
    depthWrite: false,
  });
  const u = { uA0: { value: k.a0 }, uA1: { value: k.a1 } };
  m.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, u);
    sh.fragmentShader = sh.fragmentShader
      .replace("#include <common>", "#include <common>\nuniform float uA0;\nuniform float uA1;")
      .replace(
        "#include <opaque_fragment>",
        "float labFr = pow(1.0 - clamp(abs(dot(normalize(normal), normalize(vViewPosition))), 0.0, 1.0), 1.6);\n" +
          "float labA = mix(uA0, uA1, labFr);\n" +
          "vec3 labSpec = max(outgoingLight - totalDiffuse, vec3(0.0));\n" +
          "gl_FragColor = vec4(totalDiffuse * labA + labSpec * 0.9, labA);",
      )
      .replace("#include <premultiplied_alpha_fragment>", "");
  };
  m.customProgramCacheKey = () => `lab-liquid-${kind}`;
  return m;
}

/** Plastic, paint, rubber: a lit surface with an optional lacquer. */
export function solidMaterial(color: string, roughness = 0.5, metalness = 0, env = 0.6, clearcoat = 0): THREE.MeshPhysicalMaterial {
  return new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(color),
    roughness,
    metalness,
    envMapIntensity: env,
    clearcoat,
    clearcoatRoughness: 0.2,
  });
}

function steelMaterial(): THREE.MeshPhysicalMaterial {
  const m = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color("#d9dee3"),
    metalness: 1,
    roughness: 0.3,
    anisotropy: 0.7,
    anisotropyRotation: 0,
    envMapIntensity: 1.35,
  });
  m.bumpMap = brushedTexture();
  m.bumpScale = 0.15;
  return m;
}

function powderMaterial(color: string, seed: number): THREE.MeshPhysicalMaterial {
  const m = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(color),
    roughness: 0.96,
    metalness: 0,
    envMapIntensity: 0.35,
    vertexColors: true,
  });
  m.bumpMap = grainTexture(seed);
  m.bumpScale = 0.9;
  return m;
}

function pasteMaterial(): THREE.MeshPhysicalMaterial {
  return new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(LAB.paste),
    roughness: 0.13,
    metalness: 0,
    clearcoat: 1,
    clearcoatRoughness: 0.06,
    envMapIntensity: 1.7,
    sheen: 0.3,
    sheenColor: new THREE.Color("#3a3f47"),
  });
}

// ── geometry ───────────────────────────────────────────────────────────────

const V = (x: number, y: number) => new THREE.Vector2(x, y);
const SEG = 160;
/** Lathe seam at the back, away from the reader (camera azimuth about 24°). */
const SEAM = Math.PI + 0.42;

function latheGeo(points: THREE.Vector2[], segments = SEG): THREE.LatheGeometry {
  return new THREE.LatheGeometry(points, segments, SEAM, Math.PI * 2);
}

function mesh(geo: THREE.BufferGeometry, mat: THREE.Material, order = 0, shadow = true): THREE.Mesh {
  const m = new THREE.Mesh(geo, mat);
  m.renderOrder = order;
  m.userData.castShadow = shadow;
  return m;
}

function arc(cx: number, cy: number, r: number, t0: number, t1: number, n = 6): THREE.Vector2[] {
  const out: THREE.Vector2[] = [];
  for (let i = 0; i <= n; i++) {
    const t = t0 + ((t1 - t0) * i) / n;
    out.push(V(cx + r * Math.cos(t), cy + r * Math.sin(t)));
  }
  return out;
}

/** Push the rim out into a pouring lip around angle `phi`. */
function spout(geo: THREE.BufferGeometry, phi: number, size: number, top: number) {
  const pos = geo.getAttribute("position");
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const r = Math.hypot(x, z);
    if (r < 1e-6) continue;
    let d = Math.atan2(x, z) - phi;
    d = Math.atan2(Math.sin(d), Math.cos(d));
    const w = 0.42;
    if (Math.abs(d) >= w) continue;
    const s = THREE.MathUtils.smoothstep(y, top - 9, top + 1);
    const k = (1 - Math.abs(d) / w) ** 2 * s;
    const nr = r + size * k;
    pos.setXYZ(i, (x / r) * nr, y + 0.35 * size * k, (z / r) * nr);
  }
  geo.computeVertexNormals();
}

/**
 * A glass vessel from its outer profile (bottom centre first, rim last): the
 * outer surface with a rolled rim, the inner surface `wall` inside it (the
 * bottom `bottom` thick). Drawn inner first (the far wall), then whatever is
 * inside, then the outer surface.
 */
function vessel(outer: THREE.Vector2[], wall: number, bottom: number, o: { spoutPhi?: number; spoutSize?: number } = {}): THREE.Group {
  const inner: THREE.Vector2[] = [];
  for (let i = 0; i < outer.length; i++) {
    const a = outer[Math.max(0, i - 1)], b = outer[Math.min(outer.length - 1, i + 1)];
    const tx = b.x - a.x, ty = b.y - a.y;
    const l = Math.hypot(tx, ty) || 1;
    const nx = -ty / l, ny = tx / l; // inwards: towards the axis on a wall, up on the bottom
    const t = wall + (bottom - wall) * ny * ny;
    inner.push(V(Math.max(0, outer[i].x + nx * t), outer[i].y + ny * t));
  }
  inner[0] = V(0, bottom);
  const top = outer[outer.length - 1];
  const innerTop = inner[inner.length - 1];
  innerTop.y = top.y;
  const rimR = (top.x - innerTop.x) / 2;
  const outerProfile = [...outer, ...arc(top.x - rimR, top.y, rimR, 0, Math.PI, 8).slice(1)];
  const innerProfile = inner.slice().reverse();
  const g = new THREE.Group();
  const og = latheGeo(outerProfile);
  const ig = latheGeo(innerProfile);
  if (o.spoutPhi !== undefined) {
    spout(og, o.spoutPhi, o.spoutSize ?? 3, top.y);
    spout(ig, o.spoutPhi, o.spoutSize ?? 3, top.y);
  }
  g.add(mesh(ig, glassMaterial({ a0: 0.03, a1: 0.5, edgeMix: 0.6, spec: 0.7 }), 2, false));
  g.add(mesh(og, glassMaterial(), 5, false));
  g.userData.innerR = innerTop.x;
  return g;
}

/** A liquid filling a vessel of inner radius `r` (floor at `y0`, corner `c`)
 *  up to `h`: a meniscus at the wall, a vortex of depth `vortex`, optionally
 *  stirred streaks on its surface. */
function liquid(kind: LiquidKind, r: number, y0: number, c: number, h: number, vortex = 0, streaks = false): THREE.Mesh {
  const p: THREE.Vector2[] = [V(0, y0), V(r - c, y0), ...arc(r - c, y0 + c, c, -Math.PI / 2, 0, 5).slice(1), V(r, h + 0.9)];
  const n = 40;
  for (let i = 1; i <= n; i++) {
    const x = r * (1 - i / n);
    const menis = 0.9 * Math.exp(-((r - x) / 1.2));
    p.push(V(x, h + menis - vortex * Math.exp(-((x / (r * 0.34)) ** 2))));
  }
  const geo = latheGeo(p);
  const mat = liquidMaterial(kind, r * 1.6);
  if (streaks) {
    mat.map = swirlTexture(kind === "suspension" ? "#6b6f76" : "#ffffff", 5);
    mat.map.repeat.set(3, 1);
  }
  return mesh(geo, mat, 3, false);
}

/** A screw cap or lid with fine grip ridges and a rounded top. */
function cap(r: number, h: number, color: string, ridges = 90, gloss = 0.35): THREE.Mesh {
  const p: THREE.Vector2[] = [V(0, 0), V(r, 0), V(r, h - 1.8), ...arc(r - 1.8, h - 1.8, 1.8, 0, Math.PI / 2, 6).slice(1), V(0, h)];
  const geo = latheGeo(p, 240);
  const pos = geo.getAttribute("position");
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const rr = Math.hypot(x, z);
    if (rr > r - 0.05 && y > 0.9 && y < h - 2.0) {
      const a = Math.atan2(z, x);
      const k = 1 + 0.018 * Math.pow(Math.abs(Math.cos((a * ridges) / 2)), 0.6);
      pos.setX(i, x * k);
      pos.setZ(i, z * k);
    }
  }
  geo.computeVertexNormals();
  return mesh(geo, solidMaterial(color, gloss, 0, 0.8, 0.35), 0, true);
}

// ── objects ────────────────────────────────────────────────────────────────

/** Wide-mouth jar with a screw lid. */
export function jar(o: { r?: number; h?: number; content?: "powder" | "paste" | "none"; lid?: boolean; seed?: number } = {}): THREE.Group {
  const r = o.r ?? 24;
  const h = o.h ?? 46;
  const g = new THREE.Group();
  const neck = r - 2.4;
  const outer = [V(0, 0), V(r - 4, 0), ...arc(r - 4, 4, 4, -Math.PI / 2, 0, 6).slice(1), V(r, h - 8), ...arc(r - 2.4, h - 8, 2.4, 0, Math.PI / 2, 5).slice(1), V(neck, h)];
  g.add(vessel(outer, 1.6, 3.2));
  // Thread rings under the lid.
  if (o.lid !== false) {
    for (const y of [h - 4.2, h - 2.0]) {
      const ring = mesh(new THREE.TorusGeometry(neck + 0.2, 0.45, 8, SEG), glassMaterial({ a0: 0.2, a1: 0.7 }), 6, false);
      ring.rotation.x = Math.PI / 2;
      ring.position.y = y;
      g.add(ring);
    }
  }
  const inner = r - 1.6;
  if (o.content === "powder") g.add(powderHeap(inner - 0.1, 3.2, o.seed ?? 7));
  else if (o.content === "paste") g.add(pasteSwirl(inner - 0.1, 3.2, h));
  if (o.lid !== false) {
    const lid = cap(r + 0.8, 12, LAB.capBlue, 120);
    lid.position.y = h - 5;
    g.add(lid);
  }
  g.userData.marks = { body: new THREE.Vector3(0, h * 0.5, r) };
  return g;
}

/** A settled powder in a vessel of inner radius `r`: a layer and a heap with
 *  a rough surface, a scatter of colour and loose grains. */
function powderHeap(r: number, y0: number, seed: number): THREE.Group {
  const g = new THREE.Group();
  const rand = rng(seed);
  const base = 7;
  const peak = 13;
  const heapY = (x: number) => y0 + base + peak * Math.pow(Math.max(0, 1 - x / r), 1.35) * (1 - 0.12 * (x / r));
  const p: THREE.Vector2[] = [V(0, y0), V(r, y0), V(r, y0 + base)];
  const n = 36;
  for (let i = 1; i <= n; i++) {
    const x = r * (1 - i / n);
    p.push(V(x, heapY(x)));
  }
  const geo = latheGeo(p, 200);
  const pos = geo.getAttribute("position");
  const colors: number[] = [];
  const noise = (x: number, z: number) =>
    0.55 * Math.sin(x * 0.9 + 1.3) * Math.cos(z * 0.8 - 0.4) + 0.3 * Math.sin(x * 2.3 - z * 1.7) + 0.15 * Math.sin(x * 5.1 + z * 4.3);
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    if (y > y0 + base + 0.3) pos.setY(i, y + noise(x, z) * 0.55 + (rand() - 0.5) * 0.25);
    const k = 0.94 + rand() * 0.1;
    colors.push(k, k, k * 0.99);
  }
  geo.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  geo.computeVertexNormals();
  g.add(mesh(geo, powderMaterial(LAB.powderPCS, seed), 0, true));
  // Loose grains on the heap.
  const grains = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 1), solidMaterial(LAB.powderPCS, 0.95, 0, 0.3), 260);
  const m4 = new THREE.Matrix4();
  for (let i = 0; i < 260; i++) {
    const x = Math.sqrt(rand()) * r * 0.95, a = rand() * Math.PI * 2;
    const s = 0.22 + rand() * 0.38;
    m4.compose(
      new THREE.Vector3(x * Math.cos(a), heapY(x) + s * 0.4, x * Math.sin(a)),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(rand() * 3, rand() * 3, rand() * 3)),
      new THREE.Vector3(s, s * (0.7 + rand() * 0.4), s),
    );
    grains.setMatrixAt(i, m4);
  }
  grains.userData.castShadow = true;
  g.add(grains);
  return g;
}

/** A tube whose radius changes along it (a paste swirl, a powder stream). */
function taperedTube(curve: THREE.Curve<THREE.Vector3>, radius: (t: number) => number, segs = 400, radial = 20): THREE.BufferGeometry {
  const frames = curve.computeFrenetFrames(segs, false);
  const pos: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const p = curve.getPointAt(t);
    const N = frames.normals[i], B = frames.binormals[i];
    const rr = radius(t);
    for (let j = 0; j <= radial; j++) {
      const a = (j / radial) * Math.PI * 2;
      const cx = Math.cos(a), sx = Math.sin(a);
      pos.push(p.x + rr * (cx * N.x + sx * B.x), p.y + rr * (cx * N.y + sx * B.y), p.z + rr * (cx * N.z + sx * B.z));
    }
  }
  for (let i = 0; i < segs; i++) {
    for (let j = 0; j < radial; j++) {
      const a = i * (radial + 1) + j, b = (i + 1) * (radial + 1) + j;
      idx.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

/** A paste in a jar: a glossy mass and, on it, the swirl it was piped in. */
function pasteSwirl(r: number, y0: number, h: number): THREE.Group {
  const g = new THREE.Group();
  const fill = y0 + (h - y0) * 0.42;
  const surf = (x: number) => fill + 2.5 * Math.pow(Math.max(0, 1 - x / r), 0.8);
  const p: THREE.Vector2[] = [V(0, y0), V(r, y0), V(r, fill)];
  for (let i = 1; i <= 24; i++) {
    const x = r * (1 - i / 24);
    p.push(V(x, surf(x)));
  }
  g.add(mesh(latheGeo(p), pasteMaterial(), 0, true));
  // Swirl: a conical helix, thick at the bottom, thinning to a curled tip.
  const pts: THREE.Vector3[] = [];
  const turns = 2.6;
  const n = 260;
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const rr = r * (0.72 - 0.66 * t);
    const a = t * turns * Math.PI * 2 + 0.6;
    pts.push(new THREE.Vector3(rr * Math.cos(a), surf(rr) + 2.6 + 9.5 * t, rr * Math.sin(a)));
  }
  const last = pts[pts.length - 1];
  pts.push(last.clone().add(new THREE.Vector3(-1.2, 2.2, 0.6)), last.clone().add(new THREE.Vector3(-2.8, 2.6, 1.2)));
  const curve = new THREE.CatmullRomCurve3(pts, false, "centripetal");
  g.add(mesh(taperedTube(curve, (t) => 3.9 * (1 - t) ** 0.55 + 0.5), pasteMaterial(), 0, true));
  return g;
}

/** Narrow-neck reagent bottle with a screw cap. */
export function reagentBottle(o: { r?: number; body?: number; liquid?: LiquidKind; fill?: number; capColor?: string; cap?: boolean; label?: string } = {}): THREE.Group {
  const r = o.r ?? 18;
  const body = o.body ?? 42;
  const neckR = r * 0.46;
  const g = new THREE.Group();
  const outer: THREE.Vector2[] = [V(0, 0), V(r - 3.5, 0), ...arc(r - 3.5, 3.5, 3.5, -Math.PI / 2, 0, 6).slice(1), V(r, body)];
  for (let i = 1; i <= 12; i++) {
    const t = i / 12;
    outer.push(V(r - (r - neckR) * (1 - Math.cos((t * Math.PI) / 2)), body + 14 * Math.sin((t * Math.PI) / 2)));
  }
  outer.push(V(neckR, body + 22));
  g.add(vessel(outer, 1.5, 3.4));
  if (o.liquid) {
    const lv = 3.4 + (body - 4) * (o.fill ?? 0.6);
    g.add(liquid(o.liquid, r - 1.6, 3.45, 2.2, lv));
  }
  if (o.label) {
    const band = mesh(
      new THREE.CylinderGeometry(r + 0.12, r + 0.12, body * 0.7, SEG, 1, true, SEAM, Math.PI * 2),
      new THREE.MeshPhysicalMaterial({ map: labelTexture(o.label), roughness: 0.75, envMapIntensity: 0.4 }),
      4,
      true,
    );
    band.position.y = body * 0.47;
    g.add(band);
  }
  if (o.cap !== false) {
    const c = cap(neckR + 2.4, 13, o.capColor ?? LAB.capBlue, 72);
    c.position.y = body + 18.5;
    g.add(c);
  }
  g.userData.marks = { body: new THREE.Vector3(0, body * 0.5, r) };
  g.userData.dims = { r, body, neckR };
  return g;
}

/** Small vial with a dark screw cap. */
export function vial(o: { liquid: LiquidKind; fill?: number; r?: number; body?: number }): THREE.Group {
  const r = o.r ?? 12;
  const body = o.body ?? 44;
  const g = new THREE.Group();
  const outer: THREE.Vector2[] = [V(0, 0), V(r - 2, 0), ...arc(r - 2, 2, 2, -Math.PI / 2, 0, 5).slice(1), V(r, body)];
  outer.push(...arc(r - 2.2, body, 2.2, 0, Math.PI / 2, 5).slice(1), V(r * 0.72, body + 3.5), V(r * 0.72, body + 9));
  g.add(vessel(outer, 1.1, 2.6));
  g.add(liquid(o.liquid, r - 1.2, 2.65, 1.2, 2.6 + (body - 3) * (o.fill ?? 0.72)));
  const c = cap(r * 0.72 + 1.8, 14, LAB.capDark, 60, 0.3);
  c.position.y = body + 5;
  g.add(c);
  g.userData.marks = { body: new THREE.Vector3(0, body * 0.5, r) };
  return g;
}

/** Griffin beaker with a pouring lip, enamel graduations, optionally a liquid
 *  with a vortex, a stirring bar and bubbles. */
export function beaker(o: { r?: number; h?: number; liquid?: LiquidKind; fill?: number; vortex?: number; stirBar?: boolean; bubbles?: boolean } = {}): THREE.Group {
  const r = o.r ?? 26;
  const h = o.h ?? 72;
  const g = new THREE.Group();
  const outer = [V(0, 0), V(r - 3, 0), ...arc(r - 3, 3, 3, -Math.PI / 2, 0, 6).slice(1), V(r, h - 3), V(r + 0.7, h)];
  // Lip at the back left, as a beaker usually stands in a drawing.
  const lip = SEAM + 0.9;
  g.add(vessel(outer, 1.3, 2.6, { spoutPhi: lip, spoutSize: 3.2 }));
  const inner = r - 1.3;
  if (o.stirBar) {
    const bar = mesh(new THREE.CapsuleGeometry(2.6, 15, 8, 20), solidMaterial(LAB.barWhite, 0.28, 0, 0.9, 0.3), 0, true);
    bar.rotation.z = Math.PI / 2;
    bar.rotation.y = 0.45;
    bar.position.y = 2.6 + 2.6;
    g.add(bar);
    const ring = mesh(new THREE.TorusGeometry(2.7, 0.5, 10, 30), solidMaterial("#e9e9e5", 0.3, 0, 0.8), 0, true);
    ring.rotation.y = Math.PI / 2 + 0.45;
    ring.position.y = 5.2;
    g.add(ring);
  }
  const top = 2.6 + (h - 6) * (o.fill ?? 0.62);
  if (o.liquid) {
    g.add(liquid(o.liquid, inner - 0.05, 2.65, 2.2, top, o.vortex ?? 0, (o.vortex ?? 0) > 0));
    if (o.bubbles && o.liquid !== "suspension") {
      const rand = rng(21);
      const bm = glassMaterial({ a0: 0.25, a1: 0.85, spec: 1.2 });
      for (let i = 0; i < 16; i++) {
        const a = rand() * Math.PI * 2, rr = inner * (0.15 + 0.6 * rand());
        const b = mesh(new THREE.SphereGeometry(0.4 + rand() * 0.8, 14, 10), bm, 4, false);
        b.position.set(rr * Math.cos(a), 6 + rand() * (top - 10), rr * Math.sin(a));
        g.add(b);
      }
    }
  }
  // Enamel graduations on the side turned to the reader's left.
  const phiMarks = 24 * (Math.PI / 180) - 0.62 - SEAM;
  const bandLo = h * 0.2, bandHi = h * 0.9;
  const tex = graduationTexture(
    phiMarks,
    2 * Math.PI * (r + 0.08),
    bandHi - bandLo,
    [
      { f: 0.1, text: "100" }, { f: 0.2 }, { f: 0.3, text: "200" }, { f: 0.4 }, { f: 0.5, text: "300" },
      { f: 0.6 }, { f: 0.7, text: "400" }, { f: 0.8 }, { f: 0.9, text: "500" },
    ],
  );
  const band = mesh(
    new THREE.CylinderGeometry(r + 0.08, r + 0.08, bandHi - bandLo, SEG, 1, true, SEAM, Math.PI * 2),
    new THREE.MeshPhysicalMaterial({ map: tex, transparent: true, alphaTest: 0.08, roughness: 0.45, envMapIntensity: 0.6, depthWrite: false }),
    6,
    false,
  );
  band.position.y = (bandLo + bandHi) / 2;
  g.add(band);
  g.userData.liquid = top - (o.vortex ?? 0) * 0.6;
  return g;
}

/** Magnetic stirrer: a body with a sloping front, a brushed steel plate, a
 *  blue-grey control panel with two knobs, a rocker switch and a lamp. */
export function magneticStirrer(o: { w?: number; d?: number; h?: number } = {}): THREE.Group {
  const W = o.w ?? 96;
  const D = o.d ?? 92;
  const H = o.h ?? 36;
  const foot = 3;
  const run = 20; // horizontal run of the slope
  const low = 8; // front edge height
  const g = new THREE.Group();
  // Side profile in (u = world z, y), rounded corners.
  const s = new THREE.Shape();
  const c = 3;
  s.moveTo(-D / 2 + c, 0);
  s.lineTo(D / 2 - c, 0);
  s.quadraticCurveTo(D / 2, 0, D / 2, c);
  s.lineTo(D / 2, low - c * 0.5);
  s.quadraticCurveTo(D / 2, low + c * 0.3, D / 2 - c * 0.4, low + c * 0.9);
  s.lineTo(D / 2 - run + c * 0.6, H - c * 0.6);
  s.quadraticCurveTo(D / 2 - run, H, D / 2 - run - c, H);
  s.lineTo(-D / 2 + c, H);
  s.quadraticCurveTo(-D / 2, H, -D / 2, H - c);
  s.lineTo(-D / 2, c);
  s.quadraticCurveTo(-D / 2, 0, -D / 2 + c, 0);
  const bevel = 3;
  const geo = new THREE.ExtrudeGeometry(s, { depth: W - 2 * bevel, bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel * 0.8, bevelSegments: 6, curveSegments: 10 });
  geo.rotateY(-Math.PI / 2);
  geo.computeBoundingBox();
  const bb = geo.boundingBox!;
  geo.translate(-(bb.min.x + bb.max.x) / 2, foot - bb.min.y, 0);
  g.add(mesh(geo, solidMaterial(LAB.stirrerBody, 0.42, 0, 0.7, 0.35), 0, true));
  const topY = foot + (bb.max.y - bb.min.y);
  // The slope: from the front edge (z about D/2, y = foot + low) up to the top.
  const z0 = D / 2 + bevel * 0.2, y0 = foot + low + 1.2;
  const z1 = D / 2 - run + 1.2, y1 = foot + H - 0.4;
  const slopeLen = Math.hypot(z0 - z1, y1 - y0);
  const ang = Math.atan2(z0 - z1, y1 - y0); // from vertical, leaning back
  const mid = new THREE.Vector3(0, (y0 + y1) / 2, (z0 + z1) / 2);
  const nrm = new THREE.Vector3(0, Math.sin(ang), Math.cos(ang)); // out of the slope
  // The bevel grows the profile by bevelSize: the real slope face is that far out.
  mid.addScaledVector(nrm, bevel * 0.8);
  const panel = mesh(new RoundedBoxGeometry(W * 0.84, slopeLen * 0.74, 1.4, 3, 0.6), solidMaterial(LAB.stirrerPanel, 0.32, 0, 0.8, 0.5), 0, true);
  panel.position.copy(mid).addScaledVector(nrm, 0.3);
  panel.rotation.x = -ang;
  g.add(panel);
  const onSlope = (x: number, along: number, out: number) =>
    mid.clone().add(new THREE.Vector3(x, 0, 0)).addScaledVector(new THREE.Vector3(0, Math.cos(ang), -Math.sin(ang)), along).addScaledVector(nrm, out);
  // Knobs: skirt, gripped body, flat top with an index line.
  for (const x of [-W * 0.27, -W * 0.08]) {
    const kp = [V(0, 0), V(7.2, 0), V(7.2, 1.4), V(6.2, 1.8), V(6.0, 7.2), ...arc(5.0, 7.2, 1.0, 0, Math.PI / 2, 4).slice(1), V(0, 8.2)];
    const kg = new THREE.LatheGeometry(kp, 120);
    const pos = kg.getAttribute("position");
    for (let i = 0; i < pos.count; i++) {
      const px = pos.getX(i), py = pos.getY(i), pz = pos.getZ(i);
      const rr = Math.hypot(px, pz);
      if (rr > 5.6 && py > 2 && py < 7) {
        const k = 1 + 0.06 * Math.pow(Math.abs(Math.cos(Math.atan2(pz, px) * 9)), 2);
        pos.setX(i, px * k);
        pos.setZ(i, pz * k);
      }
    }
    kg.computeVertexNormals();
    const knob = mesh(kg, solidMaterial(LAB.knob, 0.3, 0, 0.9, 0.4), 0, true);
    knob.position.copy(onSlope(x, 0.5, 1.2));
    knob.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), nrm);
    g.add(knob);
    const idx = mesh(new THREE.BoxGeometry(0.8, 0.3, 4.2), solidMaterial("#f2f2ee", 0.5), 0, false);
    idx.position.copy(onSlope(x, 2.2, 1.2 + 8.25));
    idx.quaternion.copy(knob.quaternion);
    g.add(idx);
  }
  const sw = mesh(new RoundedBoxGeometry(7.5, 1.6, 11, 2, 0.6), solidMaterial("#1b1d20", 0.35, 0, 0.8, 0.3), 0, true);
  sw.position.copy(onSlope(W * 0.3, 0.2, 1.6));
  sw.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), nrm);
  g.add(sw);
  const rocker = mesh(new RoundedBoxGeometry(6.4, 1.6, 4.6, 2, 0.5), solidMaterial("#c9392f", 0.35, 0, 0.8, 0.3), 0, false);
  rocker.position.copy(onSlope(W * 0.3, 2.6, 2.6));
  rocker.quaternion.copy(sw.quaternion);
  g.add(rocker);
  const led = mesh(new THREE.SphereGeometry(1.25, 16, 12), new THREE.MeshPhysicalMaterial({ color: "#ffb347", emissive: "#ff8a1c", emissiveIntensity: 1.4, roughness: 0.3 }), 0, false);
  led.position.copy(onSlope(W * 0.14, 3.2, 1.3));
  g.add(led);
  // Steel plate on a dark gasket.
  const topDepth = D - run - 6;
  const zc = (-D / 2 + (D / 2 - run)) / 2;
  const gasket = mesh(new RoundedBoxGeometry(W * 0.8, 2.2, topDepth * 0.86, 3, 1), solidMaterial("#3a3d42", 0.6), 0, true);
  gasket.position.set(0, topY + 0.9, zc);
  g.add(gasket);
  const plate = mesh(new RoundedBoxGeometry(W * 0.82, 3.2, topDepth * 0.88, 4, 1.4), steelMaterial(), 0, true);
  plate.position.set(0, topY + 2.6, zc);
  g.add(plate);
  for (const [x, z] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
    const f = mesh(new THREE.CylinderGeometry(4.2, 4.8, foot, 24), solidMaterial("#2e3136", 0.7), 0, true);
    f.position.set(x * (W / 2 - 11), foot / 2, z * (D / 2 - 11));
    g.add(f);
  }
  g.userData.top = topY + 4.2;
  g.userData.plateZ = zc;
  return g;
}

/** A beaker standing on a magnetic stirrer. */
export function stirredBeaker(o: Parameters<typeof beaker>[0] = {}): THREE.Group {
  const g = new THREE.Group();
  const s = magneticStirrer();
  g.add(s);
  const b = beaker(o);
  b.position.set(0, s.userData.top as number, s.userData.plateZ as number);
  g.add(b);
  const base = s.userData.top as number;
  const zc = s.userData.plateZ as number;
  g.userData.marks = {
    liquid: new THREE.Vector3(0, base + (b.userData.liquid as number), zc),
    rim: new THREE.Vector3(0, base + (o.h ?? 72), zc),
    body: new THREE.Vector3(0, base * 0.5, 45),
  };
  return g;
}

/** A reagent bottle tipped over a point, pouring a powder stream down to
 *  `drop` (group frame, y up). The mouth is at the origin. */
export function pouringBottle(o: { tilt?: number; drop?: THREE.Vector3; seed?: number; label?: string } = {}): THREE.Group {
  const g = new THREE.Group();
  const tilt = o.tilt ?? 2.15;
  const bottle = reagentBottle({ r: 15, body: 36, cap: false, label: o.label });
  const { r, body, neckR } = bottle.userData.dims as { r: number; body: number; neckR: number };
  // The powder rests in the shoulder and the neck.
  const pr: THREE.Vector2[] = [V(0, 20), V(r - 1.6, 20), V(r - 1.6, body)];
  for (let i = 1; i <= 12; i++) {
    const t = i / 12;
    pr.push(V(r - 1.6 - (r - 1.6 - (neckR - 1.4)) * (1 - Math.cos((t * Math.PI) / 2)), body + 14 * Math.sin((t * Math.PI) / 2)));
  }
  pr.push(V(neckR - 1.4, body + 22), V(0, body + 22));
  const pg = latheGeo(pr);
  const cols: number[] = [];
  const rand = rng(o.seed ?? 11);
  for (let i = 0; i < pg.getAttribute("position").count; i++) {
    const k = 0.9 + rand() * 0.2;
    cols.push(k, k, k);
  }
  pg.setAttribute("color", new THREE.Float32BufferAttribute(cols, 3));
  bottle.add(mesh(pg, powderMaterial(LAB.powderDark, 3), 0, true));
  bottle.position.y = -(body + 22);
  const pivot = new THREE.Group();
  pivot.add(bottle);
  pivot.rotation.z = -tilt;
  g.add(pivot);
  // The stream: a thin, thinning column of powder, a haze of fine grains
  // around it widening as it falls, and a little dust where it lands.
  const drop = o.drop ?? new THREE.Vector3(5, -40, 0);
  const curve = new THREE.QuadraticBezierCurve3(new THREE.Vector3(0, 0, 0), new THREE.Vector3(drop.x * 0.15, drop.y * 0.45, 0), drop);
  const sg = taperedTube(curve, (t) => 1.7 - 0.9 * t, 120, 16);
  const cc: number[] = [];
  for (let i = 0; i < sg.getAttribute("position").count; i++) cc.push(1, 1, 1);
  sg.setAttribute("color", new THREE.Float32BufferAttribute(cc, 3));
  g.add(mesh(sg, powderMaterial(LAB.powderDark, 4), 0, true));
  const NG = 420;
  const grains = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 0), solidMaterial(LAB.powderDark, 0.9, 0, 0.3), NG);
  const m4 = new THREE.Matrix4();
  const q = new THREE.Quaternion();
  for (let i = 0; i < NG; i++) {
    const landing = i > NG * 0.85;
    const t = landing ? 0.97 + 0.03 * rand() : Math.pow(rand(), 0.8);
    const p = curve.getPoint(Math.min(1, t));
    const s = 0.12 + rand() * (landing ? 0.3 : 0.26);
    const spread = landing ? 7 : 0.8 + 3.2 * t;
    const a = rand() * Math.PI * 2, rr = spread * Math.sqrt(rand()) * 0.5;
    q.setFromEuler(new THREE.Euler(rand() * 3, rand() * 3, rand() * 3));
    m4.compose(
      new THREE.Vector3(p.x + rr * Math.cos(a), p.y + (rand() - 0.5) * (landing ? 3 : 1.4), p.z + rr * Math.sin(a)),
      q,
      new THREE.Vector3(s, s, s),
    );
    grains.setMatrixAt(i, m4);
  }
  grains.userData.castShadow = true;
  g.add(grains);
  const along = (y: number) => new THREE.Vector3(0, y - (body + 22), 0).applyAxisAngle(new THREE.Vector3(0, 0, 1), -tilt);
  const flank = along(body * 0.45).add(new THREE.Vector3(r, 0, 0).applyAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI - tilt));
  g.userData.marks = { drop: drop.clone(), body: along(body * 0.55), base: along(6), flank };
  return g;
}

/** Free every GPU resource of an object tree. */
export function disposeTree(obj: THREE.Object3D): void {
  obj.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.geometry) m.geometry.dispose();
    const mat = m.material as THREE.Material | THREE.Material[] | undefined;
    const mats = Array.isArray(mat) ? mat : mat ? [mat] : [];
    for (const x of mats) {
      for (const v of Object.values(x)) if (v instanceof THREE.Texture) v.dispose();
      x.dispose();
    }
  });
}
