import { useEffect, useState, useRef } from "react";
import {
  Grid2x2, Rows3, Box, Columns2, Download, FileImage, AlertCircle, CheckCircle2,
  Layers, Scissors, Waves, Presentation, Zap,
} from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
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
import { planElectrodePlates } from "@/lib/electrodes";
import { applyMat4 } from "@/lib/partFrame";
import { saveSvgFile, savePngFile, savePptxFile, rasterizeSvg } from "@/lib/figureExport";
import { type PShapeScaffoldParams, type DimensionConfig, getDefaultDimensionConfigs } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useTranslation } from "react-i18next";
import { FemFigureControls } from "@/components/figures/FemFigureControls";
import { ConductionFigureControls } from "@/components/figures/ConductionFigureControls";
import {
  analyzeConductionField,
  effectiveLevels,
  fieldScale,
  fmtSig,
  idealDensityFactor,
  markedContacts,
  type ConductionReport,
  type CondScale,
} from "@/lib/conduction";
import { ConductionOverlay } from "@/lib/conductionViz";
import { buildConductionFigureSvg, resultLine } from "@/lib/conductionFigure";
import {
  buildFemFigureSvg, fetchRows, scaleFromRows, matchFemFigureToView, type RowData,
} from "@/lib/femFigureBuild";
import { renderBody, vectorBody, type BodyMesh } from "@/lib/femBody";
import { ansysBodyRef } from "@/lib/ansysBodyRef";
import { surface as fetchSurface, loadStep as loadStepBody, clearBody } from "@/lib/ansysGrid";
import { open as openDialog } from "@tauri-apps/plugin-dialog";

type FigType = "top" | "front" | "iso" | "combined" | "layer_by_layer" | "assembly" | "fem" | "conduction";

const TYPES: { key: FigType; Icon: typeof Grid2x2 }[] = [
  { key: "top",            Icon: Grid2x2 },
  { key: "front",          Icon: Rows3 },
  { key: "iso",            Icon: Box },
  { key: "combined",       Icon: Columns2 },
  { key: "layer_by_layer", Icon: Layers },
  { key: "assembly",       Icon: Scissors },
  { key: "fem",            Icon: Waves },
  { key: "conduction",     Icon: Zap },
];

/** Raster width of the scene capture behind the scaffold figures.
 *
 *  Only the rendered model is a raster; every annotation is vector and stays
 *  sharp at any magnification. So the number that matters is this one divided
 *  by the figure's width in inches — the dots per inch the panel really has,
 *  which is what the preview runs out of when you zoom into it. At 720 pt (10
 *  in) that is 180 / 320 / 480 / 720 dpi. */
const RES = [
  { key: 1, label: "1x", w: 1800, h: 1300 },
  { key: 2, label: "2x", w: 3200, h: 2300 },
  { key: 3, label: "3x", w: 4800, h: 3400 },
  { key: 4, label: "4x", w: 7200, h: 5100 },
];

const FIGURE_WIDTH_PT = 720;

/** Raster export densities. A figure is measured in inches on the page, so the
 *  honest control is dots per inch and not a multiplier. 300 is what journals
 *  ask for; 600 is what they ask for when the figure is mostly line work. */
const DPI = [150, 300, 600, 1200];

/** Where the deck's picture goes. `figure` makes the slide the figure's own
 *  size, which is the one option where nothing is scaled at all. */
const SLIDES = ["widescreen", "standard", "figure"] as const;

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

function getDimensionIdsForType(type: FigType): string[] {
  switch (type) {
    case "top":
      return ["dim_L", "dim_W", "dim_hp"];
    case "front":
      return ["dim_H", "dim_hl", "dim_d"];
    case "combined":
      return ["dim_L", "dim_W", "dim_hp", "dim_H", "dim_hl", "dim_d"];
    case "assembly":
      return ["ptr_core", "ptr_border", "ptr_trimmed", "ptr_electrode"];
    default:
      return [];
  }
}

export function FiguresTab() {
  const { t } = useTranslation();
  const params = useApp((s) => s.scaffold);
  const material = useApp((s) => s.material);
  const parsed = useApp((s) => s.parsed);
  const transform = useApp((s) => s.transform);
  const structures = useApp((s) => s.structures);
  const activeId = useApp((s) => s.activeId);
  const setFigure = useApp((s) => s.setFigure);
  const figure = useApp((s) => s.figure);
  const selectedDimIds = useApp((s) => s.selectedDimIds);
  const ansysGrid = useApp((s) => s.ansysGrid);
  const setAnsysGrid = useApp((s) => s.setAnsysGrid);
  const ansysFields = useApp((s) => s.ansysFields);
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
  const [dpiIdx, setDpiIdx] = useState(1);
  const [slideIdx, setSlideIdx] = useState(0);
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

  // FEM section figure. Its data comes from the solved field rather than from
  // the scaffold parameters, so it keeps its own settings and its own build.
  // In the store, not in this component: the Inspector unmounts a tab as soon
  // as you leave it, and figure settings held here were rebuilt from defaults
  // every time you stepped back to Results and returned.
  const femSettings = useApp((s) => s.femFigure);
  const patchFem = useApp((s) => s.setFemFigure);
  const [matchNotes, setMatchNotes] = useState<string[] | null>(null);

  /**
   * Set the viewport up to be a section, so the render of it is one.
   *
   * The figure renders the scene; a scene showing arrows through the whole
   * volume renders as a thicket however thinly it is then clipped, because the
   * arrows were never placed on the plane in the first place. The solver-side
   * sampler re-spaces them over the slab when asked, which is what turns a
   * volume of vectors into the plot ANSYS draws. This writes to the view
   * deliberately and only when pressed — the follow-sync never does.
   */
  const prepareViewForSection = () => {
    const sec = femSettings.sections[0];
    if (!sec) return;
    setAnsysGrid({
      showSlice: true,
      sliceAxis: sec.axis,
      slicePos: sec.posFrac,
      glyphsFollowSlice: true,
      showGlyphs: true,
    });
  };

  /** Make the figure be the viewport's picture. See `matchFemFigureToView`. */
  const matchViewNow = () => {
    const field = ansysFields.find((f) => f.id === ansysGrid.activeId);
    if (!field) return;
    const { patch, notes } = matchFemFigureToView(ansysGrid, field, femSettings);
    patchFem(patch);
    setMatchNotes(notes.length ? notes : null);
  };

  // Follow the view, continuously, while the switch is on.
  //
  // Deliberately keyed off the *view*, never off the figure: writing the figure
  // must not be able to re-trigger this, and the equality check below is the
  // second guard against that. A figure that only matches the view when someone
  // remembers to press a button is a figure that will eventually be published
  // showing something the author never looked at.
  const followView = femSettings.followView;
  useEffect(() => {
    if (type !== "fem" || !followView) return;
    const field = ansysFields.find((f) => f.id === ansysGrid.activeId);
    if (!field) return;
    const current = useApp.getState().femFigure;
    const { patch, notes } = matchFemFigureToView(ansysGrid, field, current);
    const cur = current as unknown as Record<string, unknown>;
    const changed = Object.entries(patch).some(([k, v]) =>
      k === "sections"
        ? JSON.stringify(v) !== JSON.stringify(cur[k])
        : v !== cur[k],
    );
    if (!changed) return;
    patchFem(patch);
    setMatchNotes(notes.length ? notes : null);
  }, [type, followView, ansysGrid, ansysFields, patchFem]);
  const [femRows, setFemRows] = useState<RowData[] | null>(null);
  const [femBody, setFemBody] = useState<BodyMesh | null>(null);
  const [femStepBusy, setFemStepBusy] = useState(false);
  const [femStepNote, setFemStepNote] = useState<string | null>(null);
  /** Bumped to re-fetch the body after the CAD source changes. */
  const [femBodyEpoch, setFemBodyEpoch] = useState(0);

  /** Load the CAD the model was built from, for this field, from here. */
  const femLoadStep = async () => {
    const id = ansysGrid.activeId;
    if (id == null) return;
    try {
      const picked = await openDialog({
        title: t("femfig.load_step"),
        multiple: false,
        filters: [{ name: "STEP", extensions: ["step", "stp"] }],
      });
      if (typeof picked !== "string") return;
      setFemStepBusy(true);
      setFemStepNote(null);
      const b = await loadStepBody(id, picked, {
        scale: 1,
        offset: [0, 0, 0],
        force: false,
        chordTol: ansysGrid.stepChordTol > 0 ? ansysGrid.stepChordTol : null,
      });
      setFemStepNote(b.report.verdict);
      // Publish the whole import, so a body loaded from here shows up in the
      // Results panel too rather than only in the figure.
      ansysBodyRef.setLoaded(
        id,
        b.report.accepted && b.indices.length
          ? {
              mesh: {
                positions: b.positions,
                indices: b.indices,
                normals: b.normals,
                source: "step",
                tolerance: b.report.chordTolMm || 0.01,
              },
              positions: b.positions,
              normals: b.normals,
              indices: b.indices,
              report: b.report,
              path: picked,
              scale: 1,
            }
          : null,
      );
      setFemBodyEpoch((n) => n + 1);
    } catch (e) {
      setFemStepNote(String(e));
    } finally {
      setFemStepBusy(false);
    }
  };

  const femClearStep = () => {
    const id = ansysGrid.activeId;
    ansysBodyRef.setLoaded(id, null);
    // The Rust side keeps its own copy for sectioning; clearing one and not the
    // other would leave the figure drawing an outline from a body the panel no
    // longer shows.
    if (id != null) void clearBody(id).catch(() => {});
    setFemStepNote(null);
    setFemBodyEpoch((n) => n + 1);
  };
  const [femBusy, setFemBusy] = useState(false);
  const [femError, setFemError] = useState<string | null>(null);

  // Conduction-field figure: solved here for the geometry on screen — the
  // viewport does not solve while this tab is open.
  const condViz = useApp((s) => s.condViz);
  const tubeDiameter = useApp((s) => s.tube.diameter);
  const [condFig, setCondFig] = useState<ConductionReport | null>(null);
  const [condBusy, setCondBusy] = useState(false);
  const [condError, setCondError] = useState<string | null>(null);
  const condPngRef = useRef<string | null>(null);
  /** Width of the model panel in axis-offset units (520 = page height). */
  const condAxisSpanRef = useRef(720);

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

  // Which of the three stored axis configurations the panel is editing. Every
  // figure type that is not one of the three plain views borrows the isometric
  // one, so this can never come back empty — reading `.fontPt` off a missing
  // entry is what took the whole tab down.
  const activeViewKey: "top" | "front" | "iso" =
    type === "combined"
      ? activeCombinedPanel
      : type === "top" || type === "front" || type === "iso"
      ? type
      : type === "conduction"
      ? condViz.figView
      : "iso";
  const currentAxisConfig = axisConfigs[activeViewKey];

  const updateAxisConfig = (patch: Partial<AxisConfig>) => {
    setAxisConfigs((prev) => ({
      ...prev,
      [activeViewKey]: {
        ...prev[activeViewKey],
        ...patch,
      },
    }));
  };

  const handlePreset = (preset: "BL" | "TL" | "BR" | "TR") => {
    const isMulti3 = type === "layer_by_layer" || type === "assembly";
    const isCombined = type === "combined";
    // The conduction figure gives the right quarter to its colour bar: the
    // right-hand presets stay inside the model panel.
    const panelW = isMulti3 ? 240 : isCombined ? 360 : type === "conduction" ? condAxisSpanRef.current : 720;
    // A triad reaches about 45 pt right of its origin; beside the colour bar
    // that needs more room than a page edge does.
    const rightInset = type === "conduction" ? 75 : 40;
    let x = 40;
    let y = 36;
    if (preset === "TL") {
      x = 40;
      y = 480;
    } else if (preset === "BR") {
      x = panelW - rightInset;
      y = 36;
    } else if (preset === "TR") {
      x = panelW - rightInset;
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

  // Pulling a slice and a slab of arrows is a round trip to the solver's data,
  // so it happens only when something that changes the *data* changes — not
  // when a font size does.
  useEffect(() => {
    if (type !== "fem") return;
    const id = ansysGrid.activeId;
    const field = ansysFields.find((f) => f.id === id);
    if (id == null || !field) {
      setFemRows(null);
      setFemError(null);
      return;
    }
    let cancelled = false;
    setFemBusy(true);
    setFemError(null);
    // The body the figure is drawn from: the imported CAD when Results has one,
    // otherwise the surface the export's own mask defines. Both give an outline
    // that follows the wall; only the second one is limited by the export grid.
    const body = async (): Promise<BodyMesh | null> => {
      const step = ansysBodyRef.get(id);
      if (step) return step;
      try {
        const s = await fetchSurface(id, {
          stride: null,
          budgetTris: 400_000,
          smoothIterations: 3,
        });
        return {
          positions: s.positions,
          indices: s.indices,
          normals: s.normals,
          source: "mask",
          tolerance: 0.05,
        };
      } catch {
        return null;
      }
    };

    body()
      .then((b) => {
        if (!cancelled) setFemBody(b);
        return fetchRows(id, field, femSettings, b);
      })
      .then((rows) => {
        if (!cancelled) setFemRows(rows);
      })
      .catch((e) => {
        if (!cancelled) {
          setFemRows(null);
          setFemError(String(e));
        }
      })
      .finally(() => {
        if (!cancelled) setFemBusy(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    type,
    ansysGrid.activeId,
    ansysFields,
    femSettings.sections,
    femSettings.sliceRefine,
    femSettings.arrowBudget,
    femSettings.slabMm,
    femSettings.minMagnitudeFrac,
    femBodyEpoch,
  ]);

  useEffect(() => {
    if (type !== "conduction" || !parsed || !isTauri()) return;
    let cancelled = false;
    setCondBusy(true);
    setCondError(null);
    analyzeConductionField(parsed, tubeDiameter, params.electrode_axis ?? "y", condViz.flip)
      .then((r) => {
        if (cancelled) return;
        setCondFig(r);
        setCondError(r.status.connected ? null : r.status.reason ?? "no_path");
      })
      .catch((e) => {
        if (cancelled || String(e).includes("superseded")) return;
        setCondFig(null);
        setCondError(String(e));
      })
      .finally(() => {
        if (!cancelled) setCondBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [type, parsed, tubeDiameter, params.electrode_axis, condViz.flip]);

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
    customDimensions, selectedDimIds,
    femSettings, femRows,
    condFig, condViz,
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
    // ── Measured in the part's frame, drawn in the picture's ─────────────────
    //
    // `L`, `W` and `H` belong to the part: X is its length, Y its width and Z
    // its stack however it happens to be turned on the bed.  Anchors are built
    // there and mapped out through the placement on the way to the page, so a
    // quarter turn carries the callouts round with the part instead of leaving
    // `L` pinned to world X — which is what used to make a turned scaffold
    // report its width as its length.  `bounds` (world) still frames the
    // picture; only the annotation reads the part.
    const frame = sceneRef.get()?.getPartFrame();
    const box: Bounds = frame ? { min: frame.box.min, max: frame.box.max } : bounds;
    const project: Proj = frame
      ? (q) => proj(applyMat4(frame.matrix, q))
      : proj;

    const [x0, y0, z0] = box.min;
    const [x1, y1, z1] = box.max;
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    const cz = (z0 + z1) / 2;
    const c = project([cx, cy, cz]);
    const d = p.filament_diameter;
    const r = d / 2;
    const k = st.k;
    let s = "";

    /**
     * Which of the two in-plane part axes reads as *sideways* in this picture.
     * An axis pointing at the camera separates by nothing on screen, so a
     * callout anchored to it would land on top of the model rather than beside
     * it — pick the pair of faces that actually pull apart.
     */
    const lateralAxis = (): 0 | 1 => {
      const spread = (ax: 0 | 1) => {
        const lo: [number, number, number] = [cx, cy, cz];
        const hi: [number, number, number] = [cx, cy, cz];
        lo[ax] = box.min[ax];
        hi[ax] = box.max[ax];
        return Math.abs(project(hi).x - project(lo).x);
      };
      return spread(0) >= spread(1) ? 0 : 1;
    };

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
      s += dimension(project([x0, yL, z1]), project([x1, yL, z1]), c, symTspan("L"), st, getDimOpts("dim_L", 27));

      const sideW = customDimensions["dim_W"]?.side ?? "left";
      const xW = sideW === "right" ? x1 : x0;
      s += dimension(project([xW, y0, z1]), project([xW, y1, z1]), c, symTspan("W"), st, getDimOpts("dim_W", 27));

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
          project([hpX, hp0, z1]),
          project([hpX, hp1, z1]),
          c,
          symTspan("h", "p"),
          st,
          getDimOpts("dim_hp", 18),
        );
      }
    } else if (view === "front") {
      // The elevation callouts all hang off one side face; which part axis that
      // is depends on how the part is turned towards this camera.
      const la = lateralAxis();
      const sideLo = box.min[la];
      const sideHi = box.max[la];
      const at = (side: number, z: number): [number, number, number] =>
        la === 0 ? [side, cy, z] : [cx, side, z];

      const sideH = customDimensions["dim_H"]?.side ?? "left";
      const xH = sideH === "right" ? sideHi : sideLo;
      s += dimension(project(at(xH, z0)), project(at(xH, z1)), c, symTspan("H"), st, getDimOpts("dim_H", 27));

      const cfgHl = customDimensions["dim_hl"] || {};
      const sideHl = cfgHl.side ?? "right";
      const hlIdx = cfgHl.targetIndex ?? 1;
      const maxHlIdx = Math.max(1, p.layer_count - 1);
      const clampedHlIdx = Math.max(1, Math.min(maxHlIdx, hlIdx));

      const hl0 = z0 + r + (clampedHlIdx - 1) * p.layer_spacing;
      const hl1 = Math.min(z1 - r, hl0 + p.layer_spacing);
      if (hl1 > hl0 + 1e-6) {
        const hlX = sideHl === "left" ? sideLo + r : sideHi - r;
        s += dimension(
          project(at(hlX, hl0)),
          project(at(hlX, hl1)),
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
      const circleX = sideD === "left" ? sideLo + r : sideHi - r;

      const circleCenter = project(at(circleX, z0 + r + targetLayerIdx * p.layer_spacing));
      const circleBottom = project(at(circleX, z0 + targetLayerIdx * p.layer_spacing));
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
    if (type === "fem") {
      buildFem();
      return;
    }
    if (type === "conduction") {
      buildConduction();
      return;
    }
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

      // Electrode pointers follow the plates wherever they are placed: the same
      // planner the kernel and the viewport use gives their real centres, so a
      // left/right or top/bottom pair is labelled as correctly as the default
      // front/back pair.
      const boundsMinY = params.trim_enabled ? yMin : lYStart;
      const boundsMaxY = params.trim_enabled ? yMax : lYEnd;

      const cfgElectrode = customDimensions["ptr_electrode"] || getDefaultDimensionConfigs()["ptr_electrode"];
      const electrodeX = cfgElectrode.ptrX;
      const electrodeY = cfgElectrode.ptrY;
      const platesForFig = planElectrodePlates(params, {
        lo: [lXStart, boundsMinY, z0],
        hi: [lXEnd, boundsMaxY, z1],
      });
      platesForFig.forEach((plate, i) => {
        const elecCenterLocal = [
          (plate.lo[0] + plate.hi[0]) / 2,
          (plate.lo[1] + plate.hi[1]) / 2,
          (plate.lo[2] + plate.hi[2]) / 2,
        ] as [number, number, number];
        // Fan the leaders out to opposite sides so a pair does not overlap.
        const dir = i === 0 && platesForFig.length > 1 ? -1 : 1;
        const pElec = projC(elecCenterLocal);
        body += drawPointer(
          pElec,
          { x: pElec.x + dir * electrodeX * st.k, y: pElec.y + dir * electrodeY * st.k },
          cfgElectrode.labelText,
          dir * electrodeX < 0 ? "end" : dir * electrodeX > 0 ? "start" : "middle",
          stIso,
          "ptr_electrode"
        );
      });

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

    const titles: Record<Exclude<FigType, "combined" | "layer_by_layer" | "assembly" | "fem" | "conduction">, string> = {
      top: t("figures.top_view_title", { name }),
      front: t("figures.front_view_title", { name }),
      iso: t("figures.iso_view_title", { name }),
    };
    const activeTitle = customTitle || titles[type as Exclude<FigType, "combined" | "layer_by_layer" | "assembly" | "fem" | "conduction">];
    const svg = assembleFigureSvg({ w: doc.w, h: doc.h, images, body, title: activeTitle, titlePt });
    setFigure({ svg, width: r.w, height: r.h, modelPng: fig.png });
  }

  /**
   * The conduction field as a figure: the scaffold rendered with the field
   * (always on the light palette — the page is white), and a vector colour
   * bar, annotations, axis triad and result line around it.
   */
  function buildConduction() {
    const scene = sceneRef.get();
    const report = condFig;
    if (!scene || !parsed || !report?.field || !report.status.connected) {
      setFigure(null);
      return;
    }
    const viz = useApp.getState().condViz;
    const view = viz.figView;
    const mode = viz.mode;

    // The panel keeps the framing of the plain views; the colour bar gets a
    // fixed fifth of the page beside it.
    let panelAspect = 1.385;
    const fb = scene.getFigureBounds();
    if (fb && view !== "iso") {
      const sx = fb.max[0] - fb.min[0];
      const sy = fb.max[1] - fb.min[1];
      const sz = fb.max[2] - fb.min[2];
      const padded = (vw: number, vh: number) => (vw + vw * 0.26 + 6) / (vh + vh * 0.26 + 6);
      panelAspect = view === "top" ? padded(sx, sy) : padded(sx, sz);
    }
    const scaled = mode === "bottlenecks" || viz.tint || (mode === "current" && (viz.arrows || viz.flow));
    const withBar = viz.legend && scaled;
    const docW = FIGURE_WIDTH_PT;
    const panelW = withBar ? docW * 0.76 : docW;
    const docH = Math.round(panelW / panelAspect);
    const base = RES[resIdx];
    const rasterW = Math.round((base.w * panelW) / docW);
    const rasterH = Math.round(rasterW / panelAspect);

    // Text in true points whatever the view: a set of these figures in one
    // chapter should not change type size with the part's proportions.
    const st: FigStyle = {
      k: 1,
      line: lineW,
      axisLine: axisW,
      font: fontPt,
      arrowSize,
      axisArrowSize,
      axisFont: axisConfigs[view].fontPt,
    };

    const kAxis = docH / 520;
    condAxisSpanRef.current = panelW / kAxis;

    const scales = {
      densityFactor: idealDensityFactor(report),
      current: fieldScale(report, "current"),
      contacts: fieldScale(report, "bottlenecks"),
    };
    const overlay = new ConductionOverlay();
    let fig: ReturnType<typeof scene.buildFigureView> = null;
    let annotations: { anchor: [number, number, number]; text: string; kind: string }[] = [];
    try {
      overlay.build(
        report.field,
        scene.getModelGeometry(),
        // A still shows the arrows wherever the view shows them moving.
        { ...viz, arrows: viz.arrows || viz.flow, flow: false },
        {
          source: t("cond.hint_source"),
          sink: t("cond.hint_sink"),
          current: t("cond.hint_current"),
          neck: (loss, eq) => t("cond.hint_neck", { loss, eq }),
          cropped: t("cond.hint_cropped"),
        },
        report.status.cropped ? { min: report.status.crop_min, max: report.status.crop_max } : null,
        scales,
        "light",
      );
      if (viz.labels) {
        // Per-contact callouts are for exploring on screen; on the page the
        // colour bar carries those numbers.
        annotations = overlay
          .annotations()
          .filter((a) => a.kind !== "neck")
          .map((a) => ({ ...a, anchor: scene.modelToWorld(a.anchor) }));
      }
      // The plain isometric view leaves room for dimension lines this figure
      // does not draw; frame on the part itself instead.
      const frame = view === "iso" && fb
        ? { halfH: 0.52 * Math.hypot(fb.max[0] - fb.min[0], fb.max[1] - fb.min[1], fb.max[2] - fb.min[2]) }
        : undefined;
      fig = scene.buildFigureView(view, rasterW, rasterH, {
        overlay: { object: overlay.group, hideModel: overlay.hidesModel },
        frame,
      });
    } finally {
      overlay.dispose();
    }
    if (!fig) {
      setFigure(null);
      return;
    }

    // One live blob for this figure; the previous one is released.
    let png = fig.png;
    try {
      const url = URL.createObjectURL(dataURLtoBlob(fig.png));
      if (condPngRef.current) {
        URL.revokeObjectURL(condPngRef.current);
        delete blobToDataUrlMapRef.current[condPngRef.current];
      }
      condPngRef.current = url;
      blobUrlsRef.current.push(url);
      blobToDataUrlMapRef.current[url] = fig.png;
      png = url;
    } catch (e) {
      console.error("Failed to convert PNG to Blob URL:", e);
    }

    const unit: CondScale = { min: 0, max: 1, log: false, peak: 1 };
    const scale = mode === "current" || mode === "bottlenecks" ? fieldScale(report, mode) : unit;
    const caption: string[] = [];
    if (viz.figCaption) {
      caption.push(resultLine(report.factors.sigma_ratio));
      caption.push(`I ∥ ${report.axis.toUpperCase()}`);
      if (mode === "current" && scale.peak > scale.max) caption.push(t("cond.legend_peak", { value: fmtSig(scale.peak) }));
      if (report.status.cropped) caption.push(t("cond.legend_rve"));
    }

    const svg = buildConductionFigureSvg({
      w: docW,
      h: docH,
      png,
      panel: { x: 0, y: 0, w: panelW, h: docH },
      project: scaleProject(fig.project, panelW / rasterW, docH / rasterH),
      axes: scaleAxes(fig.axes),
      st,
      // Offsets use the same page-height units as the other figures, so the
      // corner presets mean the same thing here.
      axisAnchor: { x: axisConfigs[view].offsetX * kAxis, y: docH - axisConfigs[view].offsetY * kAxis },
      // A dissertation sets the caption under the figure; a title is opt-in.
      title: customTitle,
      titlePt,
      annotations,
      legend: withBar
        ? {
            scale,
            levels: effectiveLevels(mode, viz.levels),
            colormap: viz.colormap,
            title: t(`cond.legend_${mode}`),
            note: t(`cond.legend_${mode}_note`),
            vectors:
              (viz.arrows || viz.flow) && mode !== "bottlenecks"
                ? t(mode === "current" && !viz.tint ? "cond.fig_vectors_scaled" : "cond.fig_vectors")
                : null,
            contacts:
              viz.necks && mode !== "bottlenecks" &&
              markedContacts(report.field, false, scales.contacts.min).length > 0
                ? t("cond.legend_contacts_short")
                : null,
          }
        : null,
      caption,
    });
    setFigure({ svg, width: base.w, height: Math.round((base.w * docH) / docW), modelPng: png });
  }

  /** Assemble the section figure from whatever data and viewport are available. */
  function buildFem() {
    const field = ansysFields.find((f) => f.id === ansysGrid.activeId);
    if (!femRows || !femRows.length || !field) {
      setFigure(null);
      return;
    }
    const r = RES[resIdx];
    // The 3-D panel is rendered here, from the same mesh the outline is cut
    // from — not captured from the viewport. A capture shows whatever the user
    // last switched on, which may be a different model or nothing at all, and
    // it cannot be reproduced from the files the figure claims to describe.
    // The body panel's own resolution, not the export multiplier's: this is the
    // one part of the figure that cannot be vector, so it is worth the pixels.
    const side = Math.max(400, Math.round(femSettings.bodyPixels));
    // Frame on the body's own extent: an imported CAD is not obliged to match
    // the box the field was exported over.
    const bodyBox: [[number, number, number], [number, number, number]] = (() => {
      if (!femBody) return [field.boundsMin, field.boundsMax];
      const p = femBody.positions;
      const lo: [number, number, number] = [Infinity, Infinity, Infinity];
      const hi: [number, number, number] = [-Infinity, -Infinity, -Infinity];
      for (let i = 0; i < p.length; i += 3) {
        for (let k = 0; k < 3; k++) {
          if (p[i + k] < lo[k]) lo[k] = p[i + k];
          if (p[i + k] > hi[k]) hi[k] = p[i + k];
        }
      }
      return Number.isFinite(lo[0]) ? [lo, hi] : [field.boundsMin, field.boundsMax];
    })();
    const bodies = femRows.map((row) => {
      if (!femSettings.showBody || !femBody) return null;
      const cut = femSettings.cutBody
        ? { axis: row.section.axis, position: row.world, keep: femSettings.cutKeep }
        : null;
      if (femSettings.bodyStyle === "vector") {
        const v = vectorBody(femBody, {
          width: side,
          height: side,
          azimuth: femSettings.bodyAzimuth,
          elevation: femSettings.bodyElevation,
          maxTriangles: femSettings.bodyFacets,
          bodyColor: femSettings.bodyColor,
          bodyOpacity: femSettings.bodyOpacity,
          cut,
          showPlane: femSettings.showPlane,
          planeColor: femSettings.planeColor,
          planeOpacity: femSettings.planeOpacity,
          planeEdge: femSettings.planeColor,
          bbox: bodyBox,
        });
        return { svg: v.svg, project: v.project, axes: v.axes, width: v.width, height: v.height };
      }
      const rb = renderBody(femBody, bodyBox, {
        width: side,
        height: side,
        azimuth: femSettings.bodyAzimuth,
        elevation: femSettings.bodyElevation,
        cut,
        bodyColor: femSettings.bodyColor,
        opacityBelow: femSettings.bodyOpacity * femSettings.opacityBelow,
        opacityAbove: femSettings.cutBody
          ? 0
          : femSettings.bodyOpacity * femSettings.opacityAbove,
        cutColor: femSettings.planeColor,
        background: null,
        capCut: femSettings.capCut,
        showPlane: femSettings.showPlane,
        planeColor: femSettings.planeColor,
        planeOpacity: femSettings.planeOpacity,
      });
      return rb
        ? {
            png: rb.png,
            project: rb.project,
            axes: rb.axes,
            width: rb.width,
            height: rb.height,
            visibleAt: rb.visibleAt,
          }
        : null;
    });

    const scale = scaleFromRows(femRows, femSettings);
    // The section panels, when the figure is the view rather than a re-drawing
    // of it: the live scene, cut at the plane and looked at straight down its
    // normal. Same renderer, same overlay, same arrows — so it cannot disagree
    // with what is on screen, which is the whole point.
    const VIEW_FOR_AXIS = ["right", "front", "top"] as const;
    const sectionViews = femSettings.sectionSource === "view"
      ? femRows.map((row) => {
          const scene = sceneRef.get();
          if (!scene) return null;
          const px = Math.max(600, Math.round(femSettings.sectionPixels));
          const axis = row.section.axis;
          // The two axes the plane is spanned by. Width always follows the
          // first, height the second, for every one of the three canonical
          // views — which is what lets one aspect calculation serve all three.
          const a1 = axis === 0 ? 1 : 0;
          const a2 = axis === 2 ? 1 : 2;
          const extU = Math.max(1e-6, bodyBox[1][a1] - bodyBox[0][a1]);
          const extV = Math.max(1e-6, bodyBox[1][a2] - bodyBox[0][a2]);
          // Render at the model's own aspect and frame on the model alone.
          // Squaring it up instead — which is what this did — spent four
          // fifths of the pixels on empty margin and then handed the remainder
          // to the magnifier.
          // A window, when one is asked for: a square crop of the cut, the way
          // a solver figure of a lattice always is. Across the whole 15 mm cut
          // an arrow is under a hundredth of the panel and reads as dust.
          const span = femSettings.sectionSpanMm;
          const windowed = span > 0;
          const aspect = windowed ? 1 : extU / extV;
          const wPx = Math.round(aspect >= 1 ? px : px * aspect);
          const hPx = Math.round(aspect >= 1 ? px / aspect : px);
          const centre: [number, number, number] = [0, 0, 0];
          centre[axis] = row.world;
          if (windowed) {
            // Kept inside the model, so dragging the window to an edge shows
            // the edge rather than empty space beside it.
            const hu = Math.min(span / 2, extU / 2);
            const hv = Math.min(span / 2, extV / 2);
            centre[a1] = Math.min(
              Math.max(bodyBox[0][a1] + extU * row.section.windowU, bodyBox[0][a1] + hu),
              bodyBox[1][a1] - hu,
            );
            centre[a2] = Math.min(
              Math.max(bodyBox[0][a2] + extV * row.section.windowV, bodyBox[0][a2] + hv),
              bodyBox[1][a2] - hv,
            );
          } else {
            centre[a1] = (bodyBox[0][a1] + bodyBox[1][a1]) / 2;
            centre[a2] = (bodyBox[0][a2] + bodyBox[1][a2]) / 2;
          }
          const halfH = windowed ? span / 2 : (extV / 2) * 1.02;
          // A slab, not a half-space: the section has to be the plane, not
          // everything behind it. `slabMm` is the half-thickness the arrows
          // were sampled over, so the render keeps exactly what the sampling
          // put there and nothing from the layers beyond.
          const cutPlane = {
            axis,
            position: row.world,
            keep: femSettings.cutKeep,
            slabMm: Math.max(0.02, femSettings.slabMm * 2),
          } as const;
          const v = scene.buildFigureView(VIEW_FOR_AXIS[axis], wPx, hPx, {
            cutPlane,
            frame: { center: centre, halfH },
          });
          if (!v) return null;

          // The detail circle's own render: the same scene over a region
          // `detailZoom` times smaller, at the same pixel count.
          let detail = null;
          if (femSettings.showDetail) {
            const z = Math.max(1.2, femSettings.detailZoom);
            const dc: [number, number, number] = [0, 0, 0];
            dc[axis] = row.world;
            // Detail fractions are of the panel, and the panel is the window
            // when there is one — otherwise the circle would point outside it.
            const spanU = windowed ? span : extU;
            const spanV = windowed ? span : extV;
            dc[a1] = centre[a1] + (row.section.detailU - 0.5) * spanU;
            dc[a2] = centre[a2] + (row.section.detailV - 0.5) * spanV;
            const side = Math.round(px);
            const dv = scene.buildFigureView(VIEW_FOR_AXIS[axis], side, side, {
              cutPlane,
              frame: { center: dc, halfH: halfH / z },
            });
            if (dv) {
              detail = { png: dv.png, width: dv.width, height: dv.height, project: dv.project };
            }
          }
          return { png: v.png, width: v.width, height: v.height, project: v.project, detail };
        })
      : undefined;

    const out = buildFemFigureSvg({
      bodyBBox: bodyBox,
      rows: femRows,
      scale,
      settings: femSettings,
      bodies,
      sectionViews,
      field,
      width: FIGURE_WIDTH_PT,
    });
    const px = r.w;
    setFigure({
      svg: out.svg,
      width: px,
      height: Math.round((px * out.height) / out.width),
      // Only a raster body has a thumbnail to hand back; a vector one lives in
      // the figure itself.
      modelPng: bodies.map((b) => (b && "png" in b ? b.png : "")).find(Boolean) ?? "",
    });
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
      if (p) setStatus({ ok: true, msg: t("figures.saved_svg") });
    } catch (e) {
      setStatus({ ok: false, msg: String(e) });
    }
  }

  /** The figure as one self-contained SVG: every embedded raster inlined as a
   *  data URI, so the file carries its own pictures instead of pointing at
   *  blobs that only exist while the app is running. */
  function standaloneSvg(): string | null {
    const fig = useApp.getState().figure;
    if (!fig) return null;
    let svg = fig.svg;
    for (const [blobUrl, dataUrl] of Object.entries(blobToDataUrlMapRef.current)) {
      svg = svg.split(blobUrl).join(dataUrl);
    }
    return svg;
  }

  /** The figure's size on the page, in points, read from its own viewBox. */
  function figureSizePt(svg: string): { w: number; h: number } {
    const m = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg);
    const fig = useApp.getState().figure;
    if (m) return { w: parseFloat(m[1]), h: parseFloat(m[2]) };
    // Fall back to the raster's aspect at the nominal page width.
    const h = fig ? (FIGURE_WIDTH_PT * fig.height) / Math.max(1, fig.width) : FIGURE_WIDTH_PT;
    return { w: FIGURE_WIDTH_PT, h };
  }

  /** Pixel width for a raster export at the chosen density. */
  function exportPixels(svg: string): { w: number; h: number } {
    const pt = figureSizePt(svg);
    const dpi = DPI[dpiIdx];
    const w = Math.round((pt.w / 72) * dpi);
    return { w, h: Math.round((w * pt.h) / pt.w) };
  }

  async function dlPng() {
    const svg = standaloneSvg();
    if (!svg) return;
    try {
      const px = exportPixels(svg);
      const png = await rasterizeSvg(svg, px.w, px.h);
      const p = await savePngFile(png, `${name}_${type}`);
      if (p) setStatus({ ok: true, msg: t("figures.saved_png", { w: px.w, h: px.h }) });
    } catch (e) {
      setStatus({ ok: false, msg: String(e) });
    }
  }

  async function dlPptx() {
    const svg = standaloneSvg();
    if (!svg) return;
    try {
      const pt = figureSizePt(svg);
      const px = exportPixels(svg);
      const p = await savePptxFile(svg, pt.w, pt.h, `${name}_${type}`, {
        slide: SLIDES[slideIdx],
        pixelWidth: px.w,
        title: customTitle || `${name} — ${type}`,
      });
      if (p) setStatus({ ok: true, msg: t("figures.saved_pptx") });
    } catch (e) {
      setStatus({ ok: false, msg: String(e) });
    }
  }

  return (
    <>
      <Section title={t("figures.figure_type")}>
        <div className="grid grid-cols-1 gap-1.5">
          {TYPES.map((ft) => {
            const isDisabled = ft.key === "assembly" && !params.electrodes_enabled;
            return (
              <button
                key={ft.key}
                type="button"
                title={isDisabled ? t("figures.requires_electrodes") : t(`figures.type_tip_${ft.key}`)}
                disabled={isDisabled}
                onClick={() => setType(ft.key)}
                className={cn(
                  "flex items-center gap-2.5 px-2.5 h-9 rounded-lg border text-[12px] font-medium transition-colors text-left",
                  type === ft.key
                    ? "border-primary bg-primary/10 text-foreground"
                    : "border-border/50 bg-card/40 text-muted-foreground hover:bg-card/70",
                  isDisabled && "opacity-40 cursor-not-allowed hover:bg-card/40",
                )}
              >
                <ft.Icon className="w-4 h-4 shrink-0 text-primary" />
                <div className="flex flex-col">
                  <span>{t(`figures.type_${ft.key}`)}</span>
                  {isDisabled && <span className="text-[10px] text-destructive">{t("figures.requires_electrodes")}</span>}
                </div>
              </button>
            );
          })}
        </div>
      </Section>

      <Section title={t("figures.resolution")}>
        <div className="grid grid-cols-4 gap-1.5">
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
          {/* The section figure renders its own body panel at its own
              resolution, so this control only sizes the exported PNG for it.
              Saying otherwise sends the reader here to fix a blur that lives
              in a different setting. */}
          {t(type === "fem" ? "figures.resolution_hint_fem" : "figures.resolution_hint", {
            w: RES[resIdx].w,
            h: RES[resIdx].h,
            dpi: Math.round(RES[resIdx].w / (FIGURE_WIDTH_PT / 72)),
          })}
        </p>
      </Section>

      {type === "fem" && (
        <>
          {femError && (
            <p className="px-3 pb-2 text-[11px] text-destructive">{femError}</p>
          )}
          {!femError && ansysGrid.activeId == null && (
            <p className="px-3 pb-2 text-[11px] text-muted-foreground">
              {t("femfig.no_field")}
            </p>
          )}
          {femBusy && (
            <p className="px-3 pb-2 text-[11px] text-muted-foreground">{t("femfig.sampling_busy")}</p>
          )}
          {/* How many arrows the plane actually got.
              An empty section has exactly one cause worth naming: the view is
              placing its arrows through the volume, so a slab a few tenths of a
              millimetre thick catches a handful of them. Nothing else about the
              figure can fix that, and until this said so the only symptom was a
              blank panel. */}
          {femRows?.[0] && femRows[0].data.arrows.length < 200 && (
            <div className="mx-3 mb-2 flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/5 p-2">
              <AlertCircle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
              <p className="text-[10px] text-amber-300/90 leading-normal">
                {t("femfig.section_empty", { n: femRows[0].data.arrows.length })}
              </p>
            </div>
          )}
          {/* Where the outline came from. The imported CAD is exact; the mask
              surface is limited by the export grid and smoothed, so it is worth
              saying which one the figure is showing. */}
          {femRows?.[0] && (
            <p className="px-3 pb-2 text-[11px] text-muted-foreground">
              {t("femfig.outline_from")}:{" "}
              <span className={femRows[0].outlineSource === "step" ? "text-emerald-400" : "text-amber-400"}>
                {t(`femfig.from_${femRows[0].outlineSource}`)}
              </span>
              {/* Whether the crossings were resolved, and whether the body was
                  closed enough to resolve them — the two things that decide
                  whether the section is a section or a pile of outlines. */}
              {femRows[0].outlineMethod === "union" && (
                <>
                  {" · "}
                  <span className="text-emerald-400">{t("femfig.outline_union")}</span>
                  {femRows[0].outlineDropped > 0 && (
                    <span className="opacity-70">
                      {" "}
                      ({femRows[0].outlineDropped})
                    </span>
                  )}
                </>
              )}
              {femRows[0].outlineMethod === "chain" && (
                <>
                  {" · "}
                  <span className="text-amber-400">{t("femfig.outline_chain")}</span>
                </>
              )}
              {femRows[0].outlineOpen > 0 && (
                <>
                  {" · "}
                  <span className="text-amber-400">
                    {t("femfig.outline_open", { count: femRows[0].outlineOpen })}
                  </span>
                </>
              )}
            </p>
          )}
          <FemFigureControls
            value={femSettings}
            onChange={patchFem}
            boundsMin={ansysFields.find((f) => f.id === ansysGrid.activeId)?.boundsMin ?? null}
            boundsMax={ansysFields.find((f) => f.id === ansysGrid.activeId)?.boundsMax ?? null}
            bodySource={femBody?.source ?? null}
            onLoadStep={() => void femLoadStep()}
            onClearStep={femClearStep}
            stepBusy={femStepBusy}
            stepNote={femStepNote}
            onMatchView={matchViewNow}
            matchNotes={matchNotes}
            onPrepareView={prepareViewForSection}
          />
        </>
      )}

      {type === "conduction" && (
        <ConductionFigureControls busy={condBusy} error={condError} report={condFig} />
      )}

      {type !== "fem" && getDimensionIdsForType(type).length > 0 && (
        <Section title={t("figures.dimensions_annotations")}>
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
              {t("figures.all")}
            </button>
            {getDimensionIdsForType(type).map((dimId) => {
              const active = selectedDimIds.length === 1 && selectedDimIds[0] === dimId;
              const label = t(`figures.${dimId}`);
              return (
                <button
                  key={dimId}
                  type="button"
                  onClick={() => setSelectedDimIds([dimId])}
                  className={cn(
                    "py-1 px-2.5 text-[11px] font-semibold rounded-md transition-all text-center focus:outline-none flex-1 whitespace-nowrap",
                    active
                      ? "bg-primary text-primary-foreground shadow-sm"
                      : "text-muted-foreground hover:text-foreground hover:bg-secondary/40"
                  )}
                >
                  {label.split(" ")[0]}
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
                      label={t("figures.pointer_line_thickness")}
                      value={pointerLineW} min={0.2} max={2.0} step={0.05} digits={2}
                      onChange={setPointerLineW}
                    />
                    <Slider
                      label={t("figures.target_dot_radius")}
                      value={pointerDotR} min={0.5} max={4.0} step={0.1} digits={1}
                      onChange={setPointerDotR}
                    />
                    <Slider
                      label={t("figures.text_size")}
                      value={fontPt} min={8} max={18} step={0.5} digits={1}
                      onChange={setFontPt}
                    />
                  </>
                ) : (
                  <>
                    <Slider
                      label={t("figures.dimension_thickness")}
                      value={lineW} min={0.5} max={3.5} step={0.1} digits={1}
                      onChange={setLineW}
                    />
                    <Slider
                      label={t("figures.text_size")}
                      value={fontPt} min={8} max={18} step={0.5} digits={1}
                      onChange={setFontPt}
                    />
                    <Slider
                      label={t("figures.arrowhead_size")}
                      value={arrowSize} min={0.5} max={2.5} step={0.1} digits={1}
                      onChange={setArrowSize}
                    />
                  </>
                )}
                {(type === "front" || type === "combined") && (
                  <Slider
                    label={t("figures.diameter_annotation_layer")}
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
                    {t("figures.select_all_dimensions")}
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
                        {t("figures.scientific_label_editor")}
                      </span>
                    </div>

                    {/* Prefix Input & Quick Symbols */}
                    {!selectedDimIds[0].startsWith("ptr_") && (
                      <div className="space-y-1.5">
                        <label className="text-[10px] font-medium text-muted-foreground block">
                          {t("figures.prefix_symbol")}
                        </label>
                        <div className="flex gap-1.5">
                          <input
                            type="text"
                            placeholder={t("figures.prefix_placeholder")}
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
                            {t("figures.clear")}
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
                        {selectedDimIds[0].startsWith("ptr_") ? t("figures.label_text") : t("figures.base_symbol")}
                      </label>
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          placeholder={selectedDimIds[0].startsWith("ptr_") ? t("figures.label_placeholder") : t("figures.base_placeholder")}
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
                            title={t("figures.italicize_base")}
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
                            {t("figures.subscript")}
                          </label>
                          <div className="flex gap-1.5">
                            <input
                              type="text"
                              placeholder={t("figures.subscript_placeholder")}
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
                              title={t("figures.italicize_subscript")}
                            >
                              I
                            </button>
                          </div>
                        </div>

                        {/* Superscript Input */}
                        <div className="space-y-1">
                          <label className="text-[10px] font-medium text-muted-foreground block">
                            {t("figures.superscript")}
                          </label>
                          <div className="flex gap-1.5">
                            <input
                              type="text"
                              placeholder={t("figures.superscript_placeholder")}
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
                              title={t("figures.italicize_superscript")}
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
                        {t("figures.preview")}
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
                  label={t("figures.line_thickness")}
                  value={customDimensions[selectedDimIds[0]]?.lineW ?? (selectedDimIds[0].startsWith("ptr_") ? pointerLineW : lineW)}
                  min={0.2} max={5.0} step={0.1} digits={1}
                  onChange={(v) => setCustomDimensions({ [selectedDimIds[0]]: { lineW: v } })}
                />

                <Slider
                  label={t("figures.text_size")}
                  value={customDimensions[selectedDimIds[0]]?.fontPt ?? fontPt}
                  min={6} max={24} step={0.5} digits={1}
                  onChange={(v) => setCustomDimensions({ [selectedDimIds[0]]: { fontPt: v } })}
                />

                <Slider
                  label={
                    selectedDimIds[0].startsWith("ptr_")
                      ? t("figures.target_dot_radius_mult")
                      : t("figures.arrowhead_size")
                  }
                  value={customDimensions[selectedDimIds[0]]?.arrowSize ?? (selectedDimIds[0].startsWith("ptr_") ? pointerDotR : arrowSize)}
                  min={0.2} max={3.0} step={0.05} digits={2}
                  onChange={(v) => setCustomDimensions({ [selectedDimIds[0]]: { arrowSize: v } })}
                />

                {selectedDimIds[0].startsWith("dim_") && (
                  <>
                    <Slider
                      label={t("figures.extension_line_length")}
                      value={
                        customDimensions[selectedDimIds[0]]?.gap ??
                        getDefaultDimensionConfigs()[selectedDimIds[0]]?.gap ?? 0
                      }
                      min={-50} max={100} step={1} digits={0}
                      onChange={(v) => setCustomDimensions({ [selectedDimIds[0]]: { gap: v } })}
                    />

                    <div className="space-y-1">
                      <label className="text-[10px] font-medium text-muted-foreground block">
                        {t("figures.arrowhead_placement")}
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
                              {t(`figures.arrow_${mode}`)}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className="space-y-1">
                      <label className="text-[10px] font-medium text-muted-foreground block">
                        {t("figures.placement_side")}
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
                    label={t("figures.target_filament_interval")}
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
                    label={t("figures.target_layer_interval")}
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
                    label={t("figures.diameter_layer")}
                    value={customDimensions["dim_d"]?.targetLayer ?? 2}
                    min={1} max={params.layer_count} step={1} digits={0}
                    onChange={(v) => setCustomDimensions({ dim_d: { targetLayer: v } })}
                  />
                )}

                {selectedDimIds[0].startsWith("ptr_") && (
                  <>
                    <Slider
                      label={t("figures.pointer_offset_x")}
                      value={
                        customDimensions[selectedDimIds[0]]?.ptrX ??
                        getDefaultDimensionConfigs()[selectedDimIds[0]]?.ptrX ?? 0
                      }
                      min={-150} max={150} step={1} digits={0}
                      onChange={(v) => setCustomDimensions({ [selectedDimIds[0]]: { ptrX: v } })}
                    />
                    <Slider
                      label={t("figures.pointer_offset_y")}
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
                    {t("figures.reset_to_global")}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="flex-1 text-[11px] font-semibold"
                    onClick={() => setSelectedDimIds([])}
                  >
                    {t("figures.done_editing")}
                  </Button>
                </div>
              </>
            )}

            {/* 3. If multiple dimensions are selected (selectedDimIds.length > 1) */}
            {selectedDimIds.length > 1 && (
              <>
                <Slider
                  label={t("figures.line_thickness")}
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
                  label={t("figures.text_size")}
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
                  label={t("figures.arrowhead_size")}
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
                      label={t("figures.extension_line_length")}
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
                  {t("figures.match_styling")}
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
                  {t("figures.apply_to_all")}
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
                    {t("figures.reset_selected")}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    className="flex-1 text-[11px] font-semibold"
                    onClick={() => setSelectedDimIds([])}
                  >
                    {t("figures.done_editing")}
                  </Button>
                </div>
              </>
            )}
          </div>
        </Section>
      )}

      {(type === "layer_by_layer" || type === "assembly") && (
        <Section title={t("figures.hatching_cuts")}>
          <div className="flex flex-col gap-2.5">
            <div>
              <label className="text-[11px] font-medium text-muted-foreground mb-1 block">
                {t("figures.cut_face_color")}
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
                {t("figures.stripe_color")}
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
                  label={t("figures.hatching_line_spacing")}
                  value={hatchSpacing} min={6} max={32} step={1} digits={0}
                  onChange={setHatchSpacing}
                />
                <Slider
                  label={t("figures.hatching_line_thickness")}
                  value={hatchThickness} min={1.0} max={6.0} step={0.2} digits={1}
                  onChange={setHatchThickness}
                />
              </>
            )}
          </div>
        </Section>
      )}

      {type !== "fem" && (
      <Section title={t("figures.axis_triad_layout")}>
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
              {t("figures.panel_a_top")}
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
              {t("figures.panel_b_front")}
            </button>
          </div>
        )}

        <div className="mb-2">
          <label className="text-[11px] font-medium text-muted-foreground mb-1 block">
            {t("figures.quick_corner_presets")}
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
          label={t("figures.axis_thickness")}
          value={axisW} min={0.5} max={3.5} step={0.1} digits={1}
          onChange={setAxisW}
        />
        <Slider
          label={t("figures.axis_arrowhead_size")}
          value={axisArrowSize} min={0.5} max={2.5} step={0.1} digits={1}
          onChange={setAxisArrowSize}
        />
        <Slider
          label={t("figures.axis_text_size")}
          value={currentAxisConfig.fontPt} min={6} max={16} step={0.5} digits={1}
          onChange={(v) => updateAxisConfig({ fontPt: v })}
        />
        <Slider
          label={t("figures.axis_x_position")}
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
          label={t("figures.axis_y_position")}
          value={currentAxisConfig.offsetY} min={20} max={490} step={1} digits={0}
          onChange={(v) => updateAxisConfig({ offsetY: v })}
        />
      </Section>
      )}

      {type !== "fem" && (
      <Section title={t("figures.titles_labels")}>
        <div className="flex flex-col gap-2">
          <div>
            <label className="text-[11px] font-medium text-muted-foreground mb-1 block">
              {t("figures.custom_figure_title")}
            </label>
            <input
              type="text"
              value={customTitle}
              placeholder={type === "combined" || type === "layer_by_layer" || type === "assembly" || type === "conduction" ? t("figures.title_placeholder_combined") : t("figures.title_placeholder_single")}
              onChange={(e) => setCustomTitle(e.target.value)}
              className="w-full h-8 px-2.5 rounded-md border border-border/80 bg-background text-[12px] focus:outline-none focus:border-primary placeholder:text-muted-foreground/50 text-foreground"
            />
          </div>

          {(customTitle || (type !== "combined" && type !== "layer_by_layer" && type !== "assembly" && type !== "conduction")) && (
            <Slider
              label={t("figures.title_text_size")}
              value={titlePt} min={8} max={20} step={0.5} digits={1}
              onChange={setTitlePt}
            />
          )}

          {(type === "combined" || type === "layer_by_layer" || type === "assembly") && (
            <>
              <Slider
                label={t("figures.panel_label_size")}
                value={labelPt} min={10} max={22} step={0.5} digits={1}
                onChange={setLabelPt}
              />
              <Slider
                label={t("figures.panel_labels_x")}
                value={labelOffsetX} min={5} max={100} step={1} digits={0}
                onChange={setLabelOffsetX}
              />
              <Slider
                label={t("figures.panel_labels_y")}
                value={labelOffsetY} min={10} max={120} step={1} digits={0}
                onChange={setLabelOffsetY}
              />
            </>
          )}
        </div>
      </Section>
      )}

      <Section title={t("figures.export")}>
        <button
          type="button"
          onClick={dlSvg}
          disabled={type === "fem" || type === "conduction" ? !figure : !parsed}
          className={cn(
            "w-full h-9 inline-flex items-center justify-center gap-2 rounded-lg border text-[12px] font-medium transition-colors",
            "border-primary bg-primary/10 text-foreground hover:bg-primary/20 disabled:opacity-40",
          )}
        >
          <Download className="w-3.5 h-3.5" />
          {t("figures.download_svg")}
        </button>
        <button
          type="button"
          onClick={dlPng}
          disabled={type === "fem" || type === "conduction" ? !figure : !parsed}
          className={cn(
            "w-full h-9 mt-1.5 inline-flex items-center justify-center gap-2 rounded-lg border text-[12px] font-medium transition-colors",
            "border-border/60 bg-card/60 text-foreground/85 hover:bg-accent/60 disabled:opacity-40",
          )}
        >
          <FileImage className="w-3.5 h-3.5" />
          {t("figures.download_png")}
        </button>
        <button
          type="button"
          onClick={dlPptx}
          disabled={type === "fem" || type === "conduction" ? !figure : !parsed}
          className={cn(
            "w-full h-9 mt-1.5 inline-flex items-center justify-center gap-2 rounded-lg border text-[12px] font-medium transition-colors",
            "border-border/60 bg-card/60 text-foreground/85 hover:bg-accent/60 disabled:opacity-40",
          )}
        >
          <Presentation className="w-3.5 h-3.5" />
          {t("figures.download_pptx")}
        </button>

        {/* Raster density. A figure has a size on the page, so the control that
            means anything is dots per inch — the number a journal asks for. */}
        <div className="mt-2.5 space-y-1">
          <p className="text-[11px] text-muted-foreground">{t("figures.export_dpi")}</p>
          <div className="grid grid-cols-4 gap-1.5">
            {DPI.map((d, i) => (
              <button
                key={d}
                type="button"
                onClick={() => setDpiIdx(i)}
                className={cn(
                  "h-7 rounded-md text-[11px] font-medium border transition-colors",
                  dpiIdx === i
                    ? "bg-primary text-primary-foreground border-primary"
                    : "bg-card/40 border-border/60 text-muted-foreground hover:bg-accent/40",
                )}
              >
                {d}
              </button>
            ))}
          </div>
        </div>

        <div className="mt-2.5 space-y-1">
          <p className="text-[11px] text-muted-foreground">{t("figures.export_slide")}</p>
          <div className="grid grid-cols-3 gap-1.5">
            {SLIDES.map((k, i) => (
              <button
                key={k}
                type="button"
                onClick={() => setSlideIdx(i)}
                className={cn(
                  "h-7 rounded-md text-[11px] font-medium border transition-colors",
                  slideIdx === i
                    ? "bg-primary text-primary-foreground border-primary"
                    : "bg-card/40 border-border/60 text-muted-foreground hover:bg-accent/40",
                )}
              >
                {t(`figures.slide_${k}`)}
              </button>
            ))}
          </div>
        </div>

        <p className="text-[11px] text-muted-foreground mt-2">
          {t("figures.export_hint")}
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

