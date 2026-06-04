import { useEffect, useState } from "react";
import {
  Grid2x2, Rows3, Box, Columns2, Download, FileImage, AlertCircle, CheckCircle2,
  Layers, Scissors,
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

type FigType = "top" | "front" | "iso" | "combined" | "layer_by_layer" | "assembly";

const TYPES: { key: FigType; label: string; Icon: typeof Box; tip: string }[] = [
  { key: "top",      label: "Top - L, W, h_p",   Icon: Grid2x2,  tip: "Top view with L, W and pore spacing h_p" },
  { key: "front",    label: "Front - H, h_l, d", Icon: Rows3,    tip: "Front view with H, layer height h_l and strand diameter d" },
  { key: "iso",      label: "Isometric",         Icon: Box,      tip: "Isometric view with CAD axis triad" },
  { key: "combined", label: "Combined (a, b)",   Icon: Columns2, tip: "Two-panel figure: (a) top + (b) front" },
  { key: "layer_by_layer", label: "Layer-by-Layer", Icon: Layers, tip: "Three-panel figure: (a) Layer 1, (b) Mid-print, (c) Full" },
  { key: "assembly", label: "Assembly Sequence", Icon: Scissors, tip: "Three-panel figure: (a) Exploded, (b) Trimmed, (c) Final Stack" },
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

  // Independent axis settings per view (top, front, iso)
  interface AxisConfig {
    fontPt: number;
    offsetX: number;
    offsetY: number;
  }
  const [axisConfigs, setAxisConfigs] = useState<Record<"top" | "front" | "iso", AxisConfig>>({
    top: { fontPt: 10, offsetX: 40, offsetY: 36 },
    front: { fontPt: 10, offsetX: 40, offsetY: 36 },
    iso: { fontPt: 10, offsetX: 40, offsetY: 36 },
  });

  // Active panel being edited in combined view ("top" or "front")
  const [activeCombinedPanel, setActiveCombinedPanel] = useState<"top" | "front">("top");

  // Titles and labels customization
  const [customTitle, setCustomTitle] = useState("");
  const [titlePt, setTitlePt] = useState(12);
  const [labelPt, setLabelPt] = useState(14);
  const [labelOffsetX, setLabelOffsetX] = useState(16);
  const [labelOffsetY, setLabelOffsetY] = useState(27);
  const [diameterLayer, setDiameterLayer] = useState(2);
  const [arrowSize, setArrowSize] = useState(1.0);
  const [axisArrowSize, setAxisArrowSize] = useState(1.0);

  // Hatching & cut face customization
  const [cutBaseColorMode, setCutBaseColorMode] = useState<"pink" | "material" | "gray" | "black" | "white">("pink");
  const [cutStripeColorMode, setCutStripeColorMode] = useState<"dark" | "black" | "white" | "none">("dark");
  const [hatchSpacing, setHatchSpacing] = useState(16);
  const [hatchThickness, setHatchThickness] = useState(3.5);

  // Custom Pointer Labels
  const [labelCoreScaffold, setLabelCoreScaffold] = useState("Core Scaffold");
  const [labelSacrificialBorder, setLabelSacrificialBorder] = useState("Sacrificial Border");
  const [labelTrimmedScaffold, setLabelTrimmedScaffold] = useState("Trimmed Scaffold");
  const [labelSilverElectrode, setLabelSilverElectrode] = useState("Silver Electrode");

  // Pointer Offset Settings
  const [ptrCoreX, setPtrCoreX] = useState(-30);
  const [ptrCoreY, setPtrCoreY] = useState(-35);
  const [ptrBorderX, setPtrBorderX] = useState(20);
  const [ptrBorderY, setPtrBorderY] = useState(-35);

  const [ptrTrimmedX, setPtrTrimmedX] = useState(0);
  const [ptrTrimmedY, setPtrTrimmedY] = useState(-45);
  const [ptrElectrodeX, setPtrElectrodeX] = useState(25);
  const [ptrElectrodeY, setPtrElectrodeY] = useState(-30);

  // Pointer line and dot sizes
  const [pointerLineW, setPointerLineW] = useState(0.75); // multiplier on st.line
  const [pointerDotR, setPointerDotR] = useState(1.8);    // absolute radius in points (scaled by st.k)

  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null);

  const activeViewKey =
    type === "combined"
      ? activeCombinedPanel
      : type === "layer_by_layer" || type === "assembly"
      ? "iso"
      : type;
  const currentAxisConfig = axisConfigs[activeViewKey as "top" | "front" | "iso"];

  const updateAxisConfig = (patch: Partial<AxisConfig>) => {
    setAxisConfigs((prev) => ({
      ...prev,
      [activeViewKey]: {
        ...prev[activeViewKey as "top" | "front" | "iso"],
        ...patch,
      },
    }));
  };

  const handlePreset = (preset: "BL" | "TL" | "BR" | "TR") => {
    const isMulti3 = type === "layer_by_layer" || type === "assembly";
    const isCombined = type === "combined";
    const panelW = isMulti3 ? 240 : isCombined ? 360 : 720;
    let x = 40;
    let y = 36;
    if (preset === "TL") {
      x = 40;
      y = 480;
    } else if (preset === "BR") {
      x = panelW - 40;
      y = 36;
    } else if (preset === "TR") {
      x = panelW - 40;
      y = 480;
    }
    updateAxisConfig({ offsetX: x, offsetY: y });
  };

  useEffect(() => {
    const id = setTimeout(() => build(), 90);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    type, resIdx, lineW, axisW, fontPt, arrowSize, axisArrowSize,
    axisConfigs, customTitle, titlePt, labelPt, labelOffsetX, labelOffsetY,
    diameterLayer, cutBaseColorMode, cutStripeColorMode, hatchSpacing, hatchThickness,
    labelCoreScaffold, labelSacrificialBorder, labelTrimmedScaffold, labelSilverElectrode,
    ptrCoreX, ptrCoreY, ptrBorderX, ptrBorderY, ptrTrimmedX, ptrTrimmedY, ptrElectrodeX, ptrElectrodeY,
    pointerLineW, pointerDotR,
    params, material, parsed
  ]);

  function drawPointer(
    from: Pt,
    to: Pt,
    text: string,
    anchor: "start" | "end" | "middle",
    st: FigStyle
  ): string {
    const COLOR = "#1c2530";
    const SERIF = "Times New Roman, Times, serif";
    const f = (n: number) => n.toFixed(1);
    const pt = (n: number) => `${n.toFixed(1)}pt`;

    const k = st.k;
    const lw = pointerLineW * st.line * k;
    const fs = st.font * k;
    const dot = `<circle cx="${f(from.x)}" cy="${f(from.y)}" r="${(pointerDotR * k).toFixed(1)}" fill="${COLOR}"/>`;
    const line = `<line x1="${f(from.x)}" y1="${f(from.y)}" x2="${f(to.x)}" y2="${f(to.y)}" stroke="${COLOR}" stroke-width="${lw.toFixed(2)}"/>`;
    const tx = anchor === "start" ? to.x + 3 * k : anchor === "end" ? to.x - 3 * k : to.x;
    const textEl = `<text x="${f(tx)}" y="${f(to.y + fs * 0.34)}" fill="${COLOR}" font-size="${pt(fs)}" font-family="${SERIF}" text-anchor="${anchor}">${text}</text>`;
    return `<g>${line}${dot}${textEl}</g>`;
  }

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

      // Draw diameter d as a leader with a shelf on the right side pointing to the user-selected layer
      const targetLayerIdx = Math.max(0, Math.min(p.layer_count - 1, diameterLayer - 1));
      const circleCenter = proj([x1 - r, cy, z0 + r + targetLayerIdx * p.layer_spacing]);
      const circleBottom = proj([x1 - r, cy, z0 + targetLayerIdx * p.layer_spacing]);
      const circleRadius = Math.abs(circleBottom.y - circleCenter.y);
      const labelD = "⌀" + symTspan("d");
      const shelfLen = 14 * k + labelWidth(labelD, st.font * k);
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
      } else if (type === "layer_by_layer" || type === "assembly") {
        figAspect = 3 * 1.385;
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
      arrowSize: arrowSize,
      axisArrowSize: axisArrowSize,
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
        panelLabel(labelOffsetX * st.k, labelOffsetY * st.k, "(a)", st, labelPt) +
        panelLabel(docPanelW + labelOffsetX * st.k, labelOffsetY * st.k, "(b)", st, labelPt);

      const stTop: FigStyle = { ...st, axisFont: axisConfigs.top.fontPt };
      const stFront: FigStyle = { ...st, axisFont: axisConfigs.front.fontPt };

      body += annotate("top", projA, scaleAxes(a.axes), a.bounds, params, 0, doc.h, stTop, axisConfigs.top.offsetX, axisConfigs.top.offsetY);
      body += annotate("front", projB, scaleAxes(b.axes), b.bounds, params, docPanelW, doc.h, stFront, axisConfigs.front.offsetX, axisConfigs.front.offsetY);

      const activeTitle = customTitle || "";
      const svg = assembleFigureSvg({ w: doc.w, h: doc.h, images, body, title: activeTitle, titlePt });
      setFigure({ svg, width: r.w, height: r.h, modelPng: a.png });
      return;
    }

    let actualCutColor = "#ff3366";
    if (cutBaseColorMode === "material") {
      actualCutColor = material.color;
    } else if (cutBaseColorMode === "gray") {
      actualCutColor = "#888888";
    } else if (cutBaseColorMode === "black") {
      actualCutColor = "#111111";
    } else if (cutBaseColorMode === "white") {
      actualCutColor = "#ffffff";
    }

    let actualStripeColor: string | undefined = undefined;
    if (cutStripeColorMode === "black") {
      actualStripeColor = "#000000";
    } else if (cutStripeColorMode === "white") {
      actualStripeColor = "#ffffff";
    } else if (cutStripeColorMode === "none") {
      actualStripeColor = "none";
    }

    const hatchOpts = {
      hatchColor: actualCutColor,
      hatchStripeColor: actualStripeColor,
      hatchSpacing,
      hatchThickness,
    };

    if (type === "layer_by_layer") {
      const rasterPanelW = r.w / 3;
      const docPanelW = doc.w / 3;

      const layer1 = 1;
      const layerMid = Math.max(2, Math.ceil(params.layer_count / 2));

      const a = scene.buildFigureView("iso", rasterPanelW, r.h, { layerCut: layer1, ...hatchOpts });
      const b = scene.buildFigureView("iso", rasterPanelW, r.h, { layerCut: layerMid, ...hatchOpts });
      const c = scene.buildFigureView("iso", rasterPanelW, r.h, hatchOpts);

      if (!a || !b || !c) {
        setFigure(null);
        return;
      }

      const sx = docPanelW / rasterPanelW;
      const sy = doc.h / r.h;
      const projA = scaleProject(a.project, sx, sy);
      const projB = scaleProject(b.project, sx, sy, docPanelW);
      const projC = scaleProject(c.project, sx, sy, docPanelW * 2);

      const images =
        imagePanel(a.png, 0, 0, docPanelW, doc.h) +
        imagePanel(b.png, docPanelW, 0, docPanelW, doc.h) +
        imagePanel(c.png, docPanelW * 2, 0, docPanelW, doc.h);

      let body =
        panelLabel(labelOffsetX * st.k, labelOffsetY * st.k, "(a)", st, labelPt) +
        panelLabel(docPanelW + labelOffsetX * st.k, labelOffsetY * st.k, "(b)", st, labelPt) +
        panelLabel(docPanelW * 2 + labelOffsetX * st.k, labelOffsetY * st.k, "(c)", st, labelPt);

      const stIso: FigStyle = { ...st, axisFont: axisConfigs.iso.fontPt };

      body += annotate("iso", projA, scaleAxes(a.axes), a.bounds, params, 0, doc.h, stIso, axisConfigs.iso.offsetX, axisConfigs.iso.offsetY);
      body += annotate("iso", projB, scaleAxes(b.axes), b.bounds, params, docPanelW, doc.h, stIso, axisConfigs.iso.offsetX, axisConfigs.iso.offsetY);
      body += annotate("iso", projC, scaleAxes(c.axes), c.bounds, params, docPanelW * 2, doc.h, stIso, axisConfigs.iso.offsetX, axisConfigs.iso.offsetY);

      const activeTitle = customTitle || "";
      const svg = assembleFigureSvg({ w: doc.w, h: doc.h, images, body, title: activeTitle, titlePt });
      setFigure({ svg, width: r.w, height: r.h, modelPng: a.png });
      return;
    }

    if (type === "assembly") {
      const rasterPanelW = r.w / 3;
      const docPanelW = doc.w / 3;

      const a = scene.buildFigureView("iso", rasterPanelW, r.h, { assemblyMode: "exploded", ...hatchOpts });
      const b = scene.buildFigureView("iso", rasterPanelW, r.h, { assemblyMode: "trimmed", ...hatchOpts });
      const c = scene.buildFigureView("iso", rasterPanelW, r.h, { assemblyMode: "final", ...hatchOpts });

      if (!a || !b || !c) {
        setFigure(null);
        return;
      }

      const sx = docPanelW / rasterPanelW;
      const sy = doc.h / r.h;
      const projA = scaleProject(a.project, sx, sy);
      const projB = scaleProject(b.project, sx, sy, docPanelW);
      const projC = scaleProject(c.project, sx, sy, docPanelW * 2);

      const images =
        imagePanel(a.png, 0, 0, docPanelW, doc.h) +
        imagePanel(b.png, docPanelW, 0, docPanelW, doc.h) +
        imagePanel(c.png, docPanelW * 2, 0, docPanelW, doc.h);

      let body =
        panelLabel(labelOffsetX * st.k, labelOffsetY * st.k, "(a)", st, labelPt) +
        panelLabel(docPanelW + labelOffsetX * st.k, labelOffsetY * st.k, "(b)", st, labelPt) +
        panelLabel(docPanelW * 2 + labelOffsetX * st.k, labelOffsetY * st.k, "(c)", st, labelPt);

      const stIso: FigStyle = { ...st, axisFont: axisConfigs.iso.fontPt };

      body += annotate("iso", projA, scaleAxes(a.axes), a.bounds, params, 0, doc.h, stIso, axisConfigs.iso.offsetX, axisConfigs.iso.offsetY);
      body += annotate("iso", projB, scaleAxes(b.axes), b.bounds, params, docPanelW, doc.h, stIso, axisConfigs.iso.offsetX, axisConfigs.iso.offsetY);
      body += annotate("iso", projC, scaleAxes(c.axes), c.bounds, params, docPanelW * 2, doc.h, stIso, axisConfigs.iso.offsetX, axisConfigs.iso.offsetY);

      // ── Project and Draw Pointers for Panel A (Exploded View) ──
      const [x0, y0, z0] = a.bounds.min;
      const [x1, y1, z1] = a.bounds.max;
      const cx = (x0 + x1) / 2;
      const cy = (y0 + y1) / 2;
      const cz = (z0 + z1) / 2;

      const lYStart = y0;
      const lYEnd = y1;
      const lXStart = x0;
      const lXEnd = x1;

      const offset = params.trim_offset <= 1e-4 ? 2.0 : params.trim_offset;
      const yMin = lYStart + offset;
      const yMax = lYEnd - offset;

      const trimSide = params.trim_side ?? "both";
      const hasLeftY = trimSide === "both" || trimSide === "left" || trimSide === "all";
      const hasRightY = trimSide === "both" || trimSide === "right" || trimSide === "all";
      const hasFrontX = trimSide === "both_x" || trimSide === "front" || trimSide === "all";
      const hasBackX = trimSide === "both_x" || trimSide === "back" || trimSide === "all";

      const dShift = 12;

      // Pointer to Core
      const coreCenterProjA = projA([cx, cy, cz]);
      body += drawPointer(
        coreCenterProjA,
        { x: coreCenterProjA.x + ptrCoreX * st.k, y: coreCenterProjA.y + ptrCoreY * st.k },
        labelCoreScaffold,
        ptrCoreX < 0 ? "end" : ptrCoreX > 0 ? "start" : "middle",
        stIso
      );

      // Pointers to Borders
      if (hasLeftY) {
        const borderCenterLocal = [cx, lYStart + offset / 2 - dShift, cz] as [number, number, number];
        const pBorder = projA(borderCenterLocal);
        body += drawPointer(
          pBorder,
          { x: pBorder.x - ptrBorderX * st.k, y: pBorder.y - ptrBorderY * st.k },
          labelSacrificialBorder,
          -ptrBorderX < 0 ? "end" : -ptrBorderX > 0 ? "start" : "middle",
          stIso
        );
      }
      if (hasRightY) {
        const borderCenterLocal = [cx, lYEnd - offset / 2 + dShift, cz] as [number, number, number];
        const pBorder = projA(borderCenterLocal);
        body += drawPointer(
          pBorder,
          { x: pBorder.x + ptrBorderX * st.k, y: pBorder.y + ptrBorderY * st.k },
          labelSacrificialBorder,
          ptrBorderX < 0 ? "end" : ptrBorderX > 0 ? "start" : "middle",
          stIso
        );
      }
      if (hasFrontX && !hasLeftY) {
        const borderCenterLocal = [lXStart + offset / 2 - dShift, cy, cz] as [number, number, number];
        const pBorder = projA(borderCenterLocal);
        body += drawPointer(
          pBorder,
          { x: pBorder.x - ptrBorderX * st.k, y: pBorder.y - ptrBorderY * st.k },
          labelSacrificialBorder,
          -ptrBorderX < 0 ? "end" : -ptrBorderX > 0 ? "start" : "middle",
          stIso
        );
      }
      if (hasBackX && !hasRightY) {
        const borderCenterLocal = [lXEnd - offset / 2 + dShift, cy, cz] as [number, number, number];
        const pBorder = projA(borderCenterLocal);
        body += drawPointer(
          pBorder,
          { x: pBorder.x + ptrBorderX * st.k, y: pBorder.y + ptrBorderY * st.k },
          labelSacrificialBorder,
          ptrBorderX < 0 ? "end" : ptrBorderX > 0 ? "start" : "middle",
          stIso
        );
      }

      // ── Project and Draw Pointers for Panel C (Final Stack View) ──
      const coreCenterProjC = projC([cx, cy, cz]);
      body += drawPointer(
        coreCenterProjC,
        { x: coreCenterProjC.x + ptrTrimmedX * st.k, y: coreCenterProjC.y + ptrTrimmedY * st.k },
        labelTrimmedScaffold,
        ptrTrimmedX < 0 ? "end" : ptrTrimmedX > 0 ? "start" : "middle",
        stIso
      );

      if (hasLeftY) {
        const elecCenterLocal = [cx, yMin - params.electrode_thickness / 2, cz] as [number, number, number];
        const pElec = projC(elecCenterLocal);
        body += drawPointer(
          pElec,
          { x: pElec.x - ptrElectrodeX * st.k, y: pElec.y - ptrElectrodeY * st.k },
          labelSilverElectrode,
          -ptrElectrodeX < 0 ? "end" : -ptrElectrodeX > 0 ? "start" : "middle",
          stIso
        );
      }
      if (hasRightY) {
        const elecCenterLocal = [cx, yMax + params.electrode_thickness / 2, cz] as [number, number, number];
        const pElec = projC(elecCenterLocal);
        body += drawPointer(
          pElec,
          { x: pElec.x + ptrElectrodeX * st.k, y: pElec.y + ptrElectrodeY * st.k },
          labelSilverElectrode,
          ptrElectrodeX < 0 ? "end" : ptrElectrodeX > 0 ? "start" : "middle",
          stIso
        );
      }

      const activeTitle = customTitle || "";
      const svg = assembleFigureSvg({ w: doc.w, h: doc.h, images, body, title: activeTitle, titlePt });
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

    const activeSt = { ...st, axisFont: axisConfigs[type as "top" | "front" | "iso"].fontPt };
    const body = annotate(type as "top" | "front" | "iso", proj, scaleAxes(fig.axes), fig.bounds, params, 0, doc.h, activeSt, axisConfigs[type as "top" | "front" | "iso"].offsetX, axisConfigs[type as "top" | "front" | "iso"].offsetY);

    const titles: Record<Exclude<FigType, "combined" | "layer_by_layer" | "assembly">, string> = {
      top: `${name} - top view`,
      front: `${name} - front view`,
      iso: `${name} - isometric`,
    };
    const activeTitle = customTitle || titles[type as Exclude<FigType, "combined" | "layer_by_layer" | "assembly">];
    const svg = assembleFigureSvg({ w: doc.w, h: doc.h, images, body, title: activeTitle, titlePt });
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
          {TYPES.map((t) => {
            const isDisabled = t.key === "assembly" && !params.electrodes_enabled;
            return (
              <button
                key={t.key}
                type="button"
                title={isDisabled ? "Enable electrodes in Scaffold / FEM settings to unlock this view" : t.tip}
                disabled={isDisabled}
                onClick={() => setType(t.key)}
                className={cn(
                  "flex items-center gap-2.5 px-2.5 h-9 rounded-lg border text-[12px] font-medium transition-colors text-left",
                  type === t.key
                    ? "border-primary bg-primary/10 text-foreground"
                    : "border-border/50 bg-card/40 text-muted-foreground hover:bg-card/70",
                  isDisabled && "opacity-40 cursor-not-allowed hover:bg-card/40",
                )}
              >
                <t.Icon className="w-4 h-4 shrink-0 text-primary" />
                <div className="flex flex-col">
                  <span>{t.label}</span>
                  {isDisabled && <span className="text-[10px] text-destructive">Requires electrodes</span>}
                </div>
              </button>
            );
          })}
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
          label="Text size, pt"
          value={fontPt} min={8} max={18} step={0.5} digits={1}
          onChange={setFontPt}
        />
        <Slider
          label="Arrowhead size"
          value={arrowSize} min={0.5} max={2.5} step={0.1} digits={1}
          onChange={setArrowSize}
        />
        <Slider
          label="Diameter annotation layer"
          value={Math.min(diameterLayer, params.layer_count)}
          min={1}
          max={params.layer_count}
          step={1}
          digits={0}
          onChange={setDiameterLayer}
        />
      </Section>

      {(params.trim_enabled || type === "assembly" || type === "layer_by_layer") && (
        <Section title="Hatching & Cuts">
          <div className="flex flex-col gap-2.5">
            <div>
              <label className="text-[11px] font-medium text-muted-foreground mb-1 block">
                Cut Face Color
              </label>
              <div className="grid grid-cols-5 gap-1">
                {(["pink", "material", "gray", "black", "white"] as const).map((c) => {
                  const labels: Record<string, string> = {
                    pink: "🌸 Pink",
                    material: "🧱 Mat",
                    gray: "🔘 Gray",
                    black: "⚫ Black",
                    white: "⚪ White",
                  };
                  return (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setCutBaseColorMode(c)}
                      className={cn(
                        "h-8 rounded-md border text-[10px] font-medium transition-colors",
                        cutBaseColorMode === c
                          ? "border-primary bg-primary/10 text-foreground"
                          : "border-border/50 bg-card/40 hover:bg-accent/40 text-muted-foreground",
                      )}
                    >
                      {labels[c]}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label className="text-[11px] font-medium text-muted-foreground mb-1 block">
                Stripe Color
              </label>
              <div className="grid grid-cols-4 gap-1">
                {(["dark", "black", "white", "none"] as const).map((c) => {
                  const labels: Record<string, string> = {
                    dark: "🌘 Dark",
                    black: "⚫ Black",
                    white: "⚪ White",
                    none: "🚫 Solid",
                  };
                  return (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setCutStripeColorMode(c)}
                      className={cn(
                        "h-8 rounded-md border text-[10px] font-medium transition-colors",
                        cutStripeColorMode === c
                          ? "border-primary bg-primary/10 text-foreground"
                          : "border-border/50 bg-card/40 hover:bg-accent/40 text-muted-foreground",
                      )}
                    >
                      {labels[c]}
                    </button>
                  );
                })}
              </div>
            </div>

            {cutStripeColorMode !== "none" && (
              <>
                <Slider
                  label="Hatching line spacing"
                  value={hatchSpacing} min={6} max={32} step={1} digits={0}
                  onChange={setHatchSpacing}
                />
                <Slider
                  label="Hatching line thickness"
                  value={hatchThickness} min={1.0} max={6.0} step={0.2} digits={1}
                  onChange={setHatchThickness}
                />
              </>
            )}
          </div>
        </Section>
      )}

      {type === "assembly" && (
        <Section title="Assembly Pointers & Labels">
          <div className="flex flex-col gap-3">
            <div className="border-b border-border/40 pb-2.5">
              <span className="text-[10px] font-bold text-muted-foreground uppercase tracking-wider block mb-2">
                General Style
              </span>
              <div className="flex flex-col gap-2">
                <Slider
                  label="Pointer line thickness"
                  value={pointerLineW} min={0.2} max={2.0} step={0.05} digits={2}
                  onChange={setPointerLineW}
                />
                <Slider
                  label="Target dot radius"
                  value={pointerDotR} min={0.5} max={4.0} step={0.1} digits={1}
                  onChange={setPointerDotR}
                />
              </div>
            </div>

            <div className="border-b border-border/40 pb-2.5">
              <span className="text-[10px] font-bold text-muted-foreground uppercase tracking-wider block mb-2">
                Panel A (Exploded View)
              </span>
              <div className="flex flex-col gap-2.5">
                <div>
                  <label className="text-[10px] font-medium text-muted-foreground mb-1 block">
                    Core Scaffold Label
                  </label>
                  <input
                    type="text"
                    value={labelCoreScaffold}
                    onChange={(e) => setLabelCoreScaffold(e.target.value)}
                    className="w-full h-8 px-2.5 rounded-md border border-border/80 bg-background text-[11px] focus:outline-none focus:border-primary text-foreground"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <Slider
                    label="Core Offset X"
                    value={ptrCoreX} min={-100} max={100} step={1} digits={0}
                    onChange={setPtrCoreX}
                  />
                  <Slider
                    label="Core Offset Y"
                    value={ptrCoreY} min={-100} max={100} step={1} digits={0}
                    onChange={setPtrCoreY}
                  />
                </div>

                <div className="mt-1">
                  <label className="text-[10px] font-medium text-muted-foreground mb-1 block">
                    Sacrificial Border Label
                  </label>
                  <input
                    type="text"
                    value={labelSacrificialBorder}
                    onChange={(e) => setLabelSacrificialBorder(e.target.value)}
                    className="w-full h-8 px-2.5 rounded-md border border-border/80 bg-background text-[11px] focus:outline-none focus:border-primary text-foreground"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <Slider
                    label="Border Offset X"
                    value={ptrBorderX} min={0} max={100} step={1} digits={0}
                    onChange={setPtrBorderX}
                  />
                  <Slider
                    label="Border Offset Y"
                    value={ptrBorderY} min={-100} max={100} step={1} digits={0}
                    onChange={setPtrBorderY}
                  />
                </div>
              </div>
            </div>

            <div>
              <span className="text-[10px] font-bold text-muted-foreground uppercase tracking-wider block mb-2">
                Panel C (Final Stack)
              </span>
              <div className="flex flex-col gap-2.5">
                <div>
                  <label className="text-[10px] font-medium text-muted-foreground mb-1 block">
                    Trimmed Scaffold Label
                  </label>
                  <input
                    type="text"
                    value={labelTrimmedScaffold}
                    onChange={(e) => setLabelTrimmedScaffold(e.target.value)}
                    className="w-full h-8 px-2.5 rounded-md border border-border/80 bg-background text-[11px] focus:outline-none focus:border-primary text-foreground"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <Slider
                    label="Trimmed Offset X"
                    value={ptrTrimmedX} min={-100} max={100} step={1} digits={0}
                    onChange={setPtrTrimmedX}
                  />
                  <Slider
                    label="Trimmed Offset Y"
                    value={ptrTrimmedY} min={-100} max={100} step={1} digits={0}
                    onChange={setPtrTrimmedY}
                  />
                </div>

                <div className="mt-1">
                  <label className="text-[10px] font-medium text-muted-foreground mb-1 block">
                    Silver Electrode Label
                  </label>
                  <input
                    type="text"
                    value={labelSilverElectrode}
                    onChange={(e) => setLabelSilverElectrode(e.target.value)}
                    className="w-full h-8 px-2.5 rounded-md border border-border/80 bg-background text-[11px] focus:outline-none focus:border-primary text-foreground"
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <Slider
                    label="Electrode Offset X"
                    value={ptrElectrodeX} min={0} max={100} step={1} digits={0}
                    onChange={setPtrElectrodeX}
                  />
                  <Slider
                    label="Electrode Offset Y"
                    value={ptrElectrodeY} min={-100} max={100} step={1} digits={0}
                    onChange={setPtrElectrodeY}
                  />
                </div>
              </div>
            </div>
          </div>
        </Section>
      )}

      <Section title="Axis Triad Layout">
        {type === "combined" && (
          <div className="grid grid-cols-2 gap-1.5 mb-2.5">
            <button
              type="button"
              onClick={() => setActiveCombinedPanel("top")}
              className={cn(
                "h-8 rounded-md text-[11px] font-medium border transition-colors",
                activeCombinedPanel === "top"
                  ? "bg-primary text-primary-foreground border-primary"
                  : "bg-card/40 border-border/60 text-muted-foreground hover:bg-accent/40",
              )}
            >
              Panel A (Top view)
            </button>
            <button
              type="button"
              onClick={() => setActiveCombinedPanel("front")}
              className={cn(
                "h-8 rounded-md text-[11px] font-medium border transition-colors",
                activeCombinedPanel === "front"
                  ? "bg-primary text-primary-foreground border-primary"
                  : "bg-card/40 border-border/60 text-muted-foreground hover:bg-accent/40",
              )}
            >
              Panel B (Front view)
            </button>
          </div>
        )}

        <div className="mb-2">
          <label className="text-[11px] font-medium text-muted-foreground mb-1 block">
            Quick Corner Presets
          </label>
          <div className="grid grid-cols-4 gap-1">
            {(["BL", "TL", "TR", "BR"] as const).map((p) => {
              const labels: Record<string, string> = {
                BL: "↙️ BL",
                TL: "↖️ TL",
                TR: "↗️ TR",
                BR: "↘️ BR",
              };
              return (
                <button
                  key={p}
                  type="button"
                  onClick={() => handlePreset(p)}
                  className="h-8 rounded-md border border-border/50 bg-card/40 hover:bg-accent/40 text-[11px] font-medium transition-colors"
                >
                  {labels[p]}
                </button>
              );
            })}
          </div>
        </div>

        <Slider
          label="Axis thickness"
          value={axisW} min={0.5} max={3.5} step={0.1} digits={1}
          onChange={setAxisW}
        />
        <Slider
          label="Axis arrowhead size"
          value={axisArrowSize} min={0.5} max={2.5} step={0.1} digits={1}
          onChange={setAxisArrowSize}
        />
        <Slider
          label="Axis text size, pt"
          value={currentAxisConfig.fontPt} min={6} max={16} step={0.5} digits={1}
          onChange={(v) => updateAxisConfig({ fontPt: v })}
        />
        <Slider
          label="Axis X position"
          value={currentAxisConfig.offsetX}
          min={20}
          max={
            type === "layer_by_layer" || type === "assembly"
              ? 220
              : type === "combined"
              ? 340
              : 700
          }
          step={1}
          digits={0}
          onChange={(v) => updateAxisConfig({ offsetX: v })}
        />
        <Slider
          label="Axis Y position"
          value={currentAxisConfig.offsetY} min={20} max={490} step={1} digits={0}
          onChange={(v) => updateAxisConfig({ offsetY: v })}
        />
      </Section>

      <Section title="Titles & Labels">
        <div className="flex flex-col gap-2">
          <div>
            <label className="text-[11px] font-medium text-muted-foreground mb-1 block">
              Custom Figure Title
            </label>
            <input
              type="text"
              value={customTitle}
              placeholder={type === "combined" || type === "layer_by_layer" || type === "assembly" ? "No title" : "Default title"}
              onChange={(e) => setCustomTitle(e.target.value)}
              className="w-full h-8 px-2.5 rounded-md border border-border/80 bg-background text-[12px] focus:outline-none focus:border-primary placeholder:text-muted-foreground/50 text-foreground"
            />
          </div>

          {(customTitle || (type !== "combined" && type !== "layer_by_layer" && type !== "assembly")) && (
            <Slider
              label="Title text size, pt"
              value={titlePt} min={8} max={20} step={0.5} digits={1}
              onChange={setTitlePt}
            />
          )}

          {(type === "combined" || type === "layer_by_layer" || type === "assembly") && (
            <>
              <Slider
                label="Panel label (a, b, c) size, pt"
                value={labelPt} min={10} max={22} step={0.5} digits={1}
                onChange={setLabelPt}
              />
              <Slider
                label="Panel labels X position"
                value={labelOffsetX} min={5} max={100} step={1} digits={0}
                onChange={setLabelOffsetX}
              />
              <Slider
                label="Panel labels Y position"
                value={labelOffsetY} min={10} max={120} step={1} digits={0}
                onChange={setLabelOffsetY}
              />
            </>
          )}
        </div>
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
