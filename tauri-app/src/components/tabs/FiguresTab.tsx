import { useEffect, useState, useRef } from "react";
import {
  Grid2x2, Rows3, Box, Columns2, Download, FileImage, AlertCircle, CheckCircle2,
  Layers, Scissors,
} from "lucide-react";
import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { Button } from "@/components/ui/Button";
import { useApp } from "@/store";
import { sceneRef } from "@/lib/sceneRef";
import {
  type Pt, type FigStyle, type AxisDir, symTspan, dimension, axisTriad,
  assembleFigureSvg, imagePanel, panelLabel, leaderWithShelf, labelWidth,
  drawHandle,
} from "@/lib/figureSvg";
import { saveSvgFile, savePngFile, rasterizeSvg } from "@/lib/figureExport";
import { type PShapeScaffoldParams, type DimensionConfig, getDefaultDimensionConfigs } from "@/lib/types";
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

interface ParsedLabel {
  prefix: string;
  base: string;
  baseItalic: boolean;
  sub: string;
  subItalic: boolean;
  sup: string;
  supItalic: boolean;
}

function parseScientificLabel(labelText: string, isPointer = false): ParsedLabel {
  const result: ParsedLabel = {
    prefix: "",
    base: "",
    baseItalic: false,
    sub: "",
    subItalic: false,
    sup: "",
    supItalic: false,
  };

  if (!labelText) return result;

  let workingText = labelText.trim();

  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(`<div>${workingText}</div>`, "text/html");
    const container = doc.body.firstChild;
    if (container) {
      const childNodes = Array.from(container.childNodes);
      childNodes.forEach((node) => {
        if (node.nodeType === Node.TEXT_NODE) {
          const txt = node.textContent || "";
          if (txt) {
            if (!result.base) {
              if (isPointer) {
                result.base = txt;
              } else {
                if (txt.length > 1) {
                  result.prefix = txt.slice(0, -1);
                  result.base = txt.slice(-1);
                } else {
                  result.base = txt;
                }
              }
              result.baseItalic = false;
            } else if (!result.sub && !result.sup) {
              result.base += txt;
            }
          }
        } else if (node.nodeType === Node.ELEMENT_NODE) {
          const el = node as HTMLElement;
          if (el.tagName.toLowerCase() === "tspan") {
            const shift = el.getAttribute("baseline-shift");
            const isItalic = el.getAttribute("font-style") === "italic";
            const txt = el.textContent || "";

            if (shift === "sub") {
              result.sub = txt;
              result.subItalic = isItalic;
            } else if (shift === "super" || shift === "sup") {
              result.sup = txt;
              result.supItalic = isItalic;
            } else {
              if (!result.base) {
                if (isPointer) {
                  result.base = txt;
                } else {
                  if (txt.length > 1) {
                    result.prefix = txt.slice(0, -1);
                    result.base = txt.slice(-1);
                  } else {
                    result.base = txt;
                  }
                }
              } else {
                result.base = txt;
              }
              result.baseItalic = isItalic;
            }
          }
        }
      });
    }
  } catch (e) {
    console.error("Error parsing scientific label", e);
    result.base = workingText;
    result.baseItalic = false;
  }

  if (!result.base && !result.sub && !result.sup) {
    result.base = workingText;
  }

  return result;
}

function serializeScientificLabel(config: ParsedLabel): string {
  let result = "";
  if (config.prefix) {
    result += config.prefix;
  }
  
  if (config.base) {
    if (config.baseItalic) {
      result += `<tspan font-style="italic">${config.base}</tspan>`;
    } else {
      result += config.base;
    }
  }

  if (config.sub) {
    if (config.subItalic) {
      result += `<tspan baseline-shift="sub" font-size="0.66em" font-style="italic">${config.sub}</tspan>`;
    } else {
      result += `<tspan baseline-shift="sub" font-size="0.66em">${config.sub}</tspan>`;
    }
  }

  if (config.sup) {
    if (config.supItalic) {
      result += `<tspan baseline-shift="super" font-size="0.66em" font-style="italic">${config.sup}</tspan>`;
    } else {
      result += `<tspan baseline-shift="super" font-size="0.66em">${config.sup}</tspan>`;
    }
  }

  return result;
}

function getDimensionsForType(type: FigType): { id: string; label: string }[] {
  switch (type) {
    case "top":
      return [
        { id: "dim_L", label: "L (Length)" },
        { id: "dim_W", label: "W (Width)" },
        { id: "dim_hp", label: "h_p (Pore spacing)" },
      ];
    case "front":
      return [
        { id: "dim_H", label: "H (Height)" },
        { id: "dim_hl", label: "h_l (Layer height)" },
        { id: "dim_d", label: "d (Diameter)" },
      ];
    case "combined":
      return [
        { id: "dim_L", label: "L (Length)" },
        { id: "dim_W", label: "W (Width)" },
        { id: "dim_hp", label: "h_p (Pore spacing)" },
        { id: "dim_H", label: "H (Height)" },
        { id: "dim_hl", label: "h_l (Layer height)" },
        { id: "dim_d", label: "d (Diameter)" },
      ];
    case "assembly":
      return [
        { id: "ptr_core", label: "Core" },
        { id: "ptr_border", label: "Border" },
        { id: "ptr_trimmed", label: "Trimmed" },
        { id: "ptr_electrode", label: "Electrode" },
      ];
    default:
      return [];
  }
}

export function FiguresTab() {
  const params = useApp((s) => s.scaffold);
  const material = useApp((s) => s.material);
  const parsed = useApp((s) => s.parsed);
  const transform = useApp((s) => s.transform);
  const structures = useApp((s) => s.structures);
  const activeId = useApp((s) => s.activeId);
  const setFigure = useApp((s) => s.setFigure);
  const selectedDimIds = useApp((s) => s.selectedDimIds);
  const setSelectedDimIds = useApp((s) => s.setSelectedDimIds);
  const customDimensions = useApp((s) => s.customDimensions);
  const setCustomDimensions = useApp((s) => s.setCustomDimensions);

  const name = structures.find((s) => s.id === activeId)?.name ?? "structure";

  const [editorLabel, setEditorLabel] = useState<ParsedLabel | null>(null);
  const [lastSelectedId, setLastSelectedId] = useState<string | null>(null);

  useEffect(() => {
    if (selectedDimIds.length === 1) {
      const id = selectedDimIds[0];
      const currentConfig = customDimensions[id] || getDefaultDimensionConfigs()[id];
      const currentLabelText = currentConfig?.labelText ?? "";
      const isPointer = id.startsWith("ptr_");
      const parsed = parseScientificLabel(currentLabelText, isPointer);
      
      if (id !== lastSelectedId || serializeScientificLabel(parsed) !== (editorLabel ? serializeScientificLabel(editorLabel) : "")) {
        setEditorLabel(parsed);
        setLastSelectedId(id);
      }
    } else {
      setEditorLabel(null);
      setLastSelectedId(null);
    }
  }, [selectedDimIds, customDimensions, lastSelectedId, editorLabel]);

  const updateEditorLabel = (patch: Partial<ParsedLabel>) => {
    if (!editorLabel || !lastSelectedId) return;
    const updated = { ...editorLabel, ...patch };
    setEditorLabel(updated);
    const serialized = serializeScientificLabel(updated);
    setCustomDimensions({ [lastSelectedId]: { labelText: serialized } });
  };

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

  // Pointer line and dot sizes
  const [pointerLineW, setPointerLineW] = useState(0.75); // multiplier on st.line
  const [pointerDotR, setPointerDotR] = useState(1.8);    // absolute radius in points (scaled by st.k)

  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null);

  const viewCacheRef = useRef<Record<string, any>>({});
  const blobUrlsRef = useRef<string[]>([]);
  const blobToDataUrlMapRef = useRef<Record<string, string>>({});

  const getCacheKey = (viewType: "top" | "front" | "right" | "iso", w: number, h: number, opts?: any) => {
    return JSON.stringify({
      activeId,
      viewType,
      w,
      h,
      opts,
      params,
      material,
      transform,
      parsed: parsed ? {
        layer_count: parsed.layer_count,
        bounds_min: parsed.bounds_min,
        bounds_max: parsed.bounds_max,
        segments_count: parsed.segments?.length
      } : null
    });
  };

  const getCachedFigureView = (viewType: "top" | "front" | "right" | "iso", w: number, h: number, opts?: any) => {
    const scene = sceneRef.get();
    if (!scene) return null;
    const key = getCacheKey(viewType, w, h, opts);
    if (viewCacheRef.current[key]) return viewCacheRef.current[key];
    const result = scene.buildFigureView(viewType, w, h, opts);
    if (result) {
      const cloned = { ...result };
      try {
        const blob = dataURLtoBlob(cloned.png);
        const blobUrl = URL.createObjectURL(blob);
        blobUrlsRef.current.push(blobUrl);
        blobToDataUrlMapRef.current[blobUrl] = cloned.png;
        cloned.png = blobUrl;
      } catch (e) {
        console.error("Failed to convert PNG to Blob URL:", e);
      }
      viewCacheRef.current[key] = cloned;
      return cloned;
    }
    return null;
  };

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
    return () => {
      // Clean up all generated blob URLs on unmount to prevent memory leaks
      blobUrlsRef.current.forEach((url) => {
        try {
          URL.revokeObjectURL(url);
        } catch (e) {
          console.error("Failed to revoke blob URL on unmount:", e);
        }
      });
    };
  }, []);

  useEffect(() => {
    let animFrameId: number;
    const runBuild = () => {
      build();
    };
    animFrameId = requestAnimationFrame(runBuild);
    return () => cancelAnimationFrame(animFrameId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    type, resIdx, lineW, axisW, fontPt, arrowSize, axisArrowSize,
    axisConfigs, customTitle, titlePt, labelPt, labelOffsetX, labelOffsetY,
    diameterLayer, cutBaseColorMode, cutStripeColorMode, hatchSpacing, hatchThickness,
    pointerLineW, pointerDotR,
    params, material, parsed, transform,
    customDimensions, selectedDimIds
  ]);

  function drawPointer(
    from: Pt,
    to: Pt,
    text: string,
    anchor: "start" | "end" | "middle",
    st: FigStyle,
    id: string
  ): string {
    const k = st.k;
    const cfg = customDimensions[id] || {};
    const isSelected = selectedDimIds.includes(id);
    const activeColor = isSelected ? "#2563eb" : "#1c2530";
    const SERIF = "Times New Roman, Times, serif";
    const f = (n: number) => n.toFixed(1);
    const pt = (n: number) => `${n.toFixed(1)}`;

    const lineWVal = cfg.lineW ?? pointerLineW;
    const lw = lineWVal * st.line * k;
    const fs = (cfg.fontPt ?? fontPt) * k;
    
    // Map arrowSize to dot radius, default to pointerDotR if no arrowSize override
    const dotRVal = cfg.arrowSize !== undefined ? cfg.arrowSize * 1.8 : pointerDotR;
    const dotR = dotRVal * k;
    const activeText = cfg.labelText ?? text;

    const dot = `<circle cx="${f(from.x)}" cy="${f(from.y)}" r="${dotR.toFixed(1)}" fill="${activeColor}"/>`;
    const line = `<line x1="${f(from.x)}" y1="${f(from.y)}" x2="${f(to.x)}" y2="${f(to.y)}" stroke="${activeColor}" stroke-width="${lw.toFixed(2)}"/>`;
    const tx = anchor === "start" ? to.x + 3 * k : anchor === "end" ? to.x - 3 * k : to.x;
    const textEl = `<text x="${f(tx)}" y="${f(to.y + fs * 0.34)}" fill="${activeColor}" font-size="${pt(fs)}" font-family="${SERIF}" text-anchor="${anchor}">${activeText}</text>`;
    
    const idAttr = ` data-dim-id="${id}"`;
    const classAttr = ` class="interactive-dim group"`;
    
    const halo = isSelected
      ? `<line x1="${f(from.x)}" y1="${f(from.y)}" x2="${f(to.x)}" y2="${f(to.y)}" stroke="#2563eb" stroke-opacity="0.18" stroke-width="${(4.0 * k).toFixed(1)}" stroke-linecap="round"/>`
      : "";

    const handles = isSelected
      ? drawHandle(from, k) + drawHandle(to, k)
      : "";

    const clickTarget = `<line x1="${f(from.x)}" y1="${f(from.y)}" x2="${f(to.x)}" y2="${f(to.y)}" stroke="transparent" stroke-width="12" pointer-events="stroke" cursor="pointer"/>`;

    return `<g${idAttr}${classAttr}>${halo}${line}${dot}${textEl}${clickTarget}${handles}</g>`;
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

    const getDimOpts = (id: string, defaultGap: number) => {
      const cfg = customDimensions[id];
      const isSel = selectedDimIds.includes(id);
      return {
        id,
        isSelected: isSel,
        gap: cfg ? cfg.gap : defaultGap,
        arrowSize: cfg ? cfg.arrowSize : undefined,
        lineW: cfg ? cfg.lineW : undefined,
        fontPt: cfg ? cfg.fontPt : undefined,
        arrowsOutside: cfg ? cfg.arrowsOutside : undefined,
        labelText: (cfg && cfg.labelText) ? cfg.labelText : undefined,
      };
    };

    if (view === "top") {
      const sideL = customDimensions["dim_L"]?.side ?? "bottom";
      const yL = sideL === "top" ? y1 : y0;
      s += dimension(proj([x0, yL, z1]), proj([x1, yL, z1]), c, symTspan("L"), st, getDimOpts("dim_L", 27));

      const sideW = customDimensions["dim_W"]?.side ?? "left";
      const xW = sideW === "right" ? x1 : x0;
      s += dimension(proj([xW, y0, z1]), proj([xW, y1, z1]), c, symTspan("W"), st, getDimOpts("dim_W", 27));

      const cfgHp = customDimensions["dim_hp"] || {};
      const sideHp = cfgHp.side ?? "right";
      const hpIdx = cfgHp.targetIndex ?? 1;
      const maxHpIdx = Math.max(1, Math.floor((y1 - y0 - 2 * r) / p.filament_spacing));
      const clampedHpIdx = Math.max(1, Math.min(maxHpIdx, hpIdx));

      const hp0 = y0 + r + (clampedHpIdx - 1) * p.filament_spacing;
      const hp1 = Math.min(y1 - r, hp0 + p.filament_spacing);
      if (hp1 > hp0 + 1e-6) {
        const hpX = sideHp === "left" ? x0 + r : x1 - r;
        s += dimension(
          proj([hpX, hp0, z1]),
          proj([hpX, hp1, z1]),
          c,
          symTspan("h", "p"),
          st,
          getDimOpts("dim_hp", 18),
        );
      }
    } else if (view === "front") {
      const sideH = customDimensions["dim_H"]?.side ?? "left";
      const xH = sideH === "right" ? x1 : x0;
      s += dimension(proj([xH, cy, z0]), proj([xH, cy, z1]), c, symTspan("H"), st, getDimOpts("dim_H", 27));

      const cfgHl = customDimensions["dim_hl"] || {};
      const sideHl = cfgHl.side ?? "right";
      const hlIdx = cfgHl.targetIndex ?? 1;
      const maxHlIdx = Math.max(1, p.layer_count - 1);
      const clampedHlIdx = Math.max(1, Math.min(maxHlIdx, hlIdx));

      const hl0 = z0 + r + (clampedHlIdx - 1) * p.layer_spacing;
      const hl1 = Math.min(z1 - r, hl0 + p.layer_spacing);
      if (hl1 > hl0 + 1e-6) {
        const hlX = sideHl === "left" ? x0 + r : x1 - r;
        s += dimension(
          proj([hlX, cy, hl0]),
          proj([hlX, cy, hl1]),
          c,
          symTspan("h", "l"),
          st,
          getDimOpts("dim_hl", 18),
        );
      }

      const dimDConfig = customDimensions["dim_d"] || { targetLayer: 2, gap: 25, side: "right" };
      const targetLayerVal = dimDConfig.targetLayer ?? 2;
      const targetLayerIdx = Math.max(0, Math.min(p.layer_count - 1, targetLayerVal - 1));
      const sideD = dimDConfig.side ?? "right";
      const circleX = sideD === "left" ? x0 + r : x1 - r;

      const circleCenter = proj([circleX, cy, z0 + r + targetLayerIdx * p.layer_spacing]);
      const circleBottom = proj([circleX, cy, z0 + targetLayerIdx * p.layer_spacing]);
      const circleRadius = Math.abs(circleBottom.y - circleCenter.y);
      const labelD = "⌀" + symTspan("d");
      const shelfLen = 14 * k + labelWidth(labelD, st.font * k);
      const angle = sideD === "left" ? -3 * Math.PI / 4 : -Math.PI / 4;

      s += leaderWithShelf(
        circleCenter,
        circleRadius,
        angle,
        shelfLen,
        labelD,
        st,
        getDimOpts("dim_d", 25)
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
      const a = getCachedFigureView("top", rasterPanelW, r.h);
      const b = getCachedFigureView("front", rasterPanelW, r.h);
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

      const a = getCachedFigureView("iso", rasterPanelW, r.h, { layerCut: layer1, ...hatchOpts });
      const b = getCachedFigureView("iso", rasterPanelW, r.h, { layerCut: layerMid, ...hatchOpts });
      const c = getCachedFigureView("iso", rasterPanelW, r.h, hatchOpts);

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

      const a = getCachedFigureView("iso", rasterPanelW, r.h, { assemblyMode: "exploded", ...hatchOpts });
      const b = getCachedFigureView("iso", rasterPanelW, r.h, { assemblyMode: "trimmed", ...hatchOpts });
      const c = getCachedFigureView("iso", rasterPanelW, r.h, { assemblyMode: "final", ...hatchOpts });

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
      const cfgCore = customDimensions["ptr_core"] || getDefaultDimensionConfigs()["ptr_core"];
      const coreX = cfgCore.ptrX;
      const coreY = cfgCore.ptrY;
      const coreCenterProjA = projA([cx, cy, cz]);
      body += drawPointer(
        coreCenterProjA,
        { x: coreCenterProjA.x + coreX * st.k, y: coreCenterProjA.y + coreY * st.k },
        cfgCore.labelText,
        coreX < 0 ? "end" : coreX > 0 ? "start" : "middle",
        stIso,
        "ptr_core"
      );

      // Pointers to Borders
      const cfgBorder = customDimensions["ptr_border"] || getDefaultDimensionConfigs()["ptr_border"];
      const borderX = cfgBorder.ptrX;
      const borderY = cfgBorder.ptrY;
      if (hasLeftY) {
        const borderCenterLocal = [cx, lYStart + offset / 2 - dShift, cz] as [number, number, number];
        const pBorder = projA(borderCenterLocal);
        body += drawPointer(
          pBorder,
          { x: pBorder.x - borderX * st.k, y: pBorder.y - borderY * st.k },
          cfgBorder.labelText,
          -borderX < 0 ? "end" : -borderX > 0 ? "start" : "middle",
          stIso,
          "ptr_border"
        );
      }
      if (hasRightY) {
        const borderCenterLocal = [cx, lYEnd - offset / 2 + dShift, cz] as [number, number, number];
        const pBorder = projA(borderCenterLocal);
        body += drawPointer(
          pBorder,
          { x: pBorder.x + borderX * st.k, y: pBorder.y + borderY * st.k },
          cfgBorder.labelText,
          borderX < 0 ? "end" : borderX > 0 ? "start" : "middle",
          stIso,
          "ptr_border"
        );
      }
      if (hasFrontX && !hasLeftY) {
        const borderCenterLocal = [lXStart + offset / 2 - dShift, cy, cz] as [number, number, number];
        const pBorder = projA(borderCenterLocal);
        body += drawPointer(
          pBorder,
          { x: pBorder.x - borderX * st.k, y: pBorder.y - borderY * st.k },
          cfgBorder.labelText,
          -borderX < 0 ? "end" : -borderX > 0 ? "start" : "middle",
          stIso,
          "ptr_border"
        );
      }
      if (hasBackX && !hasRightY) {
        const borderCenterLocal = [lXEnd - offset / 2 + dShift, cy, cz] as [number, number, number];
        const pBorder = projA(borderCenterLocal);
        body += drawPointer(
          pBorder,
          { x: pBorder.x + borderX * st.k, y: pBorder.y + borderY * st.k },
          cfgBorder.labelText,
          borderX < 0 ? "end" : borderX > 0 ? "start" : "middle",
          stIso,
          "ptr_border"
        );
      }

      // ── Project and Draw Pointers for Panel C (Final Stack View) ──
      const cfgTrimmed = customDimensions["ptr_trimmed"] || getDefaultDimensionConfigs()["ptr_trimmed"];
      const trimmedX = cfgTrimmed.ptrX;
      const trimmedY = cfgTrimmed.ptrY;
      const coreCenterProjC = projC([cx, cy, cz]);
      body += drawPointer(
        coreCenterProjC,
        { x: coreCenterProjC.x + trimmedX * st.k, y: coreCenterProjC.y + trimmedY * st.k },
        cfgTrimmed.labelText,
        trimmedX < 0 ? "end" : trimmedX > 0 ? "start" : "middle",
        stIso,
        "ptr_trimmed"
      );

      const boundsMinY = params.trim_enabled ? yMin : lYStart;
      const boundsMaxY = params.trim_enabled ? yMax : lYEnd;

      const cfgElectrode = customDimensions["ptr_electrode"] || getDefaultDimensionConfigs()["ptr_electrode"];
      const electrodeX = cfgElectrode.ptrX;
      const electrodeY = cfgElectrode.ptrY;
      if (hasLeftY) {
        const elecCenterLocal = [cx, boundsMinY - params.electrode_thickness / 2, cz] as [number, number, number];
        const pElec = projC(elecCenterLocal);
        body += drawPointer(
          pElec,
          { x: pElec.x - electrodeX * st.k, y: pElec.y - electrodeY * st.k },
          cfgElectrode.labelText,
          -electrodeX < 0 ? "end" : -electrodeX > 0 ? "start" : "middle",
          stIso,
          "ptr_electrode"
        );
      }
      if (hasRightY) {
        const elecCenterLocal = [cx, boundsMaxY + params.electrode_thickness / 2, cz] as [number, number, number];
        const pElec = projC(elecCenterLocal);
        body += drawPointer(
          pElec,
          { x: pElec.x + electrodeX * st.k, y: pElec.y + electrodeY * st.k },
          cfgElectrode.labelText,
          electrodeX < 0 ? "end" : electrodeX > 0 ? "start" : "middle",
          stIso,
          "ptr_electrode"
        );
      }

      const activeTitle = customTitle || "";
      const svg = assembleFigureSvg({ w: doc.w, h: doc.h, images, body, title: activeTitle, titlePt });
      setFigure({ svg, width: r.w, height: r.h, modelPng: a.png });
      return;
    }

    const fig = getCachedFigureView(type as "top" | "front" | "iso", r.w, r.h);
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
      let svgContent = fig.svg;
      for (const [blobUrl, dataUrl] of Object.entries(blobToDataUrlMapRef.current)) {
        svgContent = svgContent.split(blobUrl).join(dataUrl);
      }
      const p = await saveSvgFile(svgContent, `${name}_${type}`);
      if (p) setStatus({ ok: true, msg: "Saved vector SVG" });
    } catch (e) {
      setStatus({ ok: false, msg: String(e) });
    }
  }

  async function dlPng() {
    const fig = useApp.getState().figure;
    if (!fig) return;
    try {
      let svgContent = fig.svg;
      for (const [blobUrl, dataUrl] of Object.entries(blobToDataUrlMapRef.current)) {
        svgContent = svgContent.split(blobUrl).join(dataUrl);
      }
      const png = await rasterizeSvg(svgContent, fig.width, fig.height);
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

      {getDimensionsForType(type).length > 0 && (
        <Section title="Dimensions & Annotations">
          {/* Horizontal Tab Bar */}
          <div className="flex flex-wrap gap-1 p-0.5 rounded-lg border border-border/40 bg-muted/10 mb-3.5">
            <button
              type="button"
              onClick={() => setSelectedDimIds([])}
              className={cn(
                "py-1 px-2.5 text-[11px] font-semibold rounded-md transition-all text-center focus:outline-none flex-1",
                selectedDimIds.length === 0
                  ? "bg-primary text-primary-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground hover:bg-secondary/40"
              )}
            >
              All
            </button>
            {getDimensionsForType(type).map((d) => {
              const active = selectedDimIds.length === 1 && selectedDimIds[0] === d.id;
              return (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => setSelectedDimIds([d.id])}
                  className={cn(
                    "py-1 px-2.5 text-[11px] font-semibold rounded-md transition-all text-center focus:outline-none flex-1 whitespace-nowrap",
                    active
                      ? "bg-primary text-primary-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground hover:bg-secondary/40"
                  )}
                >
                  {d.label.split(" ")[0]}
                </button>
              );
            })}
          </div>

          <div className="flex flex-col gap-3">
            {/* 1. If "All" tab is selected (selectedDimIds.length === 0) */}
            {selectedDimIds.length === 0 && (
              <>
                {type === "assembly" ? (
                  <>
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
                    <Slider
                      label="Text size, pt"
                      value={fontPt} min={8} max={18} step={0.5} digits={1}
                      onChange={setFontPt}
                    />
                  </>
                ) : (
                  <>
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
                  </>
                )}
                {(type === "front" || type === "combined") && (
                  <Slider
                    label="Diameter annotation layer"
                    value={Math.min(diameterLayer, params.layer_count)}
                    min={1}
                    max={params.layer_count}
                    step={1}
                    digits={0}
                    onChange={setDiameterLayer}
                  />
                )}
                <div className="pt-1">
                  <Button
                    variant="outline"
                    size="sm"
                    full
                    className="text-[11px] font-semibold"
                    onClick={() => {
                      let ids: string[] = [];
                      if (type === "top" || type === "combined") {
                        ids.push("dim_L", "dim_W", "dim_hp");
                      }
                      if (type === "front" || type === "combined") {
                        ids.push("dim_H", "dim_hl", "dim_d");
                      }
                      if (type === "assembly") {
                        ids.push("ptr_core", "ptr_border", "ptr_trimmed", "ptr_electrode");
                      }
                      setSelectedDimIds(ids);
                    }}
                  >
                    Select All Dimensions
                  </Button>
                </div>
              </>
            )}

            {/* 2. If single dimension is selected (selectedDimIds.length === 1) */}
            {selectedDimIds.length === 1 && (
              <>
                {/* Scientific Label Editor */}
                {editorLabel && (
                  <div className="space-y-3 p-3 rounded-lg border border-border/60 bg-card/40">
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-bold text-muted-foreground uppercase tracking-wider">
                        Scientific Label Editor
                      </span>
                    </div>

                    {/* Prefix Input & Quick Symbols */}
                    {!selectedDimIds[0].startsWith("ptr_") && (
                      <div className="space-y-1.5">
                        <label className="text-[10px] font-medium text-muted-foreground block">
                          Prefix Symbol / Label
                        </label>
                        <div className="flex gap-1.5">
                          <input
                            type="text"
                            placeholder="None (e.g. ⌀, ±, ≈)"
                            value={editorLabel.prefix}
                            onChange={(e) => updateEditorLabel({ prefix: e.target.value })}
                            className="flex-1 h-8 px-2.5 rounded-md border border-border/80 bg-background text-[11px] focus:outline-none focus:border-primary text-foreground"
                          />
                          <button
                            type="button"
                            onClick={() => updateEditorLabel({ prefix: "" })}
                            disabled={!editorLabel.prefix}
                            className="h-8 px-2.5 rounded-md border border-border/80 bg-background text-[11px] text-muted-foreground hover:bg-accent/40 disabled:opacity-40"
                          >
                            Clear
                          </button>
                        </div>
                        {/* Quick Symbols Grid */}
                        <div className="grid grid-cols-5 gap-1 pt-0.5">
                          {["⌀", "±", "≈", "~", "Δ", "δ", "μ", "π", "≥", "≤"].map((sym) => (
                            <button
                              key={sym}
                              type="button"
                              onClick={() => updateEditorLabel({ prefix: sym })}
                              className={cn(
                                "h-7 flex items-center justify-center rounded border text-xs font-mono transition-colors",
                                editorLabel.prefix === sym
                                  ? "bg-primary/10 border-primary text-primary font-semibold"
                                  : "border-border/60 bg-background hover:bg-accent/40 text-muted-foreground"
                              )}
                            >
                              {sym}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Base Symbol Input */}
                    <div className="space-y-1">
                      <label className="text-[10px] font-medium text-muted-foreground block">
                        {selectedDimIds[0].startsWith("ptr_") ? "Label Text" : "Base Symbol"}
                      </label>
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          placeholder={selectedDimIds[0].startsWith("ptr_") ? "Label text" : "e.g. L, W, h, d"}
                          value={editorLabel.base}
                          onChange={(e) => updateEditorLabel({ base: e.target.value })}
                          className="flex-1 h-8 px-2.5 rounded-md border border-border/80 bg-background text-[11px] focus:outline-none focus:border-primary text-foreground font-serif"
                        />
                        {!selectedDimIds[0].startsWith("ptr_") && (
                          <button
                            type="button"
                            onClick={() => updateEditorLabel({ baseItalic: !editorLabel.baseItalic })}
                            className={cn(
                              "w-8 h-8 flex items-center justify-center rounded-md border text-xs font-serif italic transition-colors shrink-0",
                              editorLabel.baseItalic
                                ? "bg-primary text-primary-foreground border-primary"
                                : "border-border/80 bg-background hover:bg-accent/40 text-muted-foreground"
                            )}
                            title="Italicize base symbol"
                          >
                            I
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Subscript & Superscript (Only for Dimensions, not Pointers) */}
                    {!selectedDimIds[0].startsWith("ptr_") && (
                      <>
                        {/* Subscript Input */}
                        <div className="space-y-1">
                          <label className="text-[10px] font-medium text-muted-foreground block">
                            Subscript
                          </label>
                          <div className="flex gap-1.5">
                            <input
                              type="text"
                              placeholder="e.g. p, l"
                              value={editorLabel.sub}
                              onChange={(e) => updateEditorLabel({ sub: e.target.value })}
                              className="flex-1 h-8 px-2.5 rounded-md border border-border/80 bg-background text-[11px] focus:outline-none focus:border-primary text-foreground font-serif"
                            />
                            <button
                              type="button"
                              onClick={() => updateEditorLabel({ subItalic: !editorLabel.subItalic })}
                              className={cn(
                                "w-8 h-8 flex items-center justify-center rounded-md border text-xs font-serif italic transition-colors shrink-0",
                                editorLabel.subItalic
                                  ? "bg-primary text-primary-foreground border-primary"
                                  : "border-border/80 bg-background hover:bg-accent/40 text-muted-foreground"
                              )}
                              title="Italicize subscript"
                            >
                              I
                            </button>
                          </div>
                        </div>

                        {/* Superscript Input */}
                        <div className="space-y-1">
                          <label className="text-[10px] font-medium text-muted-foreground block">
                            Superscript
                          </label>
                          <div className="flex gap-1.5">
                            <input
                              type="text"
                              placeholder="e.g. 2, *"
                              value={editorLabel.sup}
                              onChange={(e) => updateEditorLabel({ sup: e.target.value })}
                              className="flex-1 h-8 px-2.5 rounded-md border border-border/80 bg-background text-[11px] focus:outline-none focus:border-primary text-foreground font-serif"
                            />
                            <button
                              type="button"
                              onClick={() => updateEditorLabel({ supItalic: !editorLabel.supItalic })}
                              className={cn(
                                "w-8 h-8 flex items-center justify-center rounded-md border text-xs font-serif italic transition-colors shrink-0",
                                editorLabel.supItalic
                                  ? "bg-primary text-primary-foreground border-primary"
                                  : "border-border/80 bg-background hover:bg-accent/40 text-muted-foreground"
                              )}
                              title="Italicize superscript"
                            >
                              I
                            </button>
                          </div>
                        </div>
                      </>
                    )}

                    {/* Preview Box */}
                    <div className="space-y-1 pt-1">
                      <span className="text-[10px] font-medium text-muted-foreground block">
                        Preview
                      </span>
                      <div className="h-10 rounded-md bg-muted/30 border border-border/40 flex items-center justify-center select-none overflow-hidden text-foreground">
                        <svg className="w-full h-full" viewBox="0 0 120 30">
                          <text
                            x="60"
                            y="19"
                            textAnchor="middle"
                            fill="currentColor"
                            fontSize="14"
                            fontFamily="'Times New Roman', Times, serif"
                            dangerouslySetInnerHTML={{ __html: serializeScientificLabel(editorLabel) || "" }}
                          />
                        </svg>
                      </div>
                    </div>
                  </div>
                )}

                {/* Overrides Sliders */}
                <Slider
                  label="Line thickness"
                  value={customDimensions[selectedDimIds[0]]?.lineW ?? (selectedDimIds[0].startsWith("ptr_") ? pointerLineW : lineW)}
                  min={0.2} max={5.0} step={0.1} digits={1}
                  onChange={(v) => setCustomDimensions({ [selectedDimIds[0]]: { lineW: v } })}
                />

                <Slider
                  label="Text size, pt"
                  value={customDimensions[selectedDimIds[0]]?.fontPt ?? fontPt}
                  min={6} max={24} step={0.5} digits={1}
                  onChange={(v) => setCustomDimensions({ [selectedDimIds[0]]: { fontPt: v } })}
                />

                <Slider
                  label={
                    selectedDimIds[0].startsWith("ptr_")
                      ? "Target dot radius multiplier"
                      : "Arrowhead size"
                  }
                  value={customDimensions[selectedDimIds[0]]?.arrowSize ?? (selectedDimIds[0].startsWith("ptr_") ? pointerDotR : arrowSize)}
                  min={0.2} max={3.0} step={0.05} digits={2}
                  onChange={(v) => setCustomDimensions({ [selectedDimIds[0]]: { arrowSize: v } })}
                />

                {selectedDimIds[0].startsWith("dim_") && (
                  <>
                    <Slider
                      label="Extension line length (offset)"
                      value={
                        customDimensions[selectedDimIds[0]]?.gap ??
                        getDefaultDimensionConfigs()[selectedDimIds[0]]?.gap ?? 0
                      }
                      min={-50} max={100} step={1} digits={0}
                      onChange={(v) => setCustomDimensions({ [selectedDimIds[0]]: { gap: v } })}
                    />

                    <div className="space-y-1">
                      <label className="text-[10px] font-medium text-muted-foreground block">
                        Arrowhead Placement
                      </label>
                      <div className="grid grid-cols-3 gap-1 p-0.5 rounded-lg border border-border/40 bg-muted/10">
                        {(["auto", "inside", "outside"] as const).map((mode) => {
                          const active = (customDimensions[selectedDimIds[0]]?.arrowsOutside ?? "auto") === mode;
                          return (
                            <button
                              key={mode}
                              type="button"
                              onClick={() => setCustomDimensions({ [selectedDimIds[0]]: { arrowsOutside: mode } })}
                              className={cn(
                                "py-1 px-1.5 text-[9px] font-semibold rounded-md transition-all text-center focus:outline-none capitalize",
                                active
                                  ? "bg-primary text-primary-foreground shadow-sm"
                                  : "text-muted-foreground hover:text-foreground hover:bg-secondary/40"
                              )}
                            >
                              {mode}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="space-y-1">
                      <label className="text-[10px] font-medium text-muted-foreground block">
                        Placement Side
                      </label>
                      <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg border border-border/40 bg-muted/10">
                        {(selectedDimIds[0] === "dim_L" ? (["bottom", "top"] as const) : (["left", "right"] as const)).map((sideOption) => {
                          const active = (customDimensions[selectedDimIds[0]]?.side ?? getDefaultDimensionConfigs()[selectedDimIds[0]]?.side ?? "left") === sideOption;
                          return (
                            <button
                              key={sideOption}
                              type="button"
                              onClick={() => setCustomDimensions({ [selectedDimIds[0]]: { side: sideOption } })}
                              className={cn(
                                "py-1 px-1.5 text-[9px] font-semibold rounded-md transition-all text-center focus:outline-none capitalize",
                                active
                                  ? "bg-primary text-primary-foreground shadow-sm"
                                  : "text-muted-foreground hover:text-foreground hover:bg-secondary/40"
                              )}
                            >
                              {sideOption}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </>
                )}

                {selectedDimIds[0] === "dim_hp" && (
                  <Slider
                    label="Target Filament Interval"
                    value={customDimensions["dim_hp"]?.targetIndex ?? 1}
                    min={1}
                    max={Math.max(1, Math.floor((params.structure_width - params.filament_diameter) / params.filament_spacing))}
                    step={1}
                    digits={0}
                    onChange={(v) => setCustomDimensions({ dim_hp: { targetIndex: v } })}
                  />
                )}

                {selectedDimIds[0] === "dim_hl" && (
                  <Slider
                    label="Target Layer Interval"
                    value={customDimensions["dim_hl"]?.targetIndex ?? 1}
                    min={1}
                    max={Math.max(1, params.layer_count - 1)}
                    step={1}
                    digits={0}
                    onChange={(v) => setCustomDimensions({ dim_hl: { targetIndex: v } })}
                  />
                )}

                {selectedDimIds[0] === "dim_d" && (
                  <Slider
                    label="Diameter layer"
                    value={customDimensions["dim_d"]?.targetLayer ?? 2}
                    min={1} max={params.layer_count} step={1} digits={0}
                    onChange={(v) => setCustomDimensions({ dim_d: { targetLayer: v } })}
                  />
                )}

                {selectedDimIds[0].startsWith("ptr_") && (
                  <>
                    <Slider
                      label="Pointer Offset X"
                      value={
                        customDimensions[selectedDimIds[0]]?.ptrX ??
                        getDefaultDimensionConfigs()[selectedDimIds[0]]?.ptrX ?? 0
                      }
                      min={-150} max={150} step={1} digits={0}
                      onChange={(v) => setCustomDimensions({ [selectedDimIds[0]]: { ptrX: v } })}
                    />
                    <Slider
                      label="Pointer Offset Y"
                      value={
                        customDimensions[selectedDimIds[0]]?.ptrY ??
                        getDefaultDimensionConfigs()[selectedDimIds[0]]?.ptrY ?? 0
                      }
                      min={-150} max={150} step={1} digits={0}
                      onChange={(v) => setCustomDimensions({ [selectedDimIds[0]]: { ptrY: v } })}
                    />
                  </>
                )}

                <div className="flex gap-2 pt-1">
                  <Button
                    variant="outline"
                    size="sm"
                    className="flex-1 text-[11px] font-semibold"
                    onClick={() => {
                      const id = selectedDimIds[0];
                      setCustomDimensions({
                        [id]: {
                          lineW: undefined,
                          fontPt: undefined,
                          arrowSize: undefined,
                          gap: undefined,
                          arrowsOutside: undefined,
                          side: undefined,
                          labelText: undefined,
                          targetIndex: undefined,
                          targetLayer: undefined,
                          ptrX: undefined,
                          ptrY: undefined,
                        }
                      });
                    }}
                  >
                    Reset to Global
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="flex-1 text-[11px] font-semibold"
                    onClick={() => setSelectedDimIds([])}
                  >
                    Done Editing
                  </Button>
                </div>
              </>
            )}

            {/* 3. If multiple dimensions are selected (selectedDimIds.length > 1) */}
            {selectedDimIds.length > 1 && (
              <>
                <Slider
                  label="Line thickness"
                  value={customDimensions[selectedDimIds[0]]?.lineW ?? lineW}
                  min={0.2} max={5.0} step={0.1} digits={1}
                  onChange={(v) => {
                    const patch: Record<string, Partial<DimensionConfig>> = {};
                    selectedDimIds.forEach((id) => {
                      patch[id] = { lineW: v };
                    });
                    setCustomDimensions(patch);
                  }}
                />

                <Slider
                  label="Text size, pt"
                  value={customDimensions[selectedDimIds[0]]?.fontPt ?? fontPt}
                  min={6} max={24} step={0.5} digits={1}
                  onChange={(v) => {
                    const patch: Record<string, Partial<DimensionConfig>> = {};
                    selectedDimIds.forEach((id) => {
                      patch[id] = { fontPt: v };
                    });
                    setCustomDimensions(patch);
                  }}
                />

                <Slider
                  label="Arrowhead size"
                  value={customDimensions[selectedDimIds[0]]?.arrowSize ?? arrowSize}
                  min={0.2} max={3.0} step={0.05} digits={2}
                  onChange={(v) => {
                    const patch: Record<string, Partial<DimensionConfig>> = {};
                    selectedDimIds.forEach((id) => {
                      patch[id] = { arrowSize: v };
                    });
                    setCustomDimensions(patch);
                  }}
                />

                {selectedDimIds.some((id) => id.startsWith("dim_")) && (() => {
                  const firstDimIdVal = selectedDimIds.find((id) => id.startsWith("dim_"))!;
                  return (
                    <Slider
                      label="Extension line length (offset)"
                      value={
                        customDimensions[firstDimIdVal]?.gap ??
                        getDefaultDimensionConfigs()[firstDimIdVal]?.gap ?? 0
                      }
                      min={-50} max={100} step={1} digits={0}
                      onChange={(v) => {
                        const patch: Record<string, Partial<DimensionConfig>> = {};
                        selectedDimIds.forEach((id) => {
                          if (id.startsWith("dim_")) {
                            patch[id] = { gap: v };
                          }
                        });
                        setCustomDimensions(patch);
                      }}
                    />
                  );
                })()}

                <Button
                  variant="outline"
                  size="sm"
                  full
                  onClick={() => {
                    const firstId = selectedDimIds[0];
                    const ref = customDimensions[firstId] || getDefaultDimensionConfigs()[firstId];
                    const patch: Record<string, Partial<DimensionConfig>> = {};
                    selectedDimIds.slice(1).forEach((id) => {
                      patch[id] = {
                        fontPt: ref.fontPt,
                        lineW: ref.lineW,
                        arrowSize: ref.arrowSize,
                        gap: ref.gap,
                        arrowsOutside: ref.arrowsOutside,
                      };
                    });
                    setCustomDimensions(patch);
                  }}
                >
                  Match styling to first selected
                </Button>

                <Button
                  variant="outline"
                  size="sm"
                  full
                  onClick={() => {
                    const sourceId = selectedDimIds[0];
                    const ref = customDimensions[sourceId] || getDefaultDimensionConfigs()[sourceId];
                    const fontPtVal = ref.fontPt ?? fontPt;
                    const lineWVal = ref.lineW ?? lineW;
                    const arrowSizeVal = ref.arrowSize ?? arrowSize;

                    const patch: Record<string, Partial<DimensionConfig>> = {};
                    Object.keys(getDefaultDimensionConfigs()).forEach((id) => {
                      patch[id] = {
                        fontPt: fontPtVal,
                        lineW: lineWVal,
                        arrowSize: arrowSizeVal,
                      };
                    });
                    setCustomDimensions(patch);
                    
                    // Sync main defaults
                    setFontPt(fontPtVal);
                    setLineW(lineWVal);
                    setArrowSize(arrowSizeVal);
                  }}
                >
                  Apply styling to all dimensions
                </Button>

                <div className="flex gap-2 pt-1">
                  <Button
                    variant="outline"
                    size="sm"
                    className="flex-1 text-[11px] font-semibold"
                    onClick={() => {
                      const patch: Record<string, Partial<DimensionConfig>> = {};
                      const defaults = getDefaultDimensionConfigs();
                      selectedDimIds.forEach((id) => {
                        patch[id] = defaults[id];
                      });
                      setCustomDimensions(patch);
                    }}
                  >
                    Reset Selected
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="flex-1 text-[11px] font-semibold"
                    onClick={() => setSelectedDimIds([])}
                  >
                    Done Editing
                  </Button>
                </div>
              </>
            )}
          </div>
        </Section>
      )}

      {(type === "layer_by_layer" || type === "assembly") && (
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

function dataURLtoBlob(dataUrl: string): Blob {
  const arr = dataUrl.split(",");
  const mime = arr[0].match(/:(.*?);/)![1];
  const bstr = atob(arr[1]);
  let n = bstr.length;
  const u8arr = new Uint8Array(n);
  while (n--) {
    u8arr[n] = bstr.charCodeAt(n);
  }
  return new Blob([u8arr], { type: mime });
}

