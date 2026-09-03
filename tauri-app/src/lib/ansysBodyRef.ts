// The CAD body the Results tab has loaded, made reachable to the figure code —
// and back to the Results tab itself after it has been unmounted.
//
// A module-level holder rather than store state: the payload is a few hundred
// thousand floats, and the store is serialised into the project file. Same
// pattern as `sceneRef`.
//
// It carries the import report and the file path as well as the mesh, because
// the Inspector unmounts a tab the moment you leave it. Keeping only the mesh
// meant the figure code could still draw the CAD while the Results panel, on
// the walk back, had forgotten there was one: the body silently reverted to the
// mask shell and the button offered to load a file that was already loaded.
// Whatever is needed to put the panel back the way the user left it lives here.

import type { BodyMesh } from "./femBody";
import type { AlignmentReport } from "./ansysGrid";

/** Everything the Results panel needs to show the CAD again after a remount. */
export interface LoadedBody {
  mesh: BodyMesh;
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  report: AlignmentReport;
  /** File it came from, so "Reload" reloads rather than asking again. */
  path: string;
  /** Scale that was applied on import. */
  scale: number;
}

let _body: BodyMesh | null = null;
let _loaded: LoadedBody | null = null;
let _forField: number | null = null;

export const ansysBodyRef = {
  /** Remember the imported CAD for a field, or clear it. */
  set(fieldId: number | null, body: BodyMesh | null): void {
    _body = body;
    _forField = body ? fieldId : null;
    if (!body) _loaded = null;
  },
  /** The body belonging to this field, if one was imported. */
  get(fieldId: number | null): BodyMesh | null {
    return _body && _forField === fieldId ? _body : null;
  },
  /** Remember the whole import, mesh and provenance together. */
  setLoaded(fieldId: number | null, loaded: LoadedBody | null): void {
    _loaded = loaded;
    _body = loaded ? loaded.mesh : null;
    _forField = loaded ? fieldId : null;
  },
  /** The full import for this field — what a remounted panel restores from. */
  getLoaded(fieldId: number | null): LoadedBody | null {
    return _loaded && _forField === fieldId ? _loaded : null;
  },
};
