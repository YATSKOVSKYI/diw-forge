import { useCallback, useEffect, useRef, useState } from "react";
import { Images, ZoomIn, ZoomOut, Maximize2 } from "lucide-react";
import { useApp } from "@/store";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import { getDefaultDimensionConfigs } from "@/lib/types";

// Clears the floating ActivityBar + Inspector on the left.
const PANEL_W = 60 + 320;

const MIN_ZOOM = 0.15;
const MAX_ZOOM = 24;

/**
 * Full-area figure view — shows the *composed* publication figure (not the live
 * 3D scene) on a white "paper" canvas so the dark vector annotations read
 * correctly.  The SVG is injected inline so embedded raster + vector overlay
 * render exactly as they will export.
 *
 * The paper pans and zooms. A figure of a scaffold is mostly small marks —
 * arrows a couple of millimetres long, a legend in eight-point type — and
 * judging whether those are right at page size is guesswork. Because the
 * annotations are vector, zooming in resolves them properly instead of
 * enlarging pixels; the only part that eventually softens is the rendered body,
 * which is a photograph of a solid and has nothing selectable in it anyway.
 */
export function FiguresView() {
  const { t } = useTranslation();
  const figure = useApp((s) => s.figure);
  const hasModel = useApp((s) => s.parsed !== null);
  const selectedDimIds = useApp((s) => s.selectedDimIds);
  const setSelectedDimIds = useApp((s) => s.setSelectedDimIds);

  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragging = useRef<{ x: number; y: number; px: number; py: number } | null>(null);
  const setCustomDimensions = useApp((s) => s.setCustomDimensions);
  // Dragging a callout: its label (ptrX/ptrY) or one of its anchors (anc[i]),
  // in the figure's units (the pointer group carries its scale in data-k).
  const ptrDrag = useRef<{
    id: string;
    kind: "label" | "anchor";
    idx: number;
    x: number;
    y: number;
    unitsPerPx: number;
    k: number;
    start: [number, number];
    anc: [number, number][];
    moved: boolean;
  } | null>(null);
  const hostRef = useRef<HTMLDivElement>(null);

  const reset = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  // A new figure starts fresh: keeping the old pan would leave the reader
  // looking at empty paper.
  useEffect(() => {
    reset();
  }, [figure?.svg?.length, reset]);

  const zoomAt = useCallback((factor: number, cx?: number, cy?: number) => {
    setZoom((z) => {
      const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, z * factor));
      if (cx !== undefined && cy !== undefined) {
        // Keep the point under the cursor where it is.
        setPan((p) => ({
          x: cx - ((cx - p.x) * next) / z,
          y: cy - ((cy - p.y) * next) / z,
        }));
      }
      return next;
    });
  }, []);

  const onWheel = (e: React.WheelEvent) => {
    if (!figure) return;
    e.preventDefault();
    const rect = hostRef.current?.getBoundingClientRect();
    const cx = rect ? e.clientX - rect.left : undefined;
    const cy = rect ? e.clientY - rect.top : undefined;
    zoomAt(e.deltaY < 0 ? 1.12 : 1 / 1.12, cx, cy);
  };

  const onPointerDown = (e: React.PointerEvent) => {
    // Left drag pans; a drag on a callout moves its label or anchor; a plain
    // click still selects an annotation.
    if (e.button !== 0) return;
    const target = e.target as Element;
    const group = target.closest?.("[data-ptr]");
    const svg = group ? (group as SVGGraphicsElement).ownerSVGElement : null;
    if (group && svg) {
      const id = group.getAttribute("data-dim-id") ?? "";
      const k = parseFloat(group.getAttribute("data-k") ?? "1") || 1;
      const handle = target.closest("[data-drag]");
      const kind = handle?.getAttribute("data-drag") === "anchor" ? "anchor" : "label";
      const idx = parseInt(handle?.getAttribute("data-idx") ?? "0", 10) || 0;
      const vb = svg.viewBox.baseVal;
      const rect = svg.getBoundingClientRect();
      const unitsPerPx = vb && vb.width > 0 && rect.width > 0 ? vb.width / rect.width : 1;
      const cfg = useApp.getState().customDimensions[id] ?? {};
      const def = getDefaultDimensionConfigs()[id] ?? {};
      const anc = (cfg.anc ?? def.anc ?? []).map((p) => [p[0], p[1]] as [number, number]);
      while (anc.length <= idx) anc.push([0, 0]);
      const start: [number, number] = kind === "label"
        ? [cfg.ptrX ?? def.ptrX ?? 0, cfg.ptrY ?? def.ptrY ?? 0]
        : [anc[idx][0], anc[idx][1]];
      ptrDrag.current = { id, kind, idx, x: e.clientX, y: e.clientY, unitsPerPx, k, start, anc, moved: false };
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      return;
    }
    dragging.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const p = ptrDrag.current;
    if (p) {
      const dx = e.clientX - p.x;
      const dy = e.clientY - p.y;
      if (!p.moved && Math.abs(dx) + Math.abs(dy) < 3) return;
      p.moved = true;
      const v: [number, number] = [
        Math.round(p.start[0] + (dx * p.unitsPerPx) / p.k),
        Math.round(p.start[1] + (dy * p.unitsPerPx) / p.k),
      ];
      if (p.kind === "label") {
        setCustomDimensions({ [p.id]: { ptrX: v[0], ptrY: v[1] } });
      } else {
        const anc = p.anc.map((q) => [q[0], q[1]] as [number, number]);
        anc[p.idx] = v;
        setCustomDimensions({ [p.id]: { anc } });
      }
      return;
    }
    const d = dragging.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (Math.abs(dx) + Math.abs(dy) > 2) {
      setPan({ x: d.px + dx, y: d.py + dy });
    }
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const p = ptrDrag.current;
    if (p) {
      // A drag or a click on a callout selects it (shift adds it).
      if (e.shiftKey || e.metaKey) {
        if (!selectedDimIds.includes(p.id)) setSelectedDimIds([...selectedDimIds, p.id]);
      } else {
        setSelectedDimIds([p.id]);
      }
    }
    ptrDrag.current = null;
    dragging.current = null;
    (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
  };

  const handleClick = (e: React.MouseEvent) => {
    const target = e.target as SVGElement;
    const group = target.closest("[data-dim-id]");
    if (group) {
      const dimId = group.getAttribute("data-dim-id");
      if (dimId) {
        e.stopPropagation();
        if (e.shiftKey || e.metaKey) {
          if (selectedDimIds.includes(dimId)) {
            setSelectedDimIds(selectedDimIds.filter((id) => id !== dimId));
          } else {
            setSelectedDimIds([...selectedDimIds, dimId]);
          }
        } else {
          setSelectedDimIds([dimId]);
        }
        return;
      }
    }
    setSelectedDimIds([]);
  };

  const btn =
    "w-8 h-8 grid place-items-center rounded-lg border border-border/50 bg-card/80 " +
    "text-muted-foreground hover:text-foreground hover:bg-card transition-colors backdrop-blur";

  return (
    <div
      data-doc="figuresview"
      ref={hostRef}
      className="absolute inset-0 z-10 bg-background overflow-hidden"
      style={{ paddingLeft: PANEL_W }}
      onWheel={onWheel}
    >
      {figure && (
        <div className="absolute right-4 top-4 z-20 flex flex-col gap-1.5">
          <button type="button" className={btn} title={t("figures.zoom_in")} onClick={() => zoomAt(1.25)}>
            <ZoomIn className="w-4 h-4" />
          </button>
          <button type="button" className={btn} title={t("figures.zoom_out")} onClick={() => zoomAt(1 / 1.25)}>
            <ZoomOut className="w-4 h-4" />
          </button>
          <button type="button" className={btn} title={t("figures.zoom_reset")} onClick={reset}>
            <Maximize2 className="w-4 h-4" />
          </button>
          <span className="text-[10px] text-center text-muted-foreground tabular-nums">
            {Math.round(zoom * 100)}%
          </span>
        </div>
      )}

      <div
        className={cn(
          "w-full h-full flex items-center justify-center pl-6 pr-16",
          figure && "cursor-grab active:cursor-grabbing",
        )}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        {figure ? (
          <div
            className="figure-canvas-wrapper rounded-xl bg-white shadow-2xl shadow-black/40 border border-border/40 p-3"
            style={{
              transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
              transformOrigin: "center center",
              // The paper stops reflowing while it is being inspected, so a
              // zoom is a zoom and not a re-layout.
              willChange: "transform",
            }}
            onClick={handleClick}
          >
            <div className="figure-host" dangerouslySetInnerHTML={{ __html: figure.svg }} />
          </div>
        ) : (
          <div className="flex flex-col items-center gap-3 text-muted-foreground">
            <Images className="w-9 h-9 opacity-40" />
            <p className="text-[13px]">{hasModel ? t("figures.building_hint") : t("figures.empty_hint")}</p>
          </div>
        )}
      </div>
    </div>
  );
}
