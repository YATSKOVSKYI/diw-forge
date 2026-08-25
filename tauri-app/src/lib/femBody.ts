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

// ─────────────────────── the outline, computed in Rust ───────────────────────

/**
 * Turn the section curves the Rust side returns into one SVG path, in the
 * slice's grid coordinates.
 *
 * The curves arrive in millimetres, in the two model axes the section plane
 * keeps. The slice frame is axis aligned — `origin` sits at grid (0, 0) and
 * `du`, `dv` run along those same two axes — so the map is one subtraction and
 * one division per coordinate.
 *
 * Every curve closes with `Z`. That matters beyond tidiness: a closed subpath
 * joins its last segment to its first with a proper corner, where an open one
 * leaves two line caps sitting on top of each other, which at a hair's width on
 * a 300 mm plot is a visible pimple on every pore.
 */
export function sectionToGridPath(
  loops: Float32Array[],
  closed: boolean[],
  planeAxes: [number, number],
  m: SliceMeta,
): string {
  const o = m.origin as Vec3;
  const du = m.du as Vec3;
  const dv = m.dv as Vec3;
  const su = Math.hypot(du[0], du[1], du[2]) || 1;
  const sv = Math.hypot(dv[0], dv[1], dv[2]) || 1;
  const [a1, a2] = planeAxes;
  const out: string[] = [];
  for (let k = 0; k < loops.length; k++) {
    const l = loops[k];
    if (l.length < 4) continue;
    let d = "M";
    for (let i = 0; i < l.length; i += 2) {
      const u = (l[i] - o[a1]) / su;
      const v = (l[i + 1] - o[a2]) / sv;
      d += `${i ? "L" : ""}${u.toFixed(4)} ${v.toFixed(4)}`;
    }
    // Only a curve that actually closed is closed here. Putting `Z` on the rest
    // would draw a straight line across whatever gap the body has, which is the
    // one kind of mark a reader would take for geometry.
    out.push(closed[k] === false ? d : d + "Z");
  }
  return out.join("");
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
  /** The section plane. The body is always drawn in both halves; how solid
   *  each half is decides whether it reads as a cut or as a see-through. */
  cut?: { axis: 0 | 1 | 2; position: number; keep: "below" | "above" } | null;
  bodyColor: string;
  /** How solid each half is drawn, on the near and far side of the plane.
   *
   *  Two numbers rather than one because they answer different questions. The
   *  half the section sits on wants to be solid — it is the model. The half in
   *  front of it wants to be faint — it is what would otherwise be in the way.
   *  Setting the front half to zero gives the usual cut-open view; leaving it
   *  at a fifth keeps the whole model in the picture with the section legible
   *  through it. */
  opacityBelow: number;
  opacityAbove: number;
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
  /**
   * Is this world point in front of the body, or buried inside it?
   *
   * Annotations are drawn on top of the render, so without this every arrow on
   * the section shows through the solid it is inside — the panel then reads as
   * a field floating over a model rather than as a field *in* one. With it the
   * arrows appear where the material has a pore and hide where it does not,
   * which is what makes the panel look like a section through a real body.
   */
  visibleAt: (p: Vec3) => boolean;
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

  // The clipping used by the cap and the depth pass: the plane that bounds the
  // solid half.
  const planes: THREE.Plane[] = [];
  if (o.cut) {
    const n = new THREE.Vector3();
    n.setComponent(o.cut.axis, -1);
    planes.push(new THREE.Plane(n, o.cut.position));
  }

  // One mesh per half, each clipped to its own side of the plane.
  const addHalf = (side: "below" | "above", opacity: number) => {
    if (opacity <= 0.004) return null;
    const cp: THREE.Plane[] = [];
    if (o.cut) {
      const n = new THREE.Vector3();
      n.setComponent(o.cut.axis, side === "below" ? -1 : 1);
      cp.push(new THREE.Plane(n, side === "below" ? o.cut.position : -o.cut.position));
    } else if (side === "above") {
      return null; // no plane: one mesh is enough
    }
    const translucent = opacity < 0.995;
    const m = new THREE.MeshStandardMaterial({
      color: new THREE.Color(o.bodyColor),
      roughness: 0.62,
      metalness: 0.05,
      side: THREE.DoubleSide,
      clippingPlanes: cp.length ? cp : undefined,
      clipShadows: false,
      transparent: translucent,
      opacity,
      // A translucent solid that writes depth hides whatever is behind it
      // anyway, which defeats making it translucent in the first place.
      depthWrite: !translucent,
    });
    const mesh = new THREE.Mesh(geom, m);
    // Solid parts first, then the faint ones over the top.
    mesh.renderOrder = translucent ? 2 : 0;
    scene.add(mesh);
    disposables.push(m);
    return { mesh, opacity, planes: cp };
  };
  const below = addHalf("below", o.opacityBelow);
  const above = addHalf("above", o.opacityAbove);
  const mat = new THREE.MeshStandardMaterial();

  // The cut face, drawn with a stencil.
  //
  // A plain quad at the cut plane covers the whole panel: it has no idea where
  // the material is. The stencil tells it. Rendering the clipped body's back
  // faces incrementing and its front faces decrementing leaves a nonzero count
  // exactly where the ray from the camera is inside solid, and the quad is then
  // drawn only there. That is what makes the panel read as a sectioned body
  // rather than as a body with a blue lid on it.
  // Only meaningful when the far half is not drawn: otherwise the cap would
  // cover the very thing it is standing in for.
  const capScenes: THREE.Scene[] = [];
  if (o.cut && o.capCut && o.opacityAbove <= 0.02) {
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
  // Depth of the body alone — not the plane, not the cut face, neither of which
  // should hide anything — read back once so the annotations can be occluded.
  const DW = 1024;
  const depthTarget = new THREE.WebGLRenderTarget(DW, DW);
  const depthScene = new THREE.Scene();
  const depthMat = new THREE.MeshDepthMaterial({
    depthPacking: THREE.RGBADepthPacking,
    side: THREE.DoubleSide,
  });
  // Only a half solid enough to hide something is allowed to hide anything. A
  // faint upper half is there to be seen through, and letting it swallow the
  // arrows underneath would undo the point of making it faint.
  const OPAQUE_ENOUGH = 0.85;
  for (const part of [below, above]) {
    if (!part || part.opacity < OPAQUE_ENOUGH) continue;
    const dm = depthMat.clone();
    dm.clippingPlanes = part.planes.length ? part.planes : null;
    depthScene.add(new THREE.Mesh(geom, dm));
    disposables.push(dm);
  }
  renderer.setRenderTarget(depthTarget);
  renderer.setClearColor(0xffffff, 1);
  renderer.clear(true, true, true);
  renderer.render(depthScene, cam);
  const depthPixels = new Uint8Array(DW * DW * 4);
  renderer.readRenderTargetPixels(depthTarget, 0, 0, DW, DW, depthPixels);
  renderer.setRenderTarget(null);
  renderer.setClearColor(0x000000, 0);

  const vpm = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
  const visibleAt = (p: Vec3) => {
    const v = new THREE.Vector3(p[0], p[1], p[2]).applyMatrix4(vpm);
    const px = Math.round(((v.x + 1) / 2) * (DW - 1));
    // readRenderTargetPixels hands back rows bottom-up, which is the same way
    // up as normalised device coordinates — so no flip here.
    const py = Math.round(((v.y + 1) / 2) * (DW - 1));
    if (px < 0 || py < 0 || px >= DW || py >= DW) return true;
    const o = (py * DW + px) * 4;
    const packed =
      depthPixels[o] / 255 +
      depthPixels[o + 1] / 65025 +
      depthPixels[o + 2] / 16581375 +
      depthPixels[o + 3] / 4228250625;
    const z01 = (v.z + 1) / 2;
    // A small bias: an arrow sits exactly on the wall it is drawn against as
    // often as not, and an exact comparison flickers along every surface.
    return z01 <= packed + 0.0015;
  };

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
  depthMat.dispose();
  depthTarget.dispose();
  for (const d of disposables) d.dispose();
  // A WebGL context is a scarce resource and this runs on every slider move;
  // browsers keep only a handful alive and silently kill the oldest, which
  // would leave an earlier panel blank.
  renderer.forceContextLoss();
  renderer.dispose();

  return { png, width: canvas.width, height: canvas.height, project, axes, visibleAt };
}

// ─────────────────────────── the panel as vector ─────────────────────────────

export interface VectorBodyOptions {
  width: number;
  height: number;
  azimuth: number;
  elevation: number;
  /** Triangles to keep. The mesh is reduced to this before drawing, because
   *  every triangle becomes a polygon in the file. */
  maxTriangles: number;
  bodyColor: string;
  bodyOpacity: number;
  cut?: { axis: 0 | 1 | 2; position: number; keep: "below" | "above" } | null;
  showPlane: boolean;
  planeColor: string;
  planeOpacity: number;
  planeEdge: string;
  /** Bounding box to frame on. */
  bbox: [Vec3, Vec3];
}

export interface VectorBody {
  /** SVG fragment in a `0 0 width height` box. */
  svg: string;
  width: number;
  height: number;
  project: (p: Vec3) => { x: number; y: number };
  axes: Record<"x" | "y" | "z", { sx: number; sy: number; depth: number }>;
  triangles: number;
}

/**
 * Draw the body as vector geometry rather than as a rendered image.
 *
 * A shaded render is a photograph: enlarge it and it turns to porridge, which
 * is exactly what a reader does to a figure when they want to check something.
 * Here every facet is a polygon, sorted back to front and filled, so the panel
 * is as sharp at eight times magnification as it is on the page, and it prints
 * at the press's resolution rather than at the screen's.
 *
 * The price is that the mesh has to be reduced first — a polygon per triangle
 * means the file grows with the model — so this trades surface detail for being
 * able to zoom at all. On a scaffold that is the right trade: the shape that
 * matters is the filament, and a filament survives being drawn with eighty
 * facets.
 */
export function vectorBody(mesh: BodyMesh, o: VectorBodyOptions): VectorBody {
  const W = Math.max(16, o.width);
  const H = Math.max(16, o.height);
  const f2 = (n: number) => (Number.isFinite(n) ? n.toFixed(1) : "0");

  // ── camera ────────────────────────────────────────────────────────────────
  const az = (o.azimuth * Math.PI) / 180;
  const el = (o.elevation * Math.PI) / 180;
  const fwd: Vec3 = [Math.cos(el) * Math.cos(az), Math.cos(el) * Math.sin(az), Math.sin(el)];
  // Z is up in this application, so the screen's right is the horizontal
  // perpendicular to the view and its up follows from that.
  let right: Vec3 = [-fwd[1], fwd[0], 0];
  const rl = Math.hypot(right[0], right[1], right[2]) || 1;
  right = [right[0] / rl, right[1] / rl, right[2] / rl];
  // up = fwd x right, not right x fwd. The other way round is a left-handed
  // frame: the picture comes out mirrored and the z axis points at the floor.
  const up: Vec3 = [
    fwd[1] * right[2] - fwd[2] * right[1],
    fwd[2] * right[0] - fwd[0] * right[2],
    fwd[0] * right[1] - fwd[1] * right[0],
  ];

  const [lo, hi] = o.bbox;
  const centre: Vec3 = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
  // Frame on the projected extent of the box, so the body fills the panel
  // whichever way the camera is turned.
  let ex = 0;
  let ey = 0;
  for (let i = 0; i < 8; i++) {
    const c: Vec3 = [i & 1 ? hi[0] : lo[0], i & 2 ? hi[1] : lo[1], i & 4 ? hi[2] : lo[2]];
    const d: Vec3 = [c[0] - centre[0], c[1] - centre[1], c[2] - centre[2]];
    ex = Math.max(ex, Math.abs(d[0] * right[0] + d[1] * right[1] + d[2] * right[2]));
    ey = Math.max(ey, Math.abs(d[0] * up[0] + d[1] * up[1] + d[2] * up[2]));
  }
  const scale = Math.min(W / (2 * ex * 1.06 || 1), H / (2 * ey * 1.06 || 1));
  const project = (p: Vec3) => {
    const d: Vec3 = [p[0] - centre[0], p[1] - centre[1], p[2] - centre[2]];
    return {
      x: W / 2 + (d[0] * right[0] + d[1] * right[1] + d[2] * right[2]) * scale,
      y: H / 2 - (d[0] * up[0] + d[1] * up[1] + d[2] * up[2]) * scale,
    };
  };
  const depthOf = (p: Vec3) => p[0] * fwd[0] + p[1] * fwd[1] + p[2] * fwd[2];

  // ── reduce ────────────────────────────────────────────────────────────────
  const reduced = decimate(mesh, o.maxTriangles);
  const P = reduced.positions;
  const I = reduced.indices;

  // ── clip to the kept half ─────────────────────────────────────────────────
  const tris: { pts: [Vec3, Vec3, Vec3]; depth: number }[] = [];
  const keepSign = o.cut ? (o.cut.keep === "below" ? -1 : 1) : 0;
  const side = (p: Vec3) => (o.cut ? (p[o.cut.axis] - o.cut.position) * keepSign : 1);
  const lerp3 = (a: Vec3, b: Vec3, t: number): Vec3 => [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
  const push = (a: Vec3, b: Vec3, c: Vec3) => {
    tris.push({ pts: [a, b, c], depth: (depthOf(a) + depthOf(b) + depthOf(c)) / 3 });
  };

  for (let t = 0; t < I.length; t += 3) {
    const v: Vec3[] = [0, 1, 2].map((k) => {
      const i = I[t + k];
      return [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]] as Vec3;
    });
    if (!o.cut) {
      push(v[0], v[1], v[2]);
      continue;
    }
    const s = v.map(side);
    const inside = s.filter((x) => x >= 0).length;
    if (inside === 0) continue;
    if (inside === 3) {
      push(v[0], v[1], v[2]);
      continue;
    }
    // Straddling triangles are cut, not dropped: dropping them leaves the cut
    // ragged at the scale of the mesh instead of flat at the plane.
    const keep: Vec3[] = [];
    for (let k = 0; k < 3; k++) {
      const a = v[k];
      const b = v[(k + 1) % 3];
      const sa = s[k];
      const sb = s[(k + 1) % 3];
      if (sa >= 0) keep.push(a);
      if (sa >= 0 !== sb >= 0) keep.push(lerp3(a, b, sa / (sa - sb)));
    }
    for (let k = 1; k + 1 < keep.length; k++) push(keep[0], keep[k], keep[k + 1]);
  }

  // ── the section plane, as one more thing to sort ──────────────────────────
  let planeQuadPts: Vec3[] | null = null;
  let planeDepth = 0;
  if (o.showPlane) {
    const a = o.cut ? o.cut.axis : 2;
    const at = o.cut ? o.cut.position : (lo[a] + hi[a]) / 2;
    const a1 = a === 0 ? 1 : 0;
    const a2 = a === 2 ? 1 : 2;
    const pad1 = (hi[a1] - lo[a1]) * 0.04;
    const pad2 = (hi[a2] - lo[a2]) * 0.04;
    const mk = (x: number, y: number): Vec3 => {
      const p: Vec3 = [0, 0, 0];
      p[a] = at;
      p[a1] = x;
      p[a2] = y;
      return p;
    };
    planeQuadPts = [
      mk(lo[a1] - pad1, lo[a2] - pad2),
      mk(hi[a1] + pad1, lo[a2] - pad2),
      mk(hi[a1] + pad1, hi[a2] + pad2),
      mk(lo[a1] - pad1, hi[a2] + pad2),
    ];
    planeDepth = depthOf(mk((lo[a1] + hi[a1]) / 2, (lo[a2] + hi[a2]) / 2));
  }

  // ── shade and emit, far to near ──────────────────────────────────────────
  tris.sort((a, b) => b.depth - a.depth);
  const la = az + 0.6;
  const le = el + 0.5;
  const light: Vec3 = [Math.cos(le) * Math.cos(la), Math.cos(le) * Math.sin(la), Math.sin(le)];
  const base = hexToRgb(o.bodyColor);
  const parts: string[] = [];
  let planeDrawn = false;

  const emitPlane = () => {
    if (!planeQuadPts || planeDrawn) return;
    planeDrawn = true;
    const pts = planeQuadPts.map(project).map((p) => `${f2(p.x)},${f2(p.y)}`).join(" ");
    parts.push(
      `<polygon points="${pts}" fill="${o.planeColor}" fill-opacity="${o.planeOpacity}" ` +
        `stroke="${o.planeEdge}" stroke-width="0.9" stroke-linejoin="round"/>`,
    );
  };

  for (const tr of tris) {
    if (planeQuadPts && !planeDrawn && tr.depth < planeDepth) emitPlane();
    const [a, b, c] = tr.pts;
    const nx = (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]);
    const ny = (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]);
    const nz = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    const nl = Math.hypot(nx, ny, nz) || 1;
    const lam = Math.abs((nx * light[0] + ny * light[1] + nz * light[2]) / nl);
    const k = 0.42 + 0.58 * lam;
    const col = `rgb(${Math.round(base[0] * k)},${Math.round(base[1] * k)},${Math.round(base[2] * k)})`;
    const pa = project(a);
    const pb = project(b);
    const pc = project(c);
    // A hairline stroke in the fill colour closes the seams between adjacent
    // polygons; without it the body shows a mesh of pale cracks where the
    // anti-aliased edges do not quite meet.
    parts.push(
      `<polygon points="${f2(pa.x)},${f2(pa.y)} ${f2(pb.x)},${f2(pb.y)} ${f2(pc.x)},${f2(pc.y)}" ` +
        `fill="${col}" stroke="${col}" stroke-width="0.4"/>`,
    );
  }
  emitPlane();

  const svg =
    o.bodyOpacity < 0.999
      ? `<g fill-opacity="${o.bodyOpacity}" stroke-opacity="${o.bodyOpacity}">${parts.join("")}</g>`
      : parts.join("");

  const axisDir = (k: 0 | 1 | 2) => {
    const a = project(centre);
    const e: Vec3 = [centre[0], centre[1], centre[2]];
    e[k] += Math.max(hi[k] - lo[k], 1) * 0.2;
    const b = project(e);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    return { sx: dx / len, sy: dy / len, depth: fwd[k] };
  };

  return {
    svg,
    width: W,
    height: H,
    project,
    axes: { x: axisDir(0), y: axisDir(1), z: axisDir(2) },
    triangles: tris.length,
  };
}

function hexToRgb(c: string): [number, number, number] {
  const h = c.replace("#", "");
  const s = h.length === 3 ? h.split("").map((x) => x + x).join("") : h;
  return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)];
}

/**
 * Reduce a mesh by clustering its vertices onto a grid.
 *
 * Crude next to a proper edge collapse, and right for this job: the target is a
 * drawing, the feature that matters is a whole filament, and a cluster a
 * fraction of a filament across cannot merge two of them into one. It runs in a
 * single pass, which matters when the input is half a million triangles and the
 * user is dragging a slider.
 */
export function decimate(mesh: BodyMesh, maxTriangles: number): BodyMesh {
  const triCount = mesh.indices.length / 3;
  if (triCount <= maxTriangles) return mesh;

  const P = mesh.positions;
  const lo: Vec3 = [Infinity, Infinity, Infinity];
  const hi: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < P.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      if (P[i + k] < lo[k]) lo[k] = P[i + k];
      if (P[i + k] > hi[k]) hi[k] = P[i + k];
    }
  }
  const diag = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) || 1;

  // How fine the grid must be is found by trying: the relation between cell
  // size and surviving triangles depends on how the surface folds, and guessing
  // it from a formula is less reliable than measuring it twice.
  let cells = Math.max(8, Math.round(Math.cbrt(maxTriangles) * 3));
  let best: BodyMesh | null = null;
  for (let attempt = 0; attempt < 6; attempt++) {
    const step = diag / cells;
    const map = new Map<number, number>();
    const sx: number[] = [];
    const sy: number[] = [];
    const sz: number[] = [];
    const counts: number[] = [];
    const remap = new Int32Array(P.length / 3);
    for (let v = 0; v < P.length / 3; v++) {
      const ix = Math.floor((P[v * 3] - lo[0]) / step);
      const iy = Math.floor((P[v * 3 + 1] - lo[1]) / step);
      const iz = Math.floor((P[v * 3 + 2] - lo[2]) / step);
      const key = (ix * 73856093) ^ (iy * 19349663) ^ (iz * 83492791);
      let id = map.get(key);
      if (id === undefined) {
        id = sx.length;
        map.set(key, id);
        sx.push(0);
        sy.push(0);
        sz.push(0);
        counts.push(0);
      }
      remap[v] = id;
      sx[id] += P[v * 3];
      sy[id] += P[v * 3 + 1];
      sz[id] += P[v * 3 + 2];
      counts[id] += 1;
    }
    const pos = new Float32Array(sx.length * 3);
    for (let i = 0; i < sx.length; i++) {
      const n = counts[i] || 1;
      pos[i * 3] = sx[i] / n;
      pos[i * 3 + 1] = sy[i] / n;
      pos[i * 3 + 2] = sz[i] / n;
    }
    const idx: number[] = [];
    for (let t = 0; t < mesh.indices.length; t += 3) {
      const a = remap[mesh.indices[t]];
      const b = remap[mesh.indices[t + 1]];
      const c = remap[mesh.indices[t + 2]];
      if (a === b || b === c || c === a) continue;
      idx.push(a, b, c);
    }
    best = {
      positions: pos,
      indices: Uint32Array.from(idx),
      source: mesh.source,
      tolerance: mesh.tolerance + step * 0.5,
    };
    const got = idx.length / 3;
    if (got <= maxTriangles) break;
    cells = Math.max(8, Math.round(cells * Math.cbrt(maxTriangles / Math.max(got, 1)) * 0.95));
  }
  return best ?? mesh;
}
