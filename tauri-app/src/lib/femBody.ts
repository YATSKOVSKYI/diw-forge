// The body the figure is drawn from, and the two things a figure needs from it:
// the exact outline where a plane cuts it, and a picture of it cut open.
//
// Both used to come from somewhere else. The outline was contoured out of the
// export's 0.05 mm occupancy mask — accurate to half a cell and stair-stepped
// where the wall is round — and the three-dimensional panel was a screenshot of
// whatever the viewport happened to be showing, which is not a property of the
// data at all. A figure assembled that way cannot be reproduced from the files
// it claims to describe.
//
// Here both come from one triangle mesh: the imported STEP when there is one,
// the mask-derived surface otherwise. The outline is where the plane actually
// meets that mesh, and the panel is that same mesh, rendered here, cut at the
// same plane.

import * as THREE from "three";
import type { SliceMeta } from "./ansysGrid";

export type Vec3 = [number, number, number];

/** A triangle mesh with its provenance, because the two sources are not equally
 *  good and the figure should be able to say which one it used. */
export interface BodyMesh {
  positions: Float32Array;
  indices: Uint32Array;
  normals?: Float32Array;
  source: "step" | "mask";
  /** Millimetres the outline may be wrong by, from the source's own limits. */
  tolerance: number;
}

// ───────────────────────────── plane × mesh ──────────────────────────────────

/**
 * Where an axis-aligned plane cuts the mesh, as polylines in the slice's own
 * grid coordinates.
 *
 * This is the outline the figure should draw. Contouring the occupancy mask
 * instead gives a line that is right to within half a cell and visibly polygonal
 * on a 0.55 mm filament; the intersection with the CAD tessellation is right to
 * within the tessellation tolerance, which the importer was told to keep at a
 * hundredth of a millimetre.
 */
export function sliceMesh(mesh: BodyMesh, axis: 0 | 1 | 2, position: number, m: SliceMeta): string {
  const p = mesh.positions;
  const idx = mesh.indices;
  const segs: [number, number, number, number][] = [];

  // Basis of the slice plane, so the result lands in the same coordinates the
  // arrows and the mask outline already use.
  const du = m.du as Vec3;
  const dv = m.dv as Vec3;
  const lu = Math.hypot(du[0], du[1], du[2]) || 1;
  const lv = Math.hypot(dv[0], dv[1], dv[2]) || 1;
  const eu: Vec3 = [du[0] / lu, du[1] / lu, du[2] / lu];
  const ev: Vec3 = [dv[0] / lv, dv[1] / lv, dv[2] / lv];
  const o = m.origin as Vec3;
  const toGrid = (x: number, y: number, z: number): [number, number] => {
    const ax = x - o[0];
    const ay = y - o[1];
    const az = z - o[2];
    return [
      (ax * eu[0] + ay * eu[1] + az * eu[2]) / lu,
      (ax * ev[0] + ay * ev[1] + az * ev[2]) / lv,
    ];
  };

  const d = (i: number) => p[i * 3 + axis] - position;
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t];
    const b = idx[t + 1];
    const c = idx[t + 2];
    const da = d(a);
    const db = d(b);
    const dc = d(c);
    // A triangle contributes a segment when the plane separates its corners.
    // Triangles lying exactly in the plane are skipped: they would add a
    // doubled outline where the body has a flat face on the cut.
    if ((da > 0 && db > 0 && dc > 0) || (da < 0 && db < 0 && dc < 0)) continue;
    if (da === 0 && db === 0 && dc === 0) continue;

    const hits: [number, number][] = [];
    const edge = (i: number, j: number, di: number, dj: number) => {
      if ((di > 0 && dj > 0) || (di < 0 && dj < 0)) return;
      if (di === dj) return;
      const s = di / (di - dj);
      hits.push(
        toGrid(
          p[i * 3] + (p[j * 3] - p[i * 3]) * s,
          p[i * 3 + 1] + (p[j * 3 + 1] - p[i * 3 + 1]) * s,
          p[i * 3 + 2] + (p[j * 3 + 2] - p[i * 3 + 2]) * s,
        ),
      );
    };
    edge(a, b, da, db);
    edge(b, c, db, dc);
    edge(c, a, dc, da);
    if (hits.length >= 2) {
      segs.push([hits[0][0], hits[0][1], hits[1][0], hits[1][1]]);
    }
  }
  if (!segs.length) return "";

  // Chain the segments into loops so the outline draws as continuous strokes
  // rather than as a few hundred thousand separate line elements.
  const key = (x: number, y: number) => `${Math.round(x * 256)},${Math.round(y * 256)}`;
  const from = new Map<string, number[]>();
  segs.forEach((s, i) => {
    const k = key(s[0], s[1]);
    const l = from.get(k);
    if (l) l.push(i);
    else from.set(k, [i]);
  });
  const kb = new Map<string, number[]>();
  segs.forEach((s, i) => {
    const k = key(s[2], s[3]);
    const l = kb.get(k);
    if (l) l.push(i);
    else kb.set(k, [i]);
  });

  const used = new Uint8Array(segs.length);
  const out: string[] = [];
  const fmt = (n: number) => n.toFixed(2);
  for (let i = 0; i < segs.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const pts: [number, number][] = [
      [segs[i][0], segs[i][1]],
      [segs[i][2], segs[i][3]],
    ];
    for (let guard = 0; guard < 1_000_000; guard++) {
      const tail = pts[pts.length - 1];
      const k = key(tail[0], tail[1]);
      // A neighbour may join either way round; the mesh does not promise a
      // consistent winding across the cut.
      const nf = (from.get(k) ?? []).find((j) => !used[j]);
      if (nf !== undefined) {
        used[nf] = 1;
        pts.push([segs[nf][2], segs[nf][3]]);
        continue;
      }
      const nb = (kb.get(k) ?? []).find((j) => !used[j]);
      if (nb !== undefined) {
        used[nb] = 1;
        pts.push([segs[nb][0], segs[nb][1]]);
        continue;
      }
      break;
    }
    out.push(`M${pts.map((q) => `${fmt(q[0])} ${fmt(q[1])}`).join("L")}`);
  }
  return out.join("");
}

// ─────────────────────────── the three-dimensional panel ─────────────────────

export interface BodyRenderOptions {
  width: number;
  height: number;
  /** Camera direction, in degrees. */
  azimuth: number;
  elevation: number;
  /** Cut the body at this plane and drop the near half. */
  cut?: { axis: 0 | 1 | 2; position: number; keep: "below" | "above" } | null;
  bodyColor: string;
  /** How solid the body is drawn. Below 1 the section's arrows show through,
   *  which is the whole point of drawing them inside it. */
  bodyOpacity: number;
  cutColor: string;
  background: string | null;
  /** Draw the cut face filled, so the section reads as a face and not a hole. */
  capCut: boolean;
  /** Draw the section plane inside the render, depth-sorted against the body. */
  showPlane: boolean;
  planeColor: string;
  planeOpacity: number;
}

export interface RenderedBody {
  png: string;
  width: number;
  height: number;
  /** World point to panel pixel, so annotations land where the geometry is. */
  project: (p: Vec3) => { x: number; y: number };
  /** Screen direction and toward-viewer depth of each world axis. */
  axes: Record<"x" | "y" | "z", { sx: number; sy: number; depth: number }>;
}

/**
 * Render the body for the figure, here, from the mesh.
 *
 * Deliberately not a capture of the application's viewport. The viewport shows
 * whatever the user last switched on — it may hold a different model, or
 * nothing at all — and a figure that quietly inherits that is a figure nobody
 * can reproduce. Everything below is decided by the arguments: the geometry,
 * where the camera is, and where the cut goes.
 */
export function renderBody(mesh: BodyMesh, bbox: [Vec3, Vec3], o: BodyRenderOptions): RenderedBody | null {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(16, Math.round(o.width));
  canvas.height = Math.max(16, Math.round(o.height));

  let renderer: THREE.WebGLRenderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      preserveDrawingBuffer: true,
      // Without a stencil buffer the cap's stencil test always passes and the
      // cut face is painted over the whole panel. three.js does not allocate
      // one unless asked.
      stencil: true,
    });
  } catch {
    return null;
  }
  renderer.localClippingEnabled = true;
  renderer.setPixelRatio(1);
  renderer.setClearColor(0x000000, 0);

  const disposables: { dispose(): void }[] = [];
  const [loB, hiB] = bbox;
  const scene = new THREE.Scene();
  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.BufferAttribute(mesh.positions, 3));
  if (mesh.normals && mesh.normals.length === mesh.positions.length) {
    geom.setAttribute("normal", new THREE.BufferAttribute(mesh.normals, 3));
  }
  geom.setIndex(new THREE.BufferAttribute(mesh.indices, 1));
  if (!mesh.normals) geom.computeVertexNormals();

  const planes: THREE.Plane[] = [];
  if (o.cut) {
    const n = new THREE.Vector3();
    n.setComponent(o.cut.axis, o.cut.keep === "below" ? -1 : 1);
    planes.push(new THREE.Plane(n, o.cut.keep === "below" ? o.cut.position : -o.cut.position));
  }

  const translucent = o.bodyOpacity < 0.995;
  const mat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(o.bodyColor),
    roughness: 0.62,
    metalness: 0.05,
    side: THREE.DoubleSide,
    clippingPlanes: planes.length ? planes : undefined,
    clipShadows: false,
    transparent: translucent,
    opacity: o.bodyOpacity,
    // A translucent solid drawn with depth writing hides whatever is behind it
    // anyway, which defeats making it translucent in the first place.
    depthWrite: !translucent,
  });
  scene.add(new THREE.Mesh(geom, mat));

  // The cut face, drawn with a stencil.
  //
  // A plain quad at the cut plane covers the whole panel: it has no idea where
  // the material is. The stencil tells it. Rendering the clipped body's back
  // faces incrementing and its front faces decrementing leaves a nonzero count
  // exactly where the ray from the camera is inside solid, and the quad is then
  // drawn only there. That is what makes the panel read as a sectioned body
  // rather than as a body with a blue lid on it.
  const capScenes: THREE.Scene[] = [];
  if (o.cut && o.capCut) {
    const stencilScene = new THREE.Scene();
    const mkStencil = (side: THREE.Side, op: THREE.StencilOp) => {
      const m = new THREE.MeshBasicMaterial({
        depthWrite: false,
        depthTest: false,
        colorWrite: false,
        stencilWrite: true,
        stencilFunc: THREE.AlwaysStencilFunc,
        stencilFail: op,
        stencilZFail: op,
        stencilZPass: op,
        side,
        clippingPlanes: planes,
      });
      stencilScene.add(new THREE.Mesh(geom, m));
      return m;
    };
    const sBack = mkStencil(THREE.BackSide, THREE.IncrementWrapStencilOp);
    const sFront = mkStencil(THREE.FrontSide, THREE.DecrementWrapStencilOp);

    const a = o.cut.axis;
    const a1 = a === 0 ? 1 : 0;
    const a2 = a === 2 ? 1 : 2;
    const w = (hiB[a1] - loB[a1]) * 1.4 + 1;
    const h = (hiB[a2] - loB[a2]) * 1.4 + 1;
    const capGeom = new THREE.PlaneGeometry(w, h);
    const capMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(o.cutColor),
      side: THREE.DoubleSide,
      depthTest: false,
      depthWrite: false,
      stencilWrite: true,
      stencilFunc: THREE.NotEqualStencilFunc,
      stencilRef: 0,
      stencilFail: THREE.ReplaceStencilOp,
      stencilZFail: THREE.ReplaceStencilOp,
      stencilZPass: THREE.ReplaceStencilOp,
    });
    const capMesh = new THREE.Mesh(capGeom, capMat);
    if (a === 0) capMesh.rotation.y = Math.PI / 2;
    else if (a === 1) capMesh.rotation.x = Math.PI / 2;
    capMesh.position.set(
      a === 0 ? o.cut.position : (loB[0] + hiB[0]) / 2,
      a === 1 ? o.cut.position : (loB[1] + hiB[1]) / 2,
      a === 2 ? o.cut.position : (loB[2] + hiB[2]) / 2,
    );
    const capScene = new THREE.Scene();
    capScene.add(capMesh);
    capScenes.push(stencilScene, capScene);
    disposables.push(sBack, sFront, capMat, capGeom);
  }

  // The section plane itself, translucent, inside the render rather than
  // painted over it afterwards — so the body in front of it hides it, the way
  // a plane through a solid actually looks.
  let planeScene: THREE.Scene | null = null;
  if (o.showPlane) {
    const a = o.cut ? o.cut.axis : 2;
    const at = o.cut ? o.cut.position : (loB[a] + hiB[a]) / 2;
    const a1 = a === 0 ? 1 : 0;
    const a2 = a === 2 ? 1 : 2;
    // Only just larger than the body: a plane that overhangs by a third reads
    // as a slab the model is sitting on.
    const pw = (hiB[a1] - loB[a1]) * 1.08;
    const ph = (hiB[a2] - loB[a2]) * 1.08;
    const pg = new THREE.PlaneGeometry(pw, ph);
    const pm = new THREE.MeshBasicMaterial({
      color: new THREE.Color(o.planeColor),
      transparent: true,
      opacity: o.planeOpacity,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const pmesh = new THREE.Mesh(pg, pm);
    if (a === 0) pmesh.rotation.y = Math.PI / 2;
    else if (a === 1) pmesh.rotation.x = Math.PI / 2;
    pmesh.position.set(
      a === 0 ? at : (loB[0] + hiB[0]) / 2,
      a === 1 ? at : (loB[1] + hiB[1]) / 2,
      a === 2 ? at : (loB[2] + hiB[2]) / 2,
    );
    planeScene = new THREE.Scene();
    planeScene.add(pmesh);
    disposables.push(pg, pm);
  }

  scene.add(new THREE.AmbientLight(0xffffff, 0.55));
  const key = new THREE.DirectionalLight(0xffffff, 1.1);
  const az = (o.azimuth * Math.PI) / 180;
  const el = (o.elevation * Math.PI) / 180;
  const dir = new THREE.Vector3(
    Math.cos(el) * Math.cos(az),
    Math.cos(el) * Math.sin(az),
    Math.sin(el),
  );
  key.position.copy(dir.clone().multiplyScalar(100)).add(new THREE.Vector3(0, 0, 60));
  scene.add(key);
  const fill = new THREE.DirectionalLight(0xffffff, 0.35);
  fill.position.copy(dir.clone().multiplyScalar(-80));
  scene.add(fill);

  // Orthographic, framed on the body: a figure is a measurement, and
  // perspective would make the far side of the scaffold smaller than the near
  // side for no reason a reader can use.
  const [lo, hi] = bbox;
  const centre = new THREE.Vector3(
    (lo[0] + hi[0]) / 2,
    (lo[1] + hi[1]) / 2,
    (lo[2] + hi[2]) / 2,
  );
  const radius =
    0.5 * Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) || 1;
  const aspect = canvas.width / canvas.height;
  const half = radius * 1.06;
  const cam = new THREE.OrthographicCamera(
    -half * Math.max(1, aspect),
    half * Math.max(1, aspect),
    half * Math.max(1, 1 / aspect),
    -half * Math.max(1, 1 / aspect),
    0.01,
    radius * 20,
  );
  cam.up.set(0, 0, 1);
  cam.position.copy(centre.clone().add(dir.clone().multiplyScalar(radius * 6)));
  cam.lookAt(centre);
  cam.updateMatrixWorld(true);
  cam.updateProjectionMatrix();

  // Order matters. The body goes down first with depth; then the stencil pass,
  // which writes no colour; then the cap, with depth testing off so it paints
  // over the opening the clip left. Drawing the cap before the body puts it
  // behind everything and it never appears.
  renderer.autoClear = false;
  renderer.clear(true, true, true);
  renderer.render(scene, cam);
  for (const sc of capScenes) {
    renderer.render(sc, cam);
  }
  if (planeScene) renderer.render(planeScene, cam);
  const png = canvas.toDataURL("image/png");

  const vp = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
  const project = (p: Vec3) => {
    const v = new THREE.Vector3(p[0], p[1], p[2]).applyMatrix4(vp);
    return {
      x: ((v.x + 1) / 2) * canvas.width,
      y: ((1 - v.y) / 2) * canvas.height,
    };
  };
  // Screen direction of each world axis, as a **unit** vector: the triad
  // drawing scales it itself, and handing it raw pixel deltas draws arrows the
  // size of the whole panel.
  const axisDir = (k: 0 | 1 | 2) => {
    const a = project([centre.x, centre.y, centre.z]);
    const e: Vec3 = [centre.x, centre.y, centre.z];
    e[k] += radius * 0.3;
    const b = project(e);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    const world = new THREE.Vector3();
    world.setComponent(k, 1);
    return { sx: dx / len, sy: dy / len, depth: world.dot(dir) };
  };
  const axes = { x: axisDir(0), y: axisDir(1), z: axisDir(2) };

  geom.dispose();
  mat.dispose();
  for (const d of disposables) d.dispose();
  renderer.dispose();

  return { png, width: canvas.width, height: canvas.height, project, axes };
}
