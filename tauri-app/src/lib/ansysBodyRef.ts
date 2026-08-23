// The CAD body the Results tab has loaded, made reachable to the figure code.
//
// A module-level holder rather than store state: the payload is a few hundred
// thousand floats, and the store is serialised into the project file. Same
// pattern as `sceneRef`.

import type { BodyMesh } from "./femBody";

let _body: BodyMesh | null = null;
let _forField: number | null = null;

export const ansysBodyRef = {
  /** Remember the imported CAD for a field, or clear it. */
  set(fieldId: number | null, body: BodyMesh | null): void {
    _body = body;
    _forField = body ? fieldId : null;
  },
  /** The body belonging to this field, if one was imported. */
  get(fieldId: number | null): BodyMesh | null {
    return _body && _forField === fieldId ? _body : null;
  },
};
