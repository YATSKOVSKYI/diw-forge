// Encapsulated Three.js scene — Scene/Camera/Renderer/Controls + the model
// mesh and decorative helpers (grid, ambient).  Held outside React so re-renders
// of UI cards never trigger 3D re-uploads.
//
// Public surface:
//   ThreeScene.attach(canvas)                — wire to a DOM canvas
//   ThreeScene.setMesh(meshData)             — replace the model
//   ThreeScene.setMaterial({ metallic, roughness, color })
//   ThreeScene.setShowGrid(boolean)
//   ThreeScene.fitToBounds(min, max)         — frame the camera
//   ThreeScene.setView('iso'|'top'|'front'|'right')
//   ThreeScene.dispose()
//
// All renderer interaction (resize, RAF loop, dispose) is fully managed
// internally so the React layer is purely declarative.

import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { type MeshData } from "./types";

interface MaterialState {
  metallic:  number;
  roughness: number;
  override_color: boolean;
  color:     string;
}

type View = "iso" | "top" | "front" | "right";

const SCENE_BACKGROUND: Record<"light" | "dark", number> = {
  light: 0xf8f8fa,
  dark:  0x08080b,
};

export class ThreeScene {
  private renderer: THREE.WebGLRenderer;
  private scene:    THREE.Scene;
  private camera:   THREE.PerspectiveCamera;
  private controls?: OrbitControls;

  private mesh:     THREE.Mesh | null = null;
  private material: THREE.MeshStandardMaterial;
  private grid:     THREE.GridHelper;
  private gridGroup: THREE.Group;
  private theme:    "light" | "dark";

  private canvas?: HTMLCanvasElement;
  private resizeObs?: ResizeObserver;
  private rafId?: number;
  private running = true;
  private lastBounds: { min: THREE.Vector3; max: THREE.Vector3 } | null = null;

  constructor(theme: "light" | "dark") {
    this.theme = theme;
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha:     false,
      premultipliedAlpha: false,
      powerPreference: "high-performance",
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping       = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    this.renderer.setClearColor(SCENE_BACKGROUND[theme], 1);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(SCENE_BACKGROUND[theme]);

    this.camera = new THREE.PerspectiveCamera(45, 1, 0.1, 5000);
    // G-code uses Z = up.  Tell OrbitControls so orbit feels natural.
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(120, -120, 90);
    this.camera.lookAt(0, 0, 0);

    // ── Material (driven by setMaterial) ───────────────────────────────────
    this.material = new THREE.MeshStandardMaterial({
      vertexColors: true,
      metalness: 0.0,
      roughness: 0.75,
      envMapIntensity: 1.0,
      side: THREE.DoubleSide,
    });

    // ── Lights — PBR three-light studio (Z-up world) ───────────────────────
    // Key (warm sun, upper-front-right)
    const key = new THREE.DirectionalLight(0xfff0e0, 3.0);
    key.position.set(100, -80, 140);
    this.scene.add(key);
    // Fill (cool, opposite side)
    const fill = new THREE.DirectionalLight(0x88a0c8, 1.2);
    fill.position.set(-80, 60, 80);
    this.scene.add(fill);
    // Hemisphere ambient — sky from +Z, warm ground from -Z
    const hemi = new THREE.HemisphereLight(0xb0c8e8, 0x4a3a30, 0.6);
    hemi.position.set(0, 0, 1);
    this.scene.add(hemi);

    // ── Grid ───────────────────────────────────────────────────────────────
    // 10 mm major divisions, 60 cells = 600x600 mm bed visual.
    this.grid = new THREE.GridHelper(
      600, 60,
      theme === "dark" ? 0x3a4760 : 0x9aaac0,
      theme === "dark" ? 0x232a3a : 0xcad5e3,
    );
    (this.grid.material as THREE.Material).transparent = true;
    (this.grid.material as THREE.Material).opacity     = 0.55;
    // GridHelper sits on the XZ plane (Y-up); G-code uses Z-up, so rotate
    // 90° on X to flip it onto the XY plane (bed = Z=0).
    this.grid.rotation.x = Math.PI / 2;
    this.grid.renderOrder = -1;   // draw before model so blending looks right
    this.gridGroup = new THREE.Group();
    this.gridGroup.add(this.grid);
    this.scene.add(this.gridGroup);
  }

  /** Hook the renderer up to a real DOM canvas + start the render loop. */
  attach(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    // WebGLRenderer was constructed with its own internal canvas — swap it
    // out for the React-provided one so we own the DOM placement.
    if (this.renderer.domElement !== canvas) {
      // Re-create renderer bound to the supplied canvas
      const old = this.renderer;
      this.renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        alpha: false,
        premultipliedAlpha: false,
        powerPreference: "high-performance",
      });
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      this.renderer.outputColorSpace = THREE.SRGBColorSpace;
      this.renderer.toneMapping       = THREE.ACESFilmicToneMapping;
      this.renderer.toneMappingExposure = 1.0;
      this.renderer.setClearColor(SCENE_BACKGROUND[this.theme], 1);
      old.dispose();
    }

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.minDistance = 1;
    this.controls.maxDistance = 2000;
    this.controls.mouseButtons = {
      LEFT:   THREE.MOUSE.ROTATE,
      MIDDLE: THREE.MOUSE.PAN,
      RIGHT:  THREE.MOUSE.PAN,
    };

    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(canvas.parentElement ?? canvas);
    this.resize();

    const loop = () => {
      if (!this.running) return;
      this.controls?.update();
      this.renderer.render(this.scene, this.camera);
      this.rafId = requestAnimationFrame(loop);
    };
    loop();
  }

  private resize() {
    if (!this.canvas) return;
    const parent = this.canvas.parentElement!;
    const w = parent.clientWidth, h = parent.clientHeight;
    if (w === 0 || h === 0) return;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  /** Replace the model.  Cleans up the previous mesh's GPU resources. */
  setMesh(data: MeshData | null) {
    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.geometry.dispose();
      this.mesh = null;
    }
    if (!data || data.vertex_count === 0) {
      this.lastBounds = null;
      return;
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute("position", new THREE.BufferAttribute(new Float32Array(data.positions), 3));
    geom.setAttribute("normal",   new THREE.BufferAttribute(new Float32Array(data.normals),   3));
    geom.setAttribute("color",    new THREE.BufferAttribute(new Float32Array(data.colors),    4));
    geom.setIndex(new THREE.BufferAttribute(new Uint32Array(data.indices), 1));
    geom.computeBoundingBox();
    geom.computeBoundingSphere();

    this.mesh = new THREE.Mesh(geom, this.material);
    this.scene.add(this.mesh);

    if (geom.boundingBox) {
      this.lastBounds = {
        min: geom.boundingBox.min.clone(),
        max: geom.boundingBox.max.clone(),
      };
    }
  }

  setMaterial(m: MaterialState) {
    this.material.metalness = m.metallic;
    this.material.roughness = Math.max(m.roughness, 0.045);
    if (m.override_color) {
      this.material.color.set(m.color);
      this.material.vertexColors = false;
    } else {
      this.material.color.set(0xffffff);
      this.material.vertexColors = true;
    }
    this.material.needsUpdate = true;
  }

  setShowGrid(visible: boolean) {
    this.gridGroup.visible = visible;
  }

  setTheme(theme: "light" | "dark") {
    this.theme = theme;
    this.scene.background = new THREE.Color(SCENE_BACKGROUND[theme]);
    this.renderer.setClearColor(SCENE_BACKGROUND[theme], 1);

    const major = theme === "dark" ? 0x3a4760 : 0x9aaac0;
    const minor = theme === "dark" ? 0x232a3a : 0xcad5e3;
    this.gridGroup.remove(this.grid);
    this.grid.geometry.dispose();
    this.grid = new THREE.GridHelper(600, 60, major, minor);
    (this.grid.material as THREE.Material).transparent = true;
    (this.grid.material as THREE.Material).opacity     = 0.55;
    this.grid.rotation.x = Math.PI / 2;
    this.gridGroup.add(this.grid);
  }

  /** Frame the camera around the current model's bounding box. */
  fitToBounds() {
    if (!this.lastBounds) return;
    const center = new THREE.Vector3().addVectors(this.lastBounds.min, this.lastBounds.max).multiplyScalar(0.5);
    const size   = new THREE.Vector3().subVectors(this.lastBounds.max, this.lastBounds.min);
    const radius = Math.max(size.x, size.y, size.z) * 0.6;
    const dist   = radius / Math.tan((this.camera.fov / 2) * Math.PI / 180) * 1.7;

    // ISO-ish direction from current camera angle
    const dir = new THREE.Vector3().subVectors(this.camera.position, this.controls?.target ?? new THREE.Vector3()).normalize();
    if (dir.lengthSq() === 0) dir.set(1, 1, 1).normalize();
    this.camera.position.copy(center).addScaledVector(dir, dist);
    this.controls?.target.copy(center);
    this.controls?.update();
  }

  /** Snap the camera to a canonical view (Z-up world). */
  setView(view: View) {
    const target = this.controls?.target ?? new THREE.Vector3();
    const c = target.clone();
    const r = this.camera.position.distanceTo(target) || 200;
    let p: THREE.Vector3;
    switch (view) {
      case "iso":   p = new THREE.Vector3( r, -r,  r).multiplyScalar(0.7); break;
      case "top":   p = new THREE.Vector3( 0,  0,  r); break;
      case "front": p = new THREE.Vector3( 0, -r,  0); break;
      case "right": p = new THREE.Vector3( r,  0,  0); break;
    }
    this.camera.position.copy(c).add(p);
    this.camera.lookAt(c);
    this.controls?.update();
  }

  dispose() {
    this.running = false;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.resizeObs?.disconnect();
    this.controls?.dispose();
    if (this.mesh) {
      this.scene.remove(this.mesh);
      this.mesh.geometry.dispose();
    }
    this.material.dispose();
    this.grid.geometry.dispose();
    this.renderer.dispose();
  }
}
