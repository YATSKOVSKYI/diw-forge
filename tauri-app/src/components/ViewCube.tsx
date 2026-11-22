/**
 * ViewCube — professional CAD orientation widget (Autodesk-Fusion style).
 *
 * A real CSS-3D cube locked to the camera (ThreeScene drives its rotation each
 * frame).  It is a *chamfered* cube: 6 face panels + 12 edge tabs + 8 corner
 * tabs — every one of the 26 canonical views is a real, separate click target.
 * Clicking snaps the camera to look from that direction with world-Z up.
 *
 * Six billboarded X/Y/Z (±) labels orbit the cube, projected by ThreeScene so
 * they always stay upright — a clear axis reference.
 */
import { useState, type MutableRefObject } from "react";
import { useApp } from "@/store";

const BOX = 120;            // widget box (must match ThreeScene.CUBE_BOX)
const S = 58;               // cube size (px)
const HALF = S / 2;
const FACE = S * 0.56;      // face-panel side
const EDGE_LONG = S * 0.56; // edge-tab length (along the edge)
const EDGE_THIN = S * 0.2;  // edge-tab width
const CORNER = S * 0.22;    // corner-tab side

type V3 = [number, number, number];

const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const mul = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const norm = (a: V3): V3 => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};

/** matrix3d placing a facet: columns u, −v (CSS y-down), n; translation centre.
 *  The element is centred on the cube origin via margins (see button style),
 *  so this is a pure place-and-orient transform. */
function facetMatrix(centre: V3, u: V3, v: V3, n: V3): string {
  const m = [
     u[0],  u[1],  u[2], 0,
    -v[0], -v[1], -v[2], 0,
     n[0],  n[1],  n[2], 0,
     centre[0], centre[1], centre[2], 1,
  ];
  return `matrix3d(${m.join(",")})`;
}

interface Facet {
  key: string;
  kind: "face" | "edge" | "corner";
  label?: string;
  dir: V3;           // camera view direction (= outward normal)
  w: number;
  h: number;
  transform: string;
}

// ── Build the 26 facets ──────────────────────────────────────────────────────
function buildFacets(): Facet[] {
  const out: Facet[] = [];

  // Faces (n = normal, u = right, v = up, label).
  const faces: { n: V3; u: V3; v: V3; label: string }[] = [
    { n: [0, 0, 1],  u: [1, 0, 0],  v: [0, 1, 0],  label: "TOP" },
    { n: [0, 0, -1], u: [1, 0, 0],  v: [0, -1, 0], label: "BOTTOM" },
    { n: [0, -1, 0], u: [1, 0, 0],  v: [0, 0, 1],  label: "FRONT" },
    { n: [0, 1, 0],  u: [-1, 0, 0], v: [0, 0, 1],  label: "BACK" },
    { n: [1, 0, 0],  u: [0, 1, 0],  v: [0, 0, 1],  label: "RIGHT" },
    { n: [-1, 0, 0], u: [0, -1, 0], v: [0, 0, 1],  label: "LEFT" },
  ];
  for (const f of faces) {
    out.push({
      key: `f-${f.label}`, kind: "face", label: f.label, dir: f.n,
      w: FACE, h: FACE,
      transform: facetMatrix(mul(f.n, HALF), f.u, f.v, f.n),
    });
  }

  // Edges — 12, one per pair of adjacent faces; the tab runs along the free axis.
  const edgeGroups: { a: V3; b: V3; e: V3 }[] = [];
  for (const sx of [-1, 1]) for (const sy of [-1, 1])
    edgeGroups.push({ a: [sx, 0, 0], b: [0, sy, 0], e: [0, 0, 1] });
  for (const sx of [-1, 1]) for (const sz of [-1, 1])
    edgeGroups.push({ a: [sx, 0, 0], b: [0, 0, sz], e: [0, 1, 0] });
  for (const sy of [-1, 1]) for (const sz of [-1, 1])
    edgeGroups.push({ a: [0, sy, 0], b: [0, 0, sz], e: [1, 0, 0] });
  for (const g of edgeGroups) {
    const n = norm(add(g.a, g.b));
    const u = g.e;                       // long axis along the edge
    const v = norm(cross(n, u));         // in-plane up
    const centre = mul(add(g.a, g.b), HALF);
    out.push({
      key: `e-${centre.join(",")}`, kind: "edge", dir: n,
      w: EDGE_LONG, h: EDGE_THIN,
      transform: facetMatrix(centre, u, v, n),
    });
  }

  // Corners — 8 vertices.
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
    const c: V3 = [sx, sy, sz];
    const n = norm(c);
    const ref: V3 = Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    const u = norm(cross(n, ref));
    const v = norm(cross(n, u));
    out.push({
      key: `c-${c.join(",")}`, kind: "corner", dir: n,
      w: CORNER, h: CORNER,
      transform: facetMatrix(mul(c, HALF), u, v, n),
    });
  }

  return out;
}

const FACETS = buildFacets();

// Axis labels (order MUST match ThreeScene.GZ_DIRS: +x,-x,+y,-y,+z,-z).
const AXES: { dir: V3; label: string; color: string; pos: boolean }[] = [
  { dir: [1, 0, 0],  label: "X", color: "#ef5b5b", pos: true  },
  { dir: [-1, 0, 0], label: "X", color: "#ef5b5b", pos: false },
  { dir: [0, 1, 0],  label: "Y", color: "#54c06a", pos: true  },
  { dir: [0, -1, 0], label: "Y", color: "#54c06a", pos: false },
  { dir: [0, 0, 1],  label: "Z", color: "#5b9bef", pos: true  },
  { dir: [0, 0, -1], label: "Z", color: "#5b9bef", pos: false },
];

interface Props {
  cubeRef:  MutableRefObject<HTMLDivElement | null>;
  axisRefs: MutableRefObject<Array<HTMLElement | null>>;
  lineRefs: MutableRefObject<Array<SVGLineElement | null>>;
  onSnapTo: (dir: V3) => void;
  /** Distance from the viewport bottom (px) — raised above a bottom toolbar. */
  bottom?: number;
}

export function ViewCube({ cubeRef, axisRefs, lineRefs, onSnapTo, bottom = 16 }: Props) {
  const theme = useApp((s) => s.theme);
  const [hover, setHover] = useState<string | null>(null);
  const light = theme === "light";

  const faceBg   = light ? "rgba(255,255,255,0.66)"  : "rgba(236,240,252,0.13)";
  const tabBg    = light ? "rgba(248,250,255,0.82)"  : "rgba(236,240,252,0.22)";
  const border   = light ? "rgba(70,80,105,0.30)"    : "rgba(255,255,255,0.24)";
  const labelCol = light ? "rgba(45,52,68,0.92)"     : "rgba(255,255,255,0.94)";

  return (
    <div
      data-doc="viewcube"
      className="absolute z-30 select-none"
      style={{ left: 392, bottom, width: BOX, height: BOX, perspective: 620, transition: "bottom 180ms ease-out" }}
      aria-label="View cube"
    >
      {/* Rotating cube (ThreeScene writes its matrix3d each frame) */}
      <div
        ref={cubeRef}
        style={{
          position: "absolute",
          left: "50%",
          top: "50%",
          marginLeft: -HALF,
          marginTop: -HALF,
          width: S,
          height: S,
          transformStyle: "preserve-3d",
          transformOrigin: "center center",
          zIndex: 10, // Create stacking context so it stays below labels and lines
        }}
      >
        {FACETS.map((f) => {
          const isHover = hover === f.key;
          return (
            <button
              key={f.key}
              type="button"
              title={f.label ?? f.kind}
              onClick={() => onSnapTo(f.dir)}
              onPointerEnter={() => setHover(f.key)}
              onPointerLeave={() => setHover((h) => (h === f.key ? null : h))}
              style={{
                position: "absolute",
                left: "50%",
                top: "50%",
                marginLeft: -f.w / 2,
                marginTop: -f.h / 2,
                width: f.w,
                height: f.h,
                transform: f.transform,
                transformOrigin: "center center",
                backfaceVisibility: "hidden",
                WebkitBackfaceVisibility: "hidden",
                cursor: "pointer",
                padding: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                borderRadius: f.kind === "face" ? 5 : 3,
                border: `1px solid ${isHover ? "hsl(var(--primary))" : border}`,
                background: isHover
                  ? "hsl(var(--primary) / 0.82)"
                  : f.kind === "face" ? faceBg : tabBg,
                boxShadow: f.kind === "face"
                  ? "inset 0 0 0 1px rgba(0,0,0,0.06)"
                  : "none",
                transition: "background 0.1s ease, border-color 0.1s ease",
              }}
            >
              {f.kind === "face" && (
                <span
                  style={{
                    color: isHover ? "#fff" : labelCol,
                    fontSize: 10,
                    fontWeight: 700,
                    letterSpacing: "0.3px",
                    fontFamily: "system-ui, sans-serif",
                    pointerEvents: "none",
                  }}
                >
                  {f.label}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* SVG lines connecting the cube to the billboarded axis labels */}
      <svg
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: BOX,
          height: BOX,
          pointerEvents: "none",
          zIndex: 20, // Render above the cube
        }}
      >
        <defs>
          <marker id="arr-x" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
            <polygon points="0,1 6,3 0,5" fill="#ef5b5b" />
          </marker>
          <marker id="arr-y" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
            <polygon points="0,1 6,3 0,5" fill="#54c06a" />
          </marker>
          <marker id="arr-z" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
            <polygon points="0,1 6,3 0,5" fill="#5b9bef" />
          </marker>
        </defs>
        <line ref={(el) => { lineRefs.current[0] = el; }} stroke="#ef5b5b" strokeWidth="1.5" markerEnd="url(#arr-x)" />
        <line ref={(el) => { lineRefs.current[1] = el; }} stroke="#ef5b5b" strokeWidth="1.5" strokeDasharray="3,2" markerEnd="url(#arr-x)" />
        <line ref={(el) => { lineRefs.current[2] = el; }} stroke="#54c06a" strokeWidth="1.5" markerEnd="url(#arr-y)" />
        <line ref={(el) => { lineRefs.current[3] = el; }} stroke="#54c06a" strokeWidth="1.5" strokeDasharray="3,2" markerEnd="url(#arr-y)" />
        <line ref={(el) => { lineRefs.current[4] = el; }} stroke="#5b9bef" strokeWidth="1.5" markerEnd="url(#arr-z)" />
        <line ref={(el) => { lineRefs.current[5] = el; }} stroke="#5b9bef" strokeWidth="1.5" strokeDasharray="3,2" markerEnd="url(#arr-z)" />
      </svg>

      {/* Billboarded axis labels — positioned each frame by ThreeScene */}
      {AXES.map((a, i) => (
        <button
          key={i}
          type="button"
          title={`${a.pos ? "+" : "−"}${a.label}`}
          onClick={() => onSnapTo(a.dir)}
          ref={(el) => { axisRefs.current[i] = el; }}
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            width: 18,
            height: 18,
            transform: "translate(51px,51px)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            borderRadius: "50%",
            background: a.pos
              ? a.color
              : light
              ? "rgba(255, 255, 255, 0.92)"
              : "rgba(30, 30, 40, 0.92)",
            border: a.pos ? "none" : `1.5px solid ${a.color}`,
            color: a.pos ? "#fff" : a.color,
            fontSize: a.pos ? 11 : 9,
            fontWeight: 800,
            fontFamily: "system-ui, sans-serif",
            cursor: "pointer",
            padding: 0,
            boxShadow: a.pos ? "0 1px 4px rgba(0,0,0,0.4)" : "none",
            textShadow: a.pos ? "0 1px 2px rgba(0,0,0,0.5)" : "none",
          }}
        >
          {a.label}
        </button>
      ))}
    </div>
  );
}
