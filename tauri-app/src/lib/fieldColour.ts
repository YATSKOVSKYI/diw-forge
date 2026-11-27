// Colour fidelity for scalar fields drawn in the viewport.
//
// A field is read off its colour bar, so a filament must show the colour the
// bar shows for its value. Three things break that in a lit, tone-mapped
// three.js scene, and every field layer goes through this module to avoid them:
//
//   1. Colour space. Colormaps return sRGB values (the bar is CSS, also sRGB),
//      but vertex and instance colours are read as linear-sRGB. Written as they
//      are, every colour comes out lighter and greyer than on the bar.
//   2. Tone mapping. The viewport uses AgX (Neutral for figures), which bends
//      saturated colours towards white and shifts their hue: the red end of a
//      potential plot turns salmon.
//   3. Scene lights. Key + fill + rim + hemisphere add up to more than one, so
//      a lit face can be brighter than the colour itself and clips.
//
// Field surfaces therefore use a fixed headlight (MeshMatcapMaterial with a
// generated matcap): shading between 0.58 and 1.0 of the colour, never brighter
// and never a different hue, the same law as the conductivity overlay
// (conductionViz.ts). Unlit layers (lines, points, slices) only need 1 and 2.

import * as THREE from "three";

type Rgb = [number, number, number];

const _c = new THREE.Color();

/** sRGB colour (0..1) → linear-sRGB, the space vertex colours are read in. */
export function srgbToLinear(rgb: Rgb): Rgb {
  _c.setRGB(rgb[0], rgb[1], rgb[2], THREE.SRGBColorSpace);
  return [_c.r, _c.g, _c.b];
}

/** Convert a packed sRGB colour array (r, g, b, r, g, b, …) to linear in place. */
export function linearizeColours<T extends Float32Array | number[]>(colours: T): T {
  for (let i = 0; i + 2 < colours.length; i += 3) {
    _c.setRGB(colours[i], colours[i + 1], colours[i + 2], THREE.SRGBColorSpace);
    colours[i] = _c.r;
    colours[i + 1] = _c.g;
    colours[i + 2] = _c.b;
  }
  return colours;
}

/** Set a THREE.Color from an sRGB colormap value. */
export function setSrgb(color: THREE.Color, rgb: Rgb): THREE.Color {
  return color.setRGB(rgb[0], rgb[1], rgb[2], THREE.SRGBColorSpace);
}

// Same light direction and range as SURFACE_FRAG in conductionViz.ts.
const AMBIENT = 0.58;
const DIFFUSE = 0.42;
const LIGHT = new THREE.Vector3(-0.25, 0.35, 1.0).normalize();

let headlight: THREE.DataTexture | null = null;

/** Matcap holding the headlight shading factor (grey, linear). */
function headlightMatcap(): THREE.DataTexture {
  if (headlight) return headlight;
  const n = 128;
  const data = new Uint8Array(4 * n * n);
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const x = ((i + 0.5) / n) * 2 - 1;
      const y = ((j + 0.5) / n) * 2 - 1;
      const z = Math.sqrt(Math.max(0, 1 - x * x - y * y));
      const lambert = Math.max(0, x * LIGHT.x + y * LIGHT.y + z * LIGHT.z);
      const v = Math.round(255 * Math.min(1, AMBIENT + DIFFUSE * lambert));
      const k = 4 * (j * n + i);
      data[k] = data[k + 1] = data[k + 2] = v;
      data[k + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, n, n, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.colorSpace = THREE.NoColorSpace; // a shading factor, not a colour
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  headlight = tex;
  return tex;
}

/**
 * Material for a surface coloured by a field (vertex or instance colours, which
 * must already be linear: see `linearizeColours` / `setSrgb`). Honours
 * clipping planes and `onBeforeCompile` injections like the lit materials it
 * replaces.
 */
export function fieldSurfaceMaterial(
  params: THREE.MeshMatcapMaterialParameters = {},
): THREE.MeshMatcapMaterial {
  return new THREE.MeshMatcapMaterial({
    matcap: headlightMatcap(),
    toneMapped: false,
    ...params,
  });
}
