/**
 * OrientationGizmo — bottom-left glassmorphism axis widget.
 *
 * Six coloured axis balls are rendered as DOM buttons.  ThreeScene projects
 * world-axis directions through the view matrix every RAF frame and writes
 * CSS transform + opacity + zIndex directly onto the elements, so no React
 * re-renders are needed at runtime.  Clicking any ball triggers a smooth
 * camera-snap animation via ThreeScene.snapToAxis().
 */
import { useRef, type MutableRefObject } from "react";

// ── Axis definitions ────────────────────────────────────────────────────────
// Ordered to match ThreeScene.GZ_DIRS: [+x, -x, +y, -y, +z, -z]
const AXES = [
  { id: "+x", label: "X",  color: "#e05050", glow: "#e05050",  pos: true  },
  { id: "-x", label: "",   color: "#7a2e2e", glow: "none",     pos: false },
  { id: "+y", label: "Y",  color: "#42b05a", glow: "#42b05a",  pos: true  },
  { id: "-y", label: "",   color: "#245e30", glow: "none",     pos: false },
  { id: "+z", label: "Z",  color: "#3d82e8", glow: "#3d82e8",  pos: true  },
  { id: "-z", label: "",   color: "#1a3870", glow: "none",     pos: false },
] as const;

// ── Props ───────────────────────────────────────────────────────────────────
interface Props {
  /** Ref array that Viewport passes to ThreeScene.setGizmoRefs() after mount. */
  refsRef:  MutableRefObject<Array<HTMLElement | null>>;
  /** Called when an axis ball is clicked — forwarded to ThreeScene.snapToAxis(). */
  onSnapTo: (id: string) => void;
}

// ── Component ───────────────────────────────────────────────────────────────
export function OrientationGizmo({ refsRef, onSnapTo }: Props) {
  // Keep a stable local ref we sync into `refsRef` via callback refs
  const localRefs = useRef<Array<HTMLElement | null>>(Array(6).fill(null));

  // left = ActivityBar(60) + Inspector(320) + margin(12) = 392 px
  // z-30 floats above the glass panels (z-20)
  return (
    <div
      className="absolute bottom-3 select-none z-30"
      style={{ left: 392, width: 90, height: 90 }}
      aria-label="Orientation gizmo"
    >
      {/* ── Glassmorphism backdrop ──────────────────────────────────────── */}
      <div
        className="absolute inset-0 rounded-full pointer-events-none"
        style={{
          background:
            "radial-gradient(ellipse at 38% 32%, rgba(255,255,255,0.07) 0%, rgba(0,0,0,0) 65%), " +
            "rgba(8, 10, 20, 0.52)",
          backdropFilter:       "blur(22px) saturate(1.7)",
          WebkitBackdropFilter: "blur(22px) saturate(1.7)",
          border:     "1px solid rgba(255,255,255,0.10)",
          boxShadow:
            "0 10px 40px rgba(0,0,0,0.55), " +
            "0 2px 8px rgba(0,0,0,0.35), " +
            "inset 0 1px 0 rgba(255,255,255,0.09), " +
            "inset 0 -1px 0 rgba(0,0,0,0.25)",
        }}
      />

      {/* ── Subtle inner ring (depth cue) ───────────────────────────────── */}
      <svg
        className="absolute inset-0 pointer-events-none"
        viewBox="0 0 90 90"
        style={{ overflow: "visible" }}
      >
        <circle
          cx="45" cy="45" r="31"
          stroke="rgba(255,255,255,0.05)" strokeWidth="0.75" fill="none"
        />
        {/* Centre dot */}
        <circle cx="45" cy="45" r="3" fill="rgba(200,200,220,0.35)" />
      </svg>

      {/* ── Axis ball buttons ───────────────────────────────────────────── */}
      {/* Parent is the positioning context; ThreeScene writes left=0/top=0
          + transform on each button imperatively every RAF frame.          */}
      <div style={{ position: "relative", width: "100%", height: "100%" }}>
        {AXES.map((ax, i) => {
          const size = ax.pos ? 28 : 14;
          return (
            <button
              key={ax.id}
              title={ax.id}
              ref={el => {
                localRefs.current[i] = el;
                refsRef.current[i]   = el;
              }}
              onClick={() => onSnapTo(ax.id)}
              style={{
                position:     "absolute",
                left:         0,
                top:          0,
                width:        size,
                height:       size,
                // Initial: visually centred (ThreeScene overwrites each frame)
                transform:    `translate(${45 - size / 2}px, ${45 - size / 2}px)`,
                borderRadius: "50%",
                background:   ax.color,
                boxShadow:    ax.pos
                  ? `0 0 10px ${ax.glow}70, 0 2px 6px rgba(0,0,0,0.5), inset 0 1px 0 rgba(255,255,255,0.22)`
                  : "0 1px 4px rgba(0,0,0,0.45)",
                border:       ax.pos ? "1px solid rgba(255,255,255,0.18)" : "none",
                cursor:       "pointer",
                display:      "flex",
                alignItems:   "center",
                justifyContent: "center",
                color:        "rgba(255,255,255,0.92)",
                fontSize:     10,
                fontWeight:   700,
                fontFamily:   "system-ui, sans-serif",
                letterSpacing: "-0.3px",
                // Text shadow for label legibility over the ball colour
                textShadow:   "0 1px 3px rgba(0,0,0,0.7)",
                // Transitions only for interactive states (not transform — ThreeScene owns that)
                transition:   "filter 0.12s ease, box-shadow 0.12s ease",
              }}
              onMouseEnter={e => {
                (e.currentTarget as HTMLElement).style.filter = "brightness(1.3)";
              }}
              onMouseLeave={e => {
                (e.currentTarget as HTMLElement).style.filter = "";
              }}
            >
              {ax.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
