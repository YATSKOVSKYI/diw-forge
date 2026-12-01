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
import { GTAOPass }            from "three/examples/jsm/postprocessing/GTAOPass.js";
import { LineSegments2 }       from "three/examples/jsm/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/examples/jsm/lines/LineSegmentsGeometry.js";
import { LineMaterial }        from "three/examples/jsm/lines/LineMaterial.js";
import {
  DEFAULT_RENDER,
  DEFAULT_TRANSFORM,
  SECTION_COLOR,
  type EnvironmentPreset,
  type MaterialState,
  type MaterialTexture,
  type MeshData,
  type PShapeScaffoldParams,
  type RenderState,
  type RenderStats,
  type Segment,
  type ShadowQuality,
  type SubstrateState,
  type TransformState,
} from "./types";

import { DimensionLayer } from "./dimensionLayer";
import type { ConductionOverlay } from "./conductionViz";
import {
  buildDimensions,
  buildSideMarkers,
  type Dim3dOptions,
  type SideMarker,
} from "./dimensions3d";
import { filletAxis, planElectrodePlates, type Box3Tuple } from "./electrodes";
import {
  FIGURE_PALETTES, type FigureLook, type PaletteName, type FigureRole,
  makeDirectionMaterial, makeSolidMaterial, makeSilverMaterial, makeWashMaterial, makeBodyMaterial, makeAoBlurMaterial,
  makeSeededAoNoise,
  makeFigureLights, figureEnvironment, detectFirstLayerAlongX,
} from "./figureStyle";
import { cutBodies, type AxisCut, type BodyRange } from "./figureCut";
import {
  boxCenter,
  IDENTITY4,
  invertRigid,
  multiply,
  placementMatrix,
  placementRotation,
  transformBox,
  translation,
  type Box3 as PartBox3,
  type Mat4,
  type Vec3 as PartVec3,
} from "./partFrame";

type View = "iso" | "top" | "front" | "right";
import type { FaceMesh } from "./fem";

const SCENE_BACKGROUND: Record<"light" | "dark", number> = {
  light: 0xf8f8fa,
  dark:  0x1b1c22,   // softened — pure-black viewport read too harsh
};

/** World basis vectors indexed the same way as the electrode axis helpers. */
const AXIS_BASIS = [
  new THREE.Vector3(1, 0, 0),
  new THREE.Vector3(0, 1, 0),
  new THREE.Vector3(0, 0, 1),
] as const;

const SHADOW_MAP_SIZE: Record<ShadowQuality, number> = {
  low: 1024,
  medium: 2048,
  high: 4096,
  ultra: 8192,
};

export class ThreeScene {
  private renderer: THREE.WebGLRenderer;
  private scene:    THREE.Scene;
  // Pure-CAD orthographic projection (parallel, no perspective distortion).
  private camera:   THREE.OrthographicCamera;
  /** Half the visible world height (world units) — drives the ortho frustum. */
  private orthoHalfH = 90;
  private controls?: OrbitControls;

  private modelGroup: THREE.Group;
  private mesh:     THREE.Mesh | null = null;
  private edgeLines: THREE.LineSegments | null = null;
  private electrodesGroup: THREE.Group | null = null;
  private trimPlanesGroup: THREE.Group | null = null;
  private cleanYBounds: [number, number] | null = null;
  private cleanXBounds: [number, number] | null = null;
  private currentScaffold: PShapeScaffoldParams | null = null;

  // ── Dimension annotations ─────────────────────────────────────────────────
  private readonly dimLayer = new DimensionLayer();
  private dimOpts: (Dim3dOptions & { enabled: boolean; digits: number }) | null = null;
  private dimSideLabel: (m: SideMarker) => string = (m) => m.id;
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
  private currentTab = "file";
  private tempHatchColor?: string;
  private tempHatchStripeColor?: string;
  private tempHatchSpacing?: number;
  private tempHatchThickness?: number;
  private stencilCapsGroup: THREE.Group | null = null;
  private activeMaterialColor = "#d7b48c";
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
  private gridSpacing = 10;          // mm between grid lines (rebuilt on change)
  private static readonly GRID_SIZE = 600;
  private ground:   THREE.Mesh<THREE.PlaneGeometry, THREE.MeshStandardMaterial>;
  private keyLight: THREE.DirectionalLight;
  private fillLight: THREE.DirectionalLight;
  private rimLight: THREE.DirectionalLight;
  private hemiLight: THREE.HemisphereLight;
  private lightTarget: THREE.Object3D;
  private pmrem: THREE.PMREMGenerator;
  private envTarget: THREE.WebGLRenderTarget | null = null;
  /** Look of figure captures; see lib/figureStyle.ts. */
  private figureLook: FigureLook = "publication";
  private figurePaletteName: PaletteName = "steel";
  /** First-layer direction per geometry (the normals are read once). */
  private firstLayerCache: { geom: THREE.BufferGeometry; z0: number; alongX: boolean } | null = null;
  /** Closed B-rep bodies of the current model (figure_brep_faces), shown by
   *  publication figures in place of the tube preview. */
  private figureSolids: THREE.BufferGeometry | null = null;
  /** Cut B-rep bodies of figures, by cut (see figureCut.ts); emptied with the bodies. */
  private figureCutCache = new Map<string, THREE.BufferGeometry>();
  /** Ambient occlusion of publication figures (built on first use). */
  private figureAo: GTAOPass | null = null;
  /** Depth-aware blur of that occlusion: the material and its two ping-pong targets. */
  private figureAoBlur: { mat: THREE.ShaderMaterial; a: THREE.WebGLRenderTarget; b: THREE.WebGLRenderTarget } | null = null;
  private renderState: RenderState = DEFAULT_RENDER;
  private transformState: TransformState = DEFAULT_TRANSFORM;
  private theme:    "light" | "dark";

  private canvas?: HTMLCanvasElement;
  private resizeObs?: ResizeObserver;
  private rafId?: number;
  private running = true;
  private femProgressActive = false;
  private loopFn?: (now: number) => void;
  private cadGroup: THREE.Group | null = null;
  private cadFaces: THREE.Mesh[] = [];
  private currentFemMode: 'scaffold' | 'brep' = 'scaffold';
  private simProgressUniform = { value: 999999.0 };
  private preSimModelMatrix: THREE.Matrix4 | null = null;
  private meshListeners: (() => void)[] = [];
  // ── Conduction hints (owned by lib/conductionViz.ts) ─────────────────────
  private condOverlay: ConductionOverlay | null = null;
  private condLabelHost: HTMLElement | null = null;

  addMeshListener(cb: () => void) {
    this.meshListeners.push(cb);
  }

  removeMeshListener(cb: () => void) {
    this.meshListeners = this.meshListeners.filter(l => l !== cb);
  }

  private notifyMeshListeners() {
    this.meshListeners.forEach(l => l());
  }

  // ── Orientation gizmo (DOM-driven, no WebGL overhead) ────────────────────
  // Each axis ball is a <button> in React; ThreeScene projects world-axis
  // directions through the view matrix and writes CSS transform + opacity
  // directly in the RAF loop — zero React re-renders, zero extra draw calls.
  private gizmoRefs: Array<HTMLElement | null> = [];
  private readonly _gizmoM = new THREE.Matrix4();   // scratch — extractRotation
  private readonly _gizmoV = new THREE.Vector3();   // scratch — per-axis vec
  // Professional CAD ViewCube: a CSS-3D cube whose container is driven by the
  // camera orientation each frame (see updateViewCube).
  private viewCubeEl: HTMLElement | null = null;
  private cubeAxisEls: Array<HTMLElement | null> = [];   // 6 billboarded X/Y/Z ± labels
  private cubeLineEls: Array<SVGLineElement | null> = [];  // 6 SVG coordinate lines
  private readonly _cubeM = new THREE.Matrix4();    // scratch — cube rotation
  private readonly _clipCenter = new THREE.Vector3(); // scratch — clip-plane fit
  // ViewCube widget geometry (must match ViewCube.tsx).
  private static readonly CUBE_BOX = 120;   // widget box (px)
  private static readonly CUBE_AXIS_R = 54; // axis-label orbit radius (px)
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
  /** Bounds of the geometry as uploaded, in whatever frame it arrived in. */
  private baseBounds: { min: THREE.Vector3; max: THREE.Vector3 } | null = null;
  /** Bounds of the displayed model in world space. */
  private lastBounds: { min: THREE.Vector3; max: THREE.Vector3 } | null = null;
  /**
   * Placement already baked into the uploaded geometry, if any.
   *
   * Normally the mesh arrives in the part's own frame and `modelGroup` carries
   * the placement, so this is `null`.  Simulation mode is the exception: the
   * toolpath is rewritten before meshing (layers have to replay bottom-up in the
   * orientation being printed), so the geometry itself is already turned.  This
   * records that so the part frame can still be recovered — otherwise `L` would
   * measure whatever span happens to lie along world X, which is how a quarter
   * turn used to swap the length and the width.
   */
  private bakedPlacement: TransformState | null = null;

  constructor(theme: "light" | "dark") {
    this.theme = theme;
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      // alpha buffer enables transparent-background figure capture (see
      // captureFigurePng).  On-screen the opaque scene.background still fills.
      alpha:     true,
      premultipliedAlpha: false,
      powerPreference: "high-performance",
      stencil: true,
    });
    this.renderer.localClippingEnabled = true;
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
    // Annotations ride with the model so they stay attached through rotation
    // and bed placement.
    this.modelGroup.add(this.dimLayer.group);
    this.dimLayer.setTheme(theme);

    // Orthographic = "pure CAD": parallel projection, zero perspective warp.
    // Frustum is set from the canvas aspect + orthoHalfH in resize(); near/far
    // are tightened every frame around the model (updateClipPlanes) so thin
    // coplanar faces don't z-fight.
    this.camera = new THREE.OrthographicCamera(-90, 90, 90, -90, 0.1, 5000);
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

    this.material.onBeforeCompile = (shader) => this.injectShaderReveal(shader);
    this.edgeMaterial.onBeforeCompile = (shader) => this.injectShaderReveal(shader);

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
        alpha: true,
        premultipliedAlpha: false,
        powerPreference: "high-performance",
        stencil: true,
      });
      this.renderer.localClippingEnabled = true;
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
    // For an orthographic camera, OrbitControls dollies via camera.zoom.
    this.controls.minZoom = 0.05;
    this.controls.maxZoom = 200;
    this.controls.mouseButtons = {
      LEFT:   THREE.MOUSE.ROTATE,
      MIDDLE: THREE.MOUSE.PAN,
      RIGHT:  THREE.MOUSE.PAN,
    };



    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(canvas.parentElement ?? canvas);
    this.resize();

    this.statsLastTime = performance.now();
    this.loopFn = (now: number) => {
      if (!this.running) return;
      if (this.femFlow) this.femFlow.uniforms.uTime.value = now * 0.001;
      if (this.ansysFlow) this.ansysFlow.uniforms.uTime.value = now * 0.001;
      this.updateAnsysPointSizes();
      this.advanceSnapAnim();
      this.controls?.update();
      this.updateClipPlanes();
      if (this.condOverlay) {
        // Wrapped so the shader's float time never loses precision.
        this.condOverlay.tick((now * 0.001) % 3600, this.pixelsPerMm());
      }
      this.renderer.render(this.scene, this.camera);
      if (this.dimLayer.visible && this.canvas) {
        this.dimLayer.project(this.camera, this.canvas.clientWidth, this.canvas.clientHeight);
      }
      if (this.condOverlay && this.canvas) {
        this.condOverlay.project(this.camera, this.canvas.clientWidth, this.canvas.clientHeight);
      }
      this.updateGizmoAxesDom();
      this.updateViewCube();
      this.updateStats(now);
      this.rafId = requestAnimationFrame(this.loopFn!);
    };
    this.rafId = requestAnimationFrame(this.loopFn);
  }

  private resize() {
    if (!this.canvas) return;
    const parent = this.canvas.parentElement!;
    const w = parent.clientWidth, h = parent.clientHeight;
    if (w === 0 || h === 0) return;
    this.renderer.setSize(w, h, false);
    this.updateOrthoFrustum(w / h);
  }

  /** Recompute the orthographic frustum from the canvas aspect + orthoHalfH. */
  /** Lens shift off (e.g. for a centre-cropped thumbnail). */
  private noViewShift = false;

  /**
   * Width (CSS px) of the inspector covering the left of the canvas. The
   * viewport runs on behind the inspector, so the camera's target is drawn at
   * the centre of the part left uncovered, not at the centre of the canvas.
   */
  private coveredLeft(): number {
    if (this.noViewShift) return 0;
    const canvas = this.renderer?.domElement;
    const panel = canvas?.ownerDocument.querySelector('[data-doc="inspector"]');
    if (!canvas || !panel) return 0;
    const c = canvas.getBoundingClientRect();
    const r = panel.getBoundingClientRect();
    if (r.width === 0 || r.right <= c.left || c.width === 0) return 0;
    return Math.min(c.width * 0.6, r.right - c.left);
  }

  /** Height (CSS px) of the bottom toolbar over the canvas, likewise. */
  private coveredBottom(): number {
    if (this.noViewShift) return 0;
    const canvas = this.renderer?.domElement;
    const bar = canvas?.ownerDocument.querySelector('[data-doc="transformbar"]');
    if (!canvas || !bar) return 0;
    const c = canvas.getBoundingClientRect();
    const r = bar.getBoundingClientRect();
    if (r.height === 0 || r.top >= c.bottom || c.height === 0) return 0;
    return Math.min(c.height * 0.3, c.bottom - r.top);
  }

  private updateOrthoFrustum(aspect: number) {
    const halfH = this.orthoHalfH;
    const halfW = halfH * aspect;
    this.camera.left = -halfW;
    this.camera.right = halfW;
    // Shift the picture so the target sits mid-way across the uncovered part.
    // A view offset is in pixels, so the target stays put while zooming.
    const rect = this.renderer?.domElement.getBoundingClientRect();
    const covered = this.coveredLeft();
    const below = this.coveredBottom();
    if (rect && (covered > 0 || below > 0)) {
      this.camera.setViewOffset(rect.width, rect.height, -covered / 2, below / 2, rect.width, rect.height);
    }
    else this.camera.clearViewOffset();
    this.camera.top = halfH;
    this.camera.bottom = -halfH;
    this.camera.updateProjectionMatrix();
  }

  setStatsCallback(cb: ((stats: RenderStats) => void) | null) {
    this.statsCb = cb;
  }

  setTab(tab: string) {
    this.currentTab = tab;
    this.updateRunningState();

    if (this.currentScaffold) {
      this.setScaffold(this.currentScaffold);
    }
  }

  setFemProgressActive(active: boolean) {
    this.femProgressActive = active;
    this.updateRunningState();
  }

  private updateRunningState() {
    const shouldRun = this.currentTab !== "figures" && !this.femProgressActive;
    if (shouldRun !== this.running) {
      this.running = shouldRun;
      if (shouldRun && this.loopFn) {
        this.statsLastTime = performance.now();
        this.rafId = requestAnimationFrame(this.loopFn);
      }
    }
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

  /**
   * Replace the model.  Cleans up the previous mesh's GPU resources.
   *
   * Pass `bakedPlacement` when the caller has already baked the transform into
   * the geometry it hands over (simulation mode does); the scene then knows the
   * mesh is *not* in the part's own frame and keeps the two apart.  Leave it out
   * for geometry in part space, which is the normal case.
   */
  setMesh(
    data: MeshData | { geom: THREE.BufferGeometry; edgesGeom: THREE.BufferGeometry | null } | null,
    bakedPlacement: TransformState | null = null,
  ) {
    this.clearMesh();
    this.bakedPlacement = bakedPlacement;
    if (!data) {
      this.lastBounds = null;
      this.cleanYBounds = null;
      this.cleanXBounds = null;
      this.updateGroundAndShadowCamera();
      return;
    }

    let geom: THREE.BufferGeometry;
    let edgesGeom: THREE.BufferGeometry | null = null;
    let cleanY: number[] | null = null;
    let cleanX: number[] | null = null;

    if ("geom" in data) {
      geom = data.geom;
      edgesGeom = data.edgesGeom;
      cleanY = geom.userData.cleanYBounds || null;
      cleanX = geom.userData.cleanXBounds || null;
    } else {
      if (data.vertex_count === 0) {
        this.lastBounds = null;
        this.cleanYBounds = null;
        this.cleanXBounds = null;
        this.updateGroundAndShadowCamera();
        return;
      }
      cleanY = data.clean_y_bounds || null;
      cleanX = data.clean_x_bounds || null;

      geom = new THREE.BufferGeometry();
      geom.setAttribute("position", new THREE.BufferAttribute(new Float32Array(data.positions), 3));
      geom.setAttribute("normal",   new THREE.BufferAttribute(new Float32Array(data.normals),   3));
      geom.setAttribute("color",    new THREE.BufferAttribute(new Float32Array(data.colors),    4));
      if (data.progress && data.progress.length > 0) {
        geom.setAttribute("pathProgress", new THREE.BufferAttribute(new Float32Array(data.progress), 1));
      }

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

      if (cleanY) geom.userData.cleanYBounds = cleanY;
      if (cleanX) geom.userData.cleanXBounds = cleanX;
    }

    if (cleanY) {
      this.cleanYBounds = [cleanY[0], cleanY[1]];
    } else {
      this.cleanYBounds = null;
    }
    if (cleanX) {
      this.cleanXBounds = [cleanX[0], cleanX[1]];
    } else {
      this.cleanXBounds = null;
    }

    this.mesh = new THREE.Mesh(geom, this.material);
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.mesh.visible = (this.currentFemMode === 'scaffold') && !this.condHidesModel();

    // Custom depth & distance materials for shadow reveal
    const customDepthMat = new THREE.MeshDepthMaterial({
      depthPacking: THREE.RGBADepthPacking,
    });
    customDepthMat.onBeforeCompile = (shader) => this.injectShaderReveal(shader);
    this.mesh.customDepthMaterial = customDepthMat;

    const customDistanceMat = new THREE.MeshDistanceMaterial();
    customDistanceMat.onBeforeCompile = (shader) => this.injectShaderReveal(shader);
    this.mesh.customDistanceMaterial = customDistanceMat;

    this.modelGroup.add(this.mesh);

    if ("geom" in data) {
      if (edgesGeom && this.renderState.cad_edges) {
        this.edgeLines = new THREE.LineSegments(edgesGeom, this.edgeMaterial);
        this.edgeLines.renderOrder = 2;
        this.edgeLines.visible = (this.currentFemMode === 'scaffold');
        this.edgeLines.userData.threshold = this.renderState.cad_edge_threshold;
        this.modelGroup.add(this.edgeLines);
      }
    } else {
      this.rebuildEdgeLines(geom);
    }

    if (geom.boundingBox) {
      this.baseBounds = {
        min: geom.boundingBox.min.clone(),
        max: geom.boundingBox.max.clone(),
      };
    }
    this.applyModelTransform();
    if (this.currentScaffold) {
      this.setScaffold(this.currentScaffold);
    }
    this.setFemMode(this.currentFemMode);
    this.notifyMeshListeners();
  }

  // ── FEM field visualization host ───────────────────────────────────────────
  //
  // The FEM overlay (potential rainbow surface, J-vector glyphs, streamlines,
  // cut-plane) lives in its own group parented to `modelGroup`, so it inherits
  // the exact same world transform as the displayed scaffold and stays aligned.
  // Building/disposing the THREE objects is owned by `lib/femViz.ts`; this scene
  // only hosts the group and disposes its contents on clear.
  private femGroup: THREE.Group | null = null;
  private femFlow: { uniforms: { uTime: { value: number } } } | null = null;
  private femClipPlanes: THREE.Plane[] | null = null;
  /** Terminal-trim planes on the model (world space), shared with the overlay. */
  private trimClipPlanes: THREE.Plane[] | null = null;
  private femClipActive = false;
  private femClipSavedMat: THREE.Plane[] | null = null;
  private femClipSavedEdge: THREE.Plane[] | null = null;

  /** Replace the FEM overlay with `object` (or clear when `null`). */
  setFemOverlay(object: THREE.Object3D | null) {
    this.clearFemOverlay();
    if (!object) return;
    if (!this.femGroup) {
      this.femGroup = new THREE.Group();
      this.femGroup.name = "femOverlay";
      this.modelGroup.add(this.femGroup);
    }
    // Harden every overlay object: skip frustum culling (procedural geometry can
    // yield a NaN bounding sphere → render-time errors) and keep it out of the
    // shadow pass (avoids custom depth-material shader edge cases).
    object.traverse((o) => {
      const r = o as THREE.Mesh;
      r.frustumCulled = false;
      r.castShadow = false;
      r.receiveShadow = false;
    });
    this.femGroup.add(object);
    // Newly-built overlay materials inherit the current cut-plane clip.
    this.applyFemOverlayClip();
  }

  /** Register the animated-streamline flow uniforms (or clear with `null`). */
  setFemFlow(flow: { uniforms: { uTime: { value: number } } } | null) {
    this.femFlow = flow;
  }

  /**
   * Cut-plane clipping for FEM inspection: clips the scaffold model + the FEM
   * field overlay so the user can look *inside* the filaments.  The cut-plane
   * sample layer (points/vectors on the slice) is exempt so it stays visible.
   *
   * `local` is in model-local mm; we transform it through `modelGroup` so it
   * tracks the displayed model's rotation/placement.  `null` (or `bothHalves`)
   * removes the clip.  Note: while active this overrides any trim clipping on
   * the model material — FEM inspection is a separate viewing mode.
   */
  setFemClip(
    local: { axis: 0 | 1 | 2; position: number; invert: boolean; bothHalves: boolean } | null,
  ) {
    if (!local || local.bothHalves) {
      if (this.femClipActive) {
        this.material.clippingPlanes = this.femClipSavedMat;
        this.edgeMaterial.clippingPlanes = this.femClipSavedEdge;
        this.material.needsUpdate = true;
        this.edgeMaterial.needsUpdate = true;
        this.femClipActive = false;
        this.femClipSavedMat = null;
        this.femClipSavedEdge = null;
      }
      this.femClipPlanes = null;
      this.applyFemOverlayClip();
      return;
    }

    // Build the local clip plane.  Keep the half where coord ≤ position
    // (normal = −axis); invert flips to keep coord ≥ position.
    const nrm = new THREE.Vector3();
    nrm.setComponent(local.axis, local.invert ? 1 : -1);
    const constant = local.invert ? -local.position : local.position;
    const plane = new THREE.Plane(nrm, constant);
    this.modelGroup.updateMatrixWorld(true);
    plane.applyMatrix4(this.modelGroup.matrixWorld);
    this.femClipPlanes = [plane];

    if (!this.femClipActive) {
      this.femClipSavedMat = this.material.clippingPlanes ? [...this.material.clippingPlanes] : null;
      this.femClipSavedEdge = this.edgeMaterial.clippingPlanes
        ? [...this.edgeMaterial.clippingPlanes]
        : null;
      this.femClipActive = true;
    }
    this.material.clippingPlanes = this.femClipPlanes;
    this.edgeMaterial.clippingPlanes = this.femClipPlanes;
    this.material.needsUpdate = true;
    this.edgeMaterial.needsUpdate = true;
    this.applyFemOverlayClip();
  }

  /** The model geometry (segment-frame positions) for FEM field sampling. */
  getModelGeometry(): THREE.BufferGeometry | null {
    return this.mesh?.geometry ?? null;
  }

  /** Flat copy of model vertex positions in model-local (segment) coords. */
  getModelPositions(): Float32Array | null {
    const pos = this.mesh?.geometry.getAttribute("position");
    if (!pos) return null;
    return new Float32Array((pos.array as Float32Array).buffer.slice(0));
  }

  /** Fade the scaffold model so interior fields/streamlines are visible. */
  setModelOpacity(opacity: number) {
    this.material.transparent = opacity < 0.999;
    this.material.opacity = opacity;
    this.material.depthWrite = opacity >= 0.999;
    this.material.needsUpdate = true;
  }

  /** Fade the silver electrode meshes. */
  setElectrodeOpacity(opacity: number) {
    if (!this.electrodesGroup) return;
    this.electrodesGroup.traverse((o) => {
      const m = (o as any).material as THREE.Material | THREE.Material[] | undefined;
      if (!m) return;
      const apply = (mm: any) => {
        mm.transparent = opacity < 0.999;
        mm.opacity = opacity;
        mm.depthWrite = opacity >= 0.999;
        mm.needsUpdate = true;
      };
      if (Array.isArray(m)) m.forEach(apply);
      else apply(m);
    });
  }

  /**
   * Clip every overlay material except the slice by the terminal trim and the
   * inspection cut. The overlay colours a copy of the model geometry, so
   * without the trim planes its filaments ran on past the cut by d/2 and their
   * ends showed through the electrode plates.
   */
  private applyFemOverlayClip() {
    if (!this.femGroup) return;
    const planes = [...(this.trimClipPlanes ?? []), ...(this.femClipPlanes ?? [])];
    const clip = planes.length > 0 ? planes : null;
    this.femGroup.traverse((o) => {
      if (o.userData?.noClip) return;
      const m = (o as any).material as THREE.Material | THREE.Material[] | undefined;
      if (!m) return;
      const apply = (mm: THREE.Material) => {
        (mm as any).clippingPlanes = clip;
        mm.needsUpdate = true;
      };
      if (Array.isArray(m)) m.forEach(apply);
      else apply(m);
    });
  }

  /** Dispose and remove all FEM overlay geometry/materials. */
  clearFemOverlay() {
    if (!this.femGroup) return;
    this.femGroup.traverse((o) => {
      const mesh = o as THREE.Mesh | THREE.LineSegments | THREE.Points;
      const g = (mesh as any).geometry as THREE.BufferGeometry | undefined;
      if (g) g.dispose();
      const m = (mesh as any).material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(m)) m.forEach((mm) => mm.dispose());
      else if (m) m.dispose();
    });
    this.modelGroup.remove(this.femGroup);
    this.femGroup = null;
    this.femFlow = null;
  }

  // ── Conduction hints host ──────────────────────────────────────────────────
  //
  // The overlay authors everything in the part frame and parents itself to
  // the model group; the scene only hosts it, animates it and hands it the
  // label layer.  While its tinted clone stands in for the scaffold the plain
  // model is hidden so the two do not fight in the depth buffer.

  /** Install (or remove, with `null`) the conduction hint overlay. */
  setConductionOverlay(overlay: ConductionOverlay | null) {
    if (this.condOverlay === overlay) {
      this.syncConductionModel();
      return;
    }
    if (this.condOverlay) {
      this.modelGroup.remove(this.condOverlay.group);
      this.condOverlay.dispose();
    }
    this.condOverlay = overlay;
    if (overlay) {
      this.modelGroup.add(overlay.group);
      overlay.setLabelHost(this.condLabelHost);
    }
    this.syncConductionModel();
  }

  /** A part-frame point in world coordinates (the model group's placement). */
  modelToWorld(p: [number, number, number]): [number, number, number] {
    this.modelGroup.updateMatrixWorld(true);
    const v = new THREE.Vector3(p[0], p[1], p[2]).applyMatrix4(this.modelGroup.matrixWorld);
    return [v.x, v.y, v.z];
  }

  /** DOM element the conduction callouts live in (`null` on unmount). */
  setConductionLabelHost(el: HTMLElement | null) {
    this.condLabelHost = el;
    this.condOverlay?.setLabelHost(el);
  }

  /** Re-apply the model visibility after the overlay changed what it draws. */
  syncConductionModel() {
    if (this.mesh) {
      this.mesh.visible = this.currentFemMode === "scaffold" && !this.condHidesModel();
    }
  }

  private condHidesModel(): boolean {
    return !!this.condOverlay?.hidesModel;
  }

  /** Drawing-buffer pixels per model millimetre — the orthographic camera's
   *  scale times the pixel ratio, which is what `gl_PointSize` is measured in. */
  private pixelsPerMm(): number {
    const h = this.canvas?.clientHeight || 1;
    return (h * this.camera.zoom * this.renderer.getPixelRatio()) / (2 * this.orthoHalfH);
  }

  // ── ANSYS imported-field visualization host ─────────────────────────────────
  //
  // Independent of the FEM (own-solver) overlay above — lives in its own group
  // parented to `modelGroup` so an imported ANSYS point cloud lines up with the
  // scaffold even when no solver run has ever happened. Building/disposing the
  // THREE objects is owned by `lib/ansysViz.ts`; this scene only hosts the group.
  private ansysGroup: THREE.Group | null = null;
  private ansysClipPlanes: THREE.Plane[] | null = null;
  private ansysFlow: { uniforms: { uTime: { value: number } } } | null = null;

  /** Register the animated-streamline flow uniforms for the ANSYS overlay (or clear with `null`). */
  setAnsysFlow(flow: { uniforms: { uTime: { value: number } } } | null) {
    this.ansysFlow = flow;
  }

  /** Replace the ANSYS overlay with `object` (or clear when `null`). */
  setAnsysOverlay(object: THREE.Object3D | null) {
    this.clearAnsysOverlay();
    if (!object) return;
    if (!this.ansysGroup) {
      this.ansysGroup = new THREE.Group();
      this.ansysGroup.name = "ansysOverlay";
      this.modelGroup.add(this.ansysGroup);
    }
    object.traverse((o) => {
      const r = o as THREE.Mesh;
      r.frustumCulled = false;
      r.castShadow = false;
      r.receiveShadow = false;
    });
    this.ansysGroup.add(object);
    this.applyAnsysOverlayClip();
  }

  /** Cross-section clip for the ANSYS overlay only (model itself is untouched). */
  setAnsysClip(
    local: { axis: 0 | 1 | 2; position: number; invert: boolean; bothHalves: boolean } | null,
  ) {
    if (!local || local.bothHalves) {
      this.ansysClipPlanes = null;
      this.applyAnsysOverlayClip();
      return;
    }
    const nrm = new THREE.Vector3();
    nrm.setComponent(local.axis, local.invert ? 1 : -1);
    const constant = local.invert ? -local.position : local.position;
    const plane = new THREE.Plane(nrm, constant);
    this.modelGroup.updateMatrixWorld(true);
    plane.applyMatrix4(this.modelGroup.matrixWorld);
    this.ansysClipPlanes = [plane];
    this.applyAnsysOverlayClip();
  }

  /**
   * World-locked point sizes for the ANSYS scalar cloud.  The camera is
   * orthographic, and three.js's points shader treats PointsMaterial.size as
   * PIXELS when the projection is ortho (sizeAttenuation only applies to
   * perspective).  Builders store the desired world diameter in
   * `material.userData.worldSize`; this converts it to pixels from the
   * current frustum height every frame, so points scale naturally with zoom.
   */
  private updateAnsysPointSizes() {
    if (!this.ansysGroup || !this.canvas) return;
    const hPx = this.canvas.clientHeight || 1;
    const worldPerPx = (2 * this.orthoHalfH) / this.camera.zoom / hPx;
    if (!(worldPerPx > 0)) return;
    this.ansysGroup.traverse((o) => {
      const m = (o as any).material as THREE.PointsMaterial | undefined;
      if (m && (m as any).isPointsMaterial && m.userData.worldSize) {
        const px = m.userData.worldSize / worldPerPx;
        const clamped = Math.min(64, Math.max(1, px));
        if (Math.abs(m.size - clamped) > 0.1) m.size = clamped;
      }
    });
  }

  private applyAnsysOverlayClip() {
    if (!this.ansysGroup) return;
    this.ansysGroup.traverse((o) => {
      const m = (o as any).material as THREE.Material | THREE.Material[] | undefined;
      if (!m) return;
      const apply = (mm: THREE.Material) => {
        (mm as any).clippingPlanes = this.ansysClipPlanes;
        mm.needsUpdate = true;
      };
      if (Array.isArray(m)) m.forEach(apply);
      else apply(m);
    });
  }

  /** Dispose and remove all ANSYS overlay geometry/materials. */
  clearAnsysOverlay() {
    if (!this.ansysGroup) return;
    this.ansysGroup.traverse((o) => {
      const mesh = o as THREE.Mesh | THREE.LineSegments | THREE.Points;
      const g = (mesh as any).geometry as THREE.BufferGeometry | undefined;
      if (g) g.dispose();
      const m = (mesh as any).material as THREE.Material | THREE.Material[] | undefined;
      if (Array.isArray(m)) m.forEach((mm) => mm.dispose());
      else if (m) m.dispose();
    });
    this.modelGroup.remove(this.ansysGroup);
    this.ansysGroup = null;
    this.ansysFlow = null;
  }

  setMaterial(m: MaterialState) {
    this.activeMaterialColor = m.color;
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
    this.updateStencilCaps();
  }

  setTransform(t: TransformState) {
    console.log("[ThreeScene setTransform] called with:", t);
    this.transformState = t;
    this.applyModelTransform();
    if (this.currentScaffold) {
      this.setScaffold(this.currentScaffold);
    }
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

    if (r.grid_spacing) this.setGridSpacing(r.grid_spacing);
    this.keyLight.shadow.intensity = r.shadow_strength;
    this.keyLight.shadow.radius = 1 + r.shadow_softness * 6;
    this.keyLight.shadow.blurSamples = Math.round(4 + r.shadow_softness * 16);
    this.updateEnvironmentLighting(r.environment);
    this.updateGroundAndShadowCamera();
    if (environmentChanged) this.setEnvironment(r.environment);
    this.updateStencilCaps();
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
    if (this.simNozzleGroup) {
      this.modelGroup.matrix.makeTranslation(0, 0, this.substrateLift);
      this.modelGroup.matrixWorldNeedsUpdate = true;
      if (this.baseBounds) {
        this.lastBounds = {
          min: this.baseBounds.min.clone().add(new THREE.Vector3(0, 0, this.substrateLift)),
          max: this.baseBounds.max.clone().add(new THREE.Vector3(0, 0, this.substrateLift)),
        };
      } else {
        this.lastBounds = null;
      }
      this.updateGroundAndShadowCamera();
      return;
    }

    const bounds = this.baseBounds;
    if (!bounds) {
      this.modelGroup.matrix.identity();
      this.lastBounds = null;
      this.updateGroundAndShadowCamera();
      return;
    }

    // One implementation of "where does this placement put the part", shared
    // with the toolpath rewriter — see lib/partFrame.ts.  `place_on_bed` is what
    // lifts the model onto the substrate slab, so the lift rides with it.
    const box: PartBox3 = {
      min: [bounds.min.x, bounds.min.y, bounds.min.z],
      max: [bounds.max.x, bounds.max.y, bounds.max.z],
    };
    const placement = placementMatrix(this.transformState, box, { lift: this.substrateLift });
    this.modelGroup.matrix.fromArray(placement);
    this.modelGroup.matrixWorldNeedsUpdate = true;

    const placed = transformBox(placement, box);
    this.lastBounds = {
      min: new THREE.Vector3(...placed.min),
      max: new THREE.Vector3(...placed.max),
    };
    this.updateGroundAndShadowCamera();
  }

  // ── The part frame ─────────────────────────────────────────────────────────
  //
  // `L`, `W` and `H` belong to the part, not to the world: a quarter turn moves
  // the length onto another world axis without making it any less the length.
  // Everything that *names* a dimension measures here and maps out to draw.

  /** The uploaded geometry's own bounds, as a plain box. */
  private geometryBox(): PartBox3 | null {
    const b = this.baseBounds;
    if (!b) return null;
    return { min: [b.min.x, b.min.y, b.min.z], max: [b.max.x, b.max.y, b.max.z] };
  }

  /**
   * The placement baked into the uploaded geometry, plus the part-space envelope
   * it was baked from — `null` when the geometry already is in part space.
   *
   * The turn is undone to recover the part's own envelope, then the placement is
   * rebuilt so it maps that envelope back onto exactly the box we were handed.
   * Deriving it rather than trusting a remembered offset is what keeps the
   * recovered frame and the drawn geometry from drifting apart.
   */
  private bakedFrame(): { partBox: PartBox3; matrix: Mat4 } | null {
    const t = this.bakedPlacement;
    const geom = this.geometryBox();
    if (!t || !geom) return null;

    const rot = placementRotation(t);
    const partBox = transformBox(invertRigid(rot), geom);
    const pivot = boxCenter(partBox);
    const about = multiply(
      translation(pivot),
      multiply(rot, translation([-pivot[0], -pivot[1], -pivot[2]])),
    );
    const turned = transformBox(about, partBox);
    const offset: PartVec3 = [
      geom.min[0] - turned.min[0],
      geom.min[1] - turned.min[1],
      geom.min[2] - turned.min[2],
    ];
    return { partBox, matrix: multiply(translation(offset), about) };
  }

  /**
   * The part's own envelope (`box`, in part space: X = L, Y = W, Z = H) and the
   * part→world matrix that currently draws it.
   *
   * Callers that need to *label* a span — the 3-D callouts, the figure
   * annotations — build their anchors in `box` and push them through `matrix`.
   * Reading world bounds instead is what used to make a turned part report its
   * width as its length.
   */
  getPartFrame(): { box: PartBox3; matrix: Mat4 } | null {
    const geom = this.geometryBox();
    if (!geom) return null;
    const model = this.modelGroup.matrix.toArray() as Mat4;
    const baked = this.bakedFrame();
    return baked
      ? { box: baked.partBox, matrix: multiply(model, baked.matrix) }
      : { box: geom, matrix: model };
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

  private injectShaderReveal(shader: any) {
    shader.uniforms.uProgress = this.simProgressUniform;

    shader.vertexShader = shader.vertexShader.replace(
      "#include <common>",
      `
      #include <common>
      attribute float pathProgress;
      varying float vPathProgress;
      `
    );

    shader.vertexShader = shader.vertexShader.replace(
      "#include <begin_vertex>",
      `
      #include <begin_vertex>
      vPathProgress = pathProgress;
      `
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <common>",
      `
      #include <common>
      uniform float uProgress;
      varying float vPathProgress;
      `
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      "void main() {",
      `
      void main() {
        if (vPathProgress > uProgress) {
          discard;
        }
      `
    );

    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <dithering_fragment>",
      `
      #include <dithering_fragment>
      if (!gl_FrontFacing) {
        // Darken the back faces to make the inside of sliced tubes look solid!
        gl_FragColor.rgb = gl_FragColor.rgb * 0.24;
      }
      `
    );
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

  /** Set the reference grid line spacing (mm) — rebuilds only when it changes. */
  setGridSpacing(spacing: number) {
    if (Math.abs(spacing - this.gridSpacing) > 1e-6) this.rebuildGrid(spacing);
  }

  /** Rebuild the reference grid with a new line spacing (mm). */
  private rebuildGrid(spacing: number) {
    const clamped = Math.max(0.5, spacing);
    this.gridSpacing = clamped;
    const size = ThreeScene.GRID_SIZE;
    const divisions = Math.max(2, Math.round(size / clamped));

    this.gridGroup.remove(this.grid);
    this.grid.geometry.dispose();
    (this.grid.material as THREE.Material).dispose();

    this.grid = new THREE.GridHelper(
      size, divisions,
      this.theme === "dark" ? 0x3a4760 : 0x9aaac0,
      this.theme === "dark" ? 0x232a3a : 0xcad5e3,
    );
    (this.grid.material as THREE.Material).transparent = true;
    (this.grid.material as THREE.Material).opacity = 0.55;
    this.grid.rotation.x = Math.PI / 2; // XZ → XY (bed at Z = 0)
    this.grid.renderOrder = -1;
    this.gridGroup.add(this.grid);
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
    this.dimLayer.setTheme(theme);
    this.refreshDimensions();
  }

  // ── 3-D dimension annotations ──────────────────────────────────────────────

  /** DOM element the dimension labels are rendered into (`null` on unmount). */
  setDimensionLabelHost(el: HTMLElement | null) {
    this.dimLayer.setLabelHost(el);
    this.refreshDimensions();
  }

  /**
   * Visibility + options for the dimension overlay.  `sideLabel` translates a
   * face badge; keeping it a callback leaves i18n in the React layer.
   */
  setDimensions(
    opts: Dim3dOptions & { enabled: boolean; digits: number },
    sideLabel: (m: SideMarker) => string,
  ) {
    this.dimOpts = opts;
    this.dimSideLabel = sideLabel;
    this.dimLayer.setDigits(opts.digits);
    this.refreshDimensions();
  }

  /**
   * Rebuild the annotation set from the current scaffold and model bounds.
   *
   * Called whenever an input changes — parameters, options, theme, or a fresh
   * mesh — never from the render loop.
   */
  private refreshDimensions() {
    const s = this.currentScaffold;
    const opts = this.dimOpts;
    // The layer's own matrix carries whatever placement is already baked into
    // the geometry, so its contents are always authored in part space.
    const baked = this.bakedFrame();
    this.dimLayer.group.matrixAutoUpdate = false;
    this.dimLayer.group.matrix.fromArray(baked ? baked.matrix : IDENTITY4);
    this.dimLayer.group.matrixWorldNeedsUpdate = true;

    const frame = this.getPartFrame();
    if (!opts?.enabled || !s || !frame) {
      this.dimLayer.update([], [], () => "", false);
      return;
    }
    // The physical envelope in the part's own frame: the mesh bounds already are
    // the swept surface, and `getPartFrame` has undone any baked placement, so
    // X is the length, Y the width and Z the stack however the part is turned.
    const env: Box3Tuple = { lo: frame.box.min, hi: frame.box.max };
    const plates = s.electrodes_enabled ? planElectrodePlates(s, env) : [];
    const specs = buildDimensions(s, env, plates, opts);
    const sides = opts.sides ? buildSideMarkers(env) : [];
    this.dimLayer.update(specs, sides, this.dimSideLabel, true);
  }

  getMesh(): THREE.Mesh | null { return this.mesh; }
  getEdgeLines(): THREE.LineSegments | null { return this.edgeLines; }

  /** Returns the XY centre of the current model in world space, or null. */
  getModelCenter(): [number, number] | null {
    if (!this.lastBounds) return null;
    const cx = (this.lastBounds.min.x + this.lastBounds.max.x) * 0.5;
    const cy = (this.lastBounds.min.y + this.lastBounds.max.y) * 0.5;
    return [cx, cy];
  }

  /** Geometry publication figures draw instead of the tube preview (null = the preview). */
  setFigureSolids(geom: THREE.BufferGeometry | null) {
    if (geom !== this.figureSolids) {
      for (const g of this.figureCutCache.values()) g.dispose();
      this.figureCutCache.clear();
    }
    this.figureSolids = geom;
  }

  /**
   * Trim planes of a scaffold (part frame), placed exactly where the viewport
   * and the paper's model preparation put them: `trim_offset` in from the
   * physical terminal faces, i.e. through the axes of the outermost filaments.
   * `inside` keeps the lattice; each `outside` entry keeps one terminal unit
   * and says which way it moves off when the view is exploded.
   */
  private trimCuts(s: PShapeScaffoldParams): { inside: AxisCut[]; outside: { cuts: AxisCut[]; away: THREE.Vector3 }[] } {
    const yStart = this.cleanYBounds ? this.cleanYBounds[0] : (this.baseBounds ? this.baseBounds.min.y : 0);
    const yEnd = this.cleanYBounds ? this.cleanYBounds[1] : (this.baseBounds ? this.baseBounds.max.y : s.structure_width);
    const xStart = this.cleanXBounds ? this.cleanXBounds[0] : (this.baseBounds ? this.baseBounds.min.x : 0);
    const xEnd = this.cleanXBounds ? this.cleanXBounds[1] : (this.baseBounds ? this.baseBounds.max.x : s.structure_length);
    const off = s.trim_offset;
    const side = s.trim_side ?? "both";
    const has = {
      left: side === "both" || side === "left" || side === "all",
      right: side === "both" || side === "right" || side === "all",
      front: side === "both_x" || side === "front" || side === "all",
      back: side === "both_x" || side === "back" || side === "all",
    };
    const cut = {
      left: { axis: 1, at: yStart + off, keep: 1 } as AxisCut,
      right: { axis: 1, at: yEnd - off, keep: -1 } as AxisCut,
      front: { axis: 0, at: xStart + off, keep: 1 } as AxisCut,
      back: { axis: 0, at: xEnd - off, keep: -1 } as AxisCut,
    };
    const flip = (c: AxisCut): AxisCut => ({ ...c, keep: c.keep === 1 ? -1 : 1 });
    const inside: AxisCut[] = [];
    const outside: { cuts: AxisCut[]; away: THREE.Vector3 }[] = [];
    const yCuts = [has.left ? cut.left : null, has.right ? cut.right : null].filter((c): c is AxisCut => !!c);
    const xCuts = [has.front ? cut.front : null, has.back ? cut.back : null].filter((c): c is AxisCut => !!c);
    inside.push(...yCuts, ...xCuts);
    // As the viewport's exploded view does it: an end unit spans the other
    // axis only between that axis' trims.
    if (has.left) outside.push({ cuts: [flip(cut.left), ...xCuts], away: new THREE.Vector3(0, -1, 0) });
    if (has.right) outside.push({ cuts: [flip(cut.right), ...xCuts], away: new THREE.Vector3(0, 1, 0) });
    if (has.front) outside.push({ cuts: [flip(cut.front), ...yCuts], away: new THREE.Vector3(-1, 0, 0) });
    if (has.back) outside.push({ cuts: [flip(cut.back), ...yCuts], away: new THREE.Vector3(1, 0, 0) });
    return { inside, outside };
  }

  /** The figure bodies cut by `cuts` (and optionally thinned to some layers), cached. */
  private figureBodies(cuts: AxisCut[], select?: { key: string; keep: (b: BodyRange) => boolean }): THREE.BufferGeometry | null {
    const solids = this.figureSolids;
    if (!solids) return null;
    const k = JSON.stringify(cuts) + "|" + (select?.key ?? "");
    let g = this.figureCutCache.get(k);
    if (!g) {
      const t0 = performance.now();
      const r = cutBodies(solids, cuts, select?.keep);
      g = r.geometry;
      if (r.report.openLoops) console.warn(`figure cut: ${r.report.openLoops} open loop(s) of ${r.report.loops + r.report.openLoops}`);
      console.debug(`figure cut ${k}: ${(performance.now() - t0).toFixed(0)} ms, ${g.getAttribute("position").count / 3} triangles`);
      this.figureCutCache.set(k, g);
      while (this.figureCutCache.size > 6) {
        const first = this.figureCutCache.keys().next().value;
        if (first === undefined) break;
        this.figureCutCache.get(first)?.dispose();
        this.figureCutCache.delete(first);
      }
    }
    return g;
  }

  /** Choose how figure captures look: the publication style or the viewport as it is. */
  setFigureLook(look: FigureLook, palette: PaletteName = this.figurePaletteName) {
    this.figureLook = look;
    this.figurePaletteName = palette;
  }

  getFigureBounds(): { min: [number, number, number]; max: [number, number, number] } | null {
    if (!this.lastBounds) return null;
    return {
      min: [this.lastBounds.min.x, this.lastBounds.min.y, this.lastBounds.min.z],
      max: [this.lastBounds.max.x, this.lastBounds.max.y, this.lastBounds.max.z],
    };
  }

  /** Retrieve real-time Three.js GPU local clipping and stencil capping diagnostics. */
  getThreeClippingDiagnostics() {
    return {
      rendererLocalClippingEnabled: this.renderer ? this.renderer.localClippingEnabled : false,
      currentTab: this.currentTab,
      hasMesh: !!this.mesh,
      meshVertexCount: this.mesh && this.mesh.geometry ? this.mesh.geometry.attributes.position?.count ?? 0 : 0,
      materialClippingPlanesCount: this.material && this.material.clippingPlanes ? this.material.clippingPlanes.length : 0,
      materialNeedsUpdate: this.material ? this.material.needsUpdate : false,
      hasStencilCapsGroup: !!this.stencilCapsGroup,
      stencilCapsChildrenCount: this.stencilCapsGroup ? this.stencilCapsGroup.children.length : 0,
      hasTrimPlanesGroup: !!this.trimPlanesGroup,
      trimPlanesChildrenCount: this.trimPlanesGroup ? this.trimPlanesGroup.children.length : 0,
      cleanYBounds: this.cleanYBounds,
      cleanXBounds: this.cleanXBounds,
      currentScaffold: this.currentScaffold ? {
        trim_enabled: this.currentScaffold.trim_enabled,
        trim_applied: this.currentScaffold.trim_applied,
        trim_offset: this.currentScaffold.trim_offset,
        trim_side: this.currentScaffold.trim_side,
      } : null,
    };
  }

  /** Create an elegant procedural diagonal hatching texture for technical sliced view. */
  private createHatchingTexture(
    colorHex: string,
    stripeColor?: string,
    spacing = 16,
    thickness = 3.5
  ): THREE.CanvasTexture {
    const size = 128;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d")!;

    // Fill background with the base color
    ctx.fillStyle = colorHex;
    ctx.fillRect(0, 0, size, size);

    if (stripeColor !== "none") {
      // Darken the base color to draw rich, premium CAD-style hatching lines if stripeColor is not specified
      let sColor = stripeColor;
      if (!sColor) {
        const baseColor = new THREE.Color(colorHex);
        sColor = `#${baseColor.clone().multiplyScalar(0.78).getHexString()}`;
      }

      ctx.strokeStyle = sColor;
      ctx.lineWidth = thickness;
      ctx.lineCap = "round";

      // 45-degree diagonal stripes
      for (let i = -size; i < size * 2; i += spacing) {
        ctx.beginPath();
        ctx.moveTo(i, 0);
        ctx.lineTo(i + size, size);
        ctx.stroke();
      }
    }

    const texture = new THREE.CanvasTexture(canvas);
    texture.wrapS = THREE.RepeatWrapping;
    texture.wrapT = THREE.RepeatWrapping;
    return texture;
  }

  /** Frame the camera around the current model's bounding box. */
  fitToBounds() {
    if (!this.lastBounds) return;
    const center = new THREE.Vector3().addVectors(this.lastBounds.min, this.lastBounds.max).multiplyScalar(0.5);
    const size   = new THREE.Vector3().subVectors(this.lastBounds.max, this.lastBounds.min);
    // Half the bounding-sphere radius drives the ortho view height (+ padding).
    const radius = size.length() * 0.5;

    // Orthographic: the on-screen size is the frustum, not the distance.  We set
    // orthoHalfH to frame the model, reset zoom, and place the camera at a fixed
    // stand-off (only used for orbit pivot + near/far ordering).
    this.orthoHalfH = Math.max(radius * 1.15, 1);
    this.camera.zoom = 1;
    const aspect =
      this.canvas && this.canvas.parentElement
        ? this.canvas.parentElement.clientWidth / this.canvas.parentElement.clientHeight
        : 1;
    this.updateOrthoFrustum(aspect);

    // Keep the current viewing direction (or default to ISO).
    const dir = new THREE.Vector3().subVectors(this.camera.position, this.controls?.target ?? new THREE.Vector3()).normalize();
    if (dir.lengthSq() === 0) dir.set(1, -1, 1).normalize();
    const standoff = radius * 3 + 10;
    this.camera.position.copy(center).addScaledVector(dir, standoff);
    this.controls?.target.copy(center);
    this.controls?.update();
  }

  /**
   * Frame the camera on externally-supplied bounds (e.g. an imported ANSYS
   * dataset) when no scaffold model is currently loaded. If a model bounds
   * already exist, its framing takes priority and this is a no-op beyond the
   * usual `fitToBounds`.
   */
  frameExternalBounds(min: [number, number, number], max: [number, number, number]) {
    if (!this.lastBounds) {
      this.lastBounds = {
        min: new THREE.Vector3(min[0], min[1], min[2]),
        max: new THREE.Vector3(max[0], max[1], max[2]),
      };
    }
    this.fitToBounds();
  }

  /**
   * Render one frame and capture a small JPEG data-URL preview of the current
   * viewport.  Must render synchronously immediately before reading the canvas
   * because the WebGL context is created without `preserveDrawingBuffer`, so the
   * back-buffer is only valid right after a `render()` call (before compositing).
   */
  captureThumbnail(outW = 192, outH = 120): string | null {
    // The thumbnail crops the centre of the canvas: render it unshifted.
    this.noViewShift = true;
    this.resize();
    try {
      this.renderer.render(this.scene, this.camera);
      const src = this.renderer.domElement;
      const sw = src.width;
      const sh = src.height;
      if (!sw || !sh) return null;

      // Center-crop the (wide) viewport to the thumbnail's aspect ratio so the
      // model — framed/centred by fitToBounds — fills the card cleanly without
      // being sliced by the card's object-fit.  The full model stays visible
      // because it occupies the centre of the framed view.
      const targetAspect = outW / outH;
      let cropW = sw;
      let cropH = Math.round(sw / targetAspect);
      if (cropH > sh) {
        cropH = sh;
        cropW = Math.round(sh * targetAspect);
      }
      const cropX = Math.round((sw - cropW) / 2);
      const cropY = Math.round((sh - cropH) / 2);

      const off = document.createElement("canvas");
      off.width = outW;
      off.height = outH;
      const ctx = off.getContext("2d");
      if (!ctx) return null;
      // Fill with the scene background so transparent areas aren't black.
      ctx.fillStyle = this.theme === "dark" ? "#0b0b0f" : "#f5f5f7";
      ctx.fillRect(0, 0, outW, outH);
      ctx.drawImage(src, cropX, cropY, cropW, cropH, 0, 0, outW, outH);
      return off.toDataURL("image/jpeg", 0.78);
    } catch {
      return null;
    } finally {
      this.noViewShift = false;
      this.resize();
    }
  }

  // ── Publication figures ─────────────────────────────────────────────────────

  /**
   * Render the model to a transparent high-resolution PNG from a canonical
   * figure view, and return a projection function so the caller can overlay
   * vector SVG dimensions exactly on top of the raster.  Decorations (grid,
   * ground, substrate) are hidden so the figure shows only the part.
   */
  buildFigureView(
    view: "top" | "front" | "right" | "iso",
    w: number,
    h: number,
    options?: {
      layerCut?: number;
      /**
       * Assembly stages of a conduction model: "exploded" pulls the sacrificial
       * terminal units off the trimmed lattice, "trimmed" is the lattice alone,
       * "plates" puts the electrodes in front of the faces they will cover,
       * "final" is the model as solved.
       */
      assemblyMode?: "exploded" | "trimmed" | "plates" | "final";
      /** How far exploded parts stand off, mm (default 12). */
      explodeGap?: number;
      /**
       * Enclose the final assembly in the solver's air region: padding per part
       * axis as a fraction of the assembly size (the region of the paper models
       * is 0 along the current and 0.5 across it). "air" shows the region as a
       * wash, "insulation" its outer boundary; faces covered by an electrode are
       * left out of the boundary, since they carry the potentials instead.
       */
      domain?: {
        padding: [number, number, number];
        mode: "air" | "insulation";
        /**
         * The edges of the region (and of the insulation zones with it), drawn
         * in the render, where the model can hide them: front edges solid,
         * back edges dashed, and neither across the part standing in front of
         * them. A vector overlay cannot do that - it runs every edge over the
         * scaffold. Widths and dashes are fractions of the panel width, so
         * they print at the size the figure asks for.
         */
        edges?: { visibleFrac: number; hiddenFrac: number; dashFrac: number; gapFrac: number; hiddenOpacity?: number; color?: string };
        /**
         * The insulation panel: the region closed at both ends along the
         * current by electrical-insulation zones, as the paper's figure draws
         * them - solid slabs `thickness` mm thick outside the region, flush
         * with the terminals, covering them. Thickness 0 marks the region's two
         * end faces instead.
         */
        insulation?: { thickness: number };
      };
      /** Frame = radius x fit (default 1.42, room for dimension lines). */
      fit?: number;
      /**
       * Direction toward the viewer in the PART frame (x = L, y = W, z = H),
       * instead of the named view's own. A figure that has to show a given
       * face - the inlet terminal of a conduction model, say - asks for the
       * side it is on, whatever the part's placement on the bed.
       */
      viewDir?: [number, number, number];
      hatchColor?: string;
      hatchStripeColor?: string;
      hatchSpacing?: number;
      hatchThickness?: number;
      /**
       * Cut the body open at a plane for this render.
       *
       * A figure that says "the section was taken here" and shows an intact
       * body is asking the reader to take the position on trust. Cutting the
       * model at the same plane the section came from makes the two panels one
       * statement instead of two.
       *
       * `keep` names the side that survives, in world coordinates.
       */
      cutPlane?: {
        axis: 0 | 1 | 2;
        position: number;
        keep: "below" | "above";
        /**
         * Keep a slab of this total thickness centred on the plane, instead of
         * the whole half-space.
         *
         * A half-space is the right cut for the body panel: the model opened up,
         * so the reader can see where the plane sits. It is the wrong cut for a
         * section, because everything behind the plane is still in the picture,
         * and a scaffold seen through six remaining layers of arrows is a
         * thicket rather than a section. A solver plots its vectors *on* the
         * plane; a slab is how you say that to a renderer that only knows about
         * volumes.
         */
        slabMm?: number;
      };
      /**
       * Frame the camera explicitly instead of on the whole model.
       *
       * The default framing pads by a quarter of the model so dimension lines
       * have somewhere to go. That is right for a dimensioned drawing and wrong
       * for a section panel: a 15 x 5.4 mm body in a square frame ends up
       * occupying a fifth of the height, which both looks like the model has
       * been pushed into the distance and throws away four fifths of the
       * pixels — and those are exactly the pixels the detail circle then
       * magnifies. Giving the caller the frustum lets it ask for the model and
       * nothing else, and lets the detail circle ask for a *smaller* region at
       * the same resolution, which is a real magnification rather than an
       * enlargement of the same dots.
       */
      frame?: {
        /** World point at the centre of the frame. Defaults to the bounds centre. */
        center?: [number, number, number];
        /** Half-height of the orthographic frustum, mm. Width follows w/h. */
        halfH?: number;
      };
      /**
       * Extra part-frame content to render with the model for this capture only
       * (the conduction field), and whether it stands in for the model mesh.
       */
      overlay?: { object: THREE.Object3D; hideModel: boolean };
    },
  ): {
    png: string;
    width: number;
    height: number;
    bounds: { min: [number, number, number]; max: [number, number, number] };
    project: (p: [number, number, number]) => { x: number; y: number };
    /** Screen direction + depth of each world axis (depth>0 = toward viewer). */
    axes: Record<"x" | "y" | "z", { sx: number; sy: number; depth: number }>;
    /** Air region box (part frame) when a domain was asked for. */
    domainBox?: { min: [number, number, number]; max: [number, number, number] };
    /** Electrode boxes (part frame) as rendered, after any explode offset. */
    plateBoxes?: { min: [number, number, number]; max: [number, number, number]; label: string }[];
    /** Exploded assembly: sample points of each sacrificial unit as drawn (part
     *  frame, explode offset included), for callout anchors that land on material. */
    unitPoints?: [number, number, number][][];
    /** View direction (unit, toward the viewer), world frame. */
    viewDir?: [number, number, number];
    /** The frame used (pass back as options.frame to draw another view at the same scale). */
    frameUsed?: { center: [number, number, number]; halfH: number };
    /** Insulation zones (part frame) when the insulation panel drew them. */
    insulationBoxes?: { min: [number, number, number]; max: [number, number, number] }[];
  } | null {
    const b = this.lastBounds;
    if (!b) return null;

    const s = this.currentScaffold;
    // A publication figure shows the B-rep bodies, closed, so that trim cuts and
    // their caps are clean; everything below that reads this.mesh.geometry
    // (trim caps, exploded end units) works on them for this one capture.
    const previewGeom = this.figureLook === "publication" && this.figureSolids && this.mesh ? this.mesh.geometry : null;
    if (previewGeom) this.mesh!.geometry = this.figureSolids!;
    // Publication figures draw cut bodies as real geometry (figureCut.ts); the
    // GPU-trimmed preview and its stencil caps sit out the capture.
    const pubBodies = this.figureLook === "publication" && !!this.figureSolids && !options?.overlay && !options?.cutPlane;
    const benched: THREE.Object3D[] = [];
    const bench = (o: THREE.Object3D | null) => {
      if (o && o.visible) {
        o.visible = false;
        benched.push(o);
      }
    };
    // Bodies are real geometry: their stand-in material must not bring along
    // the preview's clipping planes (the look copies them from it).
    const bodyStandIn = new THREE.MeshStandardMaterial();
    const oldClippingPlanes = this.material.clippingPlanes ? [...this.material.clippingPlanes] : null;
    const oldEdgeClippingPlanes = this.edgeMaterial.clippingPlanes ? [...this.edgeMaterial.clippingPlanes] : null;

    let oldDepthClippingPlanes: THREE.Plane[] | null = null;
    let oldDistanceClippingPlanes: THREE.Plane[] | null = null;
    if (this.mesh) {
      if (this.mesh.customDepthMaterial) {
        oldDepthClippingPlanes = this.mesh.customDepthMaterial.clippingPlanes ? [...this.mesh.customDepthMaterial.clippingPlanes] : null;
      }
      if (this.mesh.customDistanceMaterial) {
        oldDistanceClippingPlanes = this.mesh.customDistanceMaterial.clippingPlanes ? [...this.mesh.customDistanceMaterial.clippingPlanes] : null;
      }
    }

    const tempObjects: THREE.Object3D[] = [];
    const unitPoints: [number, number, number][][] = [];
    const tempMaterials: THREE.Material[] = [];
    const tempGeometries: THREE.BufferGeometry[] = [];
    let figureAnsysClip: THREE.Plane[] | null = null;
    let cutApplied = false;

    this.tempHatchColor = options?.hatchColor;
    this.tempHatchStripeColor = options?.hatchStripeColor;
    this.tempHatchSpacing = options?.hatchSpacing;
    this.tempHatchThickness = options?.hatchThickness;

    const overlay = options?.overlay;
    const meshWasVisible = this.mesh ? this.mesh.visible : false;
    if (overlay) {
      this.modelGroup.add(overlay.object);
      if (this.mesh) this.mesh.visible = !overlay.hideModel;
    }

    try {
      if (options?.cutPlane) {
        const { axis, position, keep, slabMm } = options.cutPlane;
        // The plane is expressed in world millimetres; the model group carries
        // its own placement transform, so the planes have to travel with it.
        this.modelGroup.updateMatrixWorld(true);
        const half = slabMm && slabMm > 0 ? slabMm / 2 : 0;
        const makePlane = (sign: -1 | 1, at: number) => {
          const nrm = new THREE.Vector3();
          nrm.setComponent(axis, sign);
          const pl = new THREE.Plane(nrm, sign < 0 ? at : -at);
          pl.applyMatrix4(this.modelGroup.matrixWorld);
          return pl;
        };
        // A slab is two opposed half-spaces; a cut is one.
        const cutPlanes = half > 0
          ? [makePlane(-1, position + half), makePlane(1, position - half)]
          : [makePlane(keep === "below" ? -1 : 1, position)];

        const withCut = [...(this.material.clippingPlanes ?? []), ...cutPlanes];
        this.material.clippingPlanes = withCut;
        this.material.needsUpdate = true;
        this.edgeMaterial.clippingPlanes = withCut;
        this.edgeMaterial.needsUpdate = true;
        if (this.mesh?.customDepthMaterial) {
          this.mesh.customDepthMaterial.clippingPlanes = withCut;
          this.mesh.customDepthMaterial.needsUpdate = true;
        }
        if (this.mesh?.customDistanceMaterial) {
          this.mesh.customDistanceMaterial.clippingPlanes = withCut;
          this.mesh.customDistanceMaterial.needsUpdate = true;
        }
        // The field overlay has to be cut too, or the arrows go on hanging in
        // the air where the body they belong to has been removed.
        figureAnsysClip = this.ansysClipPlanes;
        this.ansysClipPlanes = [...(figureAnsysClip ?? []), ...cutPlanes];
        this.applyAnsysOverlayClip();
        cutApplied = true;
      }

      if (options?.layerCut !== undefined && s && this.baseBounds) {
        const zMin = this.baseBounds.min.z;
        const filament_diameter = s.filament_diameter;
        const layer_spacing = s.layer_spacing;
        const zMax = zMin + layer_spacing * (options.layerCut - 1) + filament_diameter * 1.05;
        const zClipPlane = new THREE.Plane(new THREE.Vector3(0, 0, -1), zMax);
        zClipPlane.applyMatrix4(this.modelGroup.matrix);

        const basePlanes = this.material.clippingPlanes || [];
        const combinedPlanes = [...basePlanes, zClipPlane];

        this.material.clippingPlanes = combinedPlanes;
        this.material.needsUpdate = true;
        this.edgeMaterial.clippingPlanes = combinedPlanes;
        this.edgeMaterial.needsUpdate = true;

        if (this.mesh) {
          if (this.mesh.customDepthMaterial) {
            this.mesh.customDepthMaterial.clippingPlanes = combinedPlanes;
            this.mesh.customDepthMaterial.needsUpdate = true;
          }
          if (this.mesh.customDistanceMaterial) {
            this.mesh.customDistanceMaterial.clippingPlanes = combinedPlanes;
            this.mesh.customDistanceMaterial.needsUpdate = true;
          }
        }
      }

      if (pubBodies && options?.assemblyMode === undefined) {
        // Trimmed in the viewport, or thinned to the first layers: cut or pick
        // bodies instead of clipping the preview.
        const trimmed = !!(s && s.trim_enabled && s.trim_applied);
        const cuts = trimmed && s ? this.trimCuts(s).inside : [];
        let select: { key: string; keep: (b: BodyRange) => boolean } | undefined;
        if (options?.layerCut !== undefined && s && this.baseBounds) {
          const zTop = this.baseBounds.min.z + s.filament_diameter / 2 + s.layer_spacing * (options.layerCut - 0.5);
          select = { key: `layers<${zTop.toFixed(5)}`, keep: (b) => b.zAxis < zTop };
        }
        if (cuts.length || select) {
          const g = this.figureBodies(cuts, select);
          if (g) {
            const m = new THREE.Mesh(g, bodyStandIn);
            m.userData.figRole = "body";
            this.modelGroup.add(m);
            tempObjects.push(m);
            bench(this.mesh);
            bench(this.stencilCapsGroup);
          }
        }
      }

      if (options?.assemblyMode !== undefined && s && pubBodies) {
        // The model preparation of the paper, step by step, on real bodies:
        // "exploded" - the lattice cut through the axes of its outermost
        // filaments, the sacrificial terminal units pulled off; "trimmed" - the
        // lattice alone; "plates" - the silver plates in front of the faces
        // they will cover; "final" - the model as solved, plates in the zones
        // the units vacated, the lattice ending exactly in the plate planes.
        const mode = options.assemblyMode;
        const t = { ...s, trim_applied: true, trim_enabled: true };
        if (!s.trim_enabled && t.trim_offset <= 1e-4) t.trim_offset = 2.0;
        t.electrodes_enabled = mode === "final" || mode === "plates";
        this.setScaffold(t);
        bench(this.mesh);
        bench(this.stencilCapsGroup);
        const { inside, outside } = this.trimCuts(t);
        const addBody = (g: THREE.BufferGeometry | null, shift?: THREE.Vector3, role: FigureRole = "body") => {
          if (!g) return;
          const m = new THREE.Mesh(g, bodyStandIn);
          m.userData.figRole = role;
          if (shift) m.position.copy(shift);
          this.modelGroup.add(m);
          tempObjects.push(m);
        };
        addBody(this.figureBodies(inside));
        if (mode === "exploded") {
          const d = options.explodeGap ?? 12;
          // The units that come off are the one warm accent, as the text of
          // a paper describes them ("highlighted in orange").
          for (const o of outside) {
            const g = this.figureBodies(o.cuts);
            const shift = o.away.clone().multiplyScalar(d);
            addBody(g, shift, "sacrificialBody");
            if (g) {
              const pa = g.getAttribute("position").array as ArrayLike<number>;
              const n = pa.length / 3;
              const step = Math.max(1, Math.floor(n / 6000));
              const pts: [number, number, number][] = [];
              for (let i = 0; i < n; i += step) pts.push([pa[3 * i] + shift.x, pa[3 * i + 1] + shift.y, pa[3 * i + 2] + shift.z]);
              unitPoints.push(pts);
            }
          }
        }
        if (mode === "plates" && this.electrodesGroup && this.baseBounds) {
          const gap = options.explodeGap ?? 12;
          const ax = ({ x: 0, y: 1, z: 2 } as const)[t.electrode_axis ?? "y"] ?? 1;
          const mid = (this.baseBounds.min.getComponent(ax) + this.baseBounds.max.getComponent(ax)) / 2;
          for (const c of this.electrodesGroup.children) {
            const at = c.position.getComponent(ax);
            c.position.setComponent(ax, at + Math.sign(at - mid) * gap);
          }
        }
      } else if (options?.assemblyMode !== undefined && s) {
        const tempScaffoldParams = { ...s };
        tempScaffoldParams.trim_applied = true;
        if (!tempScaffoldParams.trim_enabled) {
          tempScaffoldParams.trim_enabled = true;
          if (tempScaffoldParams.trim_offset <= 1e-4) {
            tempScaffoldParams.trim_offset = 2.0;
          }
        }

        if (options.assemblyMode === "exploded") {
          tempScaffoldParams.electrodes_enabled = false;
          this.setScaffold(tempScaffoldParams);

          if (this.mesh) {
            const d = options.explodeGap ?? 12; // stand-off of the sacrificial units, mm

            const yStart = this.cleanYBounds ? this.cleanYBounds[0] : (this.baseBounds ? this.baseBounds.min.y : 0);
            const yEnd = this.cleanYBounds ? this.cleanYBounds[1] : (this.baseBounds ? this.baseBounds.max.y : s.structure_width);
            const xStart = this.cleanXBounds ? this.cleanXBounds[0] : (this.baseBounds ? this.baseBounds.min.x : 0);
            const xEnd = this.cleanXBounds ? this.cleanXBounds[1] : (this.baseBounds ? this.baseBounds.max.x : s.structure_length);

            const offset = tempScaffoldParams.trim_offset;
            const yMin = yStart + offset;
            const yMax = yEnd - offset;
            const xMin = xStart + offset;
            const xMax = xEnd - offset;

            const trimSide = tempScaffoldParams.trim_side ?? "both";
            const hasLeftY = trimSide === "both" || trimSide === "left" || trimSide === "all";
            const hasRightY = trimSide === "both" || trimSide === "right" || trimSide === "all";
            const hasFrontX = trimSide === "both_x" || trimSide === "front" || trimSide === "all";
            const hasBackX = trimSide === "both_x" || trimSide === "back" || trimSide === "all";

            const baseMat = this.material;
            const baseEdgeMat = this.edgeMaterial;

            const length = (this.baseBounds
              ? (this.baseBounds.max.x - this.baseBounds.min.x)
              : s.structure_length) + 10;
            const width = (this.baseBounds
              ? (this.baseBounds.max.y - this.baseBounds.min.y)
              : s.structure_width) + 10;
            const height = (this.baseBounds
              ? (this.baseBounds.max.z - this.baseBounds.min.z)
              : s.layer_spacing * (s.layer_count - 1) + s.filament_diameter) + 5;

            const centerX = this.baseBounds
              ? (this.baseBounds.min.x + this.baseBounds.max.x) / 2
              : length / 2;
            const centerY = this.baseBounds
              ? (this.baseBounds.min.y + this.baseBounds.max.y) / 2
              : width / 2;
            const centerZ = this.baseBounds
              ? (this.baseBounds.min.z + this.baseBounds.max.z) / 2
              : height / 2;

            const planeGeomY = new THREE.PlaneGeometry(length, height);
            const planeGeomX = new THREE.PlaneGeometry(height, width); // rotation.y = π/2 maps local x → z, local y → y
            tempGeometries.push(planeGeomY, planeGeomX);

            let baseOrder = 100;

            const baseColor = this.tempHatchColor || this.activeMaterialColor;
            const stripeColor = this.tempHatchStripeColor;
            const spacing = this.tempHatchSpacing ?? 16;
            const thickness = this.tempHatchThickness ?? 3.5;

            const addBorderWithCaps = (
              translation: THREE.Vector3,
              cutPlane: THREE.Plane,
              otherPlanes: THREE.Plane[],
              geomType: "Y" | "X",
              shiftedCapCoord: number
            ) => {
              const mat = baseMat.clone();
              const planes = [cutPlane, ...otherPlanes];
              mat.clippingPlanes = planes;
              tempMaterials.push(mat);

              const bm = new THREE.Mesh(this.mesh!.geometry, mat);
              bm.userData.figRole = "sacrificial";
              bm.position.copy(translation);
              bm.castShadow = true;
              bm.receiveShadow = true;
              this.modelGroup.add(bm);
              tempObjects.push(bm);

              if (this.edgeLines && this.edgeLines.visible) {
                const edgeMat = baseEdgeMat.clone();
                edgeMat.clippingPlanes = planes;
                tempMaterials.push(edgeMat);

                const bel = new THREE.LineSegments(this.edgeLines.geometry, edgeMat);
                bel.userData.figRole = "edges";
                bel.position.copy(translation);
                this.modelGroup.add(bel);
                tempObjects.push(bel);
              }

              // Stencil passes for caps
              const matBack = new THREE.MeshBasicMaterial({
                depthWrite: false,
                depthTest: false,
                colorWrite: false,
                stencilWrite: true,
                stencilFunc: THREE.AlwaysStencilFunc,
                stencilFail: THREE.IncrementWrapStencilOp,
                stencilZFail: THREE.IncrementWrapStencilOp,
                stencilZPass: THREE.IncrementWrapStencilOp,
                clippingPlanes: [cutPlane],
                side: THREE.BackSide,
              });

              const matFront = new THREE.MeshBasicMaterial({
                depthWrite: false,
                depthTest: false,
                colorWrite: false,
                stencilWrite: true,
                stencilFunc: THREE.AlwaysStencilFunc,
                stencilFail: THREE.DecrementWrapStencilOp,
                stencilZFail: THREE.DecrementWrapStencilOp,
                stencilZPass: THREE.DecrementWrapStencilOp,
                clippingPlanes: [cutPlane],
                side: THREE.FrontSide,
              });

              tempMaterials.push(matBack, matFront);

              const stencilMeshBack = new THREE.Mesh(this.mesh!.geometry, matBack);
              stencilMeshBack.position.copy(translation);
              stencilMeshBack.renderOrder = baseOrder;

              const stencilMeshFront = new THREE.Mesh(this.mesh!.geometry, matFront);
              stencilMeshFront.position.copy(translation);
              stencilMeshFront.renderOrder = baseOrder;
              stencilMeshBack.userData.figRole = "helper";
              stencilMeshFront.userData.figRole = "helper";

              this.modelGroup.add(stencilMeshBack);
              this.modelGroup.add(stencilMeshFront);
              tempObjects.push(stencilMeshBack, stencilMeshFront);

              const hatchTex = this.createHatchingTexture(baseColor, stripeColor, spacing, thickness);
              const textRepeatX = geomType === "Y" ? length * 0.15 : width * 0.15;
              const textRepeatY = height * 0.15;
              hatchTex.repeat.set(textRepeatX, textRepeatY);

              const capMat = new THREE.MeshPhysicalMaterial({
                color: new THREE.Color(baseColor),
                map: hatchTex,
                roughness: this.material.roughness,
                metalness: this.material.metalness,
                clearcoat: this.material.clearcoat,
                clearcoatRoughness: this.material.clearcoatRoughness,
                sheen: this.material.sheen,
                sheenRoughness: this.material.sheenRoughness,
                sheenColor: this.material.sheenColor ? this.material.sheenColor.clone() : undefined,
                envMapIntensity: this.material.envMapIntensity,
                side: THREE.DoubleSide,
                clippingPlanes: otherPlanes,
                stencilWrite: true,
                stencilFunc: THREE.NotEqualStencilFunc,
                stencilRef: 0,
                stencilFail: THREE.ReplaceStencilOp,
                stencilZFail: THREE.ReplaceStencilOp,
                stencilZPass: THREE.ReplaceStencilOp,
                polygonOffset: true,
                polygonOffsetFactor: -1.0,
                polygonOffsetUnits: -1.0,
              });
              tempMaterials.push(capMat);

              let capMesh: THREE.Mesh;
              if (geomType === "Y") {
                capMesh = new THREE.Mesh(planeGeomY, capMat);
                capMesh.rotation.x = Math.PI / 2;
                capMesh.position.set(centerX, shiftedCapCoord, centerZ);
              } else {
                capMesh = new THREE.Mesh(planeGeomX, capMat);
                capMesh.rotation.y = Math.PI / 2;
                capMesh.position.set(shiftedCapCoord, centerY, centerZ);
              }

              capMesh.renderOrder = baseOrder + 1;
              capMesh.userData.figRole = "sacrificialCap";
              this.modelGroup.add(capMesh);
              tempObjects.push(capMesh);

              baseOrder += 2;
            };

            const corePlanesMap: Record<string, THREE.Plane> = {};
            if (hasLeftY) {
              const p = new THREE.Plane(new THREE.Vector3(0, 1, 0), -yMin);
              p.applyMatrix4(this.modelGroup.matrix);
              corePlanesMap.left = p;
            }
            if (hasRightY) {
              const p = new THREE.Plane(new THREE.Vector3(0, -1, 0), yMax);
              p.applyMatrix4(this.modelGroup.matrix);
              corePlanesMap.right = p;
            }
            if (hasFrontX) {
              const p = new THREE.Plane(new THREE.Vector3(1, 0, 0), -xMin);
              p.applyMatrix4(this.modelGroup.matrix);
              corePlanesMap.front = p;
            }
            if (hasBackX) {
              const p = new THREE.Plane(new THREE.Vector3(-1, 0, 0), xMax);
              p.applyMatrix4(this.modelGroup.matrix);
              corePlanesMap.back = p;
            }

            if (hasLeftY) {
              const pCut = new THREE.Plane(new THREE.Vector3(0, -1, 0), yMin - d);
              pCut.applyMatrix4(this.modelGroup.matrix);
              const others: THREE.Plane[] = [];
              if (hasFrontX) others.push(corePlanesMap.front);
              if (hasBackX) others.push(corePlanesMap.back);
              addBorderWithCaps(new THREE.Vector3(0, -d, 0), pCut, others, "Y", yMin - d);
            }

            if (hasRightY) {
              const pCut = new THREE.Plane(new THREE.Vector3(0, 1, 0), -yMax - d);
              pCut.applyMatrix4(this.modelGroup.matrix);
              const others: THREE.Plane[] = [];
              if (hasFrontX) others.push(corePlanesMap.front);
              if (hasBackX) others.push(corePlanesMap.back);
              addBorderWithCaps(new THREE.Vector3(0, d, 0), pCut, others, "Y", yMax + d);
            }

            if (hasFrontX) {
              const pCut = new THREE.Plane(new THREE.Vector3(-1, 0, 0), xMin - d);
              pCut.applyMatrix4(this.modelGroup.matrix);
              const others: THREE.Plane[] = [];
              if (hasLeftY) others.push(corePlanesMap.left);
              if (hasRightY) others.push(corePlanesMap.right);
              addBorderWithCaps(new THREE.Vector3(-d, 0, 0), pCut, others, "X", xMin - d);
            }

            if (hasBackX) {
              const pCut = new THREE.Plane(new THREE.Vector3(1, 0, 0), -xMax - d);
              pCut.applyMatrix4(this.modelGroup.matrix);
              const others: THREE.Plane[] = [];
              if (hasLeftY) others.push(corePlanesMap.left);
              if (hasRightY) others.push(corePlanesMap.right);
              addBorderWithCaps(new THREE.Vector3(d, 0, 0), pCut, others, "X", xMax + d);
            }
          }
        } else if (options.assemblyMode === "trimmed") {
          tempScaffoldParams.electrodes_enabled = false;
          this.setScaffold(tempScaffoldParams);
        } else if (options.assemblyMode === "final" || options.assemblyMode === "plates") {
          tempScaffoldParams.electrodes_enabled = true;
          this.setScaffold(tempScaffoldParams);
          if (options.assemblyMode === "plates" && this.electrodesGroup && this.baseBounds) {
            // Each plate backs away from the face it covers, along the plate normal.
            const gap = options.explodeGap ?? 12;
            const ax = ({ x: 0, y: 1, z: 2 } as const)[tempScaffoldParams.electrode_axis ?? "y"] ?? 1;
            const mid = (this.baseBounds.min.getComponent(ax) + this.baseBounds.max.getComponent(ax)) / 2;
            for (const c of this.electrodesGroup.children) {
              const at = c.position.getComponent(ax);
              c.position.setComponent(ax, at + Math.sign(at - mid) * gap);
            }
          }
        }
      }

      // Electrode boxes as they will be drawn (part frame).
      const plateBoxes: { min: [number, number, number]; max: [number, number, number]; label: string }[] = [];
      if (this.electrodesGroup) {
        for (const c of this.electrodesGroup.children) {
          const m = c as THREE.Mesh;
          if (!m.isMesh) continue;
          m.geometry.computeBoundingBox();
          const bb = m.geometry.boundingBox!.clone().translate(m.position);
          plateBoxes.push({ min: [bb.min.x, bb.min.y, bb.min.z], max: [bb.max.x, bb.max.y, bb.max.z], label: m.name });
        }
      }

      let domainBox: { min: [number, number, number]; max: [number, number, number] } | undefined;
      const insulationBoxes: { min: [number, number, number]; max: [number, number, number] }[] = [];
      if (options?.domain && s && this.baseBounds) {
        const env = new THREE.Box3(this.baseBounds.min.clone(), this.baseBounds.max.clone());
        if (this.cleanXBounds) { env.min.x = this.cleanXBounds[0]; env.max.x = this.cleanXBounds[1]; }
        if (this.cleanYBounds) { env.min.y = this.cleanYBounds[0]; env.max.y = this.cleanYBounds[1]; }
        for (const pb of plateBoxes) env.union(new THREE.Box3(new THREE.Vector3(...pb.min), new THREE.Vector3(...pb.max)));
        const size = env.getSize(new THREE.Vector3());
        const pad = options.domain.padding;
        const lo = [env.min.x - pad[0] * size.x, env.min.y - pad[1] * size.y, env.min.z - pad[2] * size.z] as [number, number, number];
        const hi = [env.max.x + pad[0] * size.x, env.max.y + pad[1] * size.y, env.max.z + pad[2] * size.z] as [number, number, number];
        domainBox = { min: lo, max: hi };
        const pal = FIGURE_PALETTES[this.figurePaletteName];
        // Both panels show the same region, washed as air. The insulation panel
        // closes it at both ends along the current with the insulation zones
        // (solid slabs outside it, flush with the terminals); with no
        // thickness it marks the region's two end faces instead.
        const insulation = options.domain.mode === "insulation";
        const insOpt = options.domain.insulation;
        const slabT = insulation ? Math.max(0, insOpt?.thickness ?? 0) : 0;
        const along = ({ x: 0, y: 1, z: 2 } as const)[s.electrode_axis ?? "y"] ?? 1;
        const airMat = makeWashMaterial(pal.air, 0.13);
        const insMat = makeWashMaterial(pal.boundary, 0.22);
        // An insulation zone reads as a solid block: only the faces turned to
        // the reader are washed (one layer each, no overlap inside a block),
        // its end faces lighter than its sides, which gives it its thickness.
        const zoneCap = makeWashMaterial(pal.boundary, 0.26);
        const zoneSide = makeWashMaterial(pal.boundary, 0.4);
        zoneCap.side = THREE.FrontSide;
        zoneSide.side = THREE.FrontSide;
        tempMaterials.push(airMat, insMat, zoneCap, zoneSide);
        // Terminal outline: the plates' corners are rounded about their normal.
        const cornerR = (s.electrode_corner_mode ?? "corners") === "corners" ? Math.max(0, s.electrode_corner_radius ?? 0) : 0;
        const roundedRect = (path: THREE.Path, x0: number, y0: number, x1: number, y1: number, r: number) => {
          const rr = Math.min(r, (x1 - x0) / 2, (y1 - y0) / 2);
          if (rr <= 1e-4) {
            path.moveTo(x0, y0);
            path.lineTo(x0, y1);
            path.lineTo(x1, y1);
            path.lineTo(x1, y0);
            path.closePath();
            return;
          }
          // Clockwise, opposite to the outer contour, as a hole must run.
          path.moveTo(x0 + rr, y0);
          path.absarc(x0 + rr, y0 + rr, rr, -Math.PI / 2, -Math.PI, true);
          path.lineTo(x0, y1 - rr);
          path.absarc(x0 + rr, y1 - rr, rr, Math.PI, Math.PI / 2, true);
          path.lineTo(x1 - rr, y1);
          path.absarc(x1 - rr, y1 - rr, rr, Math.PI / 2, 0, true);
          path.lineTo(x1, y0 + rr);
          path.absarc(x1 - rr, y0 + rr, rr, 0, -Math.PI / 2, true);
          path.closePath();
        };
        const eps = 1e-3;
        for (let a = 0; a < 3; a++) {
          const b = (a + 1) % 3;
          const c = (a + 2) % 3;
          // Where the insulation zones close the region, its end faces are the
          // zones' own inner faces.
          if (slabT > 0 && a === along) continue;
          for (const side of [0, 1] as const) {
            const plane = side === 0 ? lo[a] : hi[a];
            const shape = new THREE.Shape();
            shape.moveTo(lo[b], lo[c]);
            shape.lineTo(hi[b], lo[c]);
            shape.lineTo(hi[b], hi[c]);
            shape.lineTo(lo[b], hi[c]);
            shape.closePath();
            // A plate whose outer face lies on this face of the region: that part
            // of the boundary is the terminal, neither air nor insulation.
            for (const pb of plateBoxes) {
              const face = side === 0 ? pb.min[a] : pb.max[a];
              if (Math.abs(face - plane) > 0.02) continue;
              const hole = new THREE.Path();
              roundedRect(hole, pb.min[b], pb.min[c], pb.max[b], pb.max[c], a === along ? cornerR : 0);
              shape.holes.push(hole);
            }
            const geom = new THREE.ShapeGeometry(shape, 24);
            const basis = new THREE.Matrix4().makeBasis(AXIS_BASIS[b], AXIS_BASIS[c], AXIS_BASIS[a]);
            geom.applyMatrix4(basis);
            // Placed at its own centre, so the translucent faces are sorted
            // back to front and their tints mix the same way in every export.
            const centre = new THREE.Vector3();
            centre.setComponent(a, plane + (side === 0 ? -eps : eps));
            centre.setComponent(b, (lo[b] + hi[b]) / 2);
            centre.setComponent(c, (lo[c] + hi[c]) / 2);
            const shift = new THREE.Vector3();
            shift.setComponent(a, plane + (side === 0 ? -eps : eps));
            geom.translate(shift.x - centre.x, shift.y - centre.y, shift.z - centre.z);
            tempGeometries.push(geom);
            const marked = insulation && slabT <= 0 && a === along;
            const face = new THREE.Mesh(geom, marked ? insMat : airMat);
            face.position.copy(centre);
            face.userData.figRole = marked ? "boundary" : "air";
            face.renderOrder = 50;
            this.modelGroup.add(face);
            tempObjects.push(face);
          }
        }
        if (slabT > 0) {
          const b = (along + 1) % 3;
          const c = (along + 2) % 3;
          for (const side of [0, 1] as const) {
            const plane = side === 0 ? lo[along] : hi[along];
            // A solid slab: two end faces and four sides, wound outward, so
            // only the faces turned to the reader are washed. The inner end
            // face is flush with the terminal, which the zone covers.
            const a0 = side === 0 ? plane - slabT : plane;
            const a1 = a0 + slabT;
            const zone = new THREE.Group();
            const corner = (bv: number, cv: number, av: number) => {
              const q = new THREE.Vector3();
              q.setComponent(b, bv);
              q.setComponent(c, cv);
              q.setComponent(along, av);
              return q;
            };
            const quad = (p0: THREE.Vector3, p1: THREE.Vector3, p2: THREE.Vector3, p3: THREE.Vector3, out: THREE.Vector3, mat: THREE.Material) => {
              const n = new THREE.Vector3().subVectors(p1, p0).cross(new THREE.Vector3().subVectors(p2, p0));
              const pts = n.dot(out) >= 0 ? [p0, p1, p2, p0, p2, p3] : [p0, p2, p1, p0, p3, p2];
              const g = new THREE.BufferGeometry().setFromPoints(pts);
              tempGeometries.push(g);
              zone.add(new THREE.Mesh(g, mat));
            };
            const nA = new THREE.Vector3().setComponent(along, 1);
            const nB = new THREE.Vector3().setComponent(b, 1);
            const nC = new THREE.Vector3().setComponent(c, 1);
            quad(corner(lo[b], lo[c], a0), corner(hi[b], lo[c], a0), corner(hi[b], hi[c], a0), corner(lo[b], hi[c], a0), nA.clone().negate(), zoneCap);
            quad(corner(lo[b], lo[c], a1), corner(hi[b], lo[c], a1), corner(hi[b], hi[c], a1), corner(lo[b], hi[c], a1), nA, zoneCap);
            quad(corner(lo[b], lo[c], a0), corner(lo[b], hi[c], a0), corner(lo[b], hi[c], a1), corner(lo[b], lo[c], a1), nB.clone().negate(), zoneSide);
            quad(corner(hi[b], lo[c], a0), corner(hi[b], hi[c], a0), corner(hi[b], hi[c], a1), corner(hi[b], lo[c], a1), nB, zoneSide);
            quad(corner(lo[b], lo[c], a0), corner(hi[b], lo[c], a0), corner(hi[b], lo[c], a1), corner(lo[b], lo[c], a1), nC.clone().negate(), zoneSide);
            quad(corner(lo[b], hi[c], a0), corner(hi[b], hi[c], a0), corner(hi[b], hi[c], a1), corner(lo[b], hi[c], a1), nC, zoneSide);
            zone.children.forEach((m) => {
              m.userData.figRole = "boundary";
              m.renderOrder = 51;
            });
            zone.userData.figRole = "boundary";
            this.modelGroup.add(zone);
            tempObjects.push(zone);
            const mn: [number, number, number] = [lo[0], lo[1], lo[2]];
            const mx: [number, number, number] = [hi[0], hi[1], hi[2]];
            mn[along] = a0;
            mx[along] = a1;
            insulationBoxes.push({ min: mn, max: mx });
          }
        }
      }

      // Frame what is drawn: the model plus exploded parts, plates and region.
      const drawn = new THREE.Box3(b.min.clone(), b.max.clone());
      this.modelGroup.updateMatrixWorld(true);
      for (const o of tempObjects) {
        // Cap planes are oversized on purpose (the stencil trims them), so
        // they would frame empty space; the parts they cap are counted anyway.
        const role = o.userData.figRole;
        if ((o as THREE.Mesh).isMesh && role !== "helper" && role !== "sacrificialCap" && role !== "section") {
          drawn.expandByObject(o);
        }
      }
      if (this.electrodesGroup) drawn.expandByObject(this.electrodesGroup);
      const center = new THREE.Vector3().addVectors(drawn.min, drawn.max).multiplyScalar(0.5);
      const size = new THREE.Vector3().subVectors(drawn.max, drawn.min);
      const radius = Math.max(size.length() * 0.5, 1);
      const axisProbe = Math.max(size.x, size.y, size.z) * 0.25 || 1;

      const dirs: Record<string, [number, number, number]> = {
        top:   [0, 0, 1],
        front: [0, -1, 0],
        right: [1, 0, 0],
        iso:   [1, -1, 0.85],
      };
      const ups: Record<string, [number, number, number]> = {
        top:   [0, 1, 0],
        front: [0, 0, 1],
        right: [0, 0, 1],
        iso:   [0, 0, 1],
      };
      const dir = new THREE.Vector3(...dirs[view]).normalize();
      if (options?.viewDir) {
        this.modelGroup.updateMatrixWorld(true);
        dir.set(...options.viewDir).applyMatrix3(new THREE.Matrix3().setFromMatrix4(this.modelGroup.matrixWorld)).normalize();
      }
      const up = new THREE.Vector3(...ups[view]).normalize();

      const aspect = w / h;
      let halfH = radius * (options?.fit ?? 1.42); // extra margin so dimension lines fit in-frame
      if (options?.assemblyMode === "exploded" && options.fit === undefined) {
        halfH = radius * 1.85; // Extra margin for translated borders
      } else if (view === "top") {
        const visW = size.x;
        const visH = size.y;
        const padX = visW * 0.26 + 6;
        const padY = visH * 0.26 + 6;
        halfH = Math.max((visH + padY) / 2, (visW + padX) / (2 * aspect));
      } else if (view === "front") {
        const visW = size.x;
        const visH = size.z;
        const padX = visW * 0.26 + 6;
        const padY = visH * 0.26 + 6;
        halfH = Math.max((visH + padY) / 2, (visW + padX) / (2 * aspect));
      } else if (view === "right") {
        const visW = size.y;
        const visH = size.z;
        const padX = visW * 0.26 + 6;
        const padY = visH * 0.26 + 6;
        halfH = Math.max((visH + padY) / 2, (visW + padX) / (2 * aspect));
      }
      // A figure panel that carries no dimension lines is framed on what it
      // shows: the drawn box projected onto the picture plane, times `fit`.
      if (options?.fit !== undefined && !(options.frame?.halfH && options.frame.halfH > 0)) {
        const zAx = dir.clone();
        const xAx = new THREE.Vector3().crossVectors(up, zAx).normalize();
        const yAx = new THREE.Vector3().crossVectors(zAx, xAx);
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
        for (let i = 0; i < 8; i++) {
          const c = new THREE.Vector3(
            i & 1 ? drawn.max.x : drawn.min.x,
            i & 2 ? drawn.max.y : drawn.min.y,
            i & 4 ? drawn.max.z : drawn.min.z,
          ).sub(center);
          const px = c.dot(xAx);
          const py = c.dot(yAx);
          x0 = Math.min(x0, px); x1 = Math.max(x1, px);
          y0 = Math.min(y0, py); y1 = Math.max(y1, py);
        }
        center.addScaledVector(xAx, (x0 + x1) / 2).addScaledVector(yAx, (y0 + y1) / 2);
        halfH = Math.max((y1 - y0) / 2, (x1 - x0) / (2 * aspect)) * options.fit;
      }
      if (options?.frame?.halfH && options.frame.halfH > 0) halfH = options.frame.halfH;
      if (options?.frame?.center) center.set(...options.frame.center);

      // Far off for a publication figure: its ambient occlusion takes the view
      // direction from the view position, exact for an orthographic camera only
      // in the limit.
      const standoff = radius * 4 + (this.figureLook === "publication" ? 1000 : 10);
      const cam = new THREE.OrthographicCamera(
        -halfH * aspect, halfH * aspect, halfH, -halfH,
        standoff - radius * 3, standoff + radius * 3,
      );
      cam.up.copy(up);
      cam.position.copy(center).addScaledVector(dir, standoff);
      cam.lookAt(center);
      cam.updateMatrixWorld(true);
      cam.updateProjectionMatrix();

      if (domainBox && options?.domain?.edges) {
        // The region, closed by its insulation zones when there are any, is
        // one box; where a zone meets the air there is a partition, whose four
        // edges lie on the box's faces. An edge is a front edge when a face it
        // lies on is turned to the reader, a back edge otherwise. Both are
        // depth-tested against the model, so none shows through the part.
        const E = options.domain.edges;
        const lo = [...domainBox.min] as [number, number, number];
        const hi = [...domainBox.max] as [number, number, number];
        const zoneAxis = ({ x: 0, y: 1, z: 2 } as const)[s?.electrode_axis ?? "y"] ?? 1;
        const partitions: number[] = [];
        if (insulationBoxes.length) {
          for (const ib of insulationBoxes) {
            lo[zoneAxis] = Math.min(lo[zoneAxis], ib.min[zoneAxis]);
            hi[zoneAxis] = Math.max(hi[zoneAxis], ib.max[zoneAxis]);
          }
          partitions.push(domainBox.min[zoneAxis], domainBox.max[zoneAxis]);
        }
        const rot = new THREE.Matrix3().setFromMatrix4(this.modelGroup.matrixWorld);
        const faceFront = (axis: number, side: 0 | 1) => {
          const n = new THREE.Vector3();
          n.setComponent(axis, side ? 1 : -1);
          return n.applyMatrix3(rot).dot(dir) > 1e-6;
        };
        const front: number[] = [];
        const back: number[] = [];
        const corner = (i: number) => [i & 1 ? hi[0] : lo[0], i & 2 ? hi[1] : lo[1], i & 4 ? hi[2] : lo[2]];
        for (let i = 0; i < 8; i++) {
          for (let axis = 0; axis < 3; axis++) {
            if (i & (1 << axis)) continue;
            const others = [0, 1, 2].filter((q) => q !== axis);
            const seen = others.some((q) => faceFront(q, (i & (1 << q) ? 1 : 0) as 0 | 1));
            (seen ? front : back).push(...corner(i), ...corner(i | (1 << axis)));
          }
        }
        const pb = (zoneAxis + 1) % 3;
        const pc = (zoneAxis + 2) % 3;
        const at = (a: number, bv: number, cv: number) => {
          const q = [0, 0, 0];
          q[zoneAxis] = a;
          q[pb] = bv;
          q[pc] = cv;
          return q;
        };
        for (const a of partitions) {
          // Along pb on the faces normal to pc, along pc on those normal to pb.
          for (const sc of [0, 1] as const) {
            const cv = sc ? hi[pc] : lo[pc];
            (faceFront(pc, sc) ? front : back).push(...at(a, lo[pb], cv), ...at(a, hi[pb], cv));
            const bv = sc ? hi[pb] : lo[pb];
            (faceFront(pb, sc) ? front : back).push(...at(a, bv, lo[pc]), ...at(a, bv, hi[pc]));
          }
        }
        const frustumW = 2 * halfH * aspect;
        const lineSet = (seg: number[], widthFrac: number, dashed: boolean, opacity: number) => {
          if (!seg.length || widthFrac <= 0) return;
          const g = new LineSegmentsGeometry();
          g.setPositions(seg);
          const m = new LineMaterial({
            color: new THREE.Color(E.color ?? "#1c2530").getHex(),
            linewidth: 1,
            dashed,
            dashSize: E.dashFrac * frustumW,
            gapSize: E.gapFrac * frustumW,
            transparent: true,
            opacity,
            depthWrite: false,
          });
          m.userData.figLineFrac = widthFrac;
          const lines = new LineSegments2(g, m);
          if (dashed) lines.computeLineDistances();
          lines.userData.figRole = "edges3d";
          lines.renderOrder = 60;
          this.modelGroup.add(lines);
          tempObjects.push(lines);
          tempGeometries.push(g);
          tempMaterials.push(m);
        };
        lineSet(front, E.visibleFrac, false, 1);
        lineSet(back, E.hiddenFrac, true, E.hiddenOpacity ?? 0.6);
      }

      const png = this.renderTransparent(cam, w, h);

      const project = (p: [number, number, number]) => {
        const v = new THREE.Vector3(p[0], p[1], p[2]).project(cam);
        return { x: (v.x * 0.5 + 0.5) * w, y: (1 - (v.y * 0.5 + 0.5)) * h };
      };
      const axisInfo = (axis: THREE.Vector3) => {
        const a = project([center.x, center.y, center.z]);
        const b = project([
          center.x + axis.x * axisProbe,
          center.y + axis.y * axisProbe,
          center.z + axis.z * axisProbe,
        ]);
        const sx = b.x - a.x;
        const sy = b.y - a.y;
        const screenLen = Math.hypot(sx, sy) || 1;
        return {
          sx: sx / screenLen,
          sy: sy / screenLen,
          depth: axis.dot(dir),
        };
      };

      return {
        png,
        width: w,
        height: h,
        bounds: {
          min: [b.min.x, b.min.y, b.min.z],
          max: [b.max.x, b.max.y, b.max.z],
        },
        domainBox,
        plateBoxes,
        unitPoints: unitPoints.length ? unitPoints : undefined,
        insulationBoxes: insulationBoxes.length ? insulationBoxes : undefined,
        viewDir: [dir.x, dir.y, dir.z],
        frameUsed: { center: [center.x, center.y, center.z], halfH },
        project,
        axes: {
          x: axisInfo(new THREE.Vector3(1, 0, 0)),
          y: axisInfo(new THREE.Vector3(0, 1, 0)),
          z: axisInfo(new THREE.Vector3(0, 0, 1)),
        },
      };
    } finally {
      for (const o of benched) o.visible = true;
      bodyStandIn.dispose();
      if (previewGeom && this.mesh) this.mesh.geometry = previewGeom;
      this.tempHatchColor = undefined;
      this.tempHatchStripeColor = undefined;
      this.tempHatchSpacing = undefined;
      this.tempHatchThickness = undefined;
      if (overlay) {
        this.modelGroup.remove(overlay.object);
        if (this.mesh) this.mesh.visible = meshWasVisible;
      }

      // Clean up temporary exploded border meshes
      for (const obj of tempObjects) {
        this.modelGroup.remove(obj);
      }
      // Dispose temporary cloned materials
      for (const mat of tempMaterials) {
        mat.dispose();
      }
      // Dispose temporary geometries
      for (const geom of tempGeometries) {
        geom.dispose();
      }

      // Restore original scaffold parameters
      if (s) {
        this.setScaffold(s);
      }

      if (cutApplied) {
        this.ansysClipPlanes = figureAnsysClip;
        this.applyAnsysOverlayClip();
      }

      // Restore original clipping planes
      this.material.clippingPlanes = oldClippingPlanes;
      this.material.needsUpdate = true;
      this.edgeMaterial.clippingPlanes = oldEdgeClippingPlanes;
      this.edgeMaterial.needsUpdate = true;
      if (this.mesh) {
        if (this.mesh.customDepthMaterial) {
          this.mesh.customDepthMaterial.clippingPlanes = oldDepthClippingPlanes;
          this.mesh.customDepthMaterial.needsUpdate = true;
        }
        if (this.mesh.customDistanceMaterial) {
          this.mesh.customDistanceMaterial.clippingPlanes = oldDistanceClippingPlanes;
          this.mesh.customDistanceMaterial.needsUpdate = true;
        }
      }
    }
  }

  /**
   * Swap in the publication look for one capture (figureStyle.ts): neutral tone
   * curve, no shadows, a light rig tied to the camera, a studio environment for
   * the metal, and materials by role - filaments coloured by direction, section
   * caps a shade darker, sacrificial units orange, electrodes silver. Returns
   * the function that puts the viewport back exactly as it was.
   */
  private applyPublicationLook(cam: THREE.Camera): () => void {
    const pal = FIGURE_PALETTES[this.figurePaletteName];
    const undo: Array<() => void> = [];
    const r = this.renderer;

    const tm = r.toneMapping;
    const te = r.toneMappingExposure;
    const se = r.shadowMap.enabled;
    r.toneMapping = THREE.NeutralToneMapping;
    r.toneMappingExposure = 1.0;
    r.shadowMap.enabled = false;
    undo.push(() => {
      r.toneMapping = tm;
      r.toneMappingExposure = te;
      r.shadowMap.enabled = se;
    });

    const env = this.scene.environment;
    this.scene.environment = figureEnvironment(r);
    undo.push(() => { this.scene.environment = env; });

    // Every light the viewport put up goes dark; the figure rig replaces them.
    const lit: THREE.Object3D[] = [];
    this.scene.traverse((o) => { if ((o as THREE.Light).isLight && o.visible) lit.push(o); });
    lit.forEach((o) => { o.visible = false; });
    const target = this.lastBounds
      ? new THREE.Vector3().addVectors(this.lastBounds.min, this.lastBounds.max).multiplyScalar(0.5)
      : new THREE.Vector3();
    const rig = makeFigureLights(cam, target);
    rig.forEach((o) => this.scene.add(o));
    undo.push(() => {
      rig.forEach((o) => { this.scene.remove(o); (o as THREE.Light).dispose?.(); });
      lit.forEach((o) => { o.visible = true; });
    });

    // Working-view decorations stay out of a figure.
    const hide: (THREE.Object3D | null)[] = [this.trimPlanesGroup, this.dimLayer.group, this.edgeLines];
    this.modelGroup.traverse((o) => { if (o.userData.figRole === "edges") hide.push(o); });
    for (const o of hide) {
      if (o && o.visible) {
        o.visible = false;
        undo.push(() => { o.visible = true; });
      }
    }

    // Materials by role.
    const s = this.currentScaffold;
    const d = s?.filament_diameter ?? 0.5;
    const pitch = s?.layer_spacing ?? d;
    const z0 = (this.baseBounds?.min.z ?? 0) + d / 2;
    this.modelGroup.updateMatrixWorld(true);
    const frame = {
      z0,
      pitch,
      radius: d / 2,
      firstAlongX: this.firstLayerAlongX(z0, pitch),
      partInv: this.modelGroup.matrixWorld.clone().invert(),
    };
    const sacrificialDark = "#" + new THREE.Color(pal.sacrificial).multiplyScalar(0.8).getHexString();
    const make: Partial<Record<FigureRole, () => THREE.Material>> = {
      // Cut faces are one flat section colour whether a cap covers the cut
      // (section) or the inside of the tube shows through it (back faces of
      // the lattice): the tube mesh is not closed at U-turns and crossings,
      // where stencil caps miss.
      scaffold: () => makeDirectionMaterial(pal, frame, { cut: "fill" }),
      section: () => makeDirectionMaterial(pal, frame, { cut: "flat" }),
      sacrificial: () => makeSolidMaterial(pal.sacrificial, { cut: "fill", cutColor: sacrificialDark }),
      // The units cut off the B-rep bodies carry the body attributes.
      sacrificialBody: () => makeBodyMaterial(pal, { solid: pal.sacrificial }),
      sacrificialCap: () => makeSolidMaterial(sacrificialDark, { cut: "flat" }),
      body: () => makeBodyMaterial(pal),
      electrode: () => makeSilverMaterial(pal, this.baseBounds
        ? { zLo: this.baseBounds.min.z, zHi: this.baseBounds.max.z, partInv: frame.partInv }
        : undefined),
    };
    const KEEP = [
      "clippingPlanes", "clipIntersection", "colorWrite", "stencilWrite", "stencilWriteMask", "stencilFunc",
      "stencilRef", "stencilFuncMask", "stencilFail", "stencilZFail", "stencilZPass",
      "polygonOffset", "polygonOffsetFactor", "polygonOffsetUnits",
    ] as const;
    const made: THREE.Material[] = [];
    this.modelGroup.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh || Array.isArray(m.material)) return;
      // The B-rep bodies carry their own direction attribute; the tube preview
      // is coloured from heights.
      const role = (m === this.mesh ? (m.geometry.getAttribute("aFigDir") ? "body" : "scaffold") : m.userData.figRole) as FigureRole | undefined;
      const factory = role ? make[role] : undefined;
      if (!factory) return;
      const old = m.material as THREE.Material;
      const nm = factory();
      for (const k of KEEP) (nm as any)[k] = Array.isArray((old as any)[k]) ? [...(old as any)[k]] : (old as any)[k];
      made.push(nm);
      m.material = nm;
      undo.push(() => { m.material = old; });
    });
    undo.push(() => made.forEach((x) => x.dispose()));

    return () => {
      for (let i = undo.length - 1; i >= 0; i--) undo[i]();
    };
  }

  /** Whether the first layer of the current mesh runs along x (cached per geometry). */
  private firstLayerAlongX(z0: number, pitch: number): boolean {
    const g = this.mesh?.geometry;
    if (!g) return true;
    const c = this.firstLayerCache;
    if (c && c.geom === g && Math.abs(c.z0 - z0) < 1e-9) return c.alongX;
    const alongX = detectFirstLayerAlongX(g, z0, pitch);
    this.firstLayerCache = { geom: g, z0, alongX };
    return alongX;
  }

  /**
   * A publication frame: the solid model, then ambient occlusion multiplied
   * into it, then the translucent washes (air region, boundary) on top.
   *
   * Ambient occlusion is what makes a lattice read as a lattice in print: the
   * crossings, the gaps between layers and the contact of a plate darken the
   * way they do under diffuse light, so depth reads without cast shadows (which
   * in a woodpile only add a second, confusing pattern). It is computed from
   * the depth and normals of the solid parts only (GTAO), so a wash never
   * darkens what is behind it and is never darkened itself.
   */
  private renderPublication(cam: THREE.Camera, w: number, h: number) {
    const r = this.renderer;
    const washes: THREE.Object3D[] = [];
    this.modelGroup.traverse((o) => {
      const role = o.userData.figRole;
      if ((role === "air" || role === "boundary" || role === "edges3d") && o.visible) washes.push(o);
      // Screen-space lines are sized for the frame actually rendered.
      const lm = (o as THREE.Mesh).material as LineMaterial | undefined;
      if (lm && (lm as LineMaterial).isLineMaterial && lm.userData.figLineFrac) {
        lm.resolution.set(w, h);
        lm.linewidth = lm.userData.figLineFrac * w;
      }
    });
    // Washes go to their own layer: the solid pass and the occlusion pass see
    // layer 0 only.
    const camMask = cam.layers.mask;
    cam.layers.set(0);
    washes.forEach((o) => o.layers.set(1));
    const autoClear = r.autoClear;
    try {
      r.setRenderTarget(null);
      r.render(this.scene, cam);
      if (cam instanceof THREE.OrthographicCamera) {
        try {
          this.multiplyFigureAo(cam, w, h);
        } finally {
          // A 4x frame puts well over a gigabyte in these targets; they are
          // cheap to make again, so none of it outlives the capture.
          this.disposeFigureAo();
        }
      }
      if (washes.length) {
        r.autoClear = false;
        cam.layers.set(1);
        r.render(this.scene, cam);
      }
    } finally {
      r.autoClear = autoClear;
      washes.forEach((o) => o.layers.set(0));
      cam.layers.mask = camMask;
    }
  }

  /**
   * GTAO over what the canvas holds, multiplied in. Radii are in millimetres of
   * the part: about half a filament diameter, so a crossing darkens and a
   * straight run between crossings does not.
   */
  private multiplyFigureAo(cam: THREE.OrthographicCamera, w: number, h: number) {
    const r = this.renderer;
    const d = this.currentScaffold?.filament_diameter ?? 0.5;
    if (!this.figureAo) {
      this.figureAo = new GTAOPass(this.scene, cam, w, h);
      this.figureAo.output = GTAOPass.OUTPUT.Off;
      // Reproducible to the pixel: the denoiser's noise from a fixed seed.
      this.figureAo.pdNoiseTexture.dispose();
      this.figureAo.pdNoiseTexture = makeSeededAoNoise();
      this.figureAo.pdMaterial.uniforms.tNoise.value = this.figureAo.pdNoiseTexture;
      // Tessellated faces are not all wound alike; both sides give normals.
      this.figureAo.normalMaterial.side = THREE.DoubleSide;
    }
    const ao = this.figureAo;
    ao.camera = cam;
    if (ao.width !== w || ao.height !== h) ao.setSize(w, h);
    ao.updateGtaoMaterial({
      radius: 0.55 * d,
      distanceExponent: 1.0,
      thickness: 1.2 * d,
      distanceFallOff: 1.0,
      scale: 1.0,
      samples: 32,
      screenSpaceRadius: false,
    });
    // Denoise in proportion to the frame, so 1x and 4x exports look alike.
    const px = Math.max(4, Math.round(Math.max(w, h) / 320));
    ao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: px, radiusExponent: 1, rings: 2, samples: 16 });
    // Output "Off": the pass only fills its occlusion targets.
    const none = null as unknown as THREE.WebGLRenderTarget;
    ao.render(r, none, none, 0, false);
    // Blur what the denoiser left, along x then y, on each surface separately.
    if (!this.figureAoBlur) {
      const rt = () => new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, depthBuffer: false });
      this.figureAoBlur = { mat: makeAoBlurMaterial(), a: rt(), b: rt() };
    }
    const blur = this.figureAoBlur;
    if (blur.a.width !== w || blur.a.height !== h) {
      blur.a.setSize(w, h);
      blur.b.setSize(w, h);
    }
    const bu = blur.mat.uniforms;
    bu.tDepth.value = ao.depthTexture;
    bu.resolution.value.set(w, h);
    bu.sigma.value = Math.max(1.5, Math.max(w, h) / 900);
    bu.depthMm.value = cam.far - cam.near;
    bu.edgeMm.value = 0.08 * d;
    bu.tAo.value = ao.pdRenderTarget.texture;
    bu.dir.value.set(1, 0);
    ao.renderPass(r, blur.mat, blur.a);
    bu.tAo.value = blur.a.texture;
    bu.dir.value.set(0, 1);
    ao.renderPass(r, blur.mat, blur.b);
    // Multiply the occlusion into the canvas (no clear: the blend material
    // multiplies by the destination).
    ao.blendMaterial.uniforms.intensity.value = 0.7;
    ao.blendMaterial.uniforms.tDiffuse.value = blur.b.texture;
    ao.renderPass(r, ao.blendMaterial, null);
  }

  private disposeFigureAo() {
    this.figureAo?.dispose();
    this.figureAo = null;
    if (this.figureAoBlur) {
      this.figureAoBlur.mat.dispose();
      this.figureAoBlur.a.dispose();
      this.figureAoBlur.b.dispose();
      this.figureAoBlur = null;
    }
  }

  /** Render the scene with `cam` at w×h onto a transparent background → PNG. */
  private renderTransparent(cam: THREE.Camera, w: number, h: number): string {
    const oldBg = this.scene.background;
    const gV = this.gridGroup.visible;
    const grV = this.ground.visible;
    const subV = this.substrateMesh ? this.substrateMesh.visible : false;

    this.gridGroup.visible = false;
    this.ground.visible = false;
    if (this.substrateMesh) this.substrateMesh.visible = false;
    this.scene.background = null;

    const oldRatio = this.renderer.getPixelRatio();
    const oldSize = new THREE.Vector2();
    this.renderer.getSize(oldSize);

    const publication = this.figureLook === "publication";
    const gl = this.renderer.getContext();
    this.renderer.setPixelRatio(1);
    // The browser caps a WebGL drawing buffer by area (about 33 Mpx here) and
    // scales a larger request down without a word, so the frame comes out
    // cropped and shifted against the vector overlay drawn from the same
    // camera. Ask, check what was granted, and if it falls short render the
    // same frame at the largest size that fits: the figure places the raster
    // by its frame, not its pixel count.
    let rw = w;
    let rh = h;
    this.renderer.setSize(rw, rh, false);
    if (gl.drawingBufferWidth !== rw || gl.drawingBufferHeight !== rh) {
      const fit = Math.min(gl.drawingBufferWidth / w, gl.drawingBufferHeight / h) * 0.999;
      rw = Math.floor(w * fit);
      rh = Math.floor(h * fit);
      this.renderer.setSize(rw, rh, false);
    }
    // A publication frame is rendered at twice the size and filtered down:
    // multisampling smooths the geometry's edges but not the occlusion laid
    // over them, which would otherwise leave stair steps along every crevice.
    const maxSide = Math.min(this.renderer.capabilities.maxTextureSize, 8192);
    let ss = publication && 2 * Math.max(rw, rh) <= maxSide ? 2 : 1;
    if (ss > 1) {
      this.renderer.setSize(rw * ss, rh * ss, false);
      if (gl.drawingBufferWidth !== rw * ss || gl.drawingBufferHeight !== rh * ss) {
        ss = 1;
        this.renderer.setSize(rw, rh, false);
      }
    }
    // A publication figure is drawn on the white of the page. On a transparent
    // clear, translucent washes (air region, boundary) are blended into an
    // unpremultiplied canvas and read back several times too dark.
    this.renderer.setClearColor(publication ? 0xffffff : 0x000000, publication ? 1 : 0);
    const undoLook = publication ? this.applyPublicationLook(cam) : null;
    let url: string;
    try {
      this.renderer.clear();
      if (publication) this.renderPublication(cam, rw * ss, rh * ss);
      else this.renderer.render(this.scene, cam);
      if (ss > 1) {
        const c = document.createElement("canvas");
        c.width = rw;
        c.height = rh;
        const g = c.getContext("2d")!;
        g.imageSmoothingEnabled = true;
        g.imageSmoothingQuality = "high";
        g.drawImage(this.renderer.domElement, 0, 0, rw * ss, rh * ss, 0, 0, rw, rh);
        url = c.toDataURL("image/png");
      } else {
        url = this.renderer.domElement.toDataURL("image/png");
      }
    } finally {
      undoLook?.();
    }

    // Restore live rendering state.
    this.renderer.setClearColor(SCENE_BACKGROUND[this.theme], 1);
    this.renderer.setPixelRatio(oldRatio);
    this.renderer.setSize(oldSize.x, oldSize.y, false);
    this.scene.background = oldBg;
    this.gridGroup.visible = gV;
    this.ground.visible = grV;
    if (this.substrateMesh) this.substrateMesh.visible = subV;
    this.resize();
    return url;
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
   * Snap the camera to look from an arbitrary direction (ViewCube faces, edges
   * and corners).  `dir` points FROM the target TOWARD the camera in world
   * space; it does not need to be normalised.  World-Z stays up unless the
   * direction is (anti)parallel to Z (top/bottom), where Y is used instead so
   * the up vector is well-defined.
   */
  snapToDirection(dir: readonly [number, number, number]) {
    const d = new THREE.Vector3(dir[0], dir[1], dir[2]);
    if (d.lengthSq() < 1e-9) return;
    d.normalize();
    const worldUp = new THREE.Vector3(0, 0, 1);
    const up =
      Math.abs(d.dot(worldUp)) > 0.999
        ? new THREE.Vector3(0, 1, 0)
        : worldUp.clone();
    const target = this.controls?.target ?? new THREE.Vector3();
    const r = this.camera.position.distanceTo(target) || 200;
    this.startSnapAnim(target.clone(), d, up, r);
  }

  /**
   * Adaptive near/far clip planes — the single biggest win for "geometry not
   * breaking".  Each frame we wrap the planes tightly around the model: a large
   * near (just in front of the part) concentrates depth-buffer precision where
   * the geometry is, so thin coplanar faces (electrode plates, filament
   * tangencies) stop z-fighting.  `far` still clears the reference grid.
   *
   * Old fixed 0.1 / 5000 gave a near:far ratio of 50 000 → visible flicker;
   * this keeps it around 10.
   */
  private updateClipPlanes() {
    // Orthographic depth is LINEAR, so a wide near/far range costs almost no
    // precision (no z-fighting like a perspective camera would have).  We
    // therefore use a *generous* slab that always contains both the model and
    // the 600 mm reference grid — tight planes were clipping the grid (and
    // sometimes the model when zoomed in).  A negative `near` is valid for an
    // orthographic camera, so the near edge of the grid is never sliced off.
    const b = this.lastBounds;
    if (b) {
      this._clipCenter.addVectors(b.min, b.max).multiplyScalar(0.5);
    } else {
      this._clipCenter.set(0, 0, 0);
    }
    const radius = b ? b.max.distanceTo(b.min) * 0.5 : 50;

    const camDist = this.camera.position.distanceTo(this._clipCenter);
    // Farthest grid corner from the view centre (grid half-diagonal ≈ 425),
    // offset by how far the model centre sits from the world origin.
    const gridReach = Math.hypot(this._clipCenter.x, this._clipCenter.y) + 425;
    const reach = Math.max(radius * 1.5, gridReach) + 80;

    const near = camDist - reach;
    const far = camDist + reach;
    if (Math.abs(this.camera.near - near) > 1 || Math.abs(this.camera.far - far) > 1) {
      this.camera.near = near;
      this.camera.far = far;
      this.camera.updateProjectionMatrix();
    }
  }

  // ── CAD ViewCube ────────────────────────────────────────────────────────────

  /** Register the rotating CSS-3D cube element produced by <ViewCube>. */
  setViewCubeEl(el: HTMLElement | null) {
    this.viewCubeEl = el;
  }

  /** Register the 6 billboarded axis-label elements (order = GZ_DIRS). */
  setCubeAxisEls(els: Array<HTMLElement | null>) {
    this.cubeAxisEls = els;
  }

  /** Register the 6 SVG line elements for axis coordinates. */
  setCubeLineEls(els: Array<SVGLineElement | null>) {
    this.cubeLineEls = els;
  }

  /**
   * Drive the ViewCube: rotate it to match the camera so the face currently
   * pointing at the viewer is the world face the camera is looking at.
   *
   * The transform is `FlipY · R`, where `R` is the world→eye rotation (same
   * projection the axis gizmo uses) and `FlipY` converts eye-space (+Y up) to
   * CSS-space (+Y down).  Three's `Matrix4.elements` is column-major, matching
   * CSS `matrix3d(...)` argument order, so we negate the Y output row in place.
   */
  private updateViewCube() {
    const el = this.viewCubeEl;
    if (!el && this.cubeAxisEls.length === 0) return;

    this._cubeM.extractRotation(this.camera.matrixWorldInverse);
    const e = this._cubeM.elements;

    if (el) {
      // Negate the Y output row (indices 1,5,9,13) → FlipY · R.
      const m = [
        e[0],  -e[1],  e[2],  e[3],
        e[4],  -e[5],  e[6],  e[7],
        e[8],  -e[9],  e[10], e[11],
        e[12], -e[13], e[14], e[15],
      ];
      el.style.transform = `matrix3d(${m.map((n) => n.toFixed(6)).join(",")})`;
    }

    // Billboarded axis labels: project each world axis to the widget plane so
    // the letters always stay upright and just orbit the cube.
    if (this.cubeAxisEls.length > 0) {
      const HW = ThreeScene.CUBE_BOX / 2;
      const R = ThreeScene.CUBE_AXIS_R;
      for (let i = 0; i < 6; i++) {
        const lbl = this.cubeAxisEls[i];
        if (!lbl) continue;
        const [ax, ay, az] = ThreeScene.GZ_DIRS[i];
        this._gizmoV.set(ax, ay, az).applyMatrix4(this._cubeM);
        const sx = this._gizmoV.x * R;
        const sy = -this._gizmoV.y * R; // CSS Y is down
        const depth = this._gizmoV.z;   // +1 = toward viewer
        const half = 9;
        const cx = HW + sx - half;
        const cy = HW + sy - half;
        const sc = 0.82 + depth * 0.18;
        lbl.style.transform = `translate(${cx.toFixed(1)}px,${cy.toFixed(1)}px) scale(${sc.toFixed(3)})`;
        lbl.style.zIndex = String(Math.round((depth + 1) * 500 + 100)); // offset by 100 to guarantee stacking on top of cube
        const isPos = i % 2 === 0;
        lbl.style.opacity = (isPos
          ? Math.max(0.45, 0.6 + depth * 0.4)
          : Math.max(0.18, 0.3 + depth * 0.35)
        ).toFixed(3);

        const line = this.cubeLineEls[i];
        if (line) {
          // Line starts at the cube surface (rStart = 28) and ends at the boundary of the label circle (rEnd = R - 10)
          const rStart = 28;
          const rEnd = R - (isPos ? 11 : 9);
          const lx1 = HW + this._gizmoV.x * rStart;
          const ly1 = HW - this._gizmoV.y * rStart;
          const lx2 = HW + this._gizmoV.x * rEnd;
          const ly2 = HW - this._gizmoV.y * rEnd;
          line.setAttribute("x1", lx1.toFixed(1));
          line.setAttribute("y1", ly1.toFixed(1));
          line.setAttribute("x2", lx2.toFixed(1));
          line.setAttribute("y2", ly2.toFixed(1));
          line.style.opacity = lbl.style.opacity;
        }
      }
    }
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

  setCadRep(faces: FaceMesh[] | null) {
    if (this.cadGroup) {
      this.modelGroup.remove(this.cadGroup);
      this.cadGroup.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          child.geometry.dispose();
          if (Array.isArray(child.material)) {
            child.material.forEach((m) => m.dispose());
          } else {
            child.material.dispose();
          }
        }
      });
      this.cadGroup = null;
      this.cadFaces = [];
    }

    if (!faces || faces.length === 0) {
      return;
    }

    this.cadGroup = new THREE.Group();
    this.cadGroup.name = "cadRep";

    for (const f of faces) {
      const geom = new THREE.BufferGeometry();
      geom.setAttribute("position", new THREE.Float32BufferAttribute(f.positions, 3));
      geom.setAttribute("normal", new THREE.Float32BufferAttribute(f.normals, 3));
      geom.setIndex(f.indices);

      // Default premium neutral opaque material (prevents transparent sorting artifacts)
      const mat = new THREE.MeshStandardMaterial({
        color: new THREE.Color("#e2e8f0"), // Sleek neutral light gray
        roughness: 0.5,
        metalness: 0.1,
        transparent: false,
        side: THREE.DoubleSide,
      });

      const mesh = new THREE.Mesh(geom, mat);
      mesh.name = `face_${f.face_id}`;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData = {
        faceId: f.face_id,
        solidId: f.solid_id,
        type: "cad_face",
      };

      this.cadGroup.add(mesh);
      this.cadFaces.push(mesh);
    }

    this.modelGroup.add(this.cadGroup);
    
    const box = new THREE.Box3();
    box.setFromObject(this.cadGroup);
    this.lastBounds = { min: box.min, max: box.max };
    this.fitToBounds();
    
    // Sync visibility of model layers based on current mode
    this.setFemMode(this.currentFemMode);
  }

  setFemMode(mode: 'scaffold' | 'brep') {
    this.currentFemMode = mode;
    if (this.mesh) {
      this.mesh.visible = (mode === 'scaffold') && !this.condHidesModel();
    }
    if (this.edgeLines) {
      this.edgeLines.visible = (mode === 'scaffold');
    }
    if (this.electrodesGroup) {
      this.electrodesGroup.visible = (mode === 'scaffold');
    }
    if (this.trimPlanesGroup) {
      this.trimPlanesGroup.visible = (mode === 'scaffold');
    }
    if (this.cadGroup) {
      this.cadGroup.visible = (mode === 'brep');
    }
    this.updateStencilCaps();
  }

  setCadSelections(sourceFaces: number[], sinkFaces: number[]) {
    const sourceSet = new Set(sourceFaces);
    const sinkSet = new Set(sinkFaces);

    for (const mesh of this.cadFaces) {
      const faceId = mesh.userData.faceId;
      const mat = mesh.material as THREE.MeshStandardMaterial;
      if (sourceSet.has(faceId)) {
        mat.color.set("#ff3366"); // Solid vibrant red for source
        mat.transparent = false;
        mat.opacity = 1.0;
      } else if (sinkSet.has(faceId)) {
        mat.color.set("#33aaff"); // Solid vibrant blue for sink
        mat.transparent = false;
        mat.opacity = 1.0;
      } else {
        mat.color.set("#e2e8f0"); // Solid neutral gray
        mat.transparent = false;
        mat.opacity = 1.0;
      }
      mat.needsUpdate = true;
    }
  }

  raycastCadFace(clientX: number, clientY: number): { faceId: number; solidId: number } | null {
    if (!this.cadGroup || !this.cadGroup.visible) return null;
    const el = this.renderer.domElement;
    const rect = el.getBoundingClientRect();
    const ndcX = ((clientX - rect.left)  / rect.width)  * 2 - 1;
    const ndcY = (-(clientY - rect.top) / rect.height) * 2 + 1;

    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(new THREE.Vector2(ndcX, ndcY), this.camera);

    const hits = raycaster.intersectObjects(this.cadFaces, true);
    if (hits.length === 0) return null;

    const hitObj = hits[0].object;
    if (hitObj.userData && hitObj.userData.type === "cad_face") {
      return {
        faceId: hitObj.userData.faceId,
        solidId: hitObj.userData.solidId,
      };
    }
    return null;
  }



  dispose() {
    this.running = false;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.resizeObs?.disconnect();
    this.controls?.dispose();

    this.gizmoRefs = [];
    this.viewCubeEl = null;
    this.cubeAxisEls = [];
    this.cubeLineEls = [];
    this.clearSim();
    this.dimLayer.dispose();
    this.setConductionOverlay(null);
    this.condLabelHost = null;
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
    if (this.electrodesGroup) {
      this.modelGroup.remove(this.electrodesGroup);
      this.electrodesGroup.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          child.geometry.dispose();
          if (Array.isArray(child.material)) {
            child.material.forEach((m) => m.dispose());
          } else {
            child.material.dispose();
          }
        }
      });
      this.electrodesGroup = null;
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
      if (!this.edgeLines.geometry.userData.keep) {
        this.edgeLines.geometry.dispose();
      }
      this.edgeLines = null;
    }

    if (!this.renderState.cad_edges) return;

    const edges = new THREE.EdgesGeometry(source, this.renderState.cad_edge_threshold);

    // Map progress values from source geometry to edge lines using high-performance spatial hashing
    const sourcePos = source.getAttribute("position");
    const sourceProg = source.getAttribute("pathProgress");
    if (sourcePos && sourceProg) {
      const progMap = new Map<number, number>();
      for (let i = 0; i < sourcePos.count; i++) {
        const x = sourcePos.getX(i);
        const y = sourcePos.getY(i);
        const z = sourcePos.getZ(i);
        const key = ((Math.round(x * 1000) * 73856093) ^ (Math.round(y * 1000) * 19349663) ^ (Math.round(z * 1000) * 83492791)) >>> 0;
        progMap.set(key, sourceProg.getX(i));
      }

      const edgePos = edges.getAttribute("position");
      if (edgePos) {
        const edgeProgArray = new Float32Array(edgePos.count);
        for (let i = 0; i < edgePos.count; i++) {
          const x = edgePos.getX(i);
          const y = edgePos.getY(i);
          const z = edgePos.getZ(i);
          const key = ((Math.round(x * 1000) * 73856093) ^ (Math.round(y * 1000) * 19349663) ^ (Math.round(z * 1000) * 83492791)) >>> 0;
          edgeProgArray[i] = progMap.get(key) ?? 0;
        }
        edges.setAttribute("pathProgress", new THREE.BufferAttribute(edgeProgArray, 1));
      }
    }

    this.edgeLines = new THREE.LineSegments(edges, this.edgeMaterial);
    this.edgeLines.renderOrder = 2;
    this.edgeLines.visible = this.renderState.cad_edges && (this.currentFemMode === 'scaffold');
    this.edgeLines.userData.threshold = this.renderState.cad_edge_threshold;
    this.modelGroup.add(this.edgeLines);
  }

  private updateStencilCaps() {
    // 1. Clean up old stencil caps group
    if (this.stencilCapsGroup) {
      this.modelGroup.remove(this.stencilCapsGroup);
      this.stencilCapsGroup.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          child.geometry.dispose();
          if (Array.isArray(child.material)) {
            child.material.forEach((m) => {
              if (m.map) m.map.dispose();
              m.dispose();
            });
          } else {
            if (child.material.map) child.material.map.dispose();
            child.material.dispose();
          }
        }
      });
      this.stencilCapsGroup = null;
    }

    const s = this.currentScaffold;
    const isFemOrFigures = this.currentTab === "fem" || this.currentTab === "figures";
    
    // Stencil caps are active when in the FEM/Figures tab, trim is enabled and applied, and we have a valid mesh
    if (this.currentFemMode === 'brep' || !s || !s.trim_enabled || !s.trim_applied || !isFemOrFigures || !this.mesh || !this.mesh.geometry) {
      return;
    }

    this.stencilCapsGroup = new THREE.Group();

    // 2. Resolve bounds & active planes (same as visual planes in setScaffold)
    const yStart = this.cleanYBounds ? this.cleanYBounds[0] : (this.baseBounds ? this.baseBounds.min.y : 0);
    const yEnd = this.cleanYBounds ? this.cleanYBounds[1] : (this.baseBounds ? this.baseBounds.max.y : s.structure_width);
    const xStart = this.cleanXBounds ? this.cleanXBounds[0] : (this.baseBounds ? this.baseBounds.min.x : 0);
    const xEnd = this.cleanXBounds ? this.cleanXBounds[1] : (this.baseBounds ? this.baseBounds.max.x : s.structure_length);

    const offset = s.trim_offset;
    const yMin = yStart + offset;
    const yMax = yEnd - offset;
    const xMin = xStart + offset;
    const xMax = xEnd - offset;

    const trimSide = s.trim_side ?? "both";
    const hasLeftY = trimSide === "both" || trimSide === "left" || trimSide === "all";
    const hasRightY = trimSide === "both" || trimSide === "right" || trimSide === "all";
    const hasFrontX = trimSide === "both_x" || trimSide === "front" || trimSide === "all";
    const hasBackX = trimSide === "both_x" || trimSide === "back" || trimSide === "all";

    // Set up the exact THREE.Plane objects we are using
    const leftYPlane  = new THREE.Plane(new THREE.Vector3(0, 1, 0), -yMin);
    const rightYPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), yMax);
    const frontXPlane = new THREE.Plane(new THREE.Vector3(1, 0, 0), -xMin);
    const backXPlane  = new THREE.Plane(new THREE.Vector3(-1, 0, 0), xMax);

    // Transform local planes to world coordinates using the model group matrix
    leftYPlane.applyMatrix4(this.modelGroup.matrix);
    rightYPlane.applyMatrix4(this.modelGroup.matrix);
    frontXPlane.applyMatrix4(this.modelGroup.matrix);
    backXPlane.applyMatrix4(this.modelGroup.matrix);

    const activePlanes: Array<{ plane: THREE.Plane, geomType: 'Y' | 'X', constant: number, capConstant: number }> = [];
    if (hasLeftY)  activePlanes.push({ plane: leftYPlane,  geomType: 'Y', constant: yMin, capConstant: yMin });
    if (hasRightY) activePlanes.push({ plane: rightYPlane, geomType: 'Y', constant: yMax, capConstant: yMax });
    if (hasFrontX) activePlanes.push({ plane: frontXPlane, geomType: 'X', constant: xMin, capConstant: xMin });
    if (hasBackX)  activePlanes.push({ plane: backXPlane,  geomType: 'X', constant: xMax, capConstant: xMax });

    if (activePlanes.length === 0) return;

    // Full array of all planes clipping the solid geometry itself
    const allClips = activePlanes.map(ap => ap.plane);

    // Calculate dimensions for the capping plane geometry (matching visual planes in setScaffold)
    const length = (this.baseBounds
      ? (this.baseBounds.max.x - this.baseBounds.min.x)
      : s.structure_length) + 10;
    const width = (this.baseBounds
      ? (this.baseBounds.max.y - this.baseBounds.min.y)
      : s.structure_width) + 10;
    const height = (this.baseBounds
      ? (this.baseBounds.max.z - this.baseBounds.min.z)
      : s.layer_spacing * (s.layer_count - 1) + s.filament_diameter) + 5;

    const centerX = this.baseBounds
      ? (this.baseBounds.min.x + this.baseBounds.max.x) / 2
      : length / 2;
    const centerY = this.baseBounds
      ? (this.baseBounds.min.y + this.baseBounds.max.y) / 2
      : width / 2;
    const centerZ = this.baseBounds
      ? (this.baseBounds.min.z + this.baseBounds.max.z) / 2
      : height / 2;

    const planeGeomY = new THREE.PlaneGeometry(length, height);
    const planeGeomX = new THREE.PlaneGeometry(height, width); // rotation.y = π/2 maps local x → z, local y → y

    // Render order tracking: stencil group for plane i must render first, followed by its cap.
    // Base renderOrder high to make sure it draws on top of substrate and grid.
    let baseOrder = 100;

    for (let i = 0; i < activePlanes.length; i++) {
      const ap = activePlanes[i];
      const plane = ap.plane;

      // ── Stencil Pass Groups ────────────────────────────────────────────────
      // Mesh 1: Back faces increment stencil
      const matBack = new THREE.MeshBasicMaterial({
        depthWrite: false,
        depthTest: false,
        colorWrite: false,
        stencilWrite: true,
        stencilFunc: THREE.AlwaysStencilFunc,
        stencilFail: THREE.IncrementWrapStencilOp,
        stencilZFail: THREE.IncrementWrapStencilOp,
        stencilZPass: THREE.IncrementWrapStencilOp,
        clippingPlanes: [plane],
        side: THREE.BackSide,
      });

      // Mesh 2: Front faces decrement stencil
      const matFront = new THREE.MeshBasicMaterial({
        depthWrite: false,
        depthTest: false,
        colorWrite: false,
        stencilWrite: true,
        stencilFunc: THREE.AlwaysStencilFunc,
        stencilFail: THREE.DecrementWrapStencilOp,
        stencilZFail: THREE.DecrementWrapStencilOp,
        stencilZPass: THREE.DecrementWrapStencilOp,
        clippingPlanes: [plane],
        side: THREE.FrontSide,
      });

      const stencilMeshBack = new THREE.Mesh(this.mesh.geometry, matBack);
      stencilMeshBack.renderOrder = baseOrder;
      
      const stencilMeshFront = new THREE.Mesh(this.mesh.geometry, matFront);
      stencilMeshFront.renderOrder = baseOrder;
      stencilMeshBack.userData.figRole = "helper";
      stencilMeshFront.userData.figRole = "helper";

      this.stencilCapsGroup.add(stencilMeshBack);
      this.stencilCapsGroup.add(stencilMeshFront);

      // ── Stencil Cap Plane Mesh ─────────────────────────────────────────────
      // We must clip this cap mesh by all active planes EXCEPT Plane P itself
      const capClips = allClips.filter(p => p !== plane);

      // Create physical material matching the filament settings
      // Generate a premium diagonal hatching texture matching the current color and scale it
      const baseColor = this.tempHatchColor || this.activeMaterialColor;
      const stripeColor = this.tempHatchStripeColor;
      const spacing = this.tempHatchSpacing ?? 16;
      const thickness = this.tempHatchThickness ?? 3.5;

      const hatchTex = this.createHatchingTexture(baseColor, stripeColor, spacing, thickness);
      const textRepeatX = ap.geomType === 'Y' ? length * 0.15 : width * 0.15;
      const textRepeatY = height * 0.15;
      hatchTex.repeat.set(textRepeatX, textRepeatY);

      const capMat = new THREE.MeshPhysicalMaterial({
        color:              new THREE.Color(baseColor),
        map:                hatchTex,
        roughness:          this.material.roughness,
        metalness:          this.material.metalness,
        clearcoat:          this.material.clearcoat,
        clearcoatRoughness: this.material.clearcoatRoughness,
        sheen:              this.material.sheen,
        sheenRoughness:     this.material.sheenRoughness,
        sheenColor:         this.material.sheenColor ? this.material.sheenColor.clone() : undefined,
        envMapIntensity:    this.material.envMapIntensity,
        side:               THREE.DoubleSide,
        clippingPlanes:     capClips,
        stencilWrite:       true,
        stencilFunc:        THREE.NotEqualStencilFunc,
        stencilRef:         0,
        stencilFail:        THREE.ReplaceStencilOp,
        stencilZFail:       THREE.ReplaceStencilOp,
        stencilZPass:       THREE.ReplaceStencilOp,
        polygonOffset:      true,
        polygonOffsetFactor: -1.0,
        polygonOffsetUnits:  -1.0,
      });

      // Match the correct geometry, position, and rotation of the visual pink planes
      let capMesh: THREE.Mesh;
      if (ap.geomType === 'Y') {
        capMesh = new THREE.Mesh(planeGeomY, capMat);
        capMesh.rotation.x = Math.PI / 2;
        capMesh.position.set(centerX, ap.capConstant, centerZ);
      } else {
        capMesh = new THREE.Mesh(planeGeomX, capMat);
        capMesh.rotation.y = Math.PI / 2;
        capMesh.position.set(ap.capConstant, centerY, centerZ);
      }

      capMesh.renderOrder = baseOrder + 1;
      capMesh.userData.figRole = "section";

      this.stencilCapsGroup.add(capMesh);

      // Increment renderOrder so the next plane renders its stencil mask and cap on top of this one
      baseOrder += 2;
    }

    this.modelGroup.add(this.stencilCapsGroup);
  }

  private clearMesh() {
    if (this.stencilCapsGroup) {
      this.modelGroup.remove(this.stencilCapsGroup);
      this.stencilCapsGroup.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          if (!child.geometry.userData.keep) {
            child.geometry.dispose();
          }
          if (Array.isArray(child.material)) {
            child.material.forEach((m) => {
              if (m.map) m.map.dispose();
              m.dispose();
            });
          } else {
            if (child.material.map) child.material.map.dispose();
            child.material.dispose();
          }
        }
      });
      this.stencilCapsGroup = null;
    }
    if (this.edgeLines) {
      this.modelGroup.remove(this.edgeLines);
      if (!this.edgeLines.geometry.userData.keep) {
        this.edgeLines.geometry.dispose();
      }
      this.edgeLines = null;
    }
    if (this.mesh) {
      this.modelGroup.remove(this.mesh);
      if (!this.mesh.geometry.userData.keep) {
        this.mesh.geometry.dispose();
      }
      this.mesh = null;
    }
    if (this.electrodesGroup) {
      this.modelGroup.remove(this.electrodesGroup);
      this.electrodesGroup.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          child.geometry.dispose();
          if (Array.isArray(child.material)) {
            child.material.forEach((m) => m.dispose());
          } else {
            child.material.dispose();
          }
        }
      });
      this.electrodesGroup = null;
    }
    if (this.trimPlanesGroup) {
      this.modelGroup.remove(this.trimPlanesGroup);
      this.trimPlanesGroup.traverse((child) => {
        if (child instanceof THREE.Mesh || child instanceof THREE.LineSegments) {
          child.geometry.dispose();
          if (Array.isArray(child.material)) {
            child.material.forEach((m) => m.dispose());
          } else {
            child.material.dispose();
          }
        }
      });
      this.trimPlanesGroup = null;
    }
    this.cleanYBounds = null;
    this.cleanXBounds = null;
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

  setScaffold(s: PShapeScaffoldParams) {
    this.currentScaffold = s;
    // Dimensions depend only on the parameters and the model bounds, so they
    // are refreshed up front — the electrode section below has early returns.
    this.refreshDimensions();

    // 1. ── Tear down previous trim planes ─────────────────────────────────────
    if (this.trimPlanesGroup) {
      this.modelGroup.remove(this.trimPlanesGroup);
      this.trimPlanesGroup.traverse((child) => {
        if (child instanceof THREE.Mesh || child instanceof THREE.LineSegments) {
          child.geometry.dispose();
          if (Array.isArray(child.material)) {
            child.material.forEach((m) => m.dispose());
          } else {
            child.material.dispose();
          }
        }
      });
      this.trimPlanesGroup = null;
    }

    // 2. ── Determine bounds based on clean bounds or fallback bounds ──
    const yStart = this.cleanYBounds ? this.cleanYBounds[0] : (this.baseBounds ? this.baseBounds.min.y : 0);
    const yEnd = this.cleanYBounds ? this.cleanYBounds[1] : (this.baseBounds ? this.baseBounds.max.y : s.structure_width);
    const xStart = this.cleanXBounds ? this.cleanXBounds[0] : (this.baseBounds ? this.baseBounds.min.x : 0);
    const xEnd = this.cleanXBounds ? this.cleanXBounds[1] : (this.baseBounds ? this.baseBounds.max.x : s.structure_length);

    const offset = s.trim_offset;
    const yMin = yStart + offset;
    const yMax = yEnd - offset;
    const xMin = xStart + offset;
    const xMax = xEnd - offset;

    const trimSide = s.trim_side ?? "both";
    const hasLeftY = trimSide === "both" || trimSide === "left" || trimSide === "all";
    const hasRightY = trimSide === "both" || trimSide === "right" || trimSide === "all";
    const hasFrontX = trimSide === "both_x" || trimSide === "front" || trimSide === "all";
    const hasBackX = trimSide === "both_x" || trimSide === "back" || trimSide === "all";

    // 3. ── Build/Render Section Planes if trim_enabled is true ────────────────
    if (s.trim_enabled) {
      this.trimPlanesGroup = new THREE.Group();

      // The marker frames the cut section with a narrow border; a larger sheet
      // reads as a wall across the part rather than as a cut at its end.
      const MARGIN = 2 * Math.max(0.5, s.filament_diameter);
      const length = (this.baseBounds
        ? (this.baseBounds.max.x - this.baseBounds.min.x)
        : s.structure_length) + MARGIN;
      const width = (this.baseBounds
        ? (this.baseBounds.max.y - this.baseBounds.min.y)
        : s.structure_width) + MARGIN;
      const height = (this.baseBounds
        ? (this.baseBounds.max.z - this.baseBounds.min.z)
        : s.layer_spacing * (s.layer_count - 1) + s.filament_diameter) + MARGIN;

      const centerX = this.baseBounds
        ? (this.baseBounds.min.x + this.baseBounds.max.x) / 2
        : length / 2;
      const centerY = this.baseBounds
        ? (this.baseBounds.min.y + this.baseBounds.max.y) / 2
        : width / 2;
      const centerZ = this.baseBounds
        ? (this.baseBounds.min.z + this.baseBounds.max.z) / 2
        : height / 2;

      // Premium semi-transparent pink material
      const planeMat = new THREE.MeshBasicMaterial({
        color: "#ff3366",
        transparent: true,
        opacity: 0.12,
        side: THREE.DoubleSide,
        depthWrite: false,
      });

      // Neon-pink glowing thin line material
      const lineMat = new THREE.LineBasicMaterial({
        color: "#ff3366",
        transparent: true,
        opacity: 0.8,
        linewidth: 1.5,
        toneMapped: false,
      });

      // Y planes (perpendicular to Y axis)
      const planeGeomY = new THREE.PlaneGeometry(length, height);
      const edgesY = new THREE.EdgesGeometry(planeGeomY);

      if (hasLeftY) {
        const leftPlaneMesh = new THREE.Mesh(planeGeomY, planeMat);
        leftPlaneMesh.rotation.x = Math.PI / 2;
        leftPlaneMesh.position.set(centerX, yMin, centerZ);

        const leftBorder = new THREE.LineSegments(edgesY, lineMat);
        leftBorder.rotation.x = Math.PI / 2;
        leftBorder.position.set(centerX, yMin, centerZ);

        this.trimPlanesGroup.add(leftPlaneMesh);
        this.trimPlanesGroup.add(leftBorder);
      }

      if (hasRightY) {
        const rightPlaneMesh = new THREE.Mesh(planeGeomY, planeMat);
        rightPlaneMesh.rotation.x = Math.PI / 2;
        rightPlaneMesh.position.set(centerX, yMax, centerZ);

        const rightBorder = new THREE.LineSegments(edgesY, lineMat);
        rightBorder.rotation.x = Math.PI / 2;
        rightBorder.position.set(centerX, yMax, centerZ);

        this.trimPlanesGroup.add(rightPlaneMesh);
        this.trimPlanesGroup.add(rightBorder);
      }

      // X planes (perpendicular to X axis)
      const planeGeomX = new THREE.PlaneGeometry(height, width); // rotation.y = π/2 maps local x → z, local y → y
      const edgesX = new THREE.EdgesGeometry(planeGeomX);

      if (hasFrontX) {
        const frontPlaneMesh = new THREE.Mesh(planeGeomX, planeMat);
        frontPlaneMesh.rotation.y = Math.PI / 2;
        frontPlaneMesh.position.set(xMin, centerY, centerZ);

        const frontBorder = new THREE.LineSegments(edgesX, lineMat);
        frontBorder.rotation.y = Math.PI / 2;
        frontBorder.position.set(xMin, centerY, centerZ);

        this.trimPlanesGroup.add(frontPlaneMesh);
        this.trimPlanesGroup.add(frontBorder);
      }

      if (hasBackX) {
        const backPlaneMesh = new THREE.Mesh(planeGeomX, planeMat);
        backPlaneMesh.rotation.y = Math.PI / 2;
        backPlaneMesh.position.set(xMax, centerY, centerZ);

        const backBorder = new THREE.LineSegments(edgesX, lineMat);
        backBorder.rotation.y = Math.PI / 2;
        backBorder.position.set(xMax, centerY, centerZ);

        this.trimPlanesGroup.add(backPlaneMesh);
        this.trimPlanesGroup.add(backBorder);
      }

      this.modelGroup.add(this.trimPlanesGroup);
    }

    // 4. ── Three.js Local Clipping Planes ────────────────────────────────────
    // Dynamic GPU-level clipping planes that slice meshes exactly at the trim boundaries,
    // ensuring parallel and perpendicular filaments are shaved perfectly flat.
    // NOTE: Three.js Plane objects exist in world coordinates, so we must transform
    // them from local space to world space using this.modelGroup.matrix to account
    // for translation/centering transforms.
    const clipPlanes: THREE.Plane[] = [];
    if (s.trim_enabled && s.trim_applied) {
      if (hasLeftY) {
        const p = new THREE.Plane(new THREE.Vector3(0, 1, 0), -yMin);
        p.applyMatrix4(this.modelGroup.matrix);
        clipPlanes.push(p);
      }
      if (hasRightY) {
        const p = new THREE.Plane(new THREE.Vector3(0, -1, 0), yMax);
        p.applyMatrix4(this.modelGroup.matrix);
        clipPlanes.push(p);
      }
      if (hasFrontX) {
        const p = new THREE.Plane(new THREE.Vector3(1, 0, 0), -xMin);
        p.applyMatrix4(this.modelGroup.matrix);
        clipPlanes.push(p);
      }
      if (hasBackX) {
        const p = new THREE.Plane(new THREE.Vector3(-1, 0, 0), xMax);
        p.applyMatrix4(this.modelGroup.matrix);
        clipPlanes.push(p);
      }
    }

    const targetPlanes = clipPlanes.length > 0 ? clipPlanes : null;
    this.material.clippingPlanes = targetPlanes;
    this.material.needsUpdate = true;
    this.trimClipPlanes = targetPlanes;
    this.applyFemOverlayClip();

    this.edgeMaterial.clippingPlanes = targetPlanes;
    this.edgeMaterial.needsUpdate = true;

    if (this.mesh) {
      if (this.mesh.customDepthMaterial) {
        this.mesh.customDepthMaterial.clippingPlanes = targetPlanes;
        this.mesh.customDepthMaterial.needsUpdate = true;
      }
      if (this.mesh.customDistanceMaterial) {
        this.mesh.customDistanceMaterial.clippingPlanes = targetPlanes;
        this.mesh.customDistanceMaterial.needsUpdate = true;
      }
    }
    this.updateStencilCaps();



    // 5. ── Handle Electrodes ──────────────────────────────────────────────────
    if (this.electrodesGroup) {
      this.modelGroup.remove(this.electrodesGroup);
      this.electrodesGroup.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          child.geometry.dispose();
          if (Array.isArray(child.material)) {
            child.material.forEach((m) => m.dispose());
          } else {
            child.material.dispose();
          }
        }
      });
      this.electrodesGroup = null;
    }

    if (!s.electrodes_enabled) {
      return;
    }

    // Create the group
    this.electrodesGroup = new THREE.Group();

    // The scaffold envelope the plates snap to — the same box the kernel builds
    // in `crates/brep/src/electrodes.rs`.  `cleanXBounds` / `cleanYBounds` are
    // already PHYSICAL faces, not centrelines: the backend anchors them to the
    // structural box when the scaffold extents are known and expands the
    // centreline bbox by one filament radius when they aren't (see `apply_trim`
    // in commands.rs).  Adding `r` here a second time is what once made the
    // auto-sized plate a diameter too long and left it floating off the
    // terminal faces.
    const envLoY = (s.trim_enabled && s.trim_applied && hasLeftY) ? yMin : yStart;
    const envHiY = (s.trim_enabled && s.trim_applied && hasRightY) ? yMax : yEnd;
    const envLoX = (s.trim_enabled && s.trim_applied && hasFrontX) ? xMin : xStart;
    const envHiX = (s.trim_enabled && s.trim_applied && hasBackX) ? xMax : xEnd;
    const fallbackH = s.layer_spacing * (s.layer_count - 1) + s.filament_diameter;
    const envLoZ = this.baseBounds ? this.baseBounds.min.z : 0;
    const envHiZ = this.baseBounds ? this.baseBounds.max.z : fallbackH;

    const plates = planElectrodePlates(s, {
      lo: [envLoX, envLoY, envLoZ],
      hi: [envHiX, envHiY, envHiZ],
    });
    if (plates.length === 0) {
      this.modelGroup.add(this.electrodesGroup);
      this.setFemMode(this.currentFemMode);
      return;
    }

    // We use a high-fidelity physical material for wowed metallic silver electrodes
    const electrodeMat = new THREE.MeshPhysicalMaterial({
      color: "#C0C0C0",
      metalness: 1.0,
      roughness: 0.1,
      clearcoat: 0.8,
      clearcoatRoughness: 0.1,
      envMapIntensity: this.renderState.env_intensity,
    });

    if (this.envTarget) {
      electrodeMat.envMap = this.envTarget.texture;
    }

    // Plate geometry, mirroring `build_solid_rounded_plate` / the "full"
    // Minkowski variant in the kernel:
    //
    //  "corners" — the four edges parallel to the plate normal are filleted, so
    //              the plate outline is rounded and its faces stay flat.  Built
    //              as a 2-D rounded-rect profile extruded along the fillet axis
    //              (exact arcs, correct per-face normals).
    //  "full"    — every edge and corner rounded (Minkowski sphere sum).
    //
    // The STEP export remains authoritative for the true analytic geometry.
    const cr = s.electrode_corner_radius ?? 0;
    const mode = s.electrode_corner_mode ?? "corners";
    const fAxis = filletAxis(s.electrode_axis ?? "y", mode);

    /** Centred plate geometry for a box of `size`, filleted about `fAxis`. */
    const makeElectrodeGeom = (size: [number, number, number]): THREE.BufferGeometry => {
      const [sx, sy, sz] = size;
      if (cr <= 1e-4) return new THREE.BoxGeometry(sx, sy, sz);

      if (mode === "full") {
        // All 12 edges + 8 corners; r must not exceed half the smallest side.
        const r = Math.min(cr, Math.min(sx, sy, sz) * 0.45);
        return r <= 1e-4
          ? new THREE.BoxGeometry(sx, sy, sz)
          : new RoundedBoxGeometry(sx, sy, sz, 6, r);
      }

      // Profile plane = the two axes other than the fillet axis, taken in
      // cyclic order so (a, b, fAxis) stays right-handed.
      const a = (fAxis + 1) % 3;
      const b = (fAxis + 2) % 3;
      const hw = size[a] / 2;
      const hh = size[b] / 2;
      const depth = size[fAxis];
      // Same clamp as the kernel: half of the smaller in-plane extent.
      const r = Math.min(cr, hw, hh);
      if (r <= 1e-4) return new THREE.BoxGeometry(sx, sy, sz);

      const shape = new THREE.Shape();
      shape.moveTo(-hw + r, -hh);
      shape.lineTo(hw - r, -hh);
      shape.absarc(hw - r, -hh + r, r, -Math.PI / 2, 0, false);
      shape.lineTo(hw, hh - r);
      shape.absarc(hw - r, hh - r, r, 0, Math.PI / 2, false);
      shape.lineTo(-hw + r, hh);
      shape.absarc(-hw + r, hh - r, r, Math.PI / 2, Math.PI, false);
      shape.lineTo(-hw, -hh + r);
      shape.absarc(-hw + r, -hh + r, r, Math.PI, Math.PI * 1.5, false);

      const geom = new THREE.ExtrudeGeometry(shape, {
        depth,
        bevelEnabled: false,
        steps: 1,
        curveSegments: 12, // 12 segments per 90° arc → smooth fillets
      });
      // ExtrudeGeometry runs 0 → depth along local +Z; centre it, then rotate
      // the local basis (X→a, Y→b, Z→fAxis) into world space.
      geom.translate(0, 0, -depth / 2);
      geom.applyMatrix4(
        new THREE.Matrix4().makeBasis(AXIS_BASIS[a], AXIS_BASIS[b], AXIS_BASIS[fAxis]),
      );
      return geom;
    };

    for (const plate of plates) {
      const size: [number, number, number] = [
        plate.hi[0] - plate.lo[0],
        plate.hi[1] - plate.lo[1],
        plate.hi[2] - plate.lo[2],
      ];
      const mesh = new THREE.Mesh(makeElectrodeGeom(size), electrodeMat);
      mesh.name = plate.label;
      mesh.userData.figRole = "electrode";
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.position.set(
        (plate.lo[0] + plate.hi[0]) / 2,
        (plate.lo[1] + plate.hi[1]) / 2,
        (plate.lo[2] + plate.hi[2]) / 2,
      );
      this.electrodesGroup.add(mesh);
    }

    // Add electrodesGroup to modelGroup so they follow its transformations (rotate/pan/scale)
    this.modelGroup.add(this.electrodesGroup);
    this.setFemMode(this.currentFemMode);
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
  private simTotalDist = 0;

  // Segments reference kept so updateSimMaterial can re-apply per-section colours.
  private simSegments: Segment[] | null = null;

  // Last MaterialState passed to setSimSegments — used in setSimProgress to colour
  // the live extrusion geometry to match the current section.
  private simMaterialState: MaterialState | null = null;
  // Vertical lift (mm) applied to the nozzle group so the elbow exit aligns with
  // the bead centre-line.  Equals bendR = filamentDiameter/2 × 1.4, matching the
  // QuadraticBezierCurve3 end-point offset used in buildSimNozzle.
  private simNozzleLift = 0;

  private simNozzleGroup:     THREE.Group    | null = null;
  private simNozzleMaterials: THREE.Material[]       = [];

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
    // Premium translucent syringe barrel material
    const barrelMat = new THREE.MeshPhysicalMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.35,
      roughness: 0.15,
      metalness: 0.05,
      transmission: 0.9,
      thickness: 1.2,
      ior: 1.47,
      side: THREE.DoubleSide,
    });
    // Opaque ceramic paste inside (matching look-tab physical settings)
    const pasteMat = new THREE.MeshPhysicalMaterial({
      color: this.simMaterialState?.override_color
        ? this.simMaterialState.color
        : 0xddd4be,
      roughness:       this.material.roughness,
      metalness:       this.material.metalness,
      clearcoat:       this.material.clearcoat,
      clearcoatRoughness: this.material.clearcoatRoughness,
      sheen:           this.material.sheen,
      sheenColor:      this.material.sheenColor.clone(),
      sheenRoughness:  this.material.sheenRoughness,
      normalMap:       this.material.normalMap,
      normalScale:     this.material.normalScale ? this.material.normalScale.clone() : undefined,
      envMapIntensity: this.material.envMapIntensity,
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
    // Luer hub colored plastic / anodized aluminum
    const hubMat = new THREE.MeshStandardMaterial({
      color: 0x4fc3f7, metalness: 0.8, roughness: 0.2,
    });
    // Black rubber plunger piston
    const rubberMat = new THREE.MeshStandardMaterial({
      color: 0x1d1d1f, roughness: 0.85, metalness: 0.0,
    });
    // Plunger rod (steel or matching plastic)
    const rodMat = new THREE.MeshStandardMaterial({
      color: 0xdae2e8, metalness: 0.8, roughness: 0.2,
    });

    mats.push(steel, barrelMat, pasteMat, ringMat, boreMat, hubMat, rubberMat, rodMat);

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

    // ── Proportions scaled relative to filament diameter ──────────────────
    const innerR     = filamentDiameter / 2;
    const wallThk    = innerR * 0.15;
    const outerR     = innerR + wallThk;
    const NEEDLE_LEN = innerR * 26.0; // Needle at least twice as long (from 12.0)
    const SEGS       = 24;

    const hubRadius         = outerR * 2.5;
    const collarRadius      = outerR * 3.5;
    const barrelRadius      = outerR * 6.5;
    const barrelInnerRadius = barrelRadius * 0.88;

    const hubHeight       = NEEDLE_LEN * 0.25;
    const flangeHeight    = NEEDLE_LEN * 0.05;
    const collarHeight    = NEEDLE_LEN * 0.25;
    const noseHeight      = NEEDLE_LEN * 0.15;
    const barrelLen       = barrelRadius * 5.0;
    const plungerHeight   = Math.max(1.5, barrelRadius * 0.4);

    const noseStart   = NEEDLE_LEN + hubHeight + collarHeight;
    const barrelStart = noseStart + noseHeight;

    // ── Needle — hollow dispensing tube ──────────────────────────────────
    // Outer barrel — open-ended so end rings and bore are visible
    const outerMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(outerR, outerR, NEEDLE_LEN, SEGS, 1, true),
      steel,
    );
    outerMesh.rotation.x = Math.PI / 2;
    outerMesh.position.z = NEEDLE_LEN / 2;
    group.add(outerMesh);

    // Tip annular face (Z = 0) — metal ring showing the wall cross-section.
    const tipRing = new THREE.Mesh(
      new THREE.RingGeometry(innerR, outerR, SEGS),
      ringMat,
    );
    tipRing.rotation.x = Math.PI;
    tipRing.position.z = 0.001;   // ε above Z=0 prevents z-fighting with floor
    group.add(tipRing);

    // Top annular face (Z = NEEDLE_LEN)
    const topRing = new THREE.Mesh(
      new THREE.RingGeometry(innerR, outerR, SEGS),
      ringMat,
    );
    topRing.position.z = NEEDLE_LEN - 0.001;
    group.add(topRing);

    // Inner bore surface — BackSide dark cylinder
    const boreMesh = new THREE.Mesh(
      new THREE.CylinderGeometry(innerR, innerR, NEEDLE_LEN, SEGS, 1, true),
      boreMat,
    );
    boreMesh.rotation.x = Math.PI / 2;
    boreMesh.position.z = NEEDLE_LEN / 2;
    group.add(boreMesh);

    // ── Live extrusion material ────────────────────────────────────────────
    const extrusionMat = new THREE.MeshPhysicalMaterial({
      color:           this.simMaterialState?.override_color
        ? this.simMaterialState.color
        : 0xddd4be,
      roughness:       this.material.roughness,
      metalness:       this.material.metalness,
      clearcoat:       this.material.clearcoat,
      clearcoatRoughness: this.material.clearcoatRoughness,
      sheen:           this.material.sheen,
      sheenColor:      this.material.sheenColor.clone(),
      sheenRoughness:  this.material.sheenRoughness,
      normalMap:       this.material.normalMap,
      normalScale:     this.material.normalScale ? this.material.normalScale.clone() : undefined,
      envMapIntensity: this.material.envMapIntensity,
    });
    mats.push(extrusionMat);

    // ── 90-degree extrusion elbow ──────────────────────────────────────────
    const elbowGroup = new THREE.Group();
    group.add(elbowGroup);
    group.userData.elbowGroup  = elbowGroup;
    group.userData.extrusionMat = extrusionMat;
    group.userData.pasteMat     = pasteMat;

    const bendR = innerR * 1.4;          // quarter-circle bend radius (30 % shorter)
    const stubLen = bendR;
    const elbowCurve = new THREE.QuadraticBezierCurve3(
      new THREE.Vector3(0,        0, 0),         // start: bore exit at nozzle tip
      new THREE.Vector3(0,        0, -bendR),    // control: tangent going straight −Z
      new THREE.Vector3(-stubLen, 0, -bendR),    // end: horizontal −X, 50 % shorter stub
    );
    const elbowTube = new THREE.TubeGeometry(
      elbowCurve,
      10,              // tubular segments
      innerR,          // tube radius = bore radius (exact match)
      12,              // radial segments
      false,
    );
    elbowGroup.add(new THREE.Mesh(elbowTube, extrusionMat));

    // ── Luer-lock Hub & Syringe assembly ──────────────────────────────────
    // Needle Hub (colored plastic hub of needle): Z: NEEDLE_LEN .. NEEDLE_LEN + hubHeight
    addCyl(hubRadius, outerR, hubHeight, NEEDLE_LEN + hubHeight / 2, hubMat, true);
    // Hub collar flange: Z: NEEDLE_LEN + hubHeight .. NEEDLE_LEN + hubHeight + flangeHeight
    addCyl(hubRadius + outerR * 0.3, hubRadius + outerR * 0.3, flangeHeight, NEEDLE_LEN + hubHeight + flangeHeight / 2, steel, true);

    // Syringe Luer Collar: Z: NEEDLE_LEN + hubHeight .. noseStart
    addCyl(collarRadius, collarRadius, collarHeight, NEEDLE_LEN + hubHeight + collarHeight / 2, barrelMat, true);
    // Syringe Nose Cone: Z: noseStart .. barrelStart
    addCyl(barrelRadius, collarRadius, noseHeight, noseStart + noseHeight / 2, barrelMat, true);

    // Syringe Barrel Body: Z: barrelStart .. barrelStart + barrelLen
    addCyl(barrelRadius, barrelRadius, barrelLen, barrelStart + barrelLen / 2, barrelMat, true);

    // Opaque Ceramic Paste inside the barrel
    const pasteHeight = barrelLen * 0.65;
    const pasteZ = barrelStart + pasteHeight / 2;
    addCyl(barrelInnerRadius - 0.05, barrelInnerRadius - 0.05, pasteHeight, pasteZ, pasteMat);

    // Nose cone paste (tapering from barrelInnerRadius down to Luer connector)
    addCyl(barrelInnerRadius - 0.05, collarRadius - 0.4, noseHeight, noseStart + noseHeight / 2, pasteMat);

    // Collar paste (inside the Luer collar)
    addCyl(collarRadius - 0.4, collarRadius - 0.4, collarHeight, NEEDLE_LEN + hubHeight + collarHeight / 2, pasteMat);

    // Hub paste (inside the Luer hub, tapering down to the needle inner bore)
    addCyl(collarRadius - 0.4, innerR, hubHeight, NEEDLE_LEN + hubHeight / 2, pasteMat);

    // Black Rubber Plunger/Piston on top of paste
    const plungerZ = barrelStart + pasteHeight + plungerHeight / 2;
    addCyl(barrelInnerRadius - 0.05, barrelInnerRadius - 0.05, plungerHeight, plungerZ, rubberMat);

    // Metal Plunger Rod extending out of the top
    const rodLen = (barrelLen - pasteHeight - plungerHeight) + barrelRadius * 1.5;
    const rodZ = barrelStart + pasteHeight + plungerHeight + rodLen / 2;
    addCyl(collarRadius * 0.6, collarRadius * 0.6, rodLen, rodZ, rodMat);

    // Finger flanges (ears)
    addBox(barrelRadius * 2.8, barrelRadius * 1.5, flangeHeight, barrelStart + barrelLen + flangeHeight / 2, barrelMat, true);

    // ── Lighting ──────────────────────────────────────────────────────────
    const nozzleLight = new THREE.PointLight(0xfff4e0, 14, 55, 1.7);
    nozzleLight.position.set(0, 0, 0);
    group.add(nozzleLight);

    const bodyLight = new THREE.PointLight(0xe8eeff, 3, 80, 1.5);
    bodyLight.position.set(0, 0, barrelStart + barrelLen / 2);
    group.add(bodyLight);

    // Very subtle glow sphere at nozzle tip (ceramic is cold — nearly invisible)
    const glowMat = new THREE.MeshBasicMaterial({
      color: 0xfff0d0, transparent: true, opacity: 0.10,
      blending: THREE.AdditiveBlending, depthWrite: false,
    });
    mats.push(glowMat);
    const glow = new THREE.Mesh(new THREE.SphereGeometry(innerR * 1.1, 10, 8), glowMat);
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

    // Save current model matrix and set modelGroup matrix to identity
    // so we don't double-transform the already transformed and sorted mesh.
    this.preSimModelMatrix = this.modelGroup.matrix.clone();
    this.modelGroup.matrix.identity();
    this.modelGroup.matrixWorldNeedsUpdate = true;

    // Store material state for live extrusion colour updates in setSimProgress.
    this.simMaterialState = params.material;
    // Compute the same bendR used by buildSimNozzle so setSimProgress can lift
    // the nozzle group until the elbow's horizontal exit aligns with the bead
    // centre-line: nozzle_Z = bead_center_Z + bendR.
    this.simNozzleLift = (params.filamentDiameter / 2) * 1.4;

    // Use substrateLift because the nozzle group is added to the scene in world space
    const zOff = this.substrateLift;

    // Keep reference for lightweight colour updates in updateSimMaterial().
    this.simSegments = segments;

    // Count extrusion segments
    let extrudeTotal = 0;
    for (const seg of segments) { if (seg.is_extrusion) extrudeTotal++; }

    // Allocate arrays
    const allPos         = new Float32Array(n * 6);
    const cumDist        = new Float32Array(n);

    let totalDist = 0;
    // Bounding-box accumulators for shadow-camera update
    let minX =  Infinity, minY =  Infinity, minZ =  Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

    // Pass 1 — distances, cumulative counts, bounding box.
    // No zOff is applied since the nozzle group moves in modelGroup's local space.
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
    }

    this.simAllPositions   = allPos;
    this.simAllCumDist     = cumDist;
    this.simTotalDist      = totalDist;

    // Update shadow-camera frustum in world space by transforming raw bounds
    const rawBounds = {
      min: new THREE.Vector3(minX, minY, minZ),
      max: new THREE.Vector3(maxX, maxY, maxZ),
    };
    this.lastBounds = this.transformedBox(rawBounds, this.modelGroup.matrix);
    this.updateGroundAndShadowCamera();

    // ── Syringe extruder assembly ──────────────────────────────────────────
    this.simNozzleMaterials = [];
    this.simNozzleGroup     = this.buildSimNozzle(params.filamentDiameter);
    this.simNozzleGroup.visible = false;
    this.scene.add(this.simNozzleGroup); // Add to scene (world) so it does not inherit parent rotation

    this.applyModelTransform();

    return totalDist;
  }

  /**
   * Advance the simulation to `distanceMm` along the path.
   * Finds current segment via binary search on cumulative distances.
   * Call every animation frame — O(log n).
   */
  setSimProgress(distanceMm: number) {
    if (!this.simAllCumDist || !this.simAllPositions) return;

    // Set uniform progress for shader reveal
    this.simProgressUniform.value = distanceMm;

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

    // ── Move nozzle ──────────────────────────────────
    if (this.simNozzleGroup) {
      if (distanceMm >= 0 && segIdx < n) {
        const off0 = segIdx * 6;     // start of segment in position flat-array
        const off1 = segIdx * 6 + 3; // end   of segment
        const pos  = this.simAllPositions;

        const dx      = pos[off1]     - pos[off0];
        const dy      = pos[off1 + 1] - pos[off0 + 1];
        const dz      = pos[off1 + 2] - pos[off0 + 2];
        const dLen    = Math.sqrt(dx * dx + dy * dy);          // XY for elbow orient

        const prevDist = segIdx > 0 ? cumDist[segIdx - 1] : 0;
        const segDist  = cumDist[segIdx] - prevDist;
        const t        = segDist > 1e-6
          ? Math.min(1.0, (distanceMm - prevDist) / segDist)
          : 1.0;

        const baseX = pos[off0]     + dx * t;
        const baseY = pos[off0 + 1] + dy * t;
        const baseZ = pos[off0 + 2] + dz * t;

        const nozzleLift = this.simNozzleLift;
        const stubLen    = nozzleLift;   // same as bendR

        const fwdX = dLen > 1e-6 ? (dx / dLen) * stubLen : 0;
        const fwdY = dLen > 1e-6 ? (dy / dLen) * stubLen : 0;

        this.simNozzleGroup.position.set(
          baseX + fwdX,
          baseY + fwdY,
          baseZ + nozzleLift,
        );

        // ── Rotate extrusion elbow to trail behind the nozzle ─────────────
        const elbowGroup = this.simNozzleGroup.userData.elbowGroup as THREE.Group | null;
        if (elbowGroup) {
          elbowGroup.rotation.z = Math.atan2(dy, dx);
        }

        // ── Sync extrusion colour to current section / material override ───
        const extrusionMat = this.simNozzleGroup.userData.extrusionMat as THREE.MeshPhysicalMaterial | null;
        if (extrusionMat && this.simSegments && this.simMaterialState) {
          const seg = this.simSegments[segIdx];
          const hex = this.simMaterialState.override_color
            ? this.simMaterialState.color
            : (SECTION_COLOR[seg.section] ?? "#cccccc");
          extrusionMat.color.set(hex);
        }

        const pasteMat = this.simNozzleGroup.userData.pasteMat as THREE.MeshPhysicalMaterial | null;
        if (pasteMat && this.simMaterialState) {
          pasteMat.color.set(this.simMaterialState.color);
        }

        this.simNozzleGroup.visible = true;
      } else {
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
    this.simMaterialState = mat;
    if (this.simNozzleGroup) {
      const extrusionMat = this.simNozzleGroup.userData.extrusionMat as THREE.MeshPhysicalMaterial | null;
      if (extrusionMat) {
        extrusionMat.roughness       = Math.max(mat.roughness, 0.045);
        extrusionMat.metalness       = mat.metallic;
        extrusionMat.clearcoat       = mat.clearcoat;
        extrusionMat.clearcoatRoughness = mat.clearcoat_roughness;
        extrusionMat.sheen           = mat.sheen;
        extrusionMat.sheenColor.set(mat.sheen_color);
        extrusionMat.sheenRoughness  = Math.min(0.92, Math.max(0.3, mat.roughness));
        extrusionMat.envMapIntensity = this.material.envMapIntensity;
        extrusionMat.normalMap       = this.material.normalMap;
        if (this.material.normalScale && extrusionMat.normalScale) {
          extrusionMat.normalScale.copy(this.material.normalScale);
        }
        
        // Sync color immediately
        if (mat.override_color) {
          extrusionMat.color.set(mat.color);
        } else if (this.simSegments && this.simAllCumDist) {
          const distanceMm = this.simProgressUniform.value;
          const cumDist = this.simAllCumDist;
          const n = cumDist.length;
          let lo = 0, hi = n - 1;
          while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (cumDist[mid] < distanceMm) lo = mid + 1;
            else                            hi = mid;
          }
          const segIdx = Math.min(lo, n - 1);
          if (segIdx < n) {
            const seg = this.simSegments[segIdx];
            extrusionMat.color.set(SECTION_COLOR[seg.section] ?? "#cccccc");
          }
        }
        extrusionMat.needsUpdate     = true;
      }

      const pasteMat = this.simNozzleGroup.userData.pasteMat as THREE.MeshPhysicalMaterial | null;
      if (pasteMat) {
        pasteMat.color.set(mat.color);
        pasteMat.roughness       = Math.max(mat.roughness, 0.045);
        pasteMat.metalness       = mat.metallic;
        pasteMat.clearcoat       = mat.clearcoat;
        pasteMat.clearcoatRoughness = mat.clearcoat_roughness;
        pasteMat.sheen           = mat.sheen;
        pasteMat.sheenColor.set(mat.sheen_color);
        pasteMat.sheenRoughness  = Math.min(0.92, Math.max(0.3, mat.roughness));
        pasteMat.envMapIntensity = this.material.envMapIntensity;
        pasteMat.normalMap       = this.material.normalMap;
        if (this.material.normalScale && pasteMat.normalScale) {
          pasteMat.normalScale.copy(this.material.normalScale);
        }
        pasteMat.needsUpdate     = true;
      }
    }
  }

  clearSim() {
    this.simProgressUniform.value = 999999.0;

    if (this.preSimModelMatrix) {
      this.modelGroup.matrix.copy(this.preSimModelMatrix);
      this.modelGroup.matrixWorldNeedsUpdate = true;
      this.preSimModelMatrix = null;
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
    this.simTotalDist      = 0;
    this.simSegments       = null;
    this.simMaterialState  = null;
    this.simNozzleLift     = 0;

    // Put the bounds back from the model on screen. They used to be cleared in
    // the expectation that the next setMesh would restore them, but this also
    // runs on every structure switch, after the new model is already in place:
    // nothing restored them, and every structure but the first lost its
    // bounds — the Figures tab then had nothing to frame and stayed empty.
    if (this.baseBounds) {
      this.applyModelTransform();
    } else {
      this.lastBounds = null;
      this.updateGroundAndShadowCamera();
    }
  }
}
