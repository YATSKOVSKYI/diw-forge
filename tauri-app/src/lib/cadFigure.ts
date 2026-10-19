// Figures drawn from the CAD the solver was given, not from the tube preview.
//
// The tube mesh of the viewport is a working approximation: separate swept
// tubes that overlap at every crossing, open at their ends. Cut it with a
// clipping plane and the cut shows the inside of a dozen overlapping tubes,
// with hooks of half-cut loops sticking out - which is not the model that was
// solved. The solved model is a B-rep: the layers united into one body, cut
// flat through the axes of the outermost filaments, silver plates in the cut
// zones, the lattice ending exactly in the plate planes. A figure that explains
// how that model was made has to show that model, so these figures read it
// from its STEP file:
//   - the assembly as meshed by the solver (lattice + plates), and
//   - the untrimmed model it was cut from, whose end slices are the sacrificial
//     terminal units.
// The kernel's own STEP reader tessellates both (fem_import_step_file).

import * as THREE from "three";
import { invoke } from "@tauri-apps/api/core";
import type { FaceMesh } from "./fem";
import type { BodyRange } from "./figureCut";

export interface CadBody {
  id: number;
  geometry: THREE.BufferGeometry;
  box: THREE.Box3;
  faces: number;
}

const cache = new Map<string, Promise<CadBody[]>>();

/** Bodies of a STEP file, one geometry per solid (cached per path). */
export function loadCadBodies(path: string): Promise<CadBody[]> {
  let p = cache.get(path);
  if (!p) {
    p = invoke<FaceMesh[]>("fem_import_step_file", { path }).then(toBodies);
    cache.set(path, p);
    p.catch(() => cache.delete(path));
  }
  return p;
}

function toBodies(faces: FaceMesh[]): CadBody[] {
  const bySolid = new Map<number, FaceMesh[]>();
  for (const f of faces) {
    const list = bySolid.get(f.solid_id);
    if (list) list.push(f);
    else bySolid.set(f.solid_id, [f]);
  }
  const out: CadBody[] = [];
  for (const [id, list] of bySolid) {
    let nv = 0;
    let ni = 0;
    for (const f of list) {
      nv += f.positions.length / 3;
      ni += f.indices.length;
    }
    const pos = new Float32Array(nv * 3);
    const nrm = new Float32Array(nv * 3);
    const idx = new Uint32Array(ni);
    let vo = 0;
    let io = 0;
    for (const f of list) {
      pos.set(f.positions, vo * 3);
      if (f.normals.length === f.positions.length) nrm.set(f.normals, vo * 3);
      for (let i = 0; i < f.indices.length; i++) idx[io + i] = f.indices[i] + vo;
      vo += f.positions.length / 3;
      io += f.indices.length;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    g.setAttribute("normal", new THREE.BufferAttribute(nrm, 3));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    out.push({ id, geometry: g, box: g.boundingBox!.clone(), faces: list.length });
  }
  return out.sort((a, b) => a.id - b.id);
}

/**
 * Terminals and lattice of an assembly. A plate is a body thin along the
 * current axis (a few tenths of a millimetre) and spanning most of the other
 * two; everything else is lattice.
 */
export function splitAssembly(bodies: CadBody[], axis: 0 | 1 | 2): { lattice: CadBody[]; plates: CadBody[] } {
  const lattice: CadBody[] = [];
  const plates: CadBody[] = [];
  const size = (b: CadBody) => b.box.getSize(new THREE.Vector3());
  const big = Math.max(...bodies.map((b) => Math.max(...size(b).toArray())));
  for (const b of bodies) {
    const s = size(b).toArray();
    const thin = s[axis] < 1.0;
    const wide = s.filter((_, i) => i !== axis).every((v) => v > 0.25 * big);
    (thin && wide ? plates : lattice).push(b);
  }
  return { lattice, plates };
}

/** Union box of some bodies. */
export function boxOf(bodies: CadBody[]): THREE.Box3 {
  const b = new THREE.Box3();
  for (const x of bodies) b.union(x.box);
  return b;
}

/**
 * Which way a body's filaments run: on a tube along x the surface normals have
 * no x component, along y no y component. Area-weighted, so the many small
 * triangles of the U-turns do not outvote the long straight runs.
 */
function runsAlongX(p: Float32Array, ix: Uint32Array): boolean {
  let sx = 0;
  let sy = 0;
  for (let t = 0; t + 2 < ix.length; t += 3) {
    const a = ix[t] * 3, b = ix[t + 1] * 3, c = ix[t + 2] * 3;
    const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
    const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
    sx += Math.abs(uy * vz - uz * vy);
    sy += Math.abs(uz * vx - ux * vz);
  }
  return sx <= sy;
}

/**
 * One geometry holding several closed bodies (each stays closed). Per vertex it
 * carries `aFigDir` (1 = the body's filaments run along x); `userData.bodies`
 * keeps each body's index range, direction and layer height, so a figure can
 * cut the bodies one by one (figureCut.ts) or leave layers out.
 */
export function mergeBodies(bodies: CadBody[]): THREE.BufferGeometry {
  let nv = 0;
  let ni = 0;
  for (const b of bodies) {
    nv += b.geometry.getAttribute("position").count;
    ni += b.geometry.getIndex()!.count;
  }
  const pos = new Float32Array(nv * 3);
  const nrm = new Float32Array(nv * 3);
  const dir = new Float32Array(nv);
  const idx = new Uint32Array(ni);
  const ranges: BodyRange[] = [];
  let vo = 0;
  let io = 0;
  for (const b of bodies) {
    const p = b.geometry.getAttribute("position").array as Float32Array;
    const n = b.geometry.getAttribute("normal").array as Float32Array;
    const ix = b.geometry.getIndex()!.array as Uint32Array;
    const alongX = runsAlongX(p, ix) ? 1 : 0;
    pos.set(p, vo * 3);
    nrm.set(n, vo * 3);
    dir.fill(alongX, vo, vo + p.length / 3);
    for (let i = 0; i < ix.length; i++) idx[io + i] = ix[i] + vo;
    ranges.push({ iStart: io, iCount: ix.length, alongX, zAxis: (b.box.min.z + b.box.max.z) / 2 });
    vo += p.length / 3;
    io += ix.length;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  g.setAttribute("normal", new THREE.BufferAttribute(nrm, 3));
  g.setAttribute("aFigDir", new THREE.BufferAttribute(dir, 1));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.computeBoundingBox();
  g.computeBoundingSphere();
  g.userData.bodies = ranges;
  return g;
}

const solidCache = new Map<string, Promise<THREE.BufferGeometry>>();

/**
 * The model as the STEP export builds it - one closed B-rep body per filament
 * path - tessellated for a figure (see `figure_brep_faces`). Keyed by what
 * changes the geometry; the last few are kept.
 */
export function loadModelSolids(key: string, args: Record<string, unknown>): Promise<THREE.BufferGeometry> {
  let p = solidCache.get(key);
  if (!p) {
    p = invoke<FaceMesh[]>("figure_brep_faces", args).then((faces) => mergeBodies(toBodies(faces)));
    solidCache.set(key, p);
    p.catch(() => solidCache.delete(key));
    while (solidCache.size > 6) {
      const first = solidCache.keys().next().value;
      if (first === undefined) break;
      solidCache.get(first)?.then((g) => g.dispose()).catch(() => {});
      solidCache.delete(first);
    }
  }
  return p;
}
