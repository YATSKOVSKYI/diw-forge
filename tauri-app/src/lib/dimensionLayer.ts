/**
 * 3-D dimension annotations: geometry in the scene, text in the DOM.
 *
 * Why the split — text drawn into a canvas texture goes blurry the moment you
 * zoom, and re-baking it on every parameter change is wasteful.  HTML labels
 * stay crisp at any zoom, inherit the app's theme tokens for free, and cost one
 * `transform` write per label per frame.  The lines, arrowheads and extension
 * ticks are real geometry so they sit in the scene with correct perspective.
 *
 * Cost control:
 *   * geometry is rebuilt only when the dimension set changes, never per frame;
 *   * all lines share **one** `LineSegments` draw call, all arrowheads one
 *     `InstancedMesh`;
 *   * the per-frame work is a projection per label — a couple of dozen at most,
 *     and it early-outs entirely when the layer is hidden.
 */

import * as THREE from "three";

import type { DimSpec, DimTone, SideMarker, Vec3 } from "@/lib/dimensions3d";

/** Annotation palette, tuned to read on both themes without shouting. */
const TONES: Record<"light" | "dark", Record<DimTone, number>> = {
  light: { x: 0xd6452f, y: 0x1a8f52, z: 0x2170c4, detail: 0x9a6600, plate: 0x6d4fbf },
  dark: { x: 0xff8a76, y: 0x4ade9b, z: 0x6cb8ff, detail: 0xffc23d, plate: 0xc0a8ff },
};

/** CSS colour for a tone — same hues as the geometry, for the label accents. */
function toneCss(theme: "light" | "dark", tone: DimTone): string {
  return "#" + TONES[theme][tone].toString(16).padStart(6, "0");
}

interface LabelEntry {
  el: HTMLElement;
  /** Anchor in the layer's local space. */
  anchor: THREE.Vector3;
  /** Outward normal for facing-based fade; `null` = always fully visible. */
  normal: THREE.Vector3 | null;
}

const v3 = (v: Vec3) => new THREE.Vector3(v[0], v[1], v[2]);

export class DimensionLayer {
  /** Add this to whatever group the model lives in, so it follows transforms. */
  readonly group = new THREE.Group();

  private lines: THREE.LineSegments | null = null;
  private arrows: THREE.InstancedMesh | null = null;
  private labelHost: HTMLElement | null = null;
  private labels: LabelEntry[] = [];
  private theme: "light" | "dark" = "dark";
  private digits = 2;

  // Scratch objects — reused every frame so the loop allocates nothing.
  private readonly _p = new THREE.Vector3();
  private readonly _n = new THREE.Vector3();
  private readonly _camDir = new THREE.Vector3();
  private readonly _q = new THREE.Quaternion();
  private readonly _m = new THREE.Matrix4();
  private readonly _scale = new THREE.Vector3();
  private readonly _up = new THREE.Vector3(0, 1, 0);

  constructor() {
    this.group.name = "dimensions";
    // Annotations belong on top of the model, the way they do on a drawing.
    this.group.renderOrder = 999;
    this.group.visible = false;
  }

  /** DOM element the labels live in; pass `null` on unmount. */
  setLabelHost(el: HTMLElement | null) {
    if (this.labelHost === el) return;
    this.clearLabels();
    this.labelHost = el;
  }

  setTheme(theme: "light" | "dark") {
    this.theme = theme;
  }

  /** Decimal places for the values — follows the app's precision setting. */
  setDigits(digits: number) {
    this.digits = Math.max(0, Math.min(4, digits));
  }

  get visible(): boolean {
    return this.group.visible;
  }

  /**
   * Rebuild the annotation set.  Call whenever the parameters, the envelope or
   * the visibility options change — not per frame.
   */
  update(
    specs: DimSpec[],
    sides: SideMarker[],
    sideLabel: (m: SideMarker) => string,
    enabled: boolean,
  ) {
    this.disposeGeometry();
    this.clearLabels();
    this.group.visible = enabled;
    if (!enabled || (specs.length === 0 && sides.length === 0)) return;

    const positions: number[] = [];
    const colors: number[] = [];
    const arrowAt: { at: THREE.Vector3; dir: THREE.Vector3; tone: DimTone }[] = [];

    const pushSeg = (p: THREE.Vector3, q: THREE.Vector3, tone: DimTone) => {
      const c = new THREE.Color(TONES[this.theme][tone]);
      positions.push(p.x, p.y, p.z, q.x, q.y, q.z);
      colors.push(c.r, c.g, c.b, c.r, c.g, c.b);
    };

    // Arrowheads scale with the drawing, not with the zoom: a fixed fraction of
    // the largest span keeps them proportionate on a 5 mm part and a 50 mm one.
    let longest = 0;
    for (const s of specs) longest = Math.max(longest, v3(s.a).distanceTo(v3(s.b)));
    const arrowLen = THREE.MathUtils.clamp(longest * 0.035, 0.12, 1.4);

    for (const spec of specs) {
      const a = v3(spec.a);
      const b = v3(spec.b);
      const off = v3(spec.out).normalize().multiplyScalar(spec.offset);

      if (spec.leader) {
        // A leader: from the feature out to where the label sits.
        const tip = a.clone();
        const end = a.clone().add(off);
        pushSeg(tip, end, spec.tone);
        arrowAt.push({ at: tip, dir: off.clone().normalize().negate(), tone: spec.tone });
        this.addLabel(end, null, spec.symbol, spec.value, spec.tone);
        continue;
      }

      const a2 = a.clone().add(off);
      const b2 = b.clone().add(off);
      // Extension lines run from the feature to just past the dimension line.
      const overshoot = v3(spec.out).normalize().multiplyScalar(arrowLen * 0.9);
      pushSeg(a, a2.clone().add(overshoot), spec.tone);
      pushSeg(b, b2.clone().add(overshoot), spec.tone);
      pushSeg(a2, b2, spec.tone);

      const dir = b2.clone().sub(a2).normalize();
      arrowAt.push({ at: a2, dir: dir.clone().negate(), tone: spec.tone });
      arrowAt.push({ at: b2, dir, tone: spec.tone });

      this.addLabel(a2.clone().add(b2).multiplyScalar(0.5), null, spec.symbol, spec.value, spec.tone);
    }

    if (positions.length > 0) {
      const geom = new THREE.BufferGeometry();
      geom.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
      geom.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
      const mat = new THREE.LineBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.95,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
      });
      this.lines = new THREE.LineSegments(geom, mat);
      this.lines.renderOrder = 999;
      this.group.add(this.lines);
    }

    if (arrowAt.length > 0) {
      const cone = new THREE.ConeGeometry(arrowLen * 0.34, arrowLen, 10);
      // Cones point +Y from their centre; shift so the tip is at the origin.
      cone.translate(0, -arrowLen / 2, 0);
      const mat = new THREE.MeshBasicMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.95,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
      });
      const mesh = new THREE.InstancedMesh(cone, mat, arrowAt.length);
      mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
      this._scale.set(1, 1, 1);
      arrowAt.forEach((arrow, i) => {
        // Point the cone's +Y along `dir`, tip sitting on the dimension line.
        this._q.setFromUnitVectors(this._up, arrow.dir);
        this._m.compose(arrow.at, this._q, this._scale);
        mesh.setMatrixAt(i, this._m);
        mesh.setColorAt(i, new THREE.Color(TONES[this.theme][arrow.tone]));
      });
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.renderOrder = 999;
      mesh.frustumCulled = false;
      this.arrows = mesh;
      this.group.add(mesh);
    }

    for (const marker of sides) {
      this.addSideLabel(v3(marker.at), v3(marker.normal), sideLabel(marker));
    }
  }

  /**
   * Project every label to screen space.  Called once per rendered frame;
   * returns immediately when the layer is hidden.
   */
  project(camera: THREE.Camera, width: number, height: number) {
    if (!this.group.visible || this.labels.length === 0) return;
    this.group.updateWorldMatrix(true, false);
    camera.getWorldDirection(this._camDir);
    const halfW = width / 2;
    const halfH = height / 2;

    for (const label of this.labels) {
      this._p.copy(label.anchor).applyMatrix4(this.group.matrixWorld).project(camera);
      const behind = this._p.z > 1;
      const x = (this._p.x * halfW + halfW).toFixed(1);
      const y = (-this._p.y * halfH + halfH).toFixed(1);

      let opacity = behind ? 0 : 1;
      if (opacity > 0 && label.normal) {
        // Face badges fade out as their face turns away from the camera.
        this._n.copy(label.normal).transformDirection(this.group.matrixWorld);
        const facing = -this._n.dot(this._camDir);
        opacity = facing <= 0.05 ? 0 : Math.min(1, facing * 1.8);
      }
      label.el.style.transform = `translate(-50%,-50%) translate(${x}px,${y}px)`;
      label.el.style.opacity = opacity.toFixed(2);
      label.el.style.visibility = opacity < 0.02 ? "hidden" : "visible";
    }
  }

  dispose() {
    this.disposeGeometry();
    this.clearLabels();
    this.labelHost = null;
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private addLabel(
    anchor: THREE.Vector3,
    normal: THREE.Vector3 | null,
    symbol: string,
    value: number,
    tone: DimTone,
  ) {
    if (!this.labelHost) return;
    const el = document.createElement("div");
    el.className = "dim3d-label";
    el.style.setProperty("--dim-accent", toneCss(this.theme, tone));

    const sym = document.createElement("span");
    sym.className = "dim3d-sym";
    sym.textContent = symbol;
    const val = document.createElement("span");
    val.className = "dim3d-val";
    val.textContent = value.toFixed(this.digits);

    el.append(sym, val);
    this.labelHost.appendChild(el);
    this.labels.push({ el, anchor, normal });
  }

  private addSideLabel(anchor: THREE.Vector3, normal: THREE.Vector3, text: string) {
    if (!this.labelHost) return;
    const el = document.createElement("div");
    el.className = "dim3d-label dim3d-side";
    el.textContent = text;
    this.labelHost.appendChild(el);
    this.labels.push({ el, anchor, normal });
  }

  private clearLabels() {
    for (const label of this.labels) label.el.remove();
    this.labels = [];
  }

  private disposeGeometry() {
    if (this.lines) {
      this.group.remove(this.lines);
      this.lines.geometry.dispose();
      (this.lines.material as THREE.Material).dispose();
      this.lines = null;
    }
    if (this.arrows) {
      this.group.remove(this.arrows);
      this.arrows.geometry.dispose();
      (this.arrows.material as THREE.Material).dispose();
      this.arrows.dispose();
      this.arrows = null;
    }
  }
}
