// Offscreen renderer of scheme objects (labObjects.ts): a small product studio.
//
// Every object of a scheme is photographed the same way, so the pictures of a
// scheme belong together:
//   - an orthographic camera from a little above and to the right;
//   - a studio: a soft key light from the upper left that casts soft shadows,
//     a fill from the right, a rim light from behind, a hemisphere, and a
//     room environment whose light panels are what glass, steel and a glossy
//     paste reflect;
//   - the object stands on an invisible floor that only receives its shadow,
//     plus a soft contact shadow under its foot;
//   - a filmic tone curve (highlight roll-off on glass and metal).
//
// Transparency. A picture must lie on any page, so it has to carry an alpha
// channel - but glass is mostly what shows through it plus highlights, and a
// transmitting liquid is lit by what lies behind. The object is therefore
// photographed twice, over black and over white, and colour and alpha are
// solved from the pair (difference matting): alpha = 1 - (white - black),
// colour = black / alpha. A highlight on a clear wall comes out as white with
// the alpha of its brightness - exactly what it adds to a light page.
//
// Both shots are made at `supersample` times the final resolution and reduced
// (in premultiplied colour), and an optional thin ink contour around the
// silhouette gives the drawn look of a scientific illustration.

import * as THREE from "three";
import { disposeTree } from "@/lib/labObjects";

export interface LabShot {
  /** PNG, transparent background. */
  url: string;
  /** Printed size of the picture, millimetres. */
  wMm: number;
  hMm: number;
  /** Where the object's origin lands, millimetres from the picture's top-left. */
  ox: number;
  oy: number;
  px: { w: number; h: number };
  /** Named points of the object (userData.marks, object frame) and the
   *  outline's extremes ("@top", "@bottom", "@left", "@right"), where they
   *  land: millimetres from the picture's top-left. */
  marks: Record<string, { x: number; y: number }>;
}

export interface LabShotOptions {
  /** Printed millimetres per millimetre of the object. */
  scale: number;
  /** Pixels per printed inch. */
  dpi?: number;
  /** Camera elevation and azimuth, degrees. */
  elev?: number;
  azim?: number;
  /** Empty border around the object, printed millimetres. */
  marginMm?: number;
  /** Render at this many times the resolution, then reduce. */
  supersample?: number;
  /** Floor shadow (key light) and contact shadow strength, 0..1. */
  shadow?: number;
  /** Ink contour around the silhouette: width in printed mm (0 = none). */
  contourMm?: number;
  contourColor?: string;
}

/**
 * A dark photographic studio: what glass, steel, a liquid and a glossy paste
 * reflect. A bright room (RoomEnvironment) lays a milky veil over every glass
 * wall and turns a black suspension grey; product photographers light glass
 * against a dark surround with a few softboxes, so that the glass stays clear
 * and its edges carry clean bright strips. Here: dark walls, a mid-grey floor,
 * a large softbox overhead, two tall strips to the left and right of the camera
 * (the vertical highlights of glassware), a small one in front on the left and
 * a weak one behind for the rims.
 */
function studioEnvironment(azimDeg = 24): THREE.Scene {
  const s = new THREE.Scene();
  const wall = new THREE.Mesh(
    new THREE.BoxGeometry(44, 32, 44),
    new THREE.MeshBasicMaterial({ color: new THREE.Color(0.15, 0.16, 0.18), side: THREE.BackSide }),
  );
  wall.position.y = 6;
  s.add(wall);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(44, 44), new THREE.MeshBasicMaterial({ color: new THREE.Color(0.34, 0.35, 0.37) }));
  floor.rotation.x = -Math.PI / 2;
  floor.position.y = -9;
  s.add(floor);
  const a = THREE.MathUtils.degToRad(azimDeg);
  const toCam = new THREE.Vector3(Math.sin(a), 0, Math.cos(a));
  const right = new THREE.Vector3(Math.cos(a), 0, -Math.sin(a));
  const box = (w: number, h: number, pos: THREE.Vector3, k: number) => {
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(w, h),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(k, k, k), side: THREE.DoubleSide }),
    );
    m.position.copy(pos);
    m.lookAt(0, pos.y * 0.3, 0);
    s.add(m);
  };
  box(16, 16, new THREE.Vector3(0, 15, 0), 3.0); // overhead
  box(3.4, 15, right.clone().multiplyScalar(-16).addScaledVector(toCam, 2).setY(4), 6.0); // left strip
  box(2.8, 13, right.clone().multiplyScalar(16).addScaledVector(toCam, 1).setY(4), 4.2); // right strip
  box(1.8, 11, toCam.clone().multiplyScalar(16).addScaledVector(right, -7).setY(5), 2.4); // front left, a tall strip
  box(9, 4, toCam.clone().multiplyScalar(-16).setY(9), 1.4); // behind, for the rims
  return s;
}

let R: { gl: THREE.WebGLRenderer; env: THREE.WebGLRenderTarget; contact: THREE.Texture } | null = null;

function studio(): { gl: THREE.WebGLRenderer; env: THREE.WebGLRenderTarget; contact: THREE.Texture } {
  if (R) return R;
  const canvas = document.createElement("canvas");
  const gl = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, preserveDrawingBuffer: true });
  gl.setPixelRatio(1);
  gl.outputColorSpace = THREE.SRGBColorSpace;
  // The tone curve of the publication figures: hues stay what they are.
  gl.toneMapping = THREE.NeutralToneMapping;
  gl.toneMappingExposure = 1.0;
  gl.shadowMap.enabled = true;
  gl.shadowMap.type = THREE.VSMShadowMap;
  const pmrem = new THREE.PMREMGenerator(gl);
  const room = studioEnvironment();
  const env = pmrem.fromScene(room, 0.02);
  room.traverse((c) => {
    const m = c as THREE.Mesh;
    if (m.isMesh) {
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
  });
  pmrem.dispose();
  // Contact shadow: a soft radial darkening.
  const c = document.createElement("canvas");
  c.width = c.height = 256;
  const g = c.getContext("2d")!;
  const grd = g.createRadialGradient(128, 128, 0, 128, 128, 128);
  grd.addColorStop(0, "rgba(0,0,0,0.55)");
  grd.addColorStop(0.55, "rgba(0,0,0,0.22)");
  grd.addColorStop(1, "rgba(0,0,0,0)");
  g.fillStyle = grd;
  g.fillRect(0, 0, 256, 256);
  const contact = new THREE.CanvasTexture(c);
  R = { gl, env, contact };
  return R;
}

/** Photograph `obj` (its GPU resources are freed afterwards). */
export function shootLab(obj: THREE.Object3D, o: LabShotOptions): LabShot {
  const { gl, env, contact } = studio();
  const dpi = o.dpi ?? 1000;
  const ss = Math.max(1, Math.round(o.supersample ?? 2));
  const elev = THREE.MathUtils.degToRad(o.elev ?? 17);
  const azim = THREE.MathUtils.degToRad(o.azim ?? 24);
  const margin = (o.marginMm ?? 0.8) / o.scale; // object millimetres
  const shadowK = o.shadow ?? 1;

  const scene = new THREE.Scene();
  scene.environment = env.texture;
  scene.add(obj);
  obj.updateMatrixWorld(true);
  obj.traverse((c) => {
    const m = c as THREE.Mesh;
    if (!m.isMesh) return;
    m.castShadow = m.userData.castShadow !== false;
    m.receiveShadow = true;
  });

  // Footprint of the object on the floor.
  const box = new THREE.Box3().setFromObject(obj);
  const foot = Math.max(Math.abs(box.min.x), Math.abs(box.max.x), Math.abs(box.min.z), Math.abs(box.max.z));
  const height = Math.max(1, box.max.y);

  // Camera.
  const dir = new THREE.Vector3(Math.sin(azim) * Math.cos(elev), Math.sin(elev), Math.cos(azim) * Math.cos(elev));
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 40000);
  cam.position.copy(dir.clone().multiplyScalar(10000));
  cam.up.set(0, 1, 0);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld(true);
  const right = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0);
  const up = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1);
  const back = dir.clone().negate();

  // Lights, placed relative to the camera: the key over the reader's left
  // shoulder and high (short, soft shadows falling back and to the right).
  const at = (r: number, u: number, f: number) =>
    new THREE.Vector3().addScaledVector(right, r).addScaledVector(up, u).addScaledVector(dir, f).normalize();
  const key = new THREE.DirectionalLight(0xffffff, 1.55);
  const keyDir = at(-0.45, 1.25, 0.55);
  key.position.copy(keyDir.clone().multiplyScalar(4 * (foot + height)));
  key.target.position.set(0, 0, 0);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  key.shadow.radius = 9;
  key.shadow.blurSamples = 24;
  key.shadow.bias = -0.0004;
  key.shadow.normalBias = 0.02;
  const sc = key.shadow.camera as THREE.OrthographicCamera;
  const ext = 1.6 * (foot + height);
  sc.left = -ext; sc.right = ext; sc.top = ext; sc.bottom = -ext;
  sc.near = 1; sc.far = 12 * (foot + height);
  const fill = new THREE.DirectionalLight(0xffffff, 0.5);
  fill.position.copy(at(1.0, 0.15, 0.6).multiplyScalar(1000));
  const rim = new THREE.DirectionalLight(0xffffff, 0.75);
  rim.position.copy(at(0.3, 0.8, -1.0).multiplyScalar(1000));
  const hemi = new THREE.HemisphereLight(0xffffff, 0xd8dde3, 0.6);
  scene.add(key, key.target, fill, rim, hemi);

  // Floor: shadow only, and a contact shadow under the foot.
  const floorSize = 8 * (foot + height);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(floorSize, floorSize), new THREE.ShadowMaterial({ opacity: 0.12 * shadowK }));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  const cs = new THREE.Mesh(
    new THREE.PlaneGeometry(foot * 2.25, foot * 2.25),
    new THREE.MeshBasicMaterial({ map: contact, transparent: true, opacity: 0.5 * shadowK, depthWrite: false, toneMapped: false }),
  );
  cs.rotation.x = -Math.PI / 2;
  cs.position.y = 0.05;
  cs.renderOrder = -1;
  if (shadowK > 0) scene.add(floor, cs);

  // Tight frame: every vertex of the object, and where its shadow and contact
  // shadow reach on the floor.
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  const extr = { top: [0, -Infinity], bottom: [0, Infinity], left: [Infinity, 0], right: [-Infinity, 0] };
  const v = new THREE.Vector3();
  const take = (p: THREE.Vector3, outline: boolean) => {
    const px = p.dot(right), py = p.dot(up);
    if (px < x0) x0 = px;
    if (px > x1) x1 = px;
    if (py < y0) y0 = py;
    if (py > y1) y1 = py;
    if (outline) {
      if (py > extr.top[1]) extr.top = [px, py];
      if (py < extr.bottom[1]) extr.bottom = [px, py];
      if (px < extr.left[0]) extr.left = [px, py];
      if (px > extr.right[0]) extr.right = [px, py];
    }
  };
  obj.traverse((c) => {
    const m = c as THREE.Mesh;
    if (!m.isMesh || !m.visible) return;
    const pos = m.geometry.getAttribute("position");
    const inst = (m as unknown as THREE.InstancedMesh).isInstancedMesh ? (m as unknown as THREE.InstancedMesh) : null;
    const step = Math.max(1, Math.floor(pos.count / 20000));
    if (inst) {
      const mi = new THREE.Matrix4();
      for (let k = 0; k < inst.count; k++) {
        inst.getMatrixAt(k, mi);
        v.set(0, 0, 0).applyMatrix4(mi).applyMatrix4(m.matrixWorld);
        take(v, true);
      }
      return;
    }
    for (let i = 0; i < pos.count; i += step) {
      v.fromBufferAttribute(pos, i).applyMatrix4(m.matrixWorld);
      take(v, true);
    }
  });
  if (shadowK > 0) {
    const toFloor = keyDir.clone().negate(); // light travels this way
    for (const cx of [box.min.x, box.max.x]) for (const cz of [box.min.z, box.max.z]) {
      const p = new THREE.Vector3(cx, box.max.y, cz);
      const t = p.y / Math.max(1e-3, -toFloor.y);
      take(p.clone().addScaledVector(toFloor, t * 0.85), false);
    }
    for (let k = 0; k < 16; k++) {
      const a = (k / 16) * Math.PI * 2;
      take(new THREE.Vector3(Math.cos(a) * foot * 1.2, 0, Math.sin(a) * foot * 1.2), false);
    }
  }
  x0 -= margin; x1 += margin; y0 -= margin; y1 += margin;
  cam.left = x0; cam.right = x1; cam.top = y1; cam.bottom = y0;
  cam.near = 1; cam.far = 40000;
  cam.updateProjectionMatrix();

  const pxPerMm = (o.scale * dpi) / 25.4;
  const w = Math.max(2, Math.min(6000, Math.round((x1 - x0) * pxPerMm)));
  const h = Math.max(2, Math.min(6000, Math.round((y1 - y0) * pxPerMm)));
  const W = w * ss, H = h * ss;
  gl.setSize(W, H, false);

  // Two shots, over black and over white.
  const grab = (bg: number): Uint8ClampedArray => {
    gl.setClearColor(bg, 1);
    gl.render(scene, cam);
    const c = document.createElement("canvas");
    c.width = W;
    c.height = H;
    const g = c.getContext("2d", { willReadFrequently: true })!;
    g.drawImage(gl.domElement, 0, 0);
    return g.getImageData(0, 0, W, H).data;
  };
  const B = grab(0x000000);
  const Wt = grab(0xffffff);

  // Difference matting at full resolution (premultiplied colour, alpha).
  const n = W * H;
  const pr = new Float32Array(n), pg = new Float32Array(n), pb = new Float32Array(n), pa = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const j = 4 * i;
    const d = ((Wt[j] - B[j]) + (Wt[j + 1] - B[j + 1]) + (Wt[j + 2] - B[j + 2])) / (3 * 255);
    const a = Math.min(1, Math.max(0, 1 - d));
    pa[i] = a;
    // Premultiplied colour is what the black shot shows.
    pr[i] = B[j] / 255;
    pg[i] = B[j + 1] / 255;
    pb[i] = B[j + 2] / 255;
  }

  // Ink contour: a thin band just outside the silhouette.
  const cw = (o.contourMm ?? 0) * (dpi / 25.4) * ss;
  if (cw > 0.5) {
    const col = new THREE.Color(o.contourColor ?? "#2b3440");
    const rad = Math.max(1, Math.round(cw));
    // Solid silhouette (alpha above a threshold), dilated by rad (separable max).
    const solid = new Float32Array(n);
    for (let i = 0; i < n; i++) solid[i] = pa[i] > 0.08 ? Math.min(1, pa[i] * 3) : 0;
    const tmp = new Float32Array(n), dil = new Float32Array(n);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        let m = 0;
        for (let k = -rad; k <= rad; k++) {
          const xx = x + k;
          if (xx >= 0 && xx < W) m = Math.max(m, solid[y * W + xx]);
        }
        tmp[y * W + x] = m;
      }
    }
    for (let x = 0; x < W; x++) {
      for (let y = 0; y < H; y++) {
        let m = 0;
        for (let k = -rad; k <= rad; k++) {
          const yy = y + k;
          if (yy >= 0 && yy < H) m = Math.max(m, tmp[yy * W + x]);
        }
        dil[y * W + x] = m;
      }
    }
    const inkA = 0.85;
    for (let i = 0; i < n; i++) {
      const ring = Math.max(0, dil[i] - solid[i]) * inkA;
      if (ring <= 0) continue;
      // Ink under the object: over what is left of the pixel.
      const add = ring * (1 - pa[i]);
      pr[i] += col.r * add;
      pg[i] += col.g * add;
      pb[i] += col.b * add;
      pa[i] += add;
    }
  }

  // Reduce by `ss` (box filter in premultiplied colour) and un-premultiply.
  const out = new ImageData(w, h);
  const inv = 1 / (ss * ss);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let dy = 0; dy < ss; dy++) {
        for (let dx = 0; dx < ss; dx++) {
          const i = (y * ss + dy) * W + (x * ss + dx);
          r += pr[i]; g += pg[i]; b += pb[i]; a += pa[i];
        }
      }
      r *= inv; g *= inv; b *= inv; a *= inv;
      const j = 4 * (y * w + x);
      if (a > 1e-4) {
        out.data[j] = Math.min(255, Math.round((r / a) * 255));
        out.data[j + 1] = Math.min(255, Math.round((g / a) * 255));
        out.data[j + 2] = Math.min(255, Math.round((b / a) * 255));
      }
      out.data[j + 3] = Math.round(Math.min(1, a) * 255);
    }
  }
  const oc = document.createElement("canvas");
  oc.width = w;
  oc.height = h;
  oc.getContext("2d")!.putImageData(out, 0, 0);
  const url = oc.toDataURL("image/png");

  const marks: Record<string, { x: number; y: number }> = {};
  for (const [k, [px, py]] of Object.entries(extr)) marks["@" + k] = { x: (px - x0) * o.scale, y: (y1 - py) * o.scale };
  const mk = obj.userData.marks as Record<string, THREE.Vector3> | undefined;
  for (const [k, p] of Object.entries(mk ?? {})) {
    const wp = p.clone().applyMatrix4(obj.matrixWorld);
    marks[k] = { x: (wp.dot(right) - x0) * o.scale, y: (y1 - wp.dot(up)) * o.scale };
  }

  scene.remove(obj);
  disposeTree(obj);
  floor.geometry.dispose();
  (floor.material as THREE.Material).dispose();
  cs.geometry.dispose();
  (cs.material as THREE.Material).dispose();
  key.shadow.map?.dispose();
  void back;

  return {
    url,
    wMm: (x1 - x0) * o.scale,
    hMm: (y1 - y0) * o.scale,
    ox: (0 - x0) * o.scale,
    oy: (y1 - 0) * o.scale,
    px: { w, h },
    marks,
  };
}
