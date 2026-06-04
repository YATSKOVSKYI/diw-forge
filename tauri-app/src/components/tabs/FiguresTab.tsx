import { useEffect, useState } from "react";
import {
  Grid2x2, Rows3, Box, Download, FileImage, AlertCircle, CheckCircle2,
} from "lucide-react";
import { Section } from "@/components/ui/Section";
import { useApp } from "@/store";
import { sceneRef } from "@/lib/sceneRef";
import { scaffoldMetrics } from "@/lib/scaffoldMetrics";
import {
  type Pt, symTspan, dimension, leader, axisTriad, assembleFigureSvg,
} from "@/lib/figureSvg";
import { saveSvgFile, savePngFile } from "@/lib/figureExport";
import { cn } from "@/lib/utils";

type FigType = "top" | "front" | "iso";

const TYPES: { key: FigType; label: string; Icon: typeof Box; tip: string }[] = [
  { key: "top",   label: "Top · L,W,hₚ",  Icon: Grid2x2, tip: "Top view with L, W and pore spacing hₚ" },
  { key: "front", label: "Front · H,hₗ,d", Icon: Rows3,   tip: "Front view with H, layer height hₗ and strand d" },
  { key: "iso",   label: "Isometric",      Icon: Box,     tip: "Isometric view with an axis triad" },
];

const RES = [
  { key: 1, label: "1×", w: 1500, h: 1100 },
  { key: 2, label: "2×", w: 3000, h: 2200 },
  { key: 3, label: "3×", w: 4500, h: 3300 },
];

function norm2(a: Pt): Pt {
  const l = Math.hypot(a.x, a.y) || 1;
  return { x: a.x / l, y: a.y / l };
}

export function FiguresTab() {
  const params      = useApp((s) => s.scaffold);
  const parsed      = useApp((s) => s.parsed);
  const structures  = useApp((s) => s.structures);
  const activeId    = useApp((s) => s.activeId);

  const name = structures.find((s) => s.id === activeId)?.name ?? "structure";

  const [type, setType] = useState<FigType>("top");
  const [resIdx, setResIdx] = useState(0);
  const [svg, setSvg] = useState<string | null>(null);
  const [png, setPng] = useState<string | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null);

  // ── Build the figure whenever inputs change ────────────────────────────────
  useEffect(() => {
    const id = setTimeout(() => buildFigure(), 80);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type, resIdx, params, parsed]);

  function buildFigure() {
    const scene = sceneRef.get();
    if (!scene || !parsed) {
      setSvg(null); setPng(null);
      return;
    }
    const r = RES[resIdx];
    const view = type === "iso" ? "iso" : type;
    const fig = scene.buildFigureView(view as "top" | "front" | "iso", r.w, r.h);
    if (!fig) { setSvg(null); setPng(null); return; }

    const { project, bounds, png: pngUrl } = fig;
    const [x0, y0, z0] = bounds.min;
    const [x1, y1, z1] = bounds.max;
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, cz = (z0 + z1) / 2;
    const centerPx = project([cx, cy, cz]);

    const m = scaffoldMetrics(params);
    let body = "";

    if (type === "top") {
      // L along X (front edge), W along Y (left edge), hₚ = one pitch in Y.
      const L_a = project([x0, y0, z1]); const L_b = project([x1, y0, z1]);
      const W_a = project([x0, y0, z1]); const W_b = project([x0, y1, z1]);
      const hp_a = project([x1, y0, z1]);
      const hp_b = project([x1, Math.min(y1, y0 + params.filament_spacing), z1]);
      body += dimension(L_a, L_b, centerPx, symTspan("L"), { value: `${params.structure_length} mm` });
      body += dimension(W_a, W_b, centerPx, symTspan("W"), { value: `${params.structure_width} mm` });
      body += dimension(hp_a, hp_b, centerPx, symTspan("h", "p"), { gap: 26, value: `${params.filament_spacing.toFixed(2)} mm` });
    } else if (type === "front") {
      // H along Z (left edge), hₗ = one layer pitch in Z, d = strand leader.
      const H_a = project([x0, cy, z0]); const H_b = project([x0, cy, z1]);
      const hl_a = project([x1, cy, z0]);
      const hl_b = project([x1, cy, Math.min(z1, z0 + params.layer_spacing)]);
      body += dimension(H_a, H_b, centerPx, symTspan("H"), { value: `${m.H.toFixed(2)} mm` });
      body += dimension(hl_a, hl_b, centerPx, symTspan("h", "ℓ"), { gap: 26, value: `${params.layer_spacing.toFixed(2)} mm` });
      const dPt = project([(x0 + x1) / 2, cy, z0]);
      body += leader(dPt, { x: dPt.x, y: dPt.y + 70 }, `${symTspan("d")}<tspan font-style="normal" font-size="0.74em" fill="#5a6675"> = ${params.filament_diameter.toFixed(2)} mm</tspan>`);
    }

    // Axis triad (vector) — bottom-left, oriented from the live projection.
    const u = Math.max(...[x1 - x0, y1 - y0, z1 - z0]) * 0.25 || 1;
    const dirX = norm2(sub(project([cx + u, cy, cz]), centerPx));
    const dirY = norm2(sub(project([cx, cy + u, cz]), centerPx));
    const dirZ = norm2(sub(project([cx, cy, cz + u]), centerPx));
    body += axisTriad({ x: 86, y: r.h - 86 }, { x: dirX, y: dirY, z: dirZ });

    const titleMap: Record<FigType, string> = {
      top: `${name} — top view`,
      front: `${name} — front view`,
      iso: `${name} — isometric`,
    };
    const out = assembleFigureSvg({ w: r.w, h: r.h, pngHref: pngUrl, body, title: titleMap[type] });
    setSvg(out);
    setPng(pngUrl);
  }

  function sub(a: Pt, b: Pt): Pt { return { x: a.x - b.x, y: a.y - b.y }; }

  const previewSrc = svg
    ? `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
    : null;

  async function dlSvg() {
    if (!svg) return;
    try {
      const p = await saveSvgFile(svg, `${name}_${type}`);
      if (p) setStatus({ ok: true, msg: "Saved vector SVG" });
    } catch (e) { setStatus({ ok: false, msg: String(e) }); }
  }
  async function dlPng() {
    if (!png) return;
    try {
      const p = await savePngFile(png, `${name}_${type}_model`);
      if (p) setStatus({ ok: true, msg: "Saved transparent PNG" });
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
          {RES[resIdx].w}×{RES[resIdx].h}px · model raster is transparent, annotations are vector
        </p>
      </Section>

      <Section title="Preview">
        {previewSrc ? (
          <div className="rounded-xl border border-border/50 bg-[repeating-conic-gradient(#2a2a30_0%_25%,#1e1e24_0%_50%)_50%/16px_16px] overflow-hidden">
            <img src={previewSrc} alt="figure preview" className="w-full h-auto block" />
          </div>
        ) : (
          <div className="rounded-xl border border-dashed border-border/50 p-6 text-center text-[12px] text-muted-foreground flex flex-col items-center gap-2">
            <FileImage className="w-6 h-6 opacity-40" />
            Generate or open a model first — then a figure renders here.
          </div>
        )}
      </Section>

      <Section title="Export">
        <button
          type="button"
          onClick={dlSvg}
          disabled={!svg}
          className={cn(
            "w-full h-9 inline-flex items-center justify-center gap-2 rounded-lg border text-[12px] font-medium transition-colors",
            "border-primary bg-primary/10 text-foreground hover:bg-primary/20 disabled:opacity-40",
          )}
        >
          <Download className="w-3.5 h-3.5" />
          Download SVG (Illustrator / PowerPoint)
        </button>
        <button
          type="button"
          onClick={dlPng}
          disabled={!png}
          className={cn(
            "w-full h-9 mt-1.5 inline-flex items-center justify-center gap-2 rounded-lg border text-[12px] font-medium transition-colors",
            "border-border/60 bg-card/60 text-foreground/85 hover:bg-accent/60 disabled:opacity-40",
          )}
        >
          <FileImage className="w-3.5 h-3.5" />
          Download model PNG (transparent)
        </button>
        <p className="text-[11px] text-muted-foreground mt-1">
          The SVG embeds the high-res model and keeps dimensions, labels and axes
          as editable vectors.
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
