/**
 * materialBallRenderer — singleton Three.js offscreen PBR renderer.
 *
 * Renders a MeshPhysicalMaterial sphere to a PNG data-URL so every
 * MaterialBall preview is physically accurate and matches the viewport.
 *
 * Design
 * ──────
 * • One hidden 256×256 WebGL canvas — never attached to the DOM.
 * • RoomEnvironment + PMREMGenerator → proper IBL for metals/clearcoat.
 * • Procedural bump/roughnessMap built on a 2D canvas per texture type.
 * • Texture cache keyed by (type × scale × strength × invert) so repeated
 *   renders of the same texture do not rebuild the DataTexture.
 * • render() is synchronous: one GL draw → toDataURL().
 */

import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import type { MaterialState, MaterialTexture } from "@/lib/types";

// ── Per-preset characteristic colours ────────────────────────────────────────
// Defined here (not in the preset objects) so the renderer can map
// preset names → colour without requiring override_color on every preset.

export const PRESET_COLORS: Record<string, string> = {
  clay:      "#c87941",   // warm burnt-orange raw clay
  porcelain: "#e4d8cc",   // soft off-white cream
  glazed:    "#4a8ec8",   // celadon ceramic blue
  matte:     "#b85c40",   // matte terracotta red
  satin:     "#c8a0c0",   // dusty mauve/rose
  gloss:     "#8c1f1f",   // deep glossy red
  metal:     "#9eaabc",   // cool metallic steel-blue
  polish:    "#c8a840",   // warm brushed gold
  custom:    "#c88050",   // fallback
};

const RENDER_SIZE = 256;   // internal resolution (logical px)

// ── Texture cache ─────────────────────────────────────────────────────────────

type TexKey = string;

// ── Renderer class ────────────────────────────────────────────────────────────

class MaterialBallRendererClass {
  private renderer!:  THREE.WebGLRenderer;
  private scene!:     THREE.Scene;
  private camera!:    THREE.PerspectiveCamera;
  private sphere!:    THREE.Mesh;
  private pbr!:       THREE.MeshPhysicalMaterial;
  private ready = false;
  private texCache  = new Map<TexKey, THREE.CanvasTexture>();
  private customTex: THREE.Texture | null = null;

  // ── Lazy initialisation ──────────────────────────────────────────────────
  private init() {
    if (this.ready) return;

    // Offscreen canvas — never inserted into the DOM
    const canvas = document.createElement("canvas");
    canvas.width  = RENDER_SIZE;
    canvas.height = RENDER_SIZE;

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
      preserveDrawingBuffer: true,
    });
    this.renderer.setSize(RENDER_SIZE, RENDER_SIZE, false);
    this.renderer.setPixelRatio(2);                          // 512×512 effective
    this.renderer.outputColorSpace    = THREE.SRGBColorSpace;
    this.renderer.toneMapping         = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;
    this.renderer.setClearColor(0x10101a, 1);

    // ── Camera ──────────────────────────────────────────────────────────────
    this.camera = new THREE.PerspectiveCamera(38, 1, 0.1, 100);
    this.camera.position.set(0, 0, 3.6);

    // ── Scene ────────────────────────────────────────────────────────────────
    this.scene = new THREE.Scene();

    // IBL — same RoomEnvironment used by the main viewport
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    pmrem.compileEquirectangularShader();
    const envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environment     = envTex;
    this.scene.environmentIntensity = 1.0;
    pmrem.dispose();

    // ── Lights ───────────────────────────────────────────────────────────────
    // Key: warm, upper-left front
    const key = new THREE.DirectionalLight(0xfff6e0, 2.6);
    key.position.set(-1.8, 2.2, 3.0);
    this.scene.add(key);

    // Fill: cool, right
    const fill = new THREE.DirectionalLight(0xd8ecff, 1.0);
    fill.position.set(2.5, 0.5, 1.5);
    this.scene.add(fill);

    // Rim: back-bottom (adds depth separation)
    const rim = new THREE.DirectionalLight(0xffffff, 0.35);
    rim.position.set(0.5, -1.5, -2.5);
    this.scene.add(rim);

    // ── Sphere ───────────────────────────────────────────────────────────────
    const geo  = new THREE.SphereGeometry(1, 96, 96);
    this.pbr   = new THREE.MeshPhysicalMaterial();
    this.sphere = new THREE.Mesh(geo, this.pbr);
    this.scene.add(this.sphere);

    this.ready = true;
  }

  // ── Public API ───────────────────────────────────────────────────────────────

  /**
   * Load a custom height-map texture (data-URL) for use when mat.texture === "custom".
   * Async — calls onReady() once the texture is uploaded to GPU.
   */
  setCustomTexture(dataUrl: string, onReady: () => void): void {
    this.init();
    const loader = new THREE.TextureLoader();
    loader.load(dataUrl, (tex) => {
      this.customTex?.dispose();
      this.customTex = tex;
      this.customTex.wrapS = this.customTex.wrapT = THREE.RepeatWrapping;
      onReady();
    });
  }

  /** Render the given MaterialState to a PNG data-URL. Synchronous. */
  render(mat: MaterialState): string {
    this.init();
    const m = this.pbr;

    // Colour
    const hex = mat.override_color
      ? mat.color
      : (PRESET_COLORS[mat.preset ?? "custom"] ?? PRESET_COLORS.custom);
    m.color.set(hex);

    // PBR scalar params
    m.metalness          = mat.metallic;
    m.roughness          = mat.roughness;
    m.clearcoat          = mat.clearcoat;
    m.clearcoatRoughness = mat.clearcoat_roughness;
    m.sheen              = mat.sheen;
    m.sheenColor.set(mat.sheen_color || "#ffffff");
    m.sheenRoughness     = 0.5;
    m.envMapIntensity    = 1.0;

    // Procedural / custom texture maps
    if (mat.texture === "custom") {
      const tex = this.customTex;
      m.roughnessMap = tex;
      m.bumpMap      = tex;
      m.bumpScale    = tex ? Math.min(mat.texture_strength * 0.45, 0.8) : 0;
    } else if (mat.texture !== "none") {
      const key = this.texKey(mat);
      if (!this.texCache.has(key)) {
        this.texCache.set(key, this.buildTexture(mat));
      }
      const tex = this.texCache.get(key)!;
      m.roughnessMap = tex;
      m.bumpMap      = tex;
      m.bumpScale    = Math.min(mat.texture_strength * 0.45, 0.8);
    } else {
      m.roughnessMap = null;
      m.bumpMap      = null;
      m.bumpScale    = 0;
    }

    m.needsUpdate = true;
    this.renderer.render(this.scene, this.camera);
    return this.renderer.domElement.toDataURL("image/png");
  }

  // ── Texture key & builder ────────────────────────────────────────────────────

  private texKey(mat: MaterialState): TexKey {
    // Scale is intentionally excluded — preview always uses sc=1.0 for visibility.
    return `${mat.texture}_${mat.texture_strength.toFixed(2)}_${mat.texture_invert ? 1 : 0}`;
  }

  private buildTexture(mat: MaterialState): THREE.CanvasTexture {
    const RES = 512;
    const c   = document.createElement("canvas");
    c.width = c.height = RES;
    const ctx = c.getContext("2d")!;
    const img = ctx.createImageData(RES, RES);

    // Use sc=1.0 for previews so every pattern stays visible at small ball sizes
    // regardless of the user's texture_scale setting in the viewport.
    const sc  = 1.0;
    const inv = mat.texture_invert;

    for (let y = 0; y < RES; y++) {
      for (let x = 0; x < RES; x++) {
        const u = (x / RES) * sc;
        const v = (y / RES) * sc;
        let   val = this.sample(mat.texture, u, v);
        if (inv) val = 1 - val;
        const b = Math.round(Math.max(0, Math.min(1, val)) * 255);
        const i = (y * RES + x) * 4;
        img.data[i]     = b;
        img.data[i + 1] = b;
        img.data[i + 2] = b;
        img.data[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);

    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    return tex;
  }

  private sample(type: MaterialTexture, u: number, v: number): number {
    switch (type) {
      // ── Unglazed clay — multi-octave bumpy surface
      case "rough":
        return (
          Math.sin(u * 18.3 + v * 7.1) * 0.28 +
          Math.sin(u * 37.1 + v * 23.6) * 0.18 +
          Math.sin(u * 11.9 - v * 15.4) * 0.12 +
          0.5
        ) * 0.8 + 0.1;

      // ── Fractal value noise
      case "noise": {
        const n0 = this.hash(Math.floor(u *  8), Math.floor(v *  8));
        const n1 = this.hash(Math.floor(u * 16), Math.floor(v * 16));
        const n2 = this.hash(Math.floor(u * 32), Math.floor(v * 32));
        const n3 = this.hash(Math.floor(u * 64), Math.floor(v * 64));
        return n0 * 0.50 + n1 * 0.28 + n2 * 0.14 + n3 * 0.08;
      }

      // ── Voronoi cells (cracked ceramic)
      case "cells": {
        const cx0 = Math.floor(u * 6);
        const cy0 = Math.floor(v * 6);
        let d = 1;
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            const nx = cx0 + dx;
            const ny = cy0 + dy;
            const px = (nx + this.hash(nx, ny) * 0.75) / 6;
            const py = (ny + this.hash(nx + 97, ny + 43) * 0.75) / 6;
            const dd = Math.hypot(u - px, v - py);
            if (dd < d) d = dd;
          }
        }
        return Math.min(d * 5, 1);
      }

      // ── Diagonal wave (thrown-pottery rings)
      case "ripple":
        return (Math.sin((u + v) * 10 + Math.sin(u * 4) * 0.3) + 1) * 0.5;

      // ── Fine parallel scratches
      case "scratches":
        return Math.abs(Math.fround(u * 15) % 1.0) < 0.15 ? 0.05 : 0.95;

      // ── Lathe-mark ridges
      case "brushed":
        return (Math.sin(v * 28 + Math.sin(v * 7) * 0.4) + 1) * 0.5;

      // ── Woven textile impression
      case "fabric": {
        const s = (Math.sin(u * 20) + 1) * 0.5;
        const t = (Math.sin(v * 20) + 1) * 0.5;
        return s * 0.45 + t * 0.45 + this.hash(Math.floor(u * 10), Math.floor(v * 10)) * 0.10;
      }

      default:
        return 0.5;
    }
  }

  // ── Deterministic pseudo-random [0,1] ────────────────────────────────────────
  private hash(x: number, y: number): number {
    const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
    return s - Math.floor(s);
  }
}

// ── Export singleton ──────────────────────────────────────────────────────────
export const materialBallRenderer = new MaterialBallRendererClass();
