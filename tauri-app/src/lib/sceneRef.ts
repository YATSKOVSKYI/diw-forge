// Module-level holder for the active ThreeScene instance.
//
// Lets non-viewport components (top bar buttons, command palette) issue
// camera commands without prop drilling.  The Viewport component
// registers the instance on mount and clears it on unmount.

import { type ThreeScene } from "./threeScene";

let _scene: ThreeScene | null = null;

export const sceneRef = {
  get():        ThreeScene | null { return _scene; },
  set(s: ThreeScene | null): void { _scene = s; },
};
