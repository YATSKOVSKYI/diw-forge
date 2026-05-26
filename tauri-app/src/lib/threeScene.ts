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
import { RoundedBoxGeometry }  from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import {
  DEFAULT_RENDER,
  DEFAULT_TRANSFORM,
  SECTION_COLOR,
  type EnvironmentPreset,
  type MaterialState,
  type MaterialTexture,
  type MeshData,
  type RenderState,
  type RenderStats,
  type Segment,
  type ShadowQuality,
  type SubstrateState,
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
  // MeshPhysicalMaterial extends MeshStandardMaterial with clearcoat, sheen,
  // transmission, iridescence etc. — required for realistic ceramic + glaze.
  private material: THREE.MeshPhysicalMaterial;
  private edgeMaterial: THREE.LineBasicMaterial;

  // ── Procedural normal map ─────────────────────────────────────────────────
  // Canvas-generated normal map; regenerated only when the texture type changes.
  // `texture_scale` updates `normalMap.repeat` in-place (no re-upload).
  // `texture_strength` drives `material.normalScale` directly (no re-upload).
  private normalMap:     THREE.CanvasTexture | null = null;
  private normalMapType: MaterialTexture = "none";  // last-generated type

  // ── Glass substrate plate ──────────────────────────────────────────────────
  private substrateMesh: THREE.Mesh | null = null;
  private substrateMat:  THREE.MeshPhysicalMaterial | null = null;
  /** Z lift applied to the model when substrate is enabled (= substrate.thickness).
   *  Keeps the model bottom flush with the substrate top surface. */
  private substrateLift = 0;
  // Substrate surface normal map — cached across setSubstrate calls so the
  // canvas is only regenerated when the texture TYPE changes.
  private substrateNormalMap:     THREE.CanvasTexture | null = null;
  private substrateNormalMapType: MaterialTexture = "none";
  // Custom normal maps built from user-supplied images (scaffold + substrate).
  // Never auto-disposed when switching texture types — only on a new load or dispose().
  private customNormalMap:          THREE.CanvasTexture | null = null;
  private customSubstrateNormalMap: THREE.CanvasTexture | null = null;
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

  // ── Orientation gizmo (DOM-driven, no WebGL overhead) ────────────────────
  // Each axis ball is a <button> in React; ThreeScene projects world-axis
  // directions through the view matrix and writes CSS transform + opacity
  // directly in the RAF loop — zero React re-renders, zero extra draw calls.
  private gizmoRefs: Array<HTMLElement | null> = [];
  private readonly _gizmoM = new THREE.Matrix4();   // scratch — extractRotation
  private readonly _gizmoV = new THREE.Vector3();   // scratch — per-axis vec
  // Container px, projection radii for +/- axes, and 6 axis directions.
  private static readonly GZ_SZ  = 90;
  private static readonly GZ_R_P = 29;   // radius to positive-axis ball centre
  private static readonly GZ_R_N = 22;   // radius to negative-axis ball centre
  private static readonly GZ_DIRS: ReadonlyArray<readonly [number,number,number]> = [
    [ 1, 0, 0], [-1, 0, 0],
    [ 0, 1, 0], [ 0,-1, 0],
    [ 0, 0, 1], [ 0, 0,-1],
  ];
  // Smooth camera-snap animation (lerp over ~350 ms)
  private snapAnim: {
    fromPos: THREE.Vector3;
    toPos:   THREE.Vector3;
    target:  THREE.Vector3;
    fromUp:  THREE.Vector3;
    toUp:    THREE.Vector3;
    t: number;
  } | null = null;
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
    // MeshPhysicalMaterial adds clearcoat (ceramic glaze), sheen (raw clay
    // retroreflection), transmission, iridescence on top of the standard PBR
    // model — all driven live by the Look-tab sliders.
    this.material = new THREE.MeshPhysicalMaterial({
      vertexColors:      true,
      metalness:         0.0,
      roughness:         0.90,
      envMapIntensity:   1.0,
      side:              THREE.DoubleSide,
      polygonOffset:     true,
      polygonOffsetFactor: 1,
      polygonOffsetUnits:  1,
      // Physical extensions — defaults mirror DEFAULT_MATERIAL in types.ts
      clearcoat:           0.0,
      clearcoatRoughness:  0.3,
      sheen:               0.35,
      sheenColor:          new THREE.Color("#c8a060"),
      sheenRoughness:      0.6,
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
      this.advanceSnapAnim();
      this.controls?.update();
      this.renderer.render(this.scene, this.camera);
      this.updateGizmoAxesDom();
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

    // UV = planar XY projection (world space, mm units).
    // texture.repeat = 1/scale tiles the pattern every `scale` mm.
    // No UV seams — works on any geometry without Rust-side UV generation.
    {
      const pos  = data.positions;
      const uvs  = new Float32Array(data.vertex_count * 2);
      for (let vi = 0; vi < data.vertex_count; vi++) {
        uvs[vi * 2]     = pos[vi * 3];       // u = x
        uvs[vi * 2 + 1] = pos[vi * 3 + 1];  // v = y
      }
      geom.setAttribute("uv", new THREE.BufferAttribute(uvs, 2));
    }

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
    this.material.metalness        = m.metallic;
    this.material.roughness        = Math.max(m.roughness, 0.045);
    this.material.envMapIntensity  = this.renderState.env_intensity;

    // ── Physical PBR extensions ─────────────────────────────────────────────
    // Clearcoat — gloss lacquer / ceramic glaze layer on top of the base surface
    this.material.clearcoat          = m.clearcoat;
    this.material.clearcoatRoughness = m.clearcoat_roughness;

    // Sheen — retroreflective soft highlight at grazing angles (raw clay / velvet)
    this.material.sheen              = m.sheen;
    this.material.sheenColor.set(m.sheen_color);
    // sheenRoughness tracks base roughness so the bloom width matches the surface;
    // clamped slightly below 1.0 to keep a visible highlight even on rough clay.
    this.material.sheenRoughness     = Math.min(0.92, Math.max(0.3, m.roughness));

    if (m.override_color) {
      this.material.color.set(m.color);
      this.material.vertexColors = false;
    } else {
      this.material.color.set(0xffffff);
      this.material.vertexColors = true;
    }
    this.material.needsUpdate = true;

    // Normal map — regenerates only when texture type changes.
    this.applyNormalMap(m);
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
      if (this.substrateMat) this.substrateMat.envMap = null;
      return;
    }

    const room = new RoomEnvironment();
    this.envTarget = this.pmrem.fromScene(room, 0.04);
    room.dispose();
    this.scene.environment = this.envTarget.texture;
    if (this.substrateMat) this.substrateMat.envMap = this.envTarget.texture;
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
    // Raw floor sits just below the lowest geometry point.
    // When the substrate is active the model is lifted by substrateLift, so
    // bounds.min.z = substrateLift.  Without correction the floor would appear
    // inside the glass plate.  Subtract substrateLift to keep the floor at or
    // below Z = 0 (the substrate bottom / grid level).
    const rawFloorZ = bounds.min.z - Math.max(0.025, size.z * 0.015);
    const floorZ    = rawFloorZ - this.substrateLift;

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
    // When place_on_bed is active, lift the model so its bottom touches the
    // substrate top surface (Z = substrateLift).  Zero when no substrate.
    const tz = this.transformState.place_on_bed ? -rotatedBox.min.z + this.substrateLift : 0;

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

  // ── Procedural normal-map system ────────────────────────────────────────────
  //
  // Five hand-crafted height functions produce tileable patterns.  All use
  // integer-frequency sinusoids so the tile boundary (u = 0 / u = 1) is
  // perfectly continuous.
  //
  // The canvas is baked once per texture type (256 × 256 @ BAKE_STR).
  // Real-time controls (all in-place — no canvas re-bake):
  //   texture_scale    → texture.repeat    = 1/scale
  //   texture_strength → material.normalScale (magnitude)
  //   texture_invert   → sign of normalScale  (+1 convex / −1 concave)
  //   texture_rotation → texture.rotation  (radians, centre-pivot)
  //
  private applyNormalMap(m: MaterialState) {
    if (m.texture === "none") {
      if (this.normalMap) {
        this.material.normalMap = null;
        this.material.needsUpdate = true;
        this.normalMap.dispose();
        this.normalMap = null;
        this.normalMapType = "none";
      } else if (this.normalMapType === "custom") {
        // Switching away from custom — unlink but keep the texture in memory.
        this.material.normalMap = null;
        this.material.needsUpdate = true;
        this.normalMapType = "none";
      }
      return;
    }

    // ── Custom image height-map ───────────────────────────────────────────────
    if (m.texture === "custom") {
      const tex = this.customNormalMap;
      if (!tex) return;   // image not yet loaded — silently no-op
      if (this.normalMapType !== "custom") {
        // Dispose procedural map, switch to custom.
        this.normalMap?.dispose();
        this.normalMap = null;
        this.material.normalMap = tex;
        this.material.needsUpdate = true;
        this.normalMapType = "custom";
      }
      this.applyTexParams(tex, m);
      return;
    }

    // ── Procedural map ────────────────────────────────────────────────────────
    // Re-generate canvas only when the texture TYPE changes.
    if (m.texture !== this.normalMapType) {
      this.normalMap?.dispose();
      const canvas = this.buildNormalMapCanvas(m.texture);
      this.normalMap = new THREE.CanvasTexture(canvas);
      // Normal maps store direction vectors — NOT colour data.
      // Disable sRGB conversion so components are not gamma-decoded.
      this.normalMap.colorSpace     = THREE.NoColorSpace;
      this.normalMap.wrapS          = THREE.RepeatWrapping;
      this.normalMap.wrapT          = THREE.RepeatWrapping;
      this.normalMap.generateMipmaps = true;
      this.normalMap.minFilter      = THREE.LinearMipMapLinearFilter;
      this.normalMap.magFilter      = THREE.LinearFilter;
      this.normalMapType = m.texture;
      this.material.normalMap = this.normalMap;
      this.material.needsUpdate = true;
    }

    this.applyTexParams(this.normalMap!, m);
  }

  /** Apply repeat, rotation, and normalScale to a texture / material pair.
   *  All operations are in-place — no GPU re-upload. */
  private applyTexParams(
    tex:  THREE.Texture,
    m:    { texture_scale: number; texture_strength: number;
            texture_invert: boolean; texture_rotation: number },
  ) {
    // Repeat: UVs are in mm → 1/scale tiles per mm.
    const rep = 1.0 / Math.max(0.01, m.texture_scale);
    tex.repeat.set(rep, rep);

    // Rotation around UV centre (avoids corner-pinching artefacts).
    tex.rotation = ((m.texture_rotation ?? 0) * Math.PI) / 180;
    tex.center.set(0.5, 0.5);
    tex.needsUpdate = true;

    // Strength × sign for convex (+) / concave (−).
    const sign = (m.texture_invert ?? false) ? -1 : 1;
    const s    = sign * Math.max(0, m.texture_strength);
    this.material.normalScale.set(s, s);
  }

  /** Same as applyTexParams but writes normalScale onto the substrate material. */
  private applySubstrateTexParams(
    tex: THREE.Texture,
    s:   { texture_scale: number; texture_strength: number;
           texture_invert: boolean; texture_rotation: number },
  ) {
    const rep = 1.0 / Math.max(0.01, s.texture_scale);
    tex.repeat.set(rep, rep);
    tex.rotation = ((s.texture_rotation ?? 0) * Math.PI) / 180;
    tex.center.set(0.5, 0.5);
    tex.needsUpdate = true;
    const sign = (s.texture_invert ?? false) ? -1 : 1;
    const ns   = sign * Math.max(0, s.texture_strength);
    this.substrateMat!.normalScale.set(ns, ns);
  }

  // Returns a 256 × 256 HTMLCanvasElement encoding tangent-space normals
  // (OpenGL convention: R=+X, G=+Y, B=+Z, flat = rgb(128,128,255)).
  private buildNormalMapCanvas(type: MaterialTexture): HTMLCanvasElement {
    const SIZE     = 256;
    const BAKE_STR = 2.0;   // amplitude baked into map; normalScale scales on top
    const EPS      = 2.0 / SIZE;
    const PI2      = 2 * Math.PI;

    // Height function h(u, v) → [0, 1].  All frequencies are integers → tiles at u=1.
    const h = (u: number, v: number): number => {
      switch (type) {
        case "rough":
          // Multi-octave sine noise — pseudo-random but perfectly tileable.
          return (
            Math.sin(u*PI2* 3         ) * Math.cos(v*PI2* 3         ) * 0.40 +
            Math.sin(u*PI2* 7 + 1.300 ) * Math.cos(v*PI2* 5 + 0.800) * 0.30 +
            Math.sin(u*PI2*11 + 2.700 ) * Math.cos(v*PI2*11 + 1.400) * 0.20 +
            Math.sin(u*PI2* 5 + 0.500 ) * Math.cos(v*PI2* 7 + 2.100) * 0.10
          ) * 0.5 + 0.5;

        case "ripple":
          // Diagonal wave — simple and visually clean.
          return 0.5 + 0.5 * Math.sin((u + v) * PI2 * 5);

        case "scratches": {
          // Sharp parallel lines along U; three frequency layers for variety.
          const s1 = Math.pow(Math.cos(v * PI2 *  8          ),  8);
          const s2 = Math.pow(Math.cos(v * PI2 * 13 + 0.400  ), 12);
          const s3 = Math.pow(Math.cos(v * PI2 * 21 + 1.100  ), 16);
          return (s1 * 0.50 + s2 * 0.35 + s3 * 0.15) * 0.8 + 0.1;
        }

        case "brushed":
          // Parallel ridges — thrown-pottery / lathe-mark look.
          return 0.5
            + 0.40 * Math.sin(v * PI2 *  5          )
            + 0.10 * Math.sin(v * PI2 * 15 + 0.300  );

        case "fabric": {
          // Woven textile / imprinted cloth pattern.
          const fu = Math.pow(Math.cos(u * PI2 * 5), 2);
          const fv = Math.pow(Math.cos(v * PI2 * 5), 2);
          return (fu + fv) * 0.5;
        }

        case "noise": {
          // Tileable fractal value noise — 4 octaves, smooth organic bumps.
          //
          // Each octave uses freq grid points and wraps by freq so the pattern
          // tiles exactly at u = 0 / u = 1 for every octave independently.
          const rndN = (gx: number, gy: number): number => {
            const n = Math.sin(gx * 127.1 + gy * 311.7 + 1.0) * 43758.5453;
            return n - Math.floor(n);
          };
          const vnoise = (uu: number, vv: number, freq: number): number => {
            const gu = uu * freq, gv = vv * freq;
            const ix = Math.floor(gu), iy = Math.floor(gv);
            const fx = gu - ix,       fy = gv - iy;
            // Quintic smoothstep — C2 continuous, no derivative kinks
            const qx = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
            const qy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
            const a  = rndN( ix      % freq,  iy      % freq);
            const b  = rndN((ix + 1) % freq,  iy      % freq);
            const c  = rndN( ix      % freq, (iy + 1) % freq);
            const dd = rndN((ix + 1) % freq, (iy + 1) % freq);
            return a + (b - a) * qx + (c - a) * qy + (a - b - c + dd) * qx * qy;
          };
          return (
            vnoise(u, v,  4) * 0.500 +
            vnoise(u, v,  8) * 0.250 +
            vnoise(u, v, 16) * 0.125 +
            vnoise(u, v, 32) * 0.063
          ) / 0.938;
        }

        case "cells": {
          // Tileable Voronoi / cellular noise — cracked ceramic or mosaic look.
          //
          // N × N feature points in [0,1] UV space; neighbour cells are wrapped
          // modulo N for the hash lookup but use the unwrapped position for the
          // Euclidean distance so the result is continuous at tile boundaries.
          const N = 5;
          const rnd2 = (gx: number, gy: number): [number, number] => {
            const a = Math.sin(gx * 127.1 + gy * 311.7 + 1.0) * 43758.5453;
            const b = Math.sin(gx * 269.5 + gy * 183.3 + 2.0) * 43758.5453;
            return [a - Math.floor(a), b - Math.floor(b)];
          };
          const pu = u * N, pv = v * N;
          const ix = Math.floor(pu), iy = Math.floor(pv);
          let minD = 9.0;
          for (let cx = -1; cx <= 1; cx++) {
            for (let cy = -1; cy <= 1; cy++) {
              const gx = ((ix + cx) % N + N) % N;
              const gy = ((iy + cy) % N + N) % N;
              const [ox, oy] = rnd2(gx, gy);
              const dx = (ix + cx + ox) - pu;
              const dy = (iy + cy + oy) - pv;
              minD = Math.min(minD, Math.sqrt(dx * dx + dy * dy));
            }
          }
          // Scale so the typical crack-to-crack distance fills the [0,1] range.
          return Math.min(1.0, minD * 1.8);
        }

        default:
          return 0.5;
      }
    };

    const canvas  = document.createElement("canvas");
    canvas.width  = SIZE;
    canvas.height = SIZE;
    const ctx     = canvas.getContext("2d")!;
    const imgData = ctx.createImageData(SIZE, SIZE);
    const buf     = imgData.data;

    for (let py = 0; py < SIZE; py++) {
      for (let px = 0; px < SIZE; px++) {
        const u = px / SIZE;
        const v = py / SIZE;

        // Central-difference gradient (wrap-around for seamless tiling).
        const dhdu = (h((u + EPS) % 1.0, v) - h((u - EPS + 1.0) % 1.0, v)) / (2 * EPS);
        const dhdv = (h(u, (v + EPS) % 1.0) - h(u, (v - EPS + 1.0) % 1.0)) / (2 * EPS);

        // Tangent-space normal: N = normalize(-dhdu·s, -dhdv·s, 1)
        let nx = -dhdu * BAKE_STR;
        let ny = -dhdv * BAKE_STR;
        const nz  = 1.0;
        const len = Math.sqrt(nx*nx + ny*ny + nz*nz);
        nx /= len; ny /= len;
        const nzn = nz / len;

        // Pack to [0,255]: 128 = 0.0, 255 = +1.0, 0 = -1.0
        const i = (py * SIZE + px) * 4;
        buf[i]   = Math.round((nx  * 0.5 + 0.5) * 255);
        buf[i+1] = Math.round((ny  * 0.5 + 0.5) * 255);
        buf[i+2] = Math.round((nzn * 0.5 + 0.5) * 255);
        buf[i+3] = 255;
      }
    }

    ctx.putImageData(imgData, 0, 0);
    return canvas;
  }

  // ── Custom image → height-map → normal-map ────────────────────────────────
  //
  // Loads a user-supplied image (any browser-decodable format: PNG, JPG, WebP…),
  // extracts per-pixel luminance as a height field, then converts it to a
  // tangent-space normal map via central-difference finite differences.
  //
  // Critically this is NOT a colour overlay — the image data is only used to
  // compute surface slope (∂h/∂u, ∂h/∂v), so only brightness edges (scratches,
  // weave patterns, pore outlines, …) produce visible normal variation.  Flat
  // colour areas produce flat normals and are invisible at render time.
  //
  // BAKE_STR is intentionally moderate: the texture_strength slider (normalScale)
  // provides real-time intensity control in the 0–3 range without re-uploading.
  //
  private imageToNormalMap(dataUrl: string): Promise<THREE.CanvasTexture> {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const SIZE = 512;
        // Draw source image scaled to SIZE × SIZE for consistent resolution.
        const src = document.createElement("canvas");
        src.width  = SIZE;
        src.height = SIZE;
        const sctx = src.getContext("2d")!;
        sctx.drawImage(img, 0, 0, SIZE, SIZE);
        const srcData = sctx.getImageData(0, 0, SIZE, SIZE).data;

        // Convert sRGB pixels to linear-luminance height values.
        const h = new Float32Array(SIZE * SIZE);
        for (let i = 0; i < SIZE * SIZE; i++) {
          const r = srcData[i * 4]     / 255;
          const g = srcData[i * 4 + 1] / 255;
          const b = srcData[i * 4 + 2] / 255;
          h[i] = 0.299 * r + 0.587 * g + 0.114 * b;
        }

        // Central-difference gradient → tangent-space normal map.
        // Using raw per-pixel differences (not EPS-normalised) keeps the
        // intensity in a sane range for real photographic textures.
        const BAKE_STR = 2.0;
        const canvas   = document.createElement("canvas");
        canvas.width   = SIZE;
        canvas.height  = SIZE;
        const ctx      = canvas.getContext("2d")!;
        const out      = ctx.createImageData(SIZE, SIZE);
        const buf      = out.data;

        for (let py = 0; py < SIZE; py++) {
          for (let px = 0; px < SIZE; px++) {
            const xp = (px + 1) % SIZE;
            const xm = (px - 1 + SIZE) % SIZE;
            const yp = (py + 1) % SIZE;
            const ym = (py - 1 + SIZE) % SIZE;

            // ∂h/∂u and ∂h/∂v — raw pixel difference / 2.
            // Dividing by 2 means a full black-to-white step gives ±0.5, which
            // after BAKE_STR=2 becomes ±1.0 — a 45° slope, controllable via normalScale.
            let nx = -(h[py * SIZE + xp] - h[py * SIZE + xm]) * 0.5 * BAKE_STR;
            let ny = -(h[yp * SIZE + px] - h[ym * SIZE + px]) * 0.5 * BAKE_STR;
            const nz  = 1.0;
            const len = Math.sqrt(nx*nx + ny*ny + nz*nz);
            nx /= len;
            ny /= len;
            const nzn = nz / len;

            const idx   = (py * SIZE + px) * 4;
            buf[idx]   = Math.round((nx  * 0.5 + 0.5) * 255);
            buf[idx+1] = Math.round((ny  * 0.5 + 0.5) * 255);
            buf[idx+2] = Math.round((nzn * 0.5 + 0.5) * 255);
            buf[idx+3] = 255;
          }
        }

        ctx.putImageData(out, 0, 0);

        const tex = new THREE.CanvasTexture(canvas);
        tex.colorSpace     = THREE.NoColorSpace;
        tex.wrapS          = THREE.RepeatWrapping;
        tex.wrapT          = THREE.RepeatWrapping;
        tex.generateMipmaps = true;
        tex.minFilter      = THREE.LinearMipMapLinearFilter;
        tex.magFilter      = THREE.LinearFilter;
        resolve(tex);
      };
      img.onerror = reject;
      img.src = dataUrl;
    });
  }

  /** Load an image file (as a data-URL) and convert it to a height-map normal
   *  map for the scaffold material.  After this resolves, setMaterial with
   *  `texture: "custom"` will apply it. */
  async loadCustomTexture(dataUrl: string): Promise<void> {
    const tex = await this.imageToNormalMap(dataUrl);
    this.customNormalMap?.dispose();
    this.customNormalMap = tex;
    // If we're already in custom mode, hot-swap the normal map immediately.
    if (this.normalMapType === "custom") {
      this.material.normalMap = tex;
      this.material.needsUpdate = true;
    }
  }

  /** Same as loadCustomTexture but for the glass substrate plate. */
  async loadCustomSubstrateTexture(dataUrl: string): Promise<void> {
    const tex = await this.imageToNormalMap(dataUrl);
    this.customSubstrateNormalMap?.dispose();
    this.customSubstrateNormalMap = tex;
    if (this.substrateNormalMapType === "custom" && this.substrateMat) {
      this.substrateMat.normalMap = tex;
      this.substrateMat.needsUpdate = true;
    }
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

  /** Returns the XY centre of the current model in world space, or null. */
  getModelCenter(): [number, number] | null {
    if (!this.lastBounds) return null;
    const cx = (this.lastBounds.min.x + this.lastBounds.max.x) * 0.5;
    const cy = (this.lastBounds.min.y + this.lastBounds.max.y) * 0.5;
    return [cx, cy];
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

  /** Snap the camera to a canonical view (Z-up world) with smooth animation. */
  setView(view: View) {
    const target = this.controls?.target ?? new THREE.Vector3();
    const r = this.camera.position.distanceTo(target) || 200;
    let dir: THREE.Vector3, up: THREE.Vector3;
    switch (view) {
      case "iso":   dir = new THREE.Vector3( 1, -1,  1).normalize(); up = new THREE.Vector3(0,0,1); break;
      case "top":   dir = new THREE.Vector3( 0,  0,  1); up = new THREE.Vector3(0,1,0); break;
      case "front": dir = new THREE.Vector3( 0, -1,  0); up = new THREE.Vector3(0,0,1); break;
      case "right": dir = new THREE.Vector3( 1,  0,  0); up = new THREE.Vector3(0,0,1); break;
    }
    this.startSnapAnim(target.clone(), dir, up, r);
  }

  // ── Orientation gizmo (DOM-driven) ─────────────────────────────────────────

  /** Register the 6 axis-ball DOM elements produced by <OrientationGizmo>. */
  setGizmoRefs(refs: Array<HTMLElement | null>) {
    this.gizmoRefs = refs;
  }

  /** Snap camera to a named axis with smooth animation. */
  snapToAxis(id: string) {
    const table: Record<string, [THREE.Vector3, THREE.Vector3]> = {
      '+x': [new THREE.Vector3( 1, 0, 0), new THREE.Vector3(0, 0, 1)],
      '-x': [new THREE.Vector3(-1, 0, 0), new THREE.Vector3(0, 0, 1)],
      '+y': [new THREE.Vector3( 0, 1, 0), new THREE.Vector3(0, 0, 1)],
      '-y': [new THREE.Vector3( 0,-1, 0), new THREE.Vector3(0, 0, 1)],
      '+z': [new THREE.Vector3( 0, 0, 1), new THREE.Vector3(0, 1, 0)],
      '-z': [new THREE.Vector3( 0, 0,-1), new THREE.Vector3(0, 1, 0)],
    };
    const v = table[id];
    if (!v) return;
    const target = this.controls?.target ?? new THREE.Vector3();
    const r = this.camera.position.distanceTo(target) || 200;
    this.startSnapAnim(target.clone(), v[0], v[1], r);
  }

  /**
   * Project each world-axis direction through the current view matrix and
   * write CSS transform + opacity + zIndex directly onto the registered DOM
   * elements.  Called every RAF frame — no React re-renders, no extra GPU work.
   */
  private updateGizmoAxesDom() {
    if (this.gizmoRefs.length === 0) return;
    this._gizmoM.extractRotation(this.camera.matrixWorldInverse);
    const HW = ThreeScene.GZ_SZ / 2;

    for (let i = 0; i < 6; i++) {
      const el = this.gizmoRefs[i];
      if (!el) continue;

      const [ax, ay, az] = ThreeScene.GZ_DIRS[i];
      this._gizmoV.set(ax, ay, az).applyMatrix4(this._gizmoM);

      const isPos  = i % 2 === 0;
      const R      = isPos ? ThreeScene.GZ_R_P : ThreeScene.GZ_R_N;
      const half   = isPos ? 14 : 7;
      const sx     = this._gizmoV.x * R;
      const sy     = -this._gizmoV.y * R;   // CSS Y is down
      const depth  = this._gizmoV.z;        // +1 = faces camera, −1 = away

      // Translate element centre to projected position
      const cx = HW + sx - half;
      const cy = HW + sy - half;
      const sc = isPos ? (0.88 + depth * 0.12) : (0.72 + depth * 0.28);
      el.style.transform = `translate(${cx.toFixed(1)}px,${cy.toFixed(1)}px) scale(${sc.toFixed(3)})`;
      el.style.zIndex    = String(Math.round((depth + 1) * 500 + 10));
      el.style.opacity   = (isPos
        ? Math.max(0.3, 0.5 + depth * 0.5)
        : Math.max(0.12, 0.22 + depth * 0.35)
      ).toFixed(3);
    }
  }

  private startSnapAnim(
    target: THREE.Vector3,
    dir: THREE.Vector3,
    up: THREE.Vector3,
    r: number,
  ) {
    const toPos = target.clone().add(dir.clone().multiplyScalar(r));
    this.snapAnim = {
      fromPos: this.camera.position.clone(),
      toPos,
      target,
      fromUp:  this.camera.up.clone(),
      toUp:    up.clone(),
      t: 0,
    };
    // Disable controls while snapping so orbit doesn't fight the animation
    if (this.controls) this.controls.enabled = false;
  }

  private advanceSnapAnim() {
    if (!this.snapAnim) return;
    const DURATION = 0.35;   // seconds
    this.snapAnim.t = Math.min(1, this.snapAnim.t + 1 / 60 / DURATION);
    // Smooth-step easing
    const t = this.snapAnim.t;
    const k = t * t * (3 - 2 * t);

    this.camera.position.lerpVectors(this.snapAnim.fromPos, this.snapAnim.toPos, k);
    this.camera.up.lerpVectors(this.snapAnim.fromUp, this.snapAnim.toUp, k).normalize();
    this.camera.lookAt(this.snapAnim.target);
    if (this.controls) {
      this.controls.target.copy(this.snapAnim.target);
      this.controls.update();
    }

    if (this.snapAnim.t >= 1) {
      this.snapAnim = null;
      if (this.controls) this.controls.enabled = true;
    }
  }

  /**
   * Raycast the screen position (clientX, clientY) and return which object
   * lies under the cursor — used to determine where a dragged material lands.
   *
   * Returns:
   *   'model'     — the scaffold / G-code mesh
   *   'substrate' — the glass print plate
   *   'none'      — empty space
   */
  pickObjectAt(clientX: number, clientY: number): "model" | "substrate" | "none" {
    const el = this.renderer.domElement;
    const rect = el.getBoundingClientRect();
    const ndcX = ((clientX - rect.left)  / rect.width)  * 2 - 1;
    const ndcY = (-(clientY - rect.top) / rect.height) * 2 + 1;

    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), this.camera);

    const targets: THREE.Object3D[] = [];
    if (this.mesh)         targets.push(this.mesh);
    if (this.substrateMesh) targets.push(this.substrateMesh);

    const hits = raycaster.intersectObjects(targets, true);
    if (hits.length === 0) return "none";

    const hitObj = hits[0].object;
    // Walk up the hierarchy to see if we hit the substrate
    let cur: THREE.Object3D | null = hitObj;
    while (cur) {
      if (cur === this.substrateMesh) return "substrate";
      cur = cur.parent;
    }
    return "model";
  }

  dispose() {
    this.running = false;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.resizeObs?.disconnect();
    this.controls?.dispose();
    this.gizmoRefs = [];
    this.clearSim();
    this.normalMap?.dispose();
    this.substrateNormalMap?.dispose();
    this.customNormalMap?.dispose();
    this.customSubstrateNormalMap?.dispose();
    if (this.substrateMesh) {
      this.scene.remove(this.substrateMesh);
      this.substrateMesh.geometry.dispose();
    }
    this.substrateMat?.dispose();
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

  // ── Glass substrate plate ────────────────────────────────────────────────────
  //
  // The plate is placed with its TOP SURFACE at Z = 0 so that `place_on_bed`
  // models (whose bottom is also at Z = 0) sit flush on the glass — no extra
  // transform offset is needed.
  //
  // Geometry: RoundedBoxGeometry with configurable corner radius.
  // Material: MeshPhysicalMaterial with physical `transmission` so the glass
  //   correctly distorts background objects according to the IOR.  The renderer
  //   automatically renders the scene to a temporary texture and applies it as
  //   the transmission background, so the model shows through the plate.
  //
  // The plate never casts shadows (transparent glass casts no hard shadow).
  // It does receive shadows so the model's footprint appears on the plate.

  setSubstrate(s: SubstrateState) {
    // ── Tear down previous plate ─────────────────────────────────────────────
    if (this.substrateMesh) {
      this.scene.remove(this.substrateMesh);
      this.substrateMesh.geometry.dispose();
      this.substrateMesh = null;
    }
    if (this.substrateMat) {
      this.substrateMat.dispose();
      this.substrateMat = null;
    }
    if (!s.enabled) {
      // No plate — lower model back to Z = 0.
      // Also clear the cached normal map so the next enable starts fresh.
      this.substrateNormalMap?.dispose();
      this.substrateNormalMap     = null;
      this.substrateNormalMapType = "none";
      this.substrateLift = 0;
      this.applyModelTransform();
      return;
    }

    // ── Geometry ─────────────────────────────────────────────────────────────
    // Clamp radius so it never exceeds half of the smallest dimension.
    const maxR = Math.min(s.width, s.depth, s.thickness) * 0.49;
    const r    = Math.max(0, Math.min(s.corner_radius, maxR));

    const geom = r > 0.01
      ? new RoundedBoxGeometry(s.width, s.depth, s.thickness, 4, r)
      : new THREE.BoxGeometry(s.width, s.depth, s.thickness);

    // ── UV — world-space XY projection (u ∈ [0, width], v ∈ [0, depth]) ─────
    // Replaces the built-in 0..1 box UV so that texture_scale = N mm means
    // one tile every N mm, matching the scaffold UV convention exactly.
    {
      const posAttr = geom.getAttribute("position") as THREE.BufferAttribute;
      const uvData  = new Float32Array(posAttr.count * 2);
      const halfW   = s.width  / 2;
      const halfD   = s.depth  / 2;
      for (let vi = 0; vi < posAttr.count; vi++) {
        uvData[vi * 2]     = posAttr.getX(vi) + halfW;  // u ∈ [0, width]
        uvData[vi * 2 + 1] = posAttr.getY(vi) + halfD;  // v ∈ [0, depth]
      }
      geom.setAttribute("uv", new THREE.BufferAttribute(uvData, 2));
    }

    // ── Material — physically correct glass ──────────────────────────────────
    this.substrateMat = new THREE.MeshPhysicalMaterial({
      color:           new THREE.Color(s.color),
      roughness:       Math.max(0, Math.min(1, s.roughness)),
      metalness:       0.0,
      transmission:    Math.max(0, Math.min(1, s.transmission)),
      // `thickness` (scene units) controls how much the refraction path bends;
      // matching the actual plate thickness gives the most realistic look.
      thickness:       s.thickness,
      ior:             Math.max(1.0, s.ior),
      // Boost env-map intensity so the glass edge shows nice reflections.
      envMapIntensity: 2.2,
      transparent:     true,
      opacity:         1.0,
      side:            THREE.DoubleSide,
      depthWrite:      false,   // transparent glass must not occlude depth buffer
    });
    if (this.envTarget) {
      this.substrateMat.envMap = this.envTarget.texture;
    }

    // ── Surface texture normal map ────────────────────────────────────────────
    // Re-generate the canvas only when the texture type changes; scale, strength,
    // invert (sign), and rotation are all updated in-place via applySubstrateTexParams.
    if (s.texture === "custom") {
      // Custom image height-map: use pre-built customSubstrateNormalMap.
      const tex = this.customSubstrateNormalMap;
      if (tex) {
        // Dispose any previously cached procedural map if we're switching types.
        if (this.substrateNormalMapType !== "custom") {
          this.substrateNormalMap?.dispose();
          this.substrateNormalMap = null;
          this.substrateNormalMapType = "custom";
        }
        this.applySubstrateTexParams(tex, s);
        this.substrateMat.normalMap = tex;
        this.substrateMat.needsUpdate = true;
      }
      // (if no image loaded yet, just skip — no normal map applied)
    } else if (s.texture !== "none") {
      if (s.texture !== this.substrateNormalMapType) {
        this.substrateNormalMap?.dispose();
        const canvas = this.buildNormalMapCanvas(s.texture);
        this.substrateNormalMap = new THREE.CanvasTexture(canvas);
        this.substrateNormalMap.colorSpace      = THREE.NoColorSpace;
        this.substrateNormalMap.wrapS           = THREE.RepeatWrapping;
        this.substrateNormalMap.wrapT           = THREE.RepeatWrapping;
        this.substrateNormalMap.generateMipmaps = true;
        this.substrateNormalMap.minFilter       = THREE.LinearMipMapLinearFilter;
        this.substrateNormalMap.magFilter       = THREE.LinearFilter;
        this.substrateNormalMapType = s.texture;
      }
      this.applySubstrateTexParams(this.substrateNormalMap!, s);
      this.substrateMat.normalMap = this.substrateNormalMap;
      this.substrateMat.needsUpdate = true;
    } else {
      // texture === "none" — release the cached procedural texture but keep
      // the custom image map in memory so re-activating "custom" is instant.
      if (this.substrateNormalMapType !== "none" && this.substrateNormalMapType !== "custom") {
        this.substrateNormalMap?.dispose();
        this.substrateNormalMap = null;
      }
      if (this.substrateNormalMapType !== "none") {
        this.substrateMat.normalMap = null;
        this.substrateMat.needsUpdate = true;
        this.substrateNormalMapType = "none";
      }
    }

    // ── Mesh ──────────────────────────────────────────────────────────────────
    this.substrateMesh = new THREE.Mesh(geom, this.substrateMat);
    // The plate sits ON the grid: bottom surface at Z = 0, top at Z = +thickness.
    // Centre of the box is therefore at Z = +thickness / 2.
    // cx/cy shift the plate in XY so it can be centred under the model.
    this.substrateMesh.position.set(s.cx, s.cy, s.thickness / 2);
    this.substrateMesh.castShadow    = false;   // glass transmits light
    this.substrateMesh.receiveShadow = true;
    // Render after opaque objects so physical-transmission sampling is correct.
    this.substrateMesh.renderOrder   = 10;
    this.scene.add(this.substrateMesh);

    // Lift the model by the plate thickness so it sits on top of the glass.
    this.substrateLift = s.thickness;
    this.applyModelTransform();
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

  // InstancedMesh of unit-cylinder beads — one instance per extrusion segment.
  // Progressive reveal via .count; responds to scene lighting + casts shadows.
  private simExtrudeMesh: THREE.InstancedMesh | null = null;
  // Total allocated instance capacity (stored for updateSimMaterial colour re-sweep).
  private simExtrudeTotal = 0;
  // Segments reference kept so updateSimMaterial can re-apply per-section colours.
  private simSegments: Segment[] | null = null;
  // Flattened-sphere InstancedMesh placed at every extrusion junction.
  // Covers the open cylinder ends and merges arc-corner clusters into a smooth blob.
  // Instance count mirrors simExtrudeTotal — one sphere per extrusion segment start.
  private simCapMesh: THREE.InstancedMesh | null = null;

  // Last MaterialState passed to setSimSegments — used in setSimProgress to colour
  // the live extrusion geometry to match the current section.
  private simMaterialState: MaterialState | null = null;
  // Vertical lift (mm) applied to the nozzle group so the elbow exit aligns with
  // the bead centre-line.  Equals bendR = filamentDiameter/2 × 1.4, matching the
  // QuadraticBezierCurve3 end-point offset used in buildSimNozzle.
  private simNozzleLift = 0;

  private simNozzleGroup:     THREE.Group    | null = null;
  private simNozzleMaterials: THREE.Material[]       = [];

  // Live bead: a single Mesh updated every frame to span from the current
  // segment's start to the interpolated nozzle-base position.  Fills the
  // visual gap between the revealed InstancedMesh beads and the moving elbow
  // so the extrusion looks continuous instead of snapping at boundaries.
  private simLiveBead:    THREE.Mesh | null = null;
  private simLiveBeadMat: THREE.MeshStandardMaterial | null = null;
  // Z-squash factor cached from setSimSegments for per-frame live bead scaling.
  private simZSquash = 1.0;
  // Scratch objects — allocated once, reused every animation frame.
  private readonly _liveBDir  = new THREE.Vector3();
  private readonly _liveYAxis = new THREE.Vector3(0, 1, 0);

  // ── Ceramic syringe extruder builder ─────────────────────────────────────
  //
  // Ceramic / paste printers use a dispensing syringe, NOT an FDM hot-end.
  // The dispensing needle is a straight metal cylinder — NO cone or taper at
  // the tip.  The inner diameter equals the filament diameter; the outer
  // diameter adds a proportional wall (dispensing-needle gauge convention).
  //
  // Assembly (Z-up, group origin = nozzle tip at the print surface):
  //
  //   Z=0          nozzle tip — flat end of the dispensing needle
  //   Z=0..22      needle tube  (stainless, straight cylinder)
  //   Z=22..30     luer-lock    (stainless, cone outerR→7 mm)
  //   Z=30..36     mount collar (stainless, r=7 mm)
  //   Z=36..96     syringe barrel (white plastic, r=13.5 mm)
  //   Z=96..98     paste plug   (ceramic paste colour)
  //   Z=33..37     finger flanges (two ear-tabs)
  //
  // CylinderGeometry is Y-up; rotation.x = +π/2 aligns it with Z so that
  // radiusTop → Z = centerZ + h/2 and radiusBottom → Z = centerZ − h/2.
  private buildSimNozzle(filamentDiameter: number): THREE.Group {
    const group = new THREE.Group();
    const mats  = this.simNozzleMaterials;

    // ── Materials ──────────────────────────────────────────────────────────
    const steel = new THREE.MeshStandardMaterial({
      color: 0xc6d0d8, metalness: 0.92, roughness: 0.12,
      envMapIntensity: 1.2,
    });
    const barrelMat = new THREE.MeshStandardMaterial({
      color: 0xeef1f4, metalness: 0.04, roughness: 0.38,
      envMapIntensity: 0.9,
    });
    const pasteMat = new THREE.MeshStandardMaterial({
      color: 0xddd4be, metalness: 0.0, roughness: 0.94,
    });
    // Ring end-cap material — DoubleSide so it's visible from any angle
    const ringMat = new THREE.MeshStandardMaterial({
      color: 0xb8c4cc, metalness: 0.88, roughness: 0.16,
      side: THREE.DoubleSide,
    });
    // Inner bore — dark BackSide surface makes the channel look hollow
    const boreMat = new THREE.MeshBasicMaterial({
      color: 0x020203,
      side: THREE.BackSide,
    });
    mats.push(steel, barrelMat, pasteMat, ringMat, boreMat);

    // ── Geometry helpers ───────────────────────────────────────────────────
    const addCyl = (
      rTop: number, rBot: number, h: number, cz: number,
      mat: THREE.Material, shadow = false,
    ) => {
      const mesh = new THREE.Mesh(
        new THREE.CylinderGeometry(rTop, rBot, h, 20, 1, false),
        mat,
      );
      mesh.rotation.x = Math.PI / 2;
      mesh.position.z  = cz;
      if (shadow) { mesh.castShadow = true; mesh.receiveShadow = true; }
      group.add(mesh);
    };

    const addBox = (
      w: number, d: number, h: number, cz: number,
      mat: THREE.Material, shadow = false,
    ) => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, d, h), mat);
      mesh.position.z  = cz;
      if (shadow) { mesh.castShadow = true; }
      group.add(mesh);
    };

    // ── Needle — hollow dispensing tube ──────────────────────────────────
    // Inner bore  = filament diameter (the channel through which paste flows).
    // Outer radius adds a thin stainless wall (~30 % of bore radius, min 0.10 mm).
    // The tube is OPEN-ENDED so the bore is visible at both ends.
    const innerR     = filamentDiameter / 2;
    // Wall ~15 % of bore radius (half of the previous 30 %) so the tube looks fine
    // and realistic without being visually chunky.
    const wallThk    = Math.max(0.05, innerR * 0.15);
    const outerR     = Math.max(0.24, innerR + wallThk);
    const NEEDLE_LEN = 22.0;
    const SEGS       = 24;

    // Outer barrel — open-ended so end rings and bore are visible
    const outerMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(outerR, outerR, NEEDLE_LEN, SEGS, 1, true),
      steel,
    );
    outerMesh.rotation.x = Math.PI / 2;
    outerMesh.position.z = NEEDLE_LEN / 2;
    group.add(outerMesh);

    // Tip annular face (Z = 0) — metal ring showing the wall cross-section.
    // RingGeometry lies in the XY plane facing +Z; flip to face downward (−Z).
    const tipRing = new THREE.Mesh(
      new THREE.RingGeometry(innerR, outerR, SEGS),
      ringMat,
    );
    tipRing.rotation.x = Math.PI;
    tipRing.position.z = 0.001;   // ε above Z=0 prevents z-fighting with floor
    group.add(tipRing);

    // Top annular face (Z = NEEDLE_LEN) — default orientation faces +Z
    const topRing = new THREE.Mesh(
      new THREE.RingGeometry(innerR, outerR, SEGS),
      ringMat,
    );
    topRing.position.z = NEEDLE_LEN - 0.001;
    group.add(topRing);

    // Inner bore surface — BackSide dark cylinder; shows a dark hollow at the tip
    const boreMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(innerR, innerR, NEEDLE_LEN, SEGS, 1, true),
      boreMat,
    );
    boreMesh.rotation.x = Math.PI / 2;
    boreMesh.position.z = NEEDLE_LEN / 2;
    group.add(boreMesh);

    // ── Live extrusion material ────────────────────────────────────────────
    // Separate from pasteMat so its colour can be updated every frame to match
    // the current section's colour (perimeter, infill, etc.).
    // roughness / metalness mirror the Look-tab material settings at start;
    // updateSimMaterial() keeps them in sync during playback.
    const extrusionMat = new THREE.MeshStandardMaterial({
      color:           0xddd4be,
      roughness:       Math.max(pasteMat.roughness, 0.045),
      metalness:       pasteMat.metalness,
      envMapIntensity: 0.1,
    });
    mats.push(extrusionMat);

    // ── 90-degree extrusion elbow ──────────────────────────────────────────
    // Wrapped in a sub-group so it can be rotated each frame by setSimProgress
    // to always point OPPOSITE to the travel direction (paste trails behind).
    //
    // Shape: exits the bore going −Z (downward from the tip), curves 90° to
    // go in the −X direction (the initial "backward" reference direction).
    // setSimProgress rotates this group around Z to match actual travel angle.
    const elbowGroup = new THREE.Group();
    group.add(elbowGroup);
    group.userData.elbowGroup  = elbowGroup;
    group.userData.extrusionMat = extrusionMat;

    const bendR = innerR * 1.4;          // quarter-circle bend radius (30 % shorter)
    // Stub length = bendR (50 % shorter than previous 2×bendR).
    // Shorter tail causes less visual clipping at sharp turns.
    const stubLen = bendR;
    const elbowCurve = new THREE.QuadraticBezierCurve3(
      new THREE.Vector3(0,        0, 0),         // start: bore exit at nozzle tip
      new THREE.Vector3(0,        0, -bendR),    // control: tangent going straight −Z
      new THREE.Vector3(-stubLen, 0, -bendR),    // end: horizontal −X, 50 % shorter stub
    );
    const elbowTube = new THREE.TubeGeometry(
      elbowCurve,
      10,              // tubular segments
      innerR * 0.95,  // tube radius ≈ bore radius
      12,              // radial segments
      false,
    );
    elbowGroup.add(new THREE.Mesh(elbowTube, extrusionMat));

    // ── Luer-lock / mount ─────────────────────────────────────────────────
    addCyl(7.0,  outerR, 8.0,  26.0, steel);   // luer:    Z 22..30
    addCyl(7.0,  7.0,    6.0,  33.0, steel);   // collar:  Z 30..36

    // ── Syringe barrel ────────────────────────────────────────────────────
    addCyl(13.5, 13.5, 60.0, 66.0, barrelMat, true);  // barrel: Z 36..96
    addCyl(12.2, 12.2,  2.0, 97.0, pasteMat);          // paste:  Z 96..98

    // Finger-grip ear-tabs
    addBox(36, 7, 4, 35, steel, false);                 // ears:   Z 33..37

    // ── Lighting ──────────────────────────────────────────────────────────
    const nozzleLight = new THREE.PointLight(0xfff4e0, 14, 55, 1.7);
    nozzleLight.position.set(0, 0, 0);
    group.add(nozzleLight);

    const bodyLight = new THREE.PointLight(0xe8eeff, 3, 80, 1.5);
    bodyLight.position.set(0, 0, 60);
    group.add(bodyLight);

    // Very subtle glow sphere at nozzle tip (ceramic is cold — nearly invisible)
    const glowMat = new THREE.MeshBasicMaterial({
      color: 0xfff0d0, transparent: true, opacity: 0.10,
      blending: THREE.AdditiveBlending, depthWrite: false,
    });
    mats.push(glowMat);
    const glow = new THREE.Mesh(new THREE.SphereGeometry(1.1, 10, 8), glowMat);
    glow.position.z = 0;
    group.add(glow);

    return group;
  }

  /**
   * Load all segments into GPU buffers and return total path length (mm).
   * Travel segments move the nozzle but leave no visual trace.
   *
   * `params.filamentDiameter` controls bead radius and needle outer diameter
   * so the simulation matches the tube mesh shown in the regular 3D view.
   * `params.material` syncs roughness / metalness / colour-override.
   */
  setSimSegments(
    segments: Segment[],
    _showTravel: boolean,
    params: {
      filamentDiameter: number;
      /** Actual layer height from scaffold params (mm).  Drives bead Z-squash
       *  so each bead fills exactly one layer height — matching the 3D view. */
      layerSpacing?: number;
      material: MaterialState;
      /** Vertical offset (mm) applied to every segment position so that the
       *  simulation matches the `place_on_bed` transform of the 3D-mesh view.
       *  Pass `-(bounds_min_z - filament_radius)` when place_on_bed is active. */
      zOffset?: number;
    },
  ): number {
    this.clearSim();
    const n = segments.length;
    if (n === 0) return 0;

    // Store material state for live extrusion colour updates in setSimProgress.
    this.simMaterialState = params.material;
    // Compute the same bendR used by buildSimNozzle so setSimProgress can lift
    // the nozzle group until the elbow's horizontal exit aligns with the bead
    // centre-line: nozzle_Z = bead_center_Z + bendR.
    this.simNozzleLift = (params.filamentDiameter / 2) * 1.4;

    const zOff = params.zOffset ?? 0;

    // Keep reference for lightweight colour updates in updateSimMaterial().
    this.simSegments = segments;

    // Count extrusion segments
    let extrudeTotal = 0;
    for (const seg of segments) { if (seg.is_extrusion) extrudeTotal++; }

    // Allocate arrays
    const allPos         = new Float32Array(n * 6);
    const cumDist        = new Float32Array(n);
    const extrudeCountAt = new Int32Array(n);

    let totalDist = 0;
    let extrIdx   = 0;
    // Bounding-box accumulators for shadow-camera update
    let minX =  Infinity, minY =  Infinity, minZ =  Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

    // Pass 1 — distances, cumulative counts, bounding box.
    // zOff is applied to every Z so the nozzle-tracking positions match the
    // visual bead positions in the scene (place_on_bed alignment).
    for (let i = 0; i < n; i++) {
      const seg = segments[i];
      allPos[i * 6]     = seg.start[0];
      allPos[i * 6 + 1] = seg.start[1];
      allPos[i * 6 + 2] = seg.start[2] + zOff;
      allPos[i * 6 + 3] = seg.end[0];
      allPos[i * 6 + 4] = seg.end[1];
      allPos[i * 6 + 5] = seg.end[2] + zOff;

      const dx = seg.end[0] - seg.start[0];
      const dy = seg.end[1] - seg.start[1];
      const dz = seg.end[2] - seg.start[2];
      totalDist += Math.sqrt(dx * dx + dy * dy + dz * dz);
      cumDist[i] = totalDist;

      for (const pt of [seg.start, seg.end]) {
        if (pt[0] < minX) minX = pt[0]; if (pt[0] > maxX) maxX = pt[0];
        if (pt[1] < minY) minY = pt[1]; if (pt[1] > maxY) maxY = pt[1];
        const pz = pt[2] + zOff;
        if (pz < minZ) minZ = pz; if (pz > maxZ) maxZ = pz;
      }

      if (seg.is_extrusion) extrIdx++;
      extrudeCountAt[i] = extrIdx;
    }

    this.simAllPositions   = allPos;
    this.simAllCumDist     = cumDist;
    this.simExtrudeCountAt = extrudeCountAt;
    this.simTotalDist      = totalDist;

    // Update shadow-camera frustum to the actual segment extents so the
    // syringe barrel (which can be 100 mm above the bed) casts clean shadows.
    this.lastBounds = {
      min: new THREE.Vector3(minX, minY, minZ),
      max: new THREE.Vector3(maxX, maxY, maxZ),
    };
    this.updateGroundAndShadowCamera();

    // ── Extrusion bead geometry (InstancedMesh) ────────────────────────────
    //
    // Each extruded segment becomes a real 3D cylinder ("bead") oriented along
    // the segment direction.  InstancedMesh issues one draw call for all beads
    // and responds to scene lighting + VSM shadows — exactly like the tube mesh.
    //
    // Progressive reveal: set .count = N each frame (N = segments printed so
    // far).  Only the first N instance matrices are drawn; zero re-uploads.
    if (extrudeTotal > 0) {
      // Bead radius = half the scaffold filament diameter (ground truth for the
      // generated path) — matches the physical filament cross-section.
      const beadR = params.filamentDiameter / 2;

      // Z-squash: scale the bead's Z extent so it fills exactly one layer height.
      //   Full bead Z = filamentDiameter × zSquash  →  set = layerSpacing
      //   → zSquash = layerSpacing / filamentDiameter
      // Clamped to [0.1, 1.5] to avoid degenerate shapes while still handling
      // widely-spaced layers (zSquash > 1 = bead taller than it is wide → gap
      // between layers is visible).
      const zSquash = params.layerSpacing != null
        ? Math.max(0.1, Math.min(1.5, params.layerSpacing / params.filamentDiameter))
        : 0.75;

      // ── Shared env-map intensity ──────────────────────────────────────────
      // Ceramic paste is nearly matte.  Keep env intensity very low so the
      // environment map doesn't highlight polygon edges on the cylinder sides.
      // Scales with metallic so metallic overrides still look reflective.
      const envInt = 0.1 + params.material.metallic * 0.8;

      // Open-ended cylinder, 64 radial sides.
      //   • openEnded = true  → no flat cap disks at the ends; sphere-cap instances
      //                         (below) cover those openings with smooth geometry.
      //   • 64 sides          → each face subtends 5.6°, imperceptible as faceting
      //                         even in close-up views.
      // Y is scaled per-instance to segment length; X keeps beadR from geometry;
      // Z will be squashed by zSquash to match the layer height.
      const beadGeom = new THREE.CylinderGeometry(beadR, beadR, 1.0, 64, 1, true);

      // White base × instanceColor = final colour.
      // Roughness / metalness mirror the Look-tab material settings.
      const beadMat = new THREE.MeshStandardMaterial({
        color:           0xffffff,
        roughness:       Math.max(params.material.roughness, 0.045),
        metalness:       params.material.metallic,
        envMapIntensity: envInt,
      });

      this.simExtrudeTotal = extrudeTotal;
      this.simExtrudeMesh  = new THREE.InstancedMesh(beadGeom, beadMat, extrudeTotal);
      this.simExtrudeMesh.count          = 0;   // start fully hidden
      this.simExtrudeMesh.castShadow     = true;
      this.simExtrudeMesh.receiveShadow  = true;
      this.simExtrudeMesh.renderOrder    = 0;
      // Disable frustum culling: Three.js uses the *unit* bounding sphere of
      // the template geometry, which is tiny and gets clipped as soon as the
      // camera moves close.  All instances span the full model extent so we
      // must always draw them.
      this.simExtrudeMesh.frustumCulled  = false;

      // ── Junction sphere caps ──────────────────────────────────────────────
      // TWO spheres per extrusion segment: cap[2·i] = segment START, cap[2·i+1]
      // = segment END.  The doubled count ensures that the final extended leg
      // endpoint (from extend_leg_ends) always gets a sphere, fixing the missing
      // cap at each leg terminus that was invisible before.
      // Interior junctions share a position (end[i] == start[i+1]) but the
      // overlap is harmless with InstancedMesh.
      const capGeom = new THREE.SphereGeometry(beadR, 16, 12);
      const capMat  = new THREE.MeshStandardMaterial({
        color:           0xffffff,
        roughness:       Math.max(params.material.roughness, 0.045),
        metalness:       params.material.metallic,
        envMapIntensity: envInt,
      });
      this.simCapMesh  = new THREE.InstancedMesh(capGeom, capMat, extrudeTotal * 2);
      this.simCapMesh.count         = 0;
      this.simCapMesh.castShadow    = true;
      this.simCapMesh.receiveShadow = true;
      this.simCapMesh.renderOrder   = 0;
      this.simCapMesh.frustumCulled = false;

      // Reusable scratch objects — avoids per-segment heap allocations
      const dummy    = new THREE.Object3D();
      const dummyCap = new THREE.Object3D();
      const yAxis    = new THREE.Vector3(0, 1, 0);
      const _start   = new THREE.Vector3();
      const _end     = new THREE.Vector3();
      const _dir     = new THREE.Vector3();
      const _col     = new THREE.Color();

      let extrI = 0;
      for (let i = 0; i < n; i++) {
        const seg = segments[i];
        if (!seg.is_extrusion) continue;

        // zOff lifts every bead to match place_on_bed + substrate offset — must be
        // applied here (visual positions) as well as in allPos (nozzle tracking).
        _start.set(seg.start[0], seg.start[1], seg.start[2] + zOff);
        _end  .set(seg.end[0],   seg.end[1],   seg.end[2]   + zOff);
        _dir  .subVectors(_end, _start);
        const len = _dir.length();

        // Junction = adjacent segment is extrusion AND spatially connected.
        // Scaffold layers have no travel moves between them — both segments are
        // extrusion but there is a spatial gap at the layer boundary.  Without the
        // connectivity check the sphere cap would be placed at the terminal end,
        // causing a visible rounded protrusion past the scaffold edge.
        const TOL_SQ = 1e-4; // (0.01 mm)² — well below the 0.5 mm sub-segment
        const prevSeg = i > 0       ? segments[i - 1] : null;
        const nextSeg = i + 1 < n   ? segments[i + 1] : null;
        const prevIsExtr = (() => {
          if (!prevSeg || !prevSeg.is_extrusion) return false;
          const dx = prevSeg.end[0] - seg.start[0];
          const dy = prevSeg.end[1] - seg.start[1];
          const dz = prevSeg.end[2] - seg.start[2];
          return dx*dx + dy*dy + dz*dz < TOL_SQ;
        })();
        const nextIsExtr = (() => {
          if (!nextSeg || !nextSeg.is_extrusion) return false;
          const dx = nextSeg.start[0] - seg.end[0];
          const dy = nextSeg.start[1] - seg.end[1];
          const dz = nextSeg.start[2] - seg.end[2];
          return dx*dx + dy*dy + dz*dz < TOL_SQ;
        })();

        if (len < 0.001) {
          // Degenerate segment — park it invisibly below the floor
          dummy.position.set(0, 0, -9999);
          dummy.scale.setScalar(0.001);
          dummy.quaternion.identity();
        } else {
          _dir.normalize();   // unit direction; reused for quaternion below
          const ov = len * 0.05;   // 5% overlap per capped junction end

          // Extend the cylinder only into ends that have a sphere cap; leave
          // terminal ends flush with the segment endpoint.
          const sx = _start.x - (prevIsExtr ? _dir.x * ov : 0);
          const sy = _start.y - (prevIsExtr ? _dir.y * ov : 0);
          const sz = _start.z - (prevIsExtr ? _dir.z * ov : 0);
          const ex = _end.x   + (nextIsExtr ? _dir.x * ov : 0);
          const ey = _end.y   + (nextIsExtr ? _dir.y * ov : 0);
          const ez = _end.z   + (nextIsExtr ? _dir.z * ov : 0);

          const adjLen = (prevIsExtr ? ov : 0) + len + (nextIsExtr ? ov : 0);
          dummy.position.set((sx + ex) * 0.5, (sy + ey) * 0.5, (sz + ez) * 0.5);
          dummy.scale.set(1, adjLen, zSquash);
          dummy.quaternion.setFromUnitVectors(yAxis, _dir);  // already normalised
        }
        dummy.updateMatrix();
        this.simExtrudeMesh.setMatrixAt(extrI, dummy.matrix);

        // Sphere caps at segment START (index 2·i) and END (index 2·i+1).
        // Only interior junctions get a sphere — it rounds the corner between two
        // cylinders.  Terminal positions are parked off-screen (see above).

        dummyCap.quaternion.identity();

        if (prevIsExtr) {
          dummyCap.position.copy(_start);
          dummyCap.scale.set(1, 1, zSquash);
        } else {
          dummyCap.position.set(0, 0, -9999);   // park below the floor
          dummyCap.scale.setScalar(0.001);
        }
        dummyCap.updateMatrix();
        this.simCapMesh.setMatrixAt(extrI * 2, dummyCap.matrix);

        if (nextIsExtr) {
          dummyCap.position.copy(_end);
          dummyCap.scale.set(1, 1, zSquash);
        } else {
          dummyCap.position.set(0, 0, -9999);
          dummyCap.scale.setScalar(0.001);
        }
        dummyCap.updateMatrix();
        this.simCapMesh.setMatrixAt(extrI * 2 + 1, dummyCap.matrix);

        // Colour: respect material override or use per-section palette.
        if (params.material.override_color) {
          _col.set(params.material.color);
        } else {
          _col.set(SECTION_COLOR[seg.section] ?? "#cccccc");
        }
        this.simExtrudeMesh.setColorAt(extrI, _col);
        this.simCapMesh.setColorAt(extrI * 2,     _col);
        this.simCapMesh.setColorAt(extrI * 2 + 1, _col);

        extrI++;
      }

      this.simExtrudeMesh.instanceMatrix.needsUpdate = true;
      if (this.simExtrudeMesh.instanceColor)
        this.simExtrudeMesh.instanceColor.needsUpdate = true;
      this.simCapMesh.instanceMatrix.needsUpdate = true;
      if (this.simCapMesh.instanceColor)
        this.simCapMesh.instanceColor.needsUpdate = true;

      this.scene.add(this.simExtrudeMesh);
      this.scene.add(this.simCapMesh);

      // ── Live bead mesh — single cylinder updated every frame ──────────────
      // Spans from the start of the current segment to the interpolated tip
      // position, making the currently-depositing bead visible while the
      // nozzle moves smoothly.  Uses the same geometry params as the instance.
      this.simZSquash = zSquash;

      const liveGeom = new THREE.CylinderGeometry(beadR, beadR, 1.0, 64, 1, true);
      this.simLiveBeadMat = new THREE.MeshStandardMaterial({
        color:           0xffffff,
        roughness:       Math.max(params.material.roughness, 0.045),
        metalness:       params.material.metallic,
        envMapIntensity: envInt,
      });
      this.simLiveBead = new THREE.Mesh(liveGeom, this.simLiveBeadMat);
      this.simLiveBead.frustumCulled = false;
      this.simLiveBead.castShadow    = true;
      this.simLiveBead.receiveShadow = true;
      this.simLiveBead.visible       = false;
      this.scene.add(this.simLiveBead);
    }

    // ── Syringe extruder assembly ──────────────────────────────────────────
    this.simNozzleMaterials = [];
    this.simNozzleGroup     = this.buildSimNozzle(params.filamentDiameter);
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

    // ── Reveal extrusion beads ───────────────────────────────────────────────
    // Only reveal COMPLETED segments — hide the current one so the bead never
    // appears ahead of the moving nozzle.  The live extrusion elbow (below)
    // visually represents the bead currently being deposited.
    if (this.simExtrudeCountAt && this.simSegments) {
      const rawCount          = this.simExtrudeCountAt[segIdx];
      const currentIsExtrude  = this.simSegments[segIdx]?.is_extrusion ?? false;
      const bCount            = Math.max(0, rawCount - (currentIsExtrude ? 1 : 0));
      if (this.simExtrudeMesh) this.simExtrudeMesh.count = bCount;
      // Two cap spheres per extrusion segment (start + end), so cap count = 2 × bead count.
      if (this.simCapMesh)     this.simCapMesh.count     = bCount * 2;
    }

    // ── Move nozzle + update live extrusion ──────────────────────────────────
    if (this.simNozzleGroup) {
      if (distanceMm > 0 && segIdx < n) {
        const off0 = segIdx * 6;     // start of segment in position flat-array
        const off1 = segIdx * 6 + 3; // end   of segment
        const pos  = this.simAllPositions;

        // ── Compute segment direction ──────────────────────────────────────
        const dx      = pos[off1]     - pos[off0];
        const dy      = pos[off1 + 1] - pos[off0 + 1];
        const dz      = pos[off1 + 2] - pos[off0 + 2];
        const dLen    = Math.sqrt(dx * dx + dy * dy);          // XY for elbow orient
        const segLen3D = Math.sqrt(dx * dx + dy * dy + dz * dz);

        // ── Interpolation fraction within this segment ─────────────────────
        // cumDist[segIdx] = total distance at END of segIdx.
        // cumDist[segIdx-1] (or 0) = total distance at START of segIdx.
        // t ∈ [0,1] moves the nozzle smoothly from start to end of the segment.
        const prevDist = segIdx > 0 ? cumDist[segIdx - 1] : 0;
        const segDist  = cumDist[segIdx] - prevDist;
        const t        = segDist > 1e-6
          ? Math.min(1.0, (distanceMm - prevDist) / segDist)
          : 1.0;

        // Smoothly interpolated base position of the nozzle tip
        const baseX = pos[off0]     + dx * t;
        const baseY = pos[off0 + 1] + dy * t;
        const baseZ = pos[off0 + 2] + dz * t;

        // Lift the nozzle so the elbow's horizontal exit aligns with the bead
        // centre-line.  bendR (= filamentDiameter/2 × 1.4) is the local-Z offset
        // from nozzle origin to the elbow end-point, so nozzle_Z = bead_Z + bendR.
        const nozzleLift = this.simNozzleLift;
        const stubLen    = nozzleLift;   // same as bendR

        // Offset the nozzle origin forward so the stub end lands exactly at
        // the current interpolated bead tip with zero gap.
        const fwdX = dLen > 1e-6 ? (dx / dLen) * stubLen : 0;
        const fwdY = dLen > 1e-6 ? (dy / dLen) * stubLen : 0;

        this.simNozzleGroup.position.set(
          baseX + fwdX,
          baseY + fwdY,
          baseZ + nozzleLift,
        );

        // ── Rotate extrusion elbow to trail behind the nozzle ─────────────
        // The elbow curve was built pointing in −X.  Rotating it around Z by
        // the travel angle makes the exit face the direction the nozzle came
        // FROM (opposite to travel = "behind"), so paste always trails behind.
        const elbowGroup = this.simNozzleGroup.userData.elbowGroup as THREE.Group | null;
        if (elbowGroup) {
          elbowGroup.rotation.z = Math.atan2(dy, dx);
        }

        // ── Sync extrusion colour to current section / material override ───
        const extrusionMat = this.simNozzleGroup.userData.extrusionMat as THREE.MeshStandardMaterial | null;
        if (extrusionMat && this.simSegments && this.simMaterialState) {
          const seg = this.simSegments[segIdx];
          const hex = this.simMaterialState.override_color
            ? this.simMaterialState.color
            : (SECTION_COLOR[seg.section] ?? "#cccccc");
          extrusionMat.color.set(hex);
        }

        // ── Live bead: span from segment start → current interpolated tip ──
        // Fills the visual gap between the last revealed InstancedMesh bead
        // and the moving nozzle elbow exit so the extrusion looks continuous.
        if (this.simLiveBead && this.simLiveBeadMat && this.simSegments) {
          const seg = this.simSegments[segIdx];
          if (seg.is_extrusion) {
            const liveLen = segLen3D * t;
            if (liveLen > 0.001) {
              // Mid-point of the live bead cylinder
              const midX = pos[off0]     + dx * t * 0.5;
              const midY = pos[off0 + 1] + dy * t * 0.5;
              const midZ = pos[off0 + 2] + dz * t * 0.5;

              // Unit direction of the full segment (not the live sub-length)
              this._liveBDir.set(
                segLen3D > 1e-6 ? dx / segLen3D : 0,
                segLen3D > 1e-6 ? dy / segLen3D : 0,
                segLen3D > 1e-6 ? dz / segLen3D : 1,
              );

              this.simLiveBead.position.set(midX, midY, midZ);
              // Y = length (×1.10 matches the slight overlap used on instances)
              // Z = zSquash so the bead height matches the layer spacing
              this.simLiveBead.scale.set(1, liveLen * 1.10, this.simZSquash);
              this.simLiveBead.quaternion.setFromUnitVectors(
                this._liveYAxis,
                this._liveBDir,
              );

              // Colour: match current section / material override
              const liveHex = this.simMaterialState
                ? (this.simMaterialState.override_color
                    ? this.simMaterialState.color
                    : (SECTION_COLOR[seg.section] ?? "#cccccc"))
                : "#cccccc";
              this.simLiveBeadMat.color.set(liveHex);

              this.simLiveBead.visible = true;
            } else {
              this.simLiveBead.visible = false;
            }
          } else {
            // Travel move — no bead being deposited
            this.simLiveBead.visible = false;
          }
        }

        this.simNozzleGroup.visible = true;
      } else {
        if (this.simLiveBead) this.simLiveBead.visible = false;
        this.simNozzleGroup.visible = false;
      }
    }
  }

  /** Total path distance in mm (available after setSimSegments). */
  getSimTotalDist(): number { return this.simTotalDist; }

  /**
   * Lightweight material sync — updates bead appearance without rebuilding
   * geometry or resetting playback position.  Call when the user changes
   * roughness / metalness / colour-override in the Look tab while sim is active.
   */
  updateSimMaterial(mat: MaterialState) {
    if (!this.simExtrudeMesh) return;

    const envInt = 0.1 + mat.metallic * 0.8;

    // ── Bead surface properties ────────────────────────────────────────────
    const beadMat = this.simExtrudeMesh.material as THREE.MeshStandardMaterial;
    beadMat.roughness       = Math.max(mat.roughness, 0.045);
    beadMat.metalness       = mat.metallic;
    beadMat.envMapIntensity = envInt;
    beadMat.needsUpdate     = true;

    // ── Cap sphere material (mirrors bead) ─────────────────────────────────
    if (this.simCapMesh) {
      const capMat = this.simCapMesh.material as THREE.MeshStandardMaterial;
      capMat.roughness       = beadMat.roughness;
      capMat.metalness       = beadMat.metalness;
      capMat.envMapIntensity = envInt;
      capMat.needsUpdate     = true;
    }

    // ── Live extrusion material (elbow + paste drop) ────────────────────────
    if (this.simNozzleGroup) {
      const extrusionMat = this.simNozzleGroup.userData.extrusionMat as THREE.MeshStandardMaterial | null;
      if (extrusionMat) {
        extrusionMat.roughness       = beadMat.roughness;
        extrusionMat.metalness       = beadMat.metalness;
        extrusionMat.envMapIntensity = envInt;
        extrusionMat.needsUpdate     = true;
      }
    }

    // ── Live bead material (growing cylinder under the nozzle) ──────────────
    if (this.simLiveBeadMat) {
      this.simLiveBeadMat.roughness       = beadMat.roughness;
      this.simLiveBeadMat.metalness       = beadMat.metalness;
      this.simLiveBeadMat.envMapIntensity = envInt;
      this.simLiveBeadMat.needsUpdate     = true;
      // Per-frame colour is set in setSimProgress; only surface props needed here.
    }

    this.simMaterialState = mat;

    // ── Per-instance colours ───────────────────────────────────────────────
    // Re-stamp every instance so colour-override toggle takes effect live.
    if (this.simSegments) {
      const col = new THREE.Color();
      let extrI = 0;
      for (const seg of this.simSegments) {
        if (!seg.is_extrusion) continue;
        col.set(mat.override_color ? mat.color : SECTION_COLOR[seg.section] ?? "#cccccc");
        if (this.simExtrudeMesh.instanceColor)
          this.simExtrudeMesh.setColorAt(extrI, col);
        if (this.simCapMesh?.instanceColor) {
          this.simCapMesh.setColorAt(extrI * 2,     col);
          this.simCapMesh.setColorAt(extrI * 2 + 1, col);
        }
        extrI++;
        if (extrI >= this.simExtrudeTotal) break;
      }
      if (this.simExtrudeMesh.instanceColor)
        this.simExtrudeMesh.instanceColor.needsUpdate = true;
      if (this.simCapMesh?.instanceColor)
        this.simCapMesh.instanceColor.needsUpdate = true;
    }
  }

  /** Remove all simulation geometry and free GPU resources. */
  clearSim() {
    if (this.simCapMesh) {
      this.scene.remove(this.simCapMesh);
      this.simCapMesh.geometry.dispose();
      (this.simCapMesh.material as THREE.Material).dispose();
      this.simCapMesh = null;
    }

    if (this.simExtrudeMesh) {
      this.scene.remove(this.simExtrudeMesh);
      this.simExtrudeMesh.geometry.dispose();
      (this.simExtrudeMesh.material as THREE.Material).dispose();
      this.simExtrudeMesh = null;
    }

    if (this.simLiveBead) {
      this.scene.remove(this.simLiveBead);
      this.simLiveBead.geometry.dispose();
      (this.simLiveBead.material as THREE.Material).dispose();
      this.simLiveBead    = null;
      this.simLiveBeadMat = null;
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
    this.simExtrudeTotal   = 0;
    this.simSegments       = null;
    this.simMaterialState  = null;
    this.simNozzleLift     = 0;
    this.simZSquash        = 1.0;

    // Restore floor/shadow frustum to defaults; setMesh will re-establish
    // proper bounds as soon as the tube mesh is rebuilt after sim exit.
    this.lastBounds = null;
    this.updateGroundAndShadowCamera();
  }
}
