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
import { OrbitControls }       from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment }     from "three/examples/jsm/environments/RoomEnvironment.js";
import { RGBELoader }          from "three/examples/jsm/loaders/RGBELoader.js";
import { LineSegments2 }       from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";
import { LineMaterial }        from "three/examples/jsm/lines/LineMaterial.js";
import {
  DEFAULT_RENDER,
  DEFAULT_TRANSFORM,
  SECTION_COLOR,
  type EnvironmentPreset,
  type MaterialState,
  type MeshData,
  type RenderState,
  type RenderStats,
  type Segment,
  type ShadowQuality,
  type TransformState,
} from "./types";

type View = "iso" | "top" | "front" | "right";

const SCENE_BACKGROUND: Record<"light" | "dark", number> = {
  light: 0xf8f8fa,
  dark:  0x08080b,
};

const SHADOW_MAP_SIZE: Record<ShadowQuality, number> = {
  low: 1024,
  medium: 2048,
  high: 4096,
  ultra: 8192,
};

export class ThreeScene {
  private renderer: THREE.WebGLRenderer;
  private scene:    THREE.Scene;
  private camera:   THREE.PerspectiveCamera;
  private controls?: OrbitControls;

  private modelGroup: THREE.Group;
  private mesh:     THREE.Mesh | null = null;
  private edgeLines: THREE.LineSegments | null = null;
  private material: THREE.MeshStandardMaterial;
  private edgeMaterial: THREE.LineBasicMaterial;
  private grid:     THREE.GridHelper;
  private gridGroup: THREE.Group;
  private ground:   THREE.Mesh<THREE.PlaneGeometry, THREE.MeshStandardMaterial>;
  private keyLight: THREE.DirectionalLight;
  private fillLight: THREE.DirectionalLight;
  private rimLight: THREE.DirectionalLight;
  private hemiLight: THREE.HemisphereLight;
  private lightTarget: THREE.Object3D;
  private pmrem: THREE.PMREMGenerator;
  private envTarget: THREE.WebGLRenderTarget | null = null;
  private renderState: RenderState = DEFAULT_RENDER;
  private transformState: TransformState = DEFAULT_TRANSFORM;
  private theme:    "light" | "dark";

  private canvas?: HTMLCanvasElement;
  private resizeObs?: ResizeObserver;
  private rafId?: number;
  private running = true;
  private statsCb: ((stats: RenderStats) => void) | null = null;
  private statsFrames = 0;
  private statsLastTime = 0;
  private gpuLabel = "WebGL";
  private baseBounds: { min: THREE.Vector3; max: THREE.Vector3 } | null = null;
  private lastBounds: { min: THREE.Vector3; max: THREE.Vector3 } | null = null;

  constructor(theme: "light" | "dark") {
    this.theme = theme;
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha:     false,
      premultipliedAlpha: false,
      powerPreference: "high-performance",
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping       = THREE.AgXToneMapping;
    this.renderer.toneMappingExposure = DEFAULT_RENDER.exposure;
    this.renderer.shadowMap.enabled = DEFAULT_RENDER.shadows;
    this.renderer.shadowMap.type = THREE.VSMShadowMap;
    this.renderer.setClearColor(SCENE_BACKGROUND[theme], 1);
    this.applyPixelRatio();
    this.updateGpuLabel();
    this.pmrem = new THREE.PMREMGenerator(this.renderer);

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(SCENE_BACKGROUND[theme]);

    this.modelGroup = new THREE.Group();
    this.modelGroup.matrixAutoUpdate = false;
    this.scene.add(this.modelGroup);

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
      polygonOffset: true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits: 1,
    });
    this.edgeMaterial = new THREE.LineBasicMaterial({
      color: DEFAULT_RENDER.cad_edge_color,
      transparent: true,
      opacity: DEFAULT_RENDER.cad_edge_opacity,
      depthTest: true,
      depthWrite: false,
      toneMapped: false,
    });

    // ── Fusion-like studio lighting (Z-up world) ───────────────────────────
    this.lightTarget = new THREE.Object3D();
    this.scene.add(this.lightTarget);

    this.keyLight = new THREE.DirectionalLight(0xfff4e5, 2.65);
    this.keyLight.position.set(120, -130, 210);
    this.keyLight.target = this.lightTarget;
    this.keyLight.castShadow = true;
    this.keyLight.shadow.mapSize.set(
      SHADOW_MAP_SIZE[DEFAULT_RENDER.shadow_quality],
      SHADOW_MAP_SIZE[DEFAULT_RENDER.shadow_quality],
    );
    this.keyLight.shadow.camera.near = 1;
    this.keyLight.shadow.camera.far = 900;
    this.keyLight.shadow.bias = -0.00008;
    this.keyLight.shadow.normalBias = 0.02;
    this.scene.add(this.keyLight);

    this.fillLight = new THREE.DirectionalLight(0xb9c8ff, 0.72);
    this.fillLight.position.set(-180, 120, 150);
    this.scene.add(this.fillLight);

    this.rimLight = new THREE.DirectionalLight(0xffffff, 0.8);
    this.rimLight.position.set(-90, -170, 95);
    this.scene.add(this.rimLight);

    this.hemiLight = new THREE.HemisphereLight(0xdde8ff, 0x2a241e, 0.36);
    this.hemiLight.position.set(0, 0, 1);
    this.scene.add(this.hemiLight);

    const groundMat = new THREE.MeshStandardMaterial({
      color: theme === "dark" ? 0x101116 : 0xf0f1f3,
      roughness: 0.62,
      metalness: 0.0,
    });
    this.ground = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), groundMat);
    this.ground.receiveShadow = true;
    this.ground.renderOrder = -2;
    this.scene.add(this.ground);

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

    this.setRender(DEFAULT_RENDER);
    this.setEnvironment(DEFAULT_RENDER.environment);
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
      this.renderer.outputColorSpace = THREE.SRGBColorSpace;
      this.renderer.toneMapping       = THREE.AgXToneMapping;
      this.renderer.toneMappingExposure = this.renderState.exposure;
      this.renderer.shadowMap.enabled = this.renderState.shadows;
      this.renderer.shadowMap.type = THREE.VSMShadowMap;
      this.renderer.setClearColor(SCENE_BACKGROUND[this.theme], 1);
      this.applyPixelRatio();
      this.updateGpuLabel();
      old.dispose();
      this.pmrem.dispose();
      this.pmrem = new THREE.PMREMGenerator(this.renderer);
      this.setEnvironment(this.renderState.environment);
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

    this.statsLastTime = performance.now();
    const loop = (now: number) => {
      if (!this.running) return;
      this.controls?.update();
      this.renderer.render(this.scene, this.camera);
      this.updateStats(now);
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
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

  setStatsCallback(cb: ((stats: RenderStats) => void) | null) {
    this.statsCb = cb;
  }

  private updateStats(now: number) {
    if (!this.statsCb || !this.renderState.show_fps) return;

    this.statsFrames += 1;
    const elapsed = now - this.statsLastTime;
    if (elapsed < 500) return;

    const fps = Math.round((this.statsFrames * 1000) / elapsed);
    const frameMs = fps > 0 ? 1000 / fps : 0;
    this.statsFrames = 0;
    this.statsLastTime = now;
    this.statsCb({
      fps,
      frame_ms: frameMs,
      triangles: this.renderer.info.render.triangles,
      gpu: this.gpuLabel,
    });
  }

  private applyPixelRatio() {
    const maxRatio = Math.max(0.5, this.renderState.pixel_ratio);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxRatio));
    this.resize();
  }

  private updateGpuLabel() {
    const gl = this.renderer.getContext();
    const debugInfo = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = debugInfo
      ? gl.getParameter(debugInfo.UNMASKED_RENDERER_WEBGL)
      : null;
    this.gpuLabel = typeof renderer === "string" && renderer.trim()
      ? renderer
      : "WebGL GPU";
  }

  private applyShadowQuality(quality: ShadowQuality) {
    const size = SHADOW_MAP_SIZE[quality];
    if (this.keyLight.shadow.mapSize.x === size) return;
    this.keyLight.shadow.mapSize.set(size, size);
    this.keyLight.shadow.map?.dispose();
    this.keyLight.shadow.map = null;
    this.keyLight.shadow.needsUpdate = true;
  }

  /** Replace the model.  Cleans up the previous mesh's GPU resources. */
  setMesh(data: MeshData | null) {
    this.clearMesh();
    if (!data || data.vertex_count === 0) {
      this.lastBounds = null;
      this.updateGroundAndShadowCamera();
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
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.modelGroup.add(this.mesh);
    this.rebuildEdgeLines(geom);

    if (geom.boundingBox) {
      this.baseBounds = {
        min: geom.boundingBox.min.clone(),
        max: geom.boundingBox.max.clone(),
      };
    }
    this.applyModelTransform();
  }

  setMaterial(m: MaterialState) {
    this.material.metalness = m.metallic;
    this.material.roughness = Math.max(m.roughness, 0.045);
    this.material.envMapIntensity = this.renderState.env_intensity;
    if (m.override_color) {
      this.material.color.set(m.color);
      this.material.vertexColors = false;
    } else {
      this.material.color.set(0xffffff);
      this.material.vertexColors = true;
    }
    this.material.needsUpdate = true;
  }

  setTransform(t: TransformState) {
    this.transformState = t;
    this.applyModelTransform();
  }

  setRender(r: RenderState) {
    const environmentChanged = r.environment !== this.renderState.environment;
    this.renderState = r;
    this.renderer.toneMappingExposure = r.exposure;
    this.renderer.shadowMap.enabled = r.shadows;
    this.material.envMapIntensity = r.env_intensity;
    this.material.needsUpdate = true;
    this.edgeMaterial.color.set(r.cad_edge_color);
    this.edgeMaterial.opacity = r.cad_edge_opacity;
    this.edgeMaterial.needsUpdate = true;
    if (this.edgeLines) {
      this.edgeLines.visible = r.cad_edges;
      const source = this.mesh?.geometry;
      const thresholdChanged = this.edgeLines.userData.threshold !== r.cad_edge_threshold;
      if (source && thresholdChanged) this.rebuildEdgeLines(source);
    } else if (r.cad_edges && this.mesh) {
      this.rebuildEdgeLines(this.mesh.geometry);
    }
    this.applyPixelRatio();
    this.applyShadowQuality(r.shadow_quality);

    this.keyLight.castShadow = r.shadows;
    this.ground.visible = r.studio_floor;
    this.ground.receiveShadow = r.shadows;
    this.keyLight.shadow.intensity = r.shadow_strength;
    this.keyLight.shadow.radius = 1 + r.shadow_softness * 6;
    this.keyLight.shadow.blurSamples = Math.round(4 + r.shadow_softness * 16);
    this.updateEnvironmentLighting(r.environment);
    this.updateGroundAndShadowCamera();
    if (environmentChanged) this.setEnvironment(r.environment);
  }

  async loadHdriFile(file: File) {
    const url = URL.createObjectURL(file);
    try {
      const texture = await new Promise<THREE.DataTexture>((resolve, reject) => {
        new RGBELoader()
          .setDataType(THREE.HalfFloatType)
          .load(url, resolve, undefined, reject);
      });
      texture.mapping = THREE.EquirectangularReflectionMapping;
      this.disposeEnvironment();
      this.envTarget = this.pmrem.fromEquirectangular(texture);
      this.scene.environment = this.envTarget.texture;
      texture.dispose();
      this.renderState = { ...this.renderState, environment: "custom" };
      this.updateEnvironmentLighting("custom");
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  private setEnvironment(environment: EnvironmentPreset) {
    if (environment === "custom") return;
    this.disposeEnvironment();

    if (environment === "none") {
      this.scene.environment = null;
      return;
    }

    const room = new RoomEnvironment();
    this.envTarget = this.pmrem.fromScene(room, 0.04);
    room.dispose();
    this.scene.environment = this.envTarget.texture;
  }

  private updateEnvironmentLighting(environment: EnvironmentPreset) {
    const preset = {
      studio:  { key: 2.65, fill: 0.72, rim: 0.80, hemi: 0.36, keyColor: 0xfff4e5, fillColor: 0xb9c8ff },
      softbox: { key: 1.75, fill: 1.15, rim: 0.45, hemi: 0.55, keyColor: 0xffffff, fillColor: 0xdde6ff },
      warm:    { key: 2.20, fill: 0.62, rim: 0.65, hemi: 0.42, keyColor: 0xffdfbd, fillColor: 0xffeee2 },
      cool:    { key: 2.15, fill: 0.82, rim: 0.95, hemi: 0.38, keyColor: 0xddeaff, fillColor: 0x8fb2ff },
      neutral: { key: 2.05, fill: 0.86, rim: 0.55, hemi: 0.45, keyColor: 0xffffff, fillColor: 0xd8dde8 },
      custom:  { key: 1.45, fill: 0.42, rim: 0.36, hemi: 0.22, keyColor: 0xffffff, fillColor: 0xd8dde8 },
      none:    { key: 2.85, fill: 0.35, rim: 0.30, hemi: 0.62, keyColor: 0xffffff, fillColor: 0xd8dde8 },
    }[environment];

    this.keyLight.intensity = preset.key;
    this.fillLight.intensity = preset.fill;
    this.rimLight.intensity = preset.rim;
    this.hemiLight.intensity = preset.hemi;
    this.keyLight.color.setHex(preset.keyColor);
    this.fillLight.color.setHex(preset.fillColor);
  }

  private disposeEnvironment() {
    this.envTarget?.dispose();
    this.envTarget = null;
  }

  private updateGroundAndShadowCamera() {
    const bounds = this.lastBounds;
    if (!bounds) {
      this.ground.scale.setScalar(600);
      this.ground.position.set(0, 0, -0.04);
      return;
    }

    const center = new THREE.Vector3().addVectors(bounds.min, bounds.max).multiplyScalar(0.5);
    const size = new THREE.Vector3().subVectors(bounds.max, bounds.min);
    const span = Math.max(size.x, size.y, 20) * 2.2;
    const groundSize = Math.max(span, 120);
    const floorZ = bounds.min.z - Math.max(0.025, size.z * 0.015);

    this.ground.position.set(center.x, center.y, floorZ);
    this.ground.scale.set(groundSize, groundSize, 1);
    this.lightTarget.position.copy(center);

    const shadowCam = this.keyLight.shadow.camera as THREE.OrthographicCamera;
    const half = groundSize * 0.55;
    shadowCam.left = -half;
    shadowCam.right = half;
    shadowCam.top = half;
    shadowCam.bottom = -half;
    shadowCam.near = 1;
    shadowCam.far = Math.max(600, groundSize * 3.0);
    shadowCam.updateProjectionMatrix();
    this.keyLight.shadow.needsUpdate = true;
  }

  private applyModelTransform() {
    const bounds = this.baseBounds;
    if (!bounds) {
      this.modelGroup.matrix.identity();
      this.lastBounds = null;
      this.updateGroundAndShadowCamera();
      return;
    }

    const center = new THREE.Vector3().addVectors(bounds.min, bounds.max).multiplyScalar(0.5);
    const { rx, ry, rz } = this.transformState;
    const rotation = new THREE.Matrix4()
      .makeRotationZ(THREE.MathUtils.degToRad(rz))
      .multiply(new THREE.Matrix4().makeRotationY(THREE.MathUtils.degToRad(ry)))
      .multiply(new THREE.Matrix4().makeRotationX(THREE.MathUtils.degToRad(rx)));

    const rotateAroundCenter = new THREE.Matrix4()
      .makeTranslation(center.x, center.y, center.z)
      .multiply(rotation)
      .multiply(new THREE.Matrix4().makeTranslation(-center.x, -center.y, -center.z));

    const rotatedBox = this.transformedBox(bounds, rotateAroundCenter);
    const tx = this.transformState.xy === "center"
      ? -(rotatedBox.min.x + rotatedBox.max.x) * 0.5
      : this.transformState.xy === "corner"
        ? -rotatedBox.min.x
        : 0;
    const ty = this.transformState.xy === "center"
      ? -(rotatedBox.min.y + rotatedBox.max.y) * 0.5
      : this.transformState.xy === "corner"
        ? -rotatedBox.min.y
        : 0;
    const tz = this.transformState.place_on_bed ? -rotatedBox.min.z : 0;

    const finalMatrix = new THREE.Matrix4()
      .makeTranslation(tx, ty, tz)
      .multiply(rotateAroundCenter);
    this.modelGroup.matrix.copy(finalMatrix);
    this.modelGroup.matrixWorldNeedsUpdate = true;

    const offset = new THREE.Vector3(tx, ty, tz);
    const finalBox = rotatedBox.translate(offset);
    this.lastBounds = {
      min: finalBox.min.clone(),
      max: finalBox.max.clone(),
    };
    this.updateGroundAndShadowCamera();
  }

  private transformedBox(
    bounds: { min: THREE.Vector3; max: THREE.Vector3 },
    matrix: THREE.Matrix4,
  ) {
    const box = new THREE.Box3();
    for (const x of [bounds.min.x, bounds.max.x]) {
      for (const y of [bounds.min.y, bounds.max.y]) {
        for (const z of [bounds.min.z, bounds.max.z]) {
          box.expandByPoint(new THREE.Vector3(x, y, z).applyMatrix4(matrix));
        }
      }
    }
    return box;
  }

  setShowGrid(visible: boolean) {
    this.gridGroup.visible = visible;
  }

  setTheme(theme: "light" | "dark") {
    this.theme = theme;
    this.scene.background = new THREE.Color(SCENE_BACKGROUND[theme]);
    this.renderer.setClearColor(SCENE_BACKGROUND[theme], 1);
    this.ground.material.color.setHex(theme === "dark" ? 0x101116 : 0xf0f1f3);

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
    this.clearSim();
    if (this.mesh) {
      this.modelGroup.remove(this.mesh);
      this.mesh.geometry.dispose();
    }
    if (this.edgeLines) {
      this.modelGroup.remove(this.edgeLines);
      this.edgeLines.geometry.dispose();
    }
    this.material.dispose();
    this.edgeMaterial.dispose();
    this.grid.geometry.dispose();
    this.ground.geometry.dispose();
    this.ground.material.dispose();
    this.disposeEnvironment();
    this.pmrem.dispose();
    this.renderer.dispose();
  }

  private rebuildEdgeLines(source: THREE.BufferGeometry) {
    if (this.edgeLines) {
      this.modelGroup.remove(this.edgeLines);
      this.edgeLines.geometry.dispose();
      this.edgeLines = null;
    }

    if (!this.renderState.cad_edges) return;

    const edges = new THREE.EdgesGeometry(source, this.renderState.cad_edge_threshold);
    this.edgeLines = new THREE.LineSegments(edges, this.edgeMaterial);
    this.edgeLines.renderOrder = 2;
    this.edgeLines.visible = this.renderState.cad_edges;
    this.edgeLines.userData.threshold = this.renderState.cad_edge_threshold;
    this.modelGroup.add(this.edgeLines);
  }

  private clearMesh() {
    if (this.edgeLines) {
      this.modelGroup.remove(this.edgeLines);
      this.edgeLines.geometry.dispose();
      this.edgeLines = null;
    }
    if (this.mesh) {
      this.modelGroup.remove(this.mesh);
      this.mesh.geometry.dispose();
      this.mesh = null;
    }
    this.baseBounds = null;
    this.lastBounds = null;
    this.modelGroup.matrix.identity();
  }

  // ── Print simulation ─────────────────────────────────────────────────────────
  //
  // Uses LineSegments2 (worldUnits) for thick filament-width lines and a
  // distance-based speed model (mm/s) so playback matches real printer speed.
  //
  // Architecture:
  //   • simAllPositions   – (sx,sy,sz,ex,ey,ez) × all segs for nozzle tracking
  //   • simAllCumDist     – cumulative distance (mm) at end of each segment
  //   • simExtrudeCountAt – how many extrusion segs precede each segment
  //   • simExtrudeGeom    – LineSegments2 with ALL extrusion segs pre-loaded;
  //                         instanceCount is changed each frame to reveal segs

  private simAllPositions:   Float32Array | null = null;
  private simAllCumDist:     Float32Array | null = null;
  private simExtrudeCountAt: Int32Array   | null = null;
  private simTotalDist = 0;

  private simExtrudeGeom: LineSegmentsGeometry | null = null;
  private simExtrudeMat:  LineMaterial         | null = null;
  private simExtrudeObj:  LineSegments2        | null = null;

  private simNozzleGroup:     THREE.Group    | null = null;
  private simNozzleMaterials: THREE.Material[]       = [];

  // ── Extruder assembly builder ─────────────────────────────────────────────
  //
  // Creates a realistic FDM/ceramic extruder:
  //
  //   Z=0          nozzle tip (group origin — sits at the current print point)
  //   Z=0..2.5     nozzle cone     (brass, tapers from r=0 to r=1 mm)
  //   Z=2.5..4.5   nozzle barrel   (brass, r=1 mm)
  //   Z=4.5..8.5   heat block      (brass, 5.5×5.5×4 mm)
  //   Z=8.5..13.5  heat break      (steel, r=0.55 mm)
  //   Z=13.5..18.5 carriage body   (aluminium, 14×9×5 mm)
  //
  // The scene is Z-up.  CylinderGeometry is Y-up by default, so every
  // cylinder mesh gets rotation.x = +π/2 to align its axis with Z.
  // After that rotation, radiusTop ends up at Z=+height/2 and radiusBottom
  // at Z=−height/2, so `position.z = centerZ` places it correctly.
  private buildSimNozzle(): THREE.Group {
    const group = new THREE.Group();
    const mats  = this.simNozzleMaterials;

    const brass = new THREE.MeshStandardMaterial({
      color: 0xcd8820, metalness: 0.88, roughness: 0.20,
    });
    const steel = new THREE.MeshStandardMaterial({
      color: 0xb2bcc8, metalness: 0.90, roughness: 0.16,
    });
    const alum = new THREE.MeshStandardMaterial({
      color: 0x8e96a8, metalness: 0.72, roughness: 0.40,
    });
    mats.push(brass, steel, alum);

    // Cylinder running along Z.  rTop ends up at Z=centerZ+h/2 (wide end);
    // rBot ends up at Z=centerZ-h/2.  For the nozzle cone, rBot=0 = the tip.
    const addCyl = (rTop: number, rBot: number, h: number, cz: number, mat: THREE.Material) => {
      const mesh = new THREE.Mesh(new THREE.CylinderGeometry(rTop, rBot, h, 12, 1, false), mat);
      mesh.rotation.x = Math.PI / 2;
      mesh.position.z = cz;
      group.add(mesh);
    };

    // Box centred at cz in Z (width = X, depth = Y, height = Z).
    const addBox = (w: number, d: number, h: number, cz: number, mat: THREE.Material) => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, d, h), mat);
      mesh.position.z = cz;
      group.add(mesh);
    };

    // rTop=1.0 (base) ends at Z=2.5; rBot=0 (tip) ends at Z=0 ✓
    addCyl(1.0,  0,    2.5,  1.25, brass);   // nozzle cone:   Z 0..2.5
    addCyl(1.0,  1.0,  2.0,  3.5,  brass);   // nozzle barrel: Z 2.5..4.5
    addBox(5.5,  5.5,  4.0,  6.5,  brass);   // heat block:    Z 4.5..8.5
    addCyl(0.55, 0.55, 5.0, 11.0,  steel);   // heat break:    Z 8.5..13.5
    addBox(14,   9,    5.0, 16.0,  alum);    // carriage:      Z 13.5..18.5

    // Warm nozzle PointLight at tip (fast decay, orange)
    const nozzleLight = new THREE.PointLight(0xff8800, 22, 38, 2.3);
    nozzleLight.position.set(0, 0, 0);
    group.add(nozzleLight);

    // Red-hot glow from heat block
    const blockLight = new THREE.PointLight(0xff3300, 4, 18, 2.0);
    blockLight.position.set(0, 0, 6.5);
    group.add(blockLight);

    // Soft additive glow at nozzle exit
    const glowMat = new THREE.MeshBasicMaterial({
      color: 0xff7700, transparent: true, opacity: 0.20,
      blending: THREE.AdditiveBlending, depthWrite: false,
    });
    mats.push(glowMat);
    const glow = new THREE.Mesh(new THREE.SphereGeometry(1.6, 10, 8), glowMat);
    glow.position.z = 0.3;
    group.add(glow);

    return group;
  }

  /**
   * Load all segments into GPU buffers and return total path length (mm).
   * Travel segments move the nozzle but leave no visual trace.
   */
  setSimSegments(segments: Segment[], _showTravel: boolean): number {
    this.clearSim();
    const n = segments.length;
    if (n === 0) return 0;

    // Count extrusion segments
    let extrudeTotal = 0;
    for (const seg of segments) { if (seg.is_extrusion) extrudeTotal++; }

    // Allocate arrays
    const allPos         = new Float32Array(n * 6);
    const cumDist        = new Float32Array(n);
    const extrudeCountAt = new Int32Array(n);
    const extrPos        = new Float32Array(extrudeTotal * 6);
    const extrCol        = new Float32Array(extrudeTotal * 6);

    let totalDist = 0;
    let extrIdx   = 0;

    // Build data arrays
    for (let i = 0; i < n; i++) {
      const seg = segments[i];
      allPos.set(seg.start, i * 6);
      allPos.set(seg.end,   i * 6 + 3);

      const dx = seg.end[0] - seg.start[0];
      const dy = seg.end[1] - seg.start[1];
      const dz = seg.end[2] - seg.start[2];
      totalDist += Math.sqrt(dx * dx + dy * dy + dz * dz);
      cumDist[i] = totalDist;

      if (seg.is_extrusion) {
        extrPos.set(seg.start, extrIdx * 6);
        extrPos.set(seg.end,   extrIdx * 6 + 3);
        const col = new THREE.Color(SECTION_COLOR[seg.section] ?? "#cccccc");
        extrCol.set([col.r, col.g, col.b], extrIdx * 6);
        extrCol.set([col.r, col.g, col.b], extrIdx * 6 + 3);
        extrIdx++;
      }
      extrudeCountAt[i] = extrIdx;
    }

    this.simAllPositions   = allPos;
    this.simAllCumDist     = cumDist;
    this.simExtrudeCountAt = extrudeCountAt;
    this.simTotalDist      = totalDist;

    // Extrusion geometry — all segments pre-loaded, instanceCount drives reveal
    if (extrudeTotal > 0) {
      this.simExtrudeGeom = new LineSegmentsGeometry();
      this.simExtrudeGeom.setPositions(extrPos);
      this.simExtrudeGeom.setColors(extrCol);
      this.simExtrudeGeom.instanceCount = 0;

      this.simExtrudeMat = new LineMaterial({
        vertexColors: true,
        linewidth:    0.46,   // world mm — matches typical nozzle diameter
        worldUnits:   true,
        depthTest:    true,
        transparent:  false,
      });

      this.simExtrudeObj = new LineSegments2(this.simExtrudeGeom, this.simExtrudeMat);
      this.simExtrudeObj.renderOrder = 1;
      this.scene.add(this.simExtrudeObj);
    }

    // Extruder assembly (nozzle + carriage, lit by scene lights)
    this.simNozzleMaterials = [];
    this.simNozzleGroup     = this.buildSimNozzle();
    this.simNozzleGroup.visible = false;
    this.scene.add(this.simNozzleGroup);

    return totalDist;
  }

  /**
   * Advance the simulation to `distanceMm` along the path.
   * Finds current segment via binary search on cumulative distances.
   * Call every animation frame — O(log n).
   */
  setSimProgress(distanceMm: number) {
    if (!this.simAllCumDist || !this.simAllPositions) return;

    const cumDist = this.simAllCumDist;
    const n       = cumDist.length;

    // Binary search — first segment whose cumDist >= distanceMm
    let lo = 0, hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cumDist[mid] < distanceMm) lo = mid + 1;
      else                            hi = mid;
    }
    const segIdx = Math.min(lo, n - 1);

    // Reveal extrusion lines up to current position
    if (this.simExtrudeGeom && this.simExtrudeCountAt) {
      this.simExtrudeGeom.instanceCount = this.simExtrudeCountAt[segIdx];
    }

    // Move nozzle to end of current segment
    if (this.simNozzleGroup) {
      if (distanceMm > 0 && segIdx < n) {
        const off = segIdx * 6 + 3;   // end point of current segment
        this.simNozzleGroup.position.set(
          this.simAllPositions[off],
          this.simAllPositions[off + 1],
          this.simAllPositions[off + 2],
        );
        this.simNozzleGroup.visible = true;
      } else {
        this.simNozzleGroup.visible = false;
      }
    }
  }

  /** Total path distance in mm (available after setSimSegments). */
  getSimTotalDist(): number { return this.simTotalDist; }

  /** Remove all simulation geometry and free GPU resources. */
  clearSim() {
    if (this.simExtrudeObj) {
      this.scene.remove(this.simExtrudeObj);
      this.simExtrudeGeom?.dispose();
      this.simExtrudeMat?.dispose();
      this.simExtrudeObj  = null;
      this.simExtrudeGeom = null;
      this.simExtrudeMat  = null;
    }

    if (this.simNozzleGroup) {
      this.scene.remove(this.simNozzleGroup);
      this.simNozzleGroup.traverse((obj) => {
        if (obj instanceof THREE.Mesh) obj.geometry.dispose();
      });
      for (const mat of this.simNozzleMaterials) mat.dispose();
      this.simNozzleMaterials = [];
      this.simNozzleGroup     = null;
    }

    this.simAllPositions   = null;
    this.simAllCumDist     = null;
    this.simExtrudeCountAt = null;
    this.simTotalDist      = 0;
  }
}
