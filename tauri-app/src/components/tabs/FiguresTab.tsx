import { useEffect, useState } from "react";
import {
  Grid2x2, Rows3, Box, Columns2, Download, FileImage, AlertCircle, CheckCircle2,
} from "lucide-react";
import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { useApp } from "@/store";
import { sceneRef } from "@/lib/sceneRef";
import {
  type Pt, type FigStyle, type AxisDir, symTspan, dimension, axisTriad,
  assembleFigureSvg, imagePanel, panelLabel, leaderWithShelf, labelWidth,
} from "@/lib/figureSvg";
import { saveSvgFile, savePngFile, rasterizeSvg } from "@/lib/figureExport";
import { type PShapeScaffoldParams } from "@/lib/types";
import { cn } from "@/lib/utils";

type FigType = "top" | "front" | "iso" | "combined";

const TYPES: { key: FigType; label: string; Icon: typeof Box; tip: string }[] = [
  { key: "top",      label: "Top - L, W, h_p",   Icon: Grid2x2,  tip: "Top view with L, W and pore spacing h_p" },
  { key: "front",    label: "Front - H, h_l, d", Icon: Rows3,    tip: "Front view with H, layer height h_l and strand diameter d" },
  { key: "iso",      label: "Isometric",         Icon: Box,      tip: "Isometric view with CAD axis triad" },
  { key: "combined", label: "Combined (a, b)",   Icon: Columns2, tip: "Two-panel figure: (a) top + (b) front" },
];

const RES = [
  { key: 1, label: "1x", w: 1800, h: 1300 },
  { key: 2, label: "2x", w: 3200, h: 2300 },
  { key: 3, label: "3x", w: 4800, h: 3400 },
];

const FIGURE_WIDTH_PT = 720;

type Proj = (p: [number, number, number]) => Pt;
type Bounds = { min: [number, number, number]; max: [number, number, number] };
type Axes = Record<"x" | "y" | "z", AxisDir>;

function docSize(r: { w: number; h: number }) {
  return { w: FIGURE_WIDTH_PT, h: FIGURE_WIDTH_PT * (r.h / r.w) };
}

function scaleProject(project: Proj, sx: number, sy: number, ox = 0): Proj {
  return (p) => {
    const q = project(p);
    return { x: ox + q.x * sx, y: q.y * sy };
  };
}

function scaleAxes(axes: Record<"x" | "y" | "z", { sx: number; sy: number; depth: number }>): Axes {
  return {
    x: { x: axes.x.sx, y: axes.x.sy, depth: axes.x.depth },
    y: { x: axes.y.sx, y: axes.y.sy, depth: axes.y.depth },
    z: { x: axes.z.sx, y: axes.z.sy, depth: axes.z.depth },
  };
}

export function FiguresTab() {
  const params = useApp((s) => s.scaffold);
  const material = useApp((s) => s.material);
  const parsed = useApp((s) => s.parsed);
  const structures = useApp((s) => s.structures);
  const activeId = useApp((s) => s.activeId);
  const setFigure = useApp((s) => s.setFigure);

  const name = structures.find((s) => s.id === activeId)?.name ?? "structure";

  const [type, setType] = useState<FigType>("combined");
  const [resIdx, setResIdx] = useState(1);
  const [lineW, setLineW] = useState(1);
  const [axisW, setAxisW] = useState(1);
  const [fontPt, setFontPt] = useState(12);
  const [axisFontPt, setAxisFontPt] = useState(10);
  const [axisOffsetX, setAxisOffsetX] = useState(40);
  const [axisOffsetY, setAxisOffsetY] = useState(36);
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null);

  useEffect(() => {
    const id = setTimeout(() => build(), 90);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type, resIdx, lineW, axisW, fontPt, axisFontPt, axisOffsetX, axisOffsetY, params, material, parsed]);

  function annotate(
    view: "top" | "front" | "iso",
    proj: Proj,
    axes: Axes,
    bounds: Bounds,
    p: PShapeScaffoldParams,
    originX: number,
    h: number,
    st: FigStyle,
    axisOffsetX: number,
    axisOffsetY: number,
  ): string {
    const [x0, y0, z0] = bounds.min;
    const [x1, y1, z1] = bounds.max;
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    const cz = (z0 + z1) / 2;
    const c = proj([cx, cy, cz]);
    const d = p.filament_diameter;
    const r = d / 2;
    const k = st.k;
    let s = "";

    if (view === "top") {
      s += dimension(proj([x0, y0, z1]), proj([x1, y0, z1]), c, symTspan("L"), st);
      s += dimension(proj([x0, y0, z1]), proj([x0, y1, z1]), c, symTspan("W"), st);

      const hp0 = y0 + r;
      const hp1 = Math.min(y1 - r, hp0 + p.filament_spacing);
      if (hp1 > hp0 + 1e-6) {
        const hpX = x1 - r;
        s += dimension(
          proj([hpX, hp0, z1]),
          proj([hpX, hp1, z1]),
          c,
          symTspan("h", "p"),
          st,
          { gap: 18 * k },
        );
      }
    } else if (view === "front") {
      s += dimension(proj([x0, cy, z0]), proj([x0, cy, z1]), c, symTspan("H"), st);

      const hl0 = z0 + r;
      const hl1 = Math.min(z1 - r, hl0 + p.layer_spacing);
      if (hl1 > hl0 + 1e-6) {
        s += dimension(
          proj([x1 - r, cy, hl0]),
          proj([x1 - r, cy, hl1]),
          c,
          symTspan("h", "l"),
          st,
          { gap: 18 * k },
        );
      }

      // Draw diameter d as a leader with a shelf on the right side pointing to the transverse layer circle (Layer 3 or 1)
      const targetLayer = p.layer_count > 3 ? 3 : 1;
      const circleCenter = proj([x1 - r, cy, z0 + r + targetLayer * p.layer_spacing]);
      const circleBottom = proj([x1 - r, cy, z0 + targetLayer * p.layer_spacing]);
      const circleRadius = Math.abs(circleBottom.y - circleCenter.y);
      const labelD = "⌀" + symTspan("d");
      const shelfLen = 14 * k + labelWidth(labelD, st.font);
      s += leaderWithShelf(
        circleCenter,
        circleRadius,
        -Math.PI / 4, // point up-right (45 degrees)
        shelfLen,
        labelD,
        st,
      );
    }

    s += axisTriad({ x: originX + axisOffsetX * k, y: h - axisOffsetY * k }, axes, st);
    return s;
  }

  function build() {
    const scene = sceneRef.get();
    if (!scene || !parsed) {
      setFigure(null);
      return;
    }

    const bounds = scene.getFigureBounds();
    let figAspect = 1.385; // default fallback aspect ratio
    if (bounds) {
      const sx = bounds.max[0] - bounds.min[0];
      const sy = bounds.max[1] - bounds.min[1];
      const sz = bounds.max[2] - bounds.min[2];

      const getPaddedAspect = (visW: number, visH: number) => {
        const padX = visW * 0.26 + 6;
        const padY = visH * 0.26 + 6;
        return (visW + padX) / (visH + padY);
      };

      if (type === "top") {
        figAspect = getPaddedAspect(sx, sy);
      } else if (type === "front") {
        figAspect = getPaddedAspect(sx, sz);
      } else if (type === "iso") {
        figAspect = 1.385;
      } else if (type === "combined") {
        const panelAspect = getPaddedAspect(sx, sy);
        figAspect = 2 * panelAspect;
      }
    }

    const baseRes = RES[resIdx];
    const r = {
      key: baseRes.key,
      label: baseRes.label,
      w: baseRes.w,
      h: Math.round(baseRes.w / figAspect),
    };
    const doc = {
      w: FIGURE_WIDTH_PT,
      h: Math.round(FIGURE_WIDTH_PT / figAspect),
    };

    const st: FigStyle = {
      k: doc.h / 520,
      line: lineW,
      axisLine: axisW,
      font: fontPt,
      axisFont: axisFontPt,
    };

    if (type === "combined") {
      const rasterPanelW = r.w / 2;
      const docPanelW = doc.w / 2;
      const a = scene.buildFigureView("top", rasterPanelW, r.h);
      const b = scene.buildFigureView("front", rasterPanelW, r.h);
      if (!a || !b) {
        setFigure(null);
        return;
      }

      const sx = docPanelW / rasterPanelW;
      const sy = doc.h / r.h;
      const projA = scaleProject(a.project, sx, sy);
      const projB = scaleProject(b.project, sx, sy, docPanelW);
      const images =
        imagePanel(a.png, 0, 0, docPanelW, doc.h) +
        imagePanel(b.png, docPanelW, 0, docPanelW, doc.h);

      let body =
        panelLabel(16 * st.k, 27 * st.k, "(a)", st) +
        panelLabel(docPanelW + 16 * st.k, 27 * st.k, "(b)", st);
      body += annotate("top", projA, scaleAxes(a.axes), a.bounds, params, 0, doc.h, st, axisOffsetX, axisOffsetY);
      body += annotate("front", projB, scaleAxes(b.axes), b.bounds, params, docPanelW, doc.h, st, axisOffsetX, axisOffsetY);

      const svg = assembleFigureSvg({ w: doc.w, h: doc.h, images, body });
      setFigure({ svg, width: r.w, height: r.h, modelPng: a.png });
      return;
    }

    const fig = scene.buildFigureView(type, r.w, r.h);
    if (!fig) {
      setFigure(null);
      return;
    }

    const proj = scaleProject(fig.project, doc.w / r.w, doc.h / r.h);
    const images = imagePanel(fig.png, 0, 0, doc.w, doc.h);
    const body = annotate(type, proj, scaleAxes(fig.axes), fig.bounds, params, 0, doc.h, st, axisOffsetX, axisOffsetY);
    const titles: Record<Exclude<FigType, "combined">, string> = {
      top: `${name} - top view`,
      front: `${name} - front view`,
      iso: `${name} - isometric`,
    };
    const svg = assembleFigureSvg({ w: doc.w, h: doc.h, images, body, title: titles[type] });
    setFigure({ svg, width: r.w, height: r.h, modelPng: fig.png });
  }

  async function dlSvg() {
    const fig = useApp.getState().figure;
    if (!fig) return;
    try {
      const p = await saveSvgFile(fig.svg, `${name}_${type}`);
      if (p) setStatus({ ok: true, msg: "Saved vector SVG" });
    } catch (e) {
      setStatus({ ok: false, msg: String(e) });
    }
  }

  async function dlPng() {
    const fig = useApp.getState().figure;
    if (!fig) return;
    try {
      const png = await rasterizeSvg(fig.svg, fig.width, fig.height);
      const p = await savePngFile(png, `${name}_${type}`);
      if (p) setStatus({ ok: true, msg: "Saved figure PNG (transparent)" });
    } catch (e) {
      setStatus({ ok: false, msg: String(e) });
    }
  }

  return (
    <>
      <Section title="Figure type">
        <div className="grid grid-cols-1 gap-1.5">
          {TYPES.map((t) => (
            <button
              key={t.key}
              type="button"
              title={t.tip}
              onClick={() => setType(t.key)}
              className={cn(
                "flex items-center gap-2.5 px-2.5 h-9 rounded-lg border text-[12px] font-medium transition-colors text-left",
                type === t.key
                  ? "border-primary bg-primary/10 text-foreground"
                  : "border-border/50 bg-card/40 text-muted-foreground hover:bg-card/70",
              )}
            >
              <t.Icon className="w-4 h-4 shrink-0 text-primary" />
              {t.label}
            </button>
          ))}
        </div>
      </Section>

      <Section title="Resolution">
        <div className="grid grid-cols-3 gap-1.5">
          {RES.map((r, i) => (
            <button
              key={r.key}
              type="button"
              onClick={() => setResIdx(i)}
              className={cn(
                "h-8 rounded-md text-[12px] font-medium border transition-colors",
                resIdx === i
                  ? "bg-primary text-primary-foreground border-primary"
                  : "bg-card/40 border-border/60 text-muted-foreground hover:bg-accent/40",
              )}
            >
              {r.label}
            </button>
          ))}
        </div>
        <p className="text-[11px] text-muted-foreground">
          {RES[resIdx].w}x{RES[resIdx].h}px raster, fixed-size editable SVG text
        </p>
      </Section>

      <Section title="Annotation style">
        <Slider
          label="Dimension thickness"
          value={lineW} min={0.5} max={3.5} step={0.1} digits={1}
          onChange={setLineW}
        />
        <Slider
          label="Axis thickness"
          value={axisW} min={0.5} max={3.5} step={0.1} digits={1}
          onChange={setAxisW}
        />
        <Slider
          label="Text size, pt"
          value={fontPt} min={8} max={18} step={0.5} digits={1}
          onChange={setFontPt}
        />
        <Slider
          label="Axis text size, pt"
          value={axisFontPt} min={6} max={16} step={0.5} digits={1}
          onChange={setAxisFontPt}
        />
        <Slider
          label="Axis X position"
          value={axisOffsetX} min={20} max={150} step={1} digits={0}
          onChange={setAxisOffsetX}
        />
        <Slider
          label="Axis Y position"
          value={axisOffsetY} min={20} max={150} step={1} digits={0}
          onChange={setAxisOffsetY}
        />
      </Section>

      <Section title="Export">
        <button
          type="button"
          onClick={dlSvg}
          disabled={!parsed}
          className={cn(
            "w-full h-9 inline-flex items-center justify-center gap-2 rounded-lg border text-[12px] font-medium transition-colors",
            "border-primary bg-primary/10 text-foreground hover:bg-primary/20 disabled:opacity-40",
          )}
        >
          <Download className="w-3.5 h-3.5" />
          Download SVG (editable vector)
        </button>
        <button
          type="button"
          onClick={dlPng}
          disabled={!parsed}
          className={cn(
            "w-full h-9 mt-1.5 inline-flex items-center justify-center gap-2 rounded-lg border text-[12px] font-medium transition-colors",
            "border-border/60 bg-card/60 text-foreground/85 hover:bg-accent/60 disabled:opacity-40",
          )}
        >
          <FileImage className="w-3.5 h-3.5" />
          Download PNG (transparent)
        </button>
        <p className="text-[11px] text-muted-foreground mt-1">
          SVG keeps model, dimensions, labels and axes editable. PNG bakes the final composed figure.
        </p>
        {status && (
          <p className={cn(
            "text-[12px] flex items-center gap-1.5 mt-1",
            status.ok ? "text-success" : "text-destructive",
          )}>
            {status.ok ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertCircle className="w-3.5 h-3.5" />}
            {status.msg}
          </p>
        )}
      </Section>
    </>
  );
}
