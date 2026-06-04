import { useEffect, useState } from "react";
import {
  Grid2x2, Rows3, Box, Columns2, Download, FileImage, AlertCircle, CheckCircle2,
} from "lucide-react";
import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { useApp } from "@/store";
import { sceneRef } from "@/lib/sceneRef";
import {
  type Pt, type FigStyle, symTspan, dimension, leader, axisTriad, assembleFigureSvg,
  imagePanel, panelLabel,
} from "@/lib/figureSvg";
import { saveSvgFile, savePngFile, rasterizeSvg } from "@/lib/figureExport";
import { type PShapeScaffoldParams } from "@/lib/types";
import { cn } from "@/lib/utils";

type FigType = "top" | "front" | "iso" | "combined";

const TYPES: { key: FigType; label: string; Icon: typeof Box; tip: string }[] = [
  { key: "top",      label: "Top — L, W, hₚ",   Icon: Grid2x2,  tip: "Top view with L, W and pore spacing hₚ" },
  { key: "front",    label: "Front — H, hₗ, d", Icon: Rows3,    tip: "Front view with H, layer height hₗ and strand d" },
  { key: "iso",      label: "Isometric",         Icon: Box,      tip: "Isometric view with axis triad" },
  { key: "combined", label: "Combined (a, b)",   Icon: Columns2, tip: "Two-panel figure: (a) top + (b) front" },
];

const RES = [
  { key: 1, label: "1×", w: 1800, h: 1300 },
  { key: 2, label: "2×", w: 3200, h: 2300 },
  { key: 3, label: "3×", w: 4800, h: 3400 },
];

const sub = (a: Pt, b: Pt): Pt => ({ x: a.x - b.x, y: a.y - b.y });
const norm2 = (a: Pt): Pt => {
  const l = Math.hypot(a.x, a.y) || 1;
  return { x: a.x / l, y: a.y / l };
};

type Proj = (p: [number, number, number]) => Pt;
type Bounds = { min: [number, number, number]; max: [number, number, number] };

export function FiguresTab() {
  const params     = useApp((s) => s.scaffold);
  const parsed     = useApp((s) => s.parsed);
  const structures = useApp((s) => s.structures);
  const activeId   = useApp((s) => s.activeId);
  const setFigure  = useApp((s) => s.setFigure);

  const name = structures.find((s) => s.id === activeId)?.name ?? "structure";

  const [type, setType] = useState<FigType>("combined");
  const [resIdx, setResIdx] = useState(1);
  const [lineW, setLineW] = useState(1);
  const [fontW, setFontW] = useState(1);
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null);

  useEffect(() => {
    const id = setTimeout(() => build(), 90);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type, resIdx, lineW, fontW, params, parsed]);

  // ── Per-view vector annotations (dims + axis triad) ────────────────────────
  function annotate(
    view: "top" | "front" | "iso",
    proj: Proj,
    bounds: Bounds,
    p: PShapeScaffoldParams,
    originX: number,
    h: number,
    st: FigStyle,
  ): string {
    const [x0, y0, z0] = bounds.min;
    const [x1, y1, z1] = bounds.max;
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, cz = (z0 + z1) / 2;
    const c = proj([cx, cy, cz]);
    const k = st.k;
    let s = "";

    if (view === "top") {
      s += dimension(proj([x0, y0, z1]), proj([x1, y0, z1]), c, symTspan("L"), st);
      s += dimension(proj([x0, y0, z1]), proj([x0, y1, z1]), c, symTspan("W"), st);
      s += dimension(
        proj([x1, y0, z1]),
        proj([x1, Math.min(y1, y0 + p.filament_spacing), z1]),
        c, symTspan("h", "p"), st, { gap: 30 * k },
      );
    } else if (view === "front") {
      s += dimension(proj([x0, cy, z0]), proj([x0, cy, z1]), c, symTspan("H"), st);
      s += dimension(
        proj([x1, cy, z0]),
        proj([x1, cy, Math.min(z1, z0 + p.layer_spacing)]),
        c, symTspan("h", "ℓ"), st, { gap: 30 * k },
      );
      const d = proj([cx, cy, z0]);
      s += leader(d, { x: d.x, y: d.y + 66 * k }, symTspan("d"), st);
    }

    // Axis triad — oriented by the live projection of the world axes.
    const u = Math.max(x1 - x0, y1 - y0, z1 - z0) * 0.25 || 1;
    const dx = norm2(sub(proj([cx + u, cy, cz]), c));
    const dy = norm2(sub(proj([cx, cy + u, cz]), c));
    const dz = norm2(sub(proj([cx, cy, cz + u]), c));
    s += axisTriad({ x: originX + 86 * k, y: h - 86 * k }, { x: dx, y: dy, z: dz }, st);
    return s;
  }

  function build() {
    const scene = sceneRef.get();
    if (!scene || !parsed) { setFigure(null); return; }
    const r = RES[resIdx];
    const st: FigStyle = { k: r.h / 1100, line: lineW, font: fontW };

    if (type === "combined") {
      const pw = r.w / 2;
      const a = scene.buildFigureView("top", pw, r.h);
      const b = scene.buildFigureView("front", pw, r.h);
      if (!a || !b) { setFigure(null); return; }
      const projB: Proj = (p) => { const q = b.project(p); return { x: q.x + pw, y: q.y }; };
      const images = imagePanel(a.png, 0, 0, pw, r.h) + imagePanel(b.png, pw, 0, pw, r.h);
      let body = panelLabel(34 * st.k, 60 * st.k, "(a)", st) + panelLabel(pw + 34 * st.k, 60 * st.k, "(b)", st);
      body += annotate("top", a.project, a.bounds, params, 0, r.h, st);
      body += annotate("front", projB, b.bounds, params, pw, r.h, st);
      const svg = assembleFigureSvg({ w: r.w, h: r.h, images, body });
      setFigure({ svg, width: r.w, height: r.h, modelPng: a.png });
      return;
    }

    const fig = scene.buildFigureView(type, r.w, r.h);
    if (!fig) { setFigure(null); return; }
    const images = imagePanel(fig.png, 0, 0, r.w, r.h);
    const body = annotate(type, fig.project, fig.bounds, params, 0, r.h, st);
    const titles: Record<string, string> = {
      top: `${name} — top view`, front: `${name} — front view`, iso: `${name} — isometric`,
    };
    const svg = assembleFigureSvg({ w: r.w, h: r.h, images, body, title: titles[type] });
    setFigure({ svg, width: r.w, height: r.h, modelPng: fig.png });
  }

  async function dlSvg() {
    const fig = useApp.getState().figure;
    if (!fig) return;
    try {
      const p = await saveSvgFile(fig.svg, `${name}_${type}`);
      if (p) setStatus({ ok: true, msg: "Saved vector SVG" });
    } catch (e) { setStatus({ ok: false, msg: String(e) }); }
  }
  async function dlPng() {
    const fig = useApp.getState().figure;
    if (!fig) return;
    try {
      const png = await rasterizeSvg(fig.svg, fig.width, fig.height);
      const p = await savePngFile(png, `${name}_${type}`);
      if (p) setStatus({ ok: true, msg: "Saved figure PNG (transparent)" });
    } catch (e) { setStatus({ ok: false, msg: String(e) }); }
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
          {RES[resIdx].w}×{RES[resIdx].h}px · model raster transparent, dimensions & axes vector
        </p>
      </Section>

      <Section title="Annotation style">
        <Slider
          label="Line thickness"
          value={lineW} min={0.5} max={3.5} step={0.1} digits={1}
          onChange={setLineW}
        />
        <Slider
          label="Text size"
          value={fontW} min={0.6} max={2.5} step={0.1} digits={1}
          onChange={setFontW}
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
          Download SVG (Illustrator / vector)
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
          Download PNG (figure, transparent)
        </button>
        <p className="text-[11px] text-muted-foreground mt-1">
          SVG keeps dimensions, labels and axes editable in Illustrator. PNG bakes
          the whole figure for PowerPoint / quick paste.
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
