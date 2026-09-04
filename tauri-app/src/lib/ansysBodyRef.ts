// The CAD bodies the Results tab has loaded, reachable to the figure code and
// back to the Results tab after it has been unmounted.
//
// A module-level holder rather than store state: the payload is a few hundred
// thousand floats, and the store is serialised into the project file. Same
// pattern as `sceneRef`.
//
// Keyed by field, and holding **several** of them, because a project has
// several structures and each has its own export and its own CAD. Keeping only
// the last one meant switching to another model dropped its body on the floor
// and silently fell back to the mask shell; switching back had to re-read a
// STEP that can take a minute. The file path, the import report and the scale
// live here too, so a remounted panel can put itself back exactly as it was
// without touching the disk.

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

/** How many bodies to keep. Each is a few hundred thousand floats — a handful
 *  is tens of megabytes, which is worth it to make switching models instant;
 *  an unbounded map is not, because nothing here is ever explicitly freed. */
const KEEP = 4;

const _bodies = new Map<number, LoadedBody>();

function trim(): void {
  while (_bodies.size > KEEP) {
    const oldest = _bodies.keys().next().value;
    if (oldest === undefined) break;
    _bodies.delete(oldest);
  }
}

export const ansysBodyRef = {
  /** Remember the imported CAD for a field, or clear it. */
  set(fieldId: number | null, body: BodyMesh | null): void {
    if (fieldId == null) return;
    if (!body) {
      _bodies.delete(fieldId);
      return;
    }
    const prev = _bodies.get(fieldId);
    _bodies.set(fieldId, {
      mesh: body,
      positions: body.positions,
      normals: body.normals ?? new Float32Array(0),
      indices: body.indices,
      report: prev?.report as AlignmentReport,
      path: prev?.path ?? "",
      scale: prev?.scale ?? 1,
    });
    trim();
  },
  /** The body belonging to this field, if one was imported. */
  get(fieldId: number | null): BodyMesh | null {
    if (fieldId == null) return null;
    return _bodies.get(fieldId)?.mesh ?? null;
  },
  /** Remember the whole import, mesh and provenance together. */
  setLoaded(fieldId: number | null, loaded: LoadedBody | null): void {
    if (fieldId == null) return;
    if (!loaded) {
      _bodies.delete(fieldId);
      return;
    }
    // Re-inserting moves it to the end, so the most recently used survives.
    _bodies.delete(fieldId);
    _bodies.set(fieldId, loaded);
    trim();
  },
  /** The full import for this field — what a remounted panel restores from. */
  getLoaded(fieldId: number | null): LoadedBody | null {
    if (fieldId == null) return null;
    return _bodies.get(fieldId) ?? null;
  },
  /** Forget everything. Used when the whole ANSYS session is reset. */
  clear(): void {
    _bodies.clear();
  },
};
