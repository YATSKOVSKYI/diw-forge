import { useEffect, useState, useRef } from "react";
import { MathText } from "@/lib/mathText";
import {
  Grid2x2, Rows3, Box, Columns2, Download, FileImage, AlertCircle, CheckCircle2,
  Layers, Scissors, Presentation, Zap, Cuboid, FlaskConical,
} from "lucide-react";
import { isTauri } from "@tauri-apps/api/core";
import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { Button } from "@/components/ui/Button";
import { Segmented } from "@/components/ui/Segmented";
import { selectModelScaffold, useApp } from "@/store";
import { InspectorFooter } from "@/components/InspectorFooter";
import { sceneRef } from "@/lib/sceneRef";
import {
  type Pt, type FigStyle, type AxisDir, symTspan, dimension, axisTriad,
  assembleFigureSvg, imagePanel, panelLabel, leaderWithShelf, labelWidth,
  drawHandle, exportSvg, measureLabel,
} from "@/lib/figureSvg";
import { FIGURE_PALETTES, type FigureLook, type PaletteName } from "@/lib/figureStyle";
import { applyMat4 } from "@/lib/partFrame";
import { saveSvgFile, savePngFile, savePptxFile, saveEditablePptxFile, rasterizeSvg } from "@/lib/figureExport";
import { type PShapeScaffoldParams, type DimensionConfig, getDefaultDimensionConfigs, sectionVisibilityMask } from "@/lib/types";
import { loadModelSolids } from "@/lib/cadFigure";
import { electrodeBrepParams } from "@/lib/electrodes";
import { cn } from "@/lib/utils";
import { useTranslation } from "react-i18next";
import { FemFigureControls } from "@/components/figures/FemFigureControls";
import { ConductionFigureControls } from "@/components/figures/ConductionFigureControls";
import {
  analyzeConductionField,
  effectiveLevels,
  effectiveColormap,
  fieldScale,
  isLoadView,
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
import { buildSchemeSvg, SCHEMES } from "@/lib/schemeFigure";

type FigType = "top" | "front" | "iso" | "combined" | "layer_by_layer" | "assembly" | "domain" | "fem" | "conduction" | "scheme";

const TYPES: { key: FigType; Icon: typeof Grid2x2 }[] = [
  { key: "top",            Icon: Grid2x2 },
  { key: "front",          Icon: Rows3 },
  { key: "iso",            Icon: Box },
  { key: "combined",       Icon: Columns2 },
  { key: "layer_by_layer", Icon: Layers },
  { key: "assembly",       Icon: Scissors },
  { key: "domain",         Icon: Cuboid },
  { key: "conduction",     Icon: Zap },
  { key: "scheme",         Icon: FlaskConical },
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
      return ["ptr_border", "ptr_electrode"];
    case "domain":
      return ["ptr_dom_scaffold", "ptr_dom_in", "ptr_dom_out", "ptr_dom_air", "ptr_dom_ins"];
    default:
      return [];
  }
}

/**
 * Boundary-condition figure: the view (from the front, towards the inlet end,
 * from above) and the room left round the two panels, in figure units at
 * k = 1: panel (a) keeps the triad and its labels on the left and the terminal
 * and air labels on the right; panel (b) needs almost none.
 */
const DOMAIN_VIEW = {
  azimuthDeg: 20,
  elevationDeg: 18,
  marginA: [200, 250] as [number, number],
  marginB: [14, 40] as [number, number],
  marginTop: 70,
  marginBottom: 95,
};

export function FiguresTab() {
  const { t } = useTranslation();
  // The part on screen: built geometry + current FEM settings, not the Build-tab draft.
  const params = useApp(selectModelScaffold);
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
  // A process scheme (schemeFigure.ts): which one, its tinted panel, its text
  // size. Its objects are rendered from parametric models, so it needs no
  // scaffold loaded; a newer build supersedes one still rendering.
  const [schemeId, setSchemeId] = useState<string>("paste");
  const [schemePanel, setSchemePanel] = useState(true);
  const [schemeFontPt, setSchemeFontPt] = useState(10);
  // How drawn or how photographed the objects look: an ink contour round each
  // one (printed mm) and their shadows on the page.
  const [schemeContour, setSchemeContour] = useState(0.05);
  const [schemeShadow, setSchemeShadow] = useState(true);
  const schemeRun = useRef(0);
  // How the model is rendered: the publication look (figureStyle.ts: one
  // palette, lights and materials for every figure) or the viewport as set up.
  const [figLook, setFigLook] = useState<FigureLook>("publication");
  const [paletteName, setPaletteName] = useState<PaletteName>("steel");
  // The B-rep bodies a publication figure draws (figure_brep_faces): the model
  // as the STEP export builds it, closed, so cuts and caps are clean. Keyed by
  // everything that changes that geometry; `solidsKey` joins the view cache
  // key so a capture never mixes the preview with the bodies.
  const tubeState = useApp((s) => s.tube);
  const layerMinSel = useApp((s) => s.layerMin);
  const layerMaxSel = useApp((s) => s.layerMax);
  const secVisSel = useApp((s) => s.sectionVisible);
  const [solidsKey, setSolidsKey] = useState<string | null>(null);
  const [solidsBusy, setSolidsBusy] = useState(false);
  // The views are rendered from the model in the scene. A structure selected
  // here (or a large one still meshing) reaches the scene a moment after the
  // build first runs, which then drew the previous structure and cached it
  // under the new one. Rebuild, with a fresh cache key, when the scene
  // reports a new model.
  const [meshVersion, setMeshVersion] = useState(0);
  useEffect(() => {
    let scene = sceneRef.get();
    let timer: number | undefined;
    const bump = () => setMeshVersion((v) => v + 1);
    const attach = () => {
      scene = sceneRef.get();
      if (scene) scene.addMeshListener(bump);
      else timer = window.setTimeout(attach, 200);
    };
    attach();
    return () => {
      if (timer) window.clearTimeout(timer);
      scene?.removeMeshListener(bump);
    };
  }, []);
  const [resIdx, setResIdx] = useState(1);
  const [dpiIdx, setDpiIdx] = useState(1);
  const [slideIdx, setSlideIdx] = useState(0);
  // PowerPoint: the figure as editable objects (default) or as one picture,
  // and its width on the slide - the printed width, so the font sizes
  // PowerPoint shows are the printed ones.
  const [pptxEditable, setPptxEditable] = useState(true);
  const [pptxWidthMm, setPptxWidthMm] = useState(160);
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
  const [axisScale, setAxisScale] = useState(1.0);

  // Hatching & cut face customization
  const [cutBaseColorMode, setCutBaseColorMode] = useState<"pink" | "material" | "gray" | "black" | "white">("pink");
  const [cutStripeColorMode, setCutStripeColorMode] = useState<"dark" | "black" | "white" | "none">("dark");
  const [hatchSpacing, setHatchSpacing] = useState(16);
  const [hatchThickness, setHatchThickness] = useState(3.5);

  // Pointer line and dot sizes
  const [pointerLineW, setPointerLineW] = useState(0.75); // multiplier on st.line
  const [pointerDotR, setPointerDotR] = useState(1.8);    // absolute radius in points (scaled by st.k)
  // Callouts: how a leader ends at its anchor and the shoulder at a side label.
  const [pointerEnd, setPointerEnd] = useState<"dot" | "arrow" | "none">("dot");
  const [pointerShelf, setPointerShelf] = useState(8);
  /** Anchors each pointer drew last time (for the per-anchor controls). */
  const pointerAnchorsRef = useRef<Record<string, number>>({});
  // Boundary-condition figure. The region defaults to the solver's (flush
  // with the terminals along the current, half the assembly across it).
  // Padding per part axis (x, y, z), % of the assembly size along it, on
  // each side; the insulation zones span the region's cross-section and sit
  // at its ends along the current, so they follow it.
  const [domPad, setDomPad] = useState<[number, number, number]>([0, 50, 50]);
  const [insThick, setInsThick] = useState(7);
  // Edge lines of the region and zones: front edges solid, back edges dashed.
  // Defaults print at about 0.12 mm (solid) and 0.1 mm (dashed) at 160 mm.
  const [edgeW, setEdgeW] = useState(1.0);
  const [hiddenW, setHiddenW] = useState(0.8);
  // One triad for panels that share a view, in the panel chosen per figure.
  const [triadPanels, setTriadPanels] = useState<Record<string, "all" | "a" | "b" | "c">>({
    assembly: "c", domain: "a", layer_by_layer: "a",
  });
  const triadPanel = triadPanels[type] ?? "all";
  const triadIn = (p: "a" | "b" | "c") => triadPanel === "all" || triadPanel === p;
  /** Write one size into every pointer of the current pointer figure. */
  const setAllPointers = (patch: Partial<DimensionConfig>) => {
    const ids = type === "assembly"
      ? ["ptr_border", "ptr_electrode"]
      : type === "domain"
      ? ["ptr_dom_scaffold", "ptr_dom_in", "ptr_dom_out", "ptr_dom_air", "ptr_dom_ins"]
      : [];
    if (ids.length) setCustomDimensions(Object.fromEntries(ids.map((id) => [id, patch])));
  };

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
      meshVersion,
      viewType,
      w,
      h,
      opts,
      figLook,
      paletteName,
      solidsKey,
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
    scene.setFigureLook(figLook, paletteName);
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
    const scene = sceneRef.get();
    if (!scene || !parsed || !isTauri() || figLook !== "publication") {
      scene?.setFigureSolids(null);
      setSolidsKey(null);
      return;
    }
    const brepParams = {
      radius: tubeState.diameter / 2,
      simplify_eps: 0.005,
      max_segments: 0,
      fuse_mode: "per_path" as const,
      fuzzy_tolerance: 0.002,
      use_pipe_shell: false,
      line_path_radius: Math.max(0, params.line_path_radius),
      corner_fillet_radius: 0.0,
      corner_mode: "auto" as const,
      fillet_radius: 0.0,
      solid_fillet_radius: 0.0,
      structure_length: params.structure_length,
      structure_width: params.structure_width,
      trim_enabled: false,
      trim_offset: params.applied_trim_offset ?? params.trim_offset,
      trim_side: params.trim_side,
      ...electrodeBrepParams(params),
      // Plates, trims and the air region are the figure's own business.
      electrodes_enabled: false,
      electrode_axis: params.electrode_axis ?? "y",
      fuse_layers: false,
      layer_spacing: params.layer_spacing,
      imported_mode: false,
      imported_new_union: true,
      imported_fuse_band_mm: 0,
      imported_fuse_sections: [],
      closed_loop_tolerance: 0.0,
    };
    const sectionVisible = sectionVisibilityMask(secVisSel);
    const layerMin = layerMinSel;
    const layerMax = Math.min(layerMaxSel, parsed.layer_count - 1);
    const key = JSON.stringify({ id: activeId, n: parsed.segments?.length, b: parsed.bounds_min, B: parsed.bounds_max, brepParams, sectionVisible, layerMin, layerMax });
    let cancelled = false;
    // Drop the previous structure's bodies while these load: the figure waits
    // for its own bodies instead of drawing the last structure's under this
    // one's name (a honeycomb showed the orthogonal grid until its bodies came).
    scene.setFigureSolids(null);
    setSolidsKey(null);
    setSolidsBusy(true);
    loadModelSolids(key, { parsed, brepParams, sectionVisible, layerMin, layerMax, chordTol: 0.003 })
      .then((g) => {
        if (cancelled) return;
        sceneRef.get()?.setFigureSolids(g);
        setSolidsKey(key);
      })
      .catch((e) => {
        if (cancelled) return;
        // No bodies (a model the kernel cannot build): the preview stands in.
        console.warn("figure_brep_faces failed:", e);
        sceneRef.get()?.setFigureSolids(null);
        setSolidsKey("preview");
      })
      .finally(() => {
        if (!cancelled) setSolidsBusy(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [parsed, params, tubeState.diameter, layerMinSel, layerMaxSel, secVisSel, figLook, activeId]);

  useEffect(() => {
    let animFrameId: number;
    const runBuild = () => {
      build();
    };
    animFrameId = requestAnimationFrame(runBuild);
    return () => cancelAnimationFrame(animFrameId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    type, resIdx, lineW, axisW, fontPt, arrowSize, axisArrowSize, axisScale,
    axisConfigs, customTitle, titlePt, labelPt, labelOffsetX, labelOffsetY,
    diameterLayer, cutBaseColorMode, cutStripeColorMode, hatchSpacing, hatchThickness,
    pointerLineW, pointerDotR, pointerEnd, pointerShelf, figLook, paletteName, solidsKey,
    domPad, insThick, edgeW, hiddenW, triadPanels,
    params, material, parsed, transform,
    customDimensions, selectedDimIds,
    femSettings, femRows,
    condFig, condViz,
    schemeId, schemePanel, schemeFontPt, schemeContour, schemeShadow,
    meshVersion,
  ]);

  /**
   * A callout: one label, one or more leaders.
   *
   * Drawn as a technical drawing draws one (ISO 128-22 practice): each leader
   * runs straight from its anchor - a dot where it lands on a surface, an
   * arrowhead on an edge - to the label. A label beside the leaders gets a
   * short horizontal shoulder and sits centred on it; a label above or below
   * sits centred on the leaders' end. One label may have several leaders
   * ("sacrificial terminal units" names both units): two copies of a label
   * would read as two different things.
   *
   * Everything is set per pointer, or for all pointers of the figure: the
   * label's offset from `base` (ptrX/ptrY), its position (textPos), the
   * shoulder (shelf), the leader end (end), each anchor's nudge (anc), line
   * width, mark size and font. The label and every anchor can also be dragged
   * in the preview (data-drag, see FiguresView).
   */
  function drawCallout(anchors0: Pt[], base: Pt, text: string, st: FigStyle, id: string): string {
    const k = st.k;
    const cfg = customDimensions[id] || ({} as Partial<DimensionConfig>);
    const def = getDefaultDimensionConfigs()[id] || ({} as Partial<DimensionConfig>);
    const isSelected = selectedDimIds.includes(id);
    const color = isSelected ? "#2563eb" : "#1c2530";
    const SERIF = "Times New Roman, Times, serif";
    const f = (n: number) => n.toFixed(2);
    const lw = (cfg.lineW ?? pointerLineW) * st.line * k;
    const fs = (cfg.fontPt ?? fontPt) * (st.textK ?? k);
    const markR = (cfg.arrowSize !== undefined ? cfg.arrowSize * 1.8 : pointerDotR) * k;
    const endStyle = cfg.end ?? def.end ?? pointerEnd;
    const shelf = Math.max(0, cfg.shelf ?? def.shelf ?? pointerShelf) * k;
    const label = String(cfg.labelText ?? text);
    const ptrX = cfg.ptrX ?? def.ptrX ?? 0;
    const ptrY = cfg.ptrY ?? def.ptrY ?? 0;
    const anc = cfg.anc ?? def.anc ?? [];
    const anchors = anchors0.map((p, i) => ({ x: p.x + (anc[i]?.[0] ?? 0) * k, y: p.y + (anc[i]?.[1] ?? 0) * k }));
    pointerAnchorsRef.current[id] = anchors.length;
    // Where the leaders meet: the label's offset is measured from `base`, not
    // from the nudged anchors, so moving an anchor leaves the label in place.
    const S = { x: base.x + ptrX * k, y: base.y + ptrY * k };
    let pos = cfg.textPos ?? def.textPos ?? "auto";
    if (pos === "auto") {
      if (Math.abs(ptrX) >= 1) pos = ptrX < 0 ? "left" : "right";
      else pos = S.y < Math.min(...anchors.map((p) => p.y)) ? "above" : "below";
    }
    const side = pos === "left" || pos === "right";
    const dir = pos === "left" ? -1 : 1;
    const E = side ? { x: S.x + dir * shelf, y: S.y } : S;

    // Label: a side label is centred on the shoulder, block and all; one above
    // or below is centred on the leaders' end, clear of it.
    const lines = label.split("\n");
    const n = lines.length;
    const lh = 1.15 * fs;
    const gapT = Math.max(3 * k, 0.18 * fs);
    const tx = side ? E.x + dir * gapT : S.x;
    const anchorAttr = side ? (dir > 0 ? "start" : "end") : "middle";
    const ty = side
      ? S.y + 0.34 * fs - ((n - 1) * lh) / 2
      : pos === "above"
      ? S.y - 0.35 * fs - (n - 1) * lh
      : S.y + 0.95 * fs;
    const tbody = n === 1
      ? label
      : lines.map((l, i) => `<tspan x="${f(tx)}" ${i ? `dy="${lh.toFixed(2)}"` : ""}>${l}</tspan>`).join("");
    const textEl = `<text data-drag="label" style="cursor:move" x="${f(tx)}" y="${f(ty)}" fill="${color}" font-size="${fs.toFixed(2)}" font-family="${SERIF}" text-anchor="${anchorAttr}">${tbody}</text>`;

    // Where each leader meets the label. A side label: all at the shoulder. A
    // label above or below with several leaders: each leader meets the label's
    // edge straight across from its own anchor (clamped to the label), so the
    // leaders stay short and apart and none runs back across the drawing; with
    // one leader, at the label's middle.
    const labelW = measureLabel(label, fs);
    const spread = !side && anchors.length > 1;
    const inset = Math.min(labelW * 0.2, 1.2 * fs);
    const meet = (A: Pt): Pt =>
      spread ? { x: Math.min(S.x + labelW / 2 - inset, Math.max(S.x - labelW / 2 + inset, A.x)), y: S.y } : S;

    // Leaders, each as one polyline anchor -> meeting point (-> shoulder end).
    let path = "";
    let marks = "";
    for (const A of anchors) {
      const M = meet(A);
      const dx = A.x - M.x;
      const dy = A.y - M.y;
      const L = Math.hypot(dx, dy) || 1;
      const ux = dx / L;
      const uy = dy / L;
      let ax = A.x;
      let ay = A.y;
      if (endStyle === "dot") {
        marks += `<circle cx="${f(A.x)}" cy="${f(A.y)}" r="${f(markR)}" fill="${color}"/>`;
      } else if (endStyle === "arrow") {
        const ah = 3.2 * markR;
        const aw = 1.15 * markR;
        const bx = A.x - ux * ah;
        const by = A.y - uy * ah;
        marks += `<polygon points="${f(A.x)},${f(A.y)} ${f(bx - uy * aw)},${f(by + ux * aw)} ${f(bx + uy * aw)},${f(by - ux * aw)}" fill="${color}"/>`;
        ax = A.x - ux * ah * 0.6;
        ay = A.y - uy * ah * 0.6;
      }
      path += `M${f(ax)} ${f(ay)}L${f(M.x)} ${f(M.y)}` + (side && shelf > 0 ? `L${f(E.x)} ${f(E.y)}` : "");
    }
    const leader = `<path d="${path}" fill="none" stroke="${color}" stroke-width="${lw.toFixed(2)}" stroke-linejoin="round"/>`;
    const halo = isSelected
      ? `<path d="${path}" fill="none" stroke="#2563eb" stroke-opacity="0.18" stroke-width="${(4 * k).toFixed(1)}" stroke-linecap="round" stroke-linejoin="round"/>`
      : "";
    const hit = `<path data-drag="label" d="${path}" fill="none" stroke="transparent" stroke-width="12" pointer-events="stroke" style="cursor:move"/>`;
    const handles = isSelected
      ? anchors.map((p, i) => `<g data-drag="anchor" data-idx="${i}" style="cursor:move">${drawHandle(p, k)}</g>`).join("") +
        `<g data-drag="label" style="cursor:move">${drawHandle(S, k)}</g>`
      : "";
    return `<g data-dim-id="${id}" data-ptr="1" data-k="${k.toFixed(5)}" class="interactive-dim group">${halo}${leader}${marks}${textEl}${hit}${handles}</g>`;
  }

  /**
   * Edges of a box in the part frame as vector lines: edges of faces turned to
   * the reader solid, the rest dashed, as in a technical drawing - the region
   * is transparent, and its far edges tell the reader it is a box and not a
   * frame.
   */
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
      // The shelf carries the label at the label's own size: sized from the
      // figure font, a larger ⌀d ran off its shelf onto the hℓ dimension.
      const shelfLen = 14 * k + labelWidth(labelD, (dimDConfig.fontPt ?? fontPt) * (st.textK ?? k));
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

    // The triad is drawn at text scale, so its margin from the panel corner is too.
    const kt = (st.textK ?? k) * (st.axisScale ?? 1);
    s += axisTriad({ x: originX + axisOffsetX * kt, y: h - axisOffsetY * kt }, axes, st);
    return s;
  }

  /** A process scheme: rendered laboratory objects, vector arrows and labels,
   *  at its printed width (so the PowerPoint copy shows the printed sizes). */
  async function buildScheme() {
    const run = ++schemeRun.current;
    const spec = SCHEMES[schemeId] ?? SCHEMES.paste;
    try {
      const out = await buildSchemeSvg(spec, {
        panel: schemePanel,
        fontPt: schemeFontPt,
        contourMm: schemeContour,
        shadow: schemeShadow ? 1 : 0,
      });
      if (run !== schemeRun.current) return;
      setFigure({ svg: out.svg, width: Math.round(out.wPt * 4), height: Math.round(out.hPt * 4), modelPng: "" });
      setPptxWidthMm(spec.widthMm);
    } catch (e) {
      if (run === schemeRun.current) setStatus({ ok: false, msg: String(e) });
    }
  }

  function build() {
    if (type === "scheme") {
      void buildScheme();
      return;
    }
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
    // A publication figure waits for its B-rep bodies rather than flashing the
    // preview first (and caching it under the same key).
    if (figLook === "publication" && isTauri() && solidsKey === null) {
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
      } else if (type === "domain") {
        figAspect = 2 * 1.385;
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

    // Layout (lines, gaps, offsets) still scales with the sheet height; text
    // and the axis triad are in true points (textK = 1), as in the conduction
    // figure. The sheet is always FIGURE_WIDTH_PT wide, so text scaled by
    // doc.h / 520 came out at ~7 pt in two-panel and ~5 pt in three-panel figures.
    const st: FigStyle = {
      k: doc.h / 520,
      textK: 1,
      line: lineW,
      axisLine: axisW,
      font: fontPt,
      arrowSize: arrowSize,
      axisArrowSize: axisArrowSize,
      axisScale,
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
      const svg = assembleFigureSvg({ w: doc.w, h: doc.h, images, body, title: activeTitle, titlePt, background: figLook === "publication" ? "#ffffff" : undefined });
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

      const stIso: FigStyle = { ...st, axisFont: axisConfigs.iso.fontPt, triadArm: 0.7 };

      // The panels share one view, so one triad (in (a)) serves them all.
      if (triadIn("a")) body += annotate("iso", projA, scaleAxes(a.axes), a.bounds, params, 0, doc.h, stIso, axisConfigs.iso.offsetX, axisConfigs.iso.offsetY);
      if (triadIn("b")) body += annotate("iso", projB, scaleAxes(b.axes), b.bounds, params, docPanelW, doc.h, stIso, axisConfigs.iso.offsetX, axisConfigs.iso.offsetY);
      if (triadIn("c")) body += annotate("iso", projC, scaleAxes(c.axes), c.bounds, params, docPanelW * 2, doc.h, stIso, axisConfigs.iso.offsetX, axisConfigs.iso.offsetY);

      const activeTitle = customTitle || "";
      const svg = assembleFigureSvg({ w: doc.w, h: doc.h, images, body, title: activeTitle, titlePt, background: figLook === "publication" ? "#ffffff" : undefined });
      setFigure({ svg, width: r.w, height: r.h, modelPng: a.png });
      return;
    }

    if (type === "assembly") {
      const rasterPanelW = r.w / 3;
      const docPanelW = doc.w / 3;
      const pf = sceneRef.get()?.getPartFrame();
      const toWorld = (q: [number, number, number]): [number, number, number] => (pf ? applyMat4(pf.matrix, q) : q);

      // The stand-off of exploded parts scales with the part, so the sequence
      // reads the same for a 5 mm and a 50 mm specimen.
      const along = ({ x: 0, y: 1, z: 2 } as const)[params.electrode_axis ?? "y"] ?? 1;
      const extent = along === 0 ? params.structure_length : along === 1 ? params.structure_width : 5;
      const gap = Math.max(1.5, 0.22 * extent);
      const look = figLook === "publication" ? {} : hatchOpts;
      // One frame for all three panels, taken from the widest one, so the model
      // is drawn at the same scale in every step of the sequence.
      const a = getCachedFigureView("iso", rasterPanelW, r.h, { assemblyMode: "exploded", explodeGap: gap, fit: 1.32, ...look });
      if (!a) {
        setFigure(null);
        return;
      }
      const frameAll = a.frameUsed ? { frame: a.frameUsed } : {};
      const b = getCachedFigureView("iso", rasterPanelW, r.h, { assemblyMode: "plates", explodeGap: gap, ...frameAll, ...look });
      const c = getCachedFigureView("iso", rasterPanelW, r.h, { assemblyMode: "final", ...frameAll, ...look });

      if (!b || !c) {
        setFigure(null);
        return;
      }

      const sx = docPanelW / rasterPanelW;
      const sy = doc.h / r.h;
      const projA = scaleProject(a.project, sx, sy);
      const projB = scaleProject(b.project, sx, sy, docPanelW);
      const projC = scaleProject(c.project, sx, sy, docPanelW * 2);
      const partA = (q: [number, number, number]) => projA(toWorld(q));
      const partB = (q: [number, number, number]) => projB(toWorld(q));

      const images =
        imagePanel(a.png, 0, 0, docPanelW, doc.h) +
        imagePanel(b.png, docPanelW, 0, docPanelW, doc.h) +
        imagePanel(c.png, docPanelW * 2, 0, docPanelW, doc.h);

      let body =
        panelLabel(labelOffsetX * st.k, labelOffsetY * st.k, "(a)", st, labelPt) +
        panelLabel(docPanelW + labelOffsetX * st.k, labelOffsetY * st.k, "(b)", st, labelPt) +
        panelLabel(docPanelW * 2 + labelOffsetX * st.k, labelOffsetY * st.k, "(c)", st, labelPt);

      const stIso: FigStyle = { ...st, axisFont: axisConfigs.iso.fontPt, triadArm: 0.7 };

      // The panels share one view, so one triad (in (a)) serves them all.
      if (triadIn("a")) body += annotate("iso", projA, scaleAxes(a.axes), a.bounds, params, 0, doc.h, stIso, axisConfigs.iso.offsetX, axisConfigs.iso.offsetY);
      if (triadIn("b")) body += annotate("iso", projB, scaleAxes(b.axes), b.bounds, params, docPanelW, doc.h, stIso, axisConfigs.iso.offsetX, axisConfigs.iso.offsetY);
      if (triadIn("c")) body += annotate("iso", projC, scaleAxes(c.axes), c.bounds, params, docPanelW * 2, doc.h, stIso, axisConfigs.iso.offsetX, axisConfigs.iso.offsetY);

      // Part-frame box of the lattice: the clean bounds are its physical faces.
      const box = pf ? pf.box : a.bounds;
      const [x0, y0, z0] = box.min;
      const [x1, y1, z1] = box.max;
      const cxm = (x0 + x1) / 2;
      const cym = (y0 + y1) / 2;
      const czm = (z0 + z1) / 2;
      const off = params.trim_offset <= 1e-4 ? 2.0 : params.trim_offset;
      const lo: [number, number, number] = [x0, y0, z0];
      const hi: [number, number, number] = [x1, y1, z1];
      // Anchors on the part of each unit or plate that stays in view: the far
      // one is half hidden behind the lattice, so both are taken towards the
      // lateral face the camera sees and above mid-height.
      const lat = along === 0 ? 1 : 0;
      const seenLat = (() => {
        const p0: [number, number, number] = [cxm, cym, czm];
        const p1: [number, number, number] = [cxm, cym, czm];
        p0[lat] = lo[lat];
        p1[lat] = hi[lat];
        // the lateral face nearer the reader projects lower on the page
        return partA(p0).y > partA(p1).y ? lo[lat] : hi[lat];
      })();
      // Anchors low on each unit or plate, on the column of the outermost
      // filament on the lateral side the reader sees: that column is material
      // in every layer (a stub or a transverse bar), and on the far object it
      // is the strip that shows beside the lattice. The label goes below the
      // drawing, and the leaders rise to the anchors without crossing it.
      const seenIn = seenLat === lo[lat] ? 1 : -1;
      const anchorAt = (alongPos: number, latOff: number, zf: number): [number, number, number] => {
        const q: [number, number, number] = [cxm, cym, z0 + zf * (z1 - z0)];
        q[along] = alongPos;
        q[lat] = seenLat + seenIn * latOff;
        return q;
      };
      const rFil = Math.min(0.5 * (params.filament_diameter || 0.5), 0.2 * (hi[lat] - lo[lat]));
      // The drawing's lowest point on the page, over the boxes it shows.
      const lowest = (proj: (q: [number, number, number]) => Pt, boxes: { min: number[]; max: number[] }[]) => {
        let yMax = -Infinity;
        for (const bx of boxes) {
          for (let i = 0; i < 8; i++) {
            const p = proj([i & 1 ? bx.max[0] : bx.min[0], i & 2 ? bx.max[1] : bx.min[1], i & 4 ? bx.max[2] : bx.min[2]]);
            yMax = Math.max(yMax, p.y);
          }
        }
        return yMax;
      };
      // A pair's label: centred under its anchors, below the drawing, kept
      // inside its panel.
      const pairLabel = (pts: Pt[], id: string, bottom: number, panelX: number) => {
        const cfg = customDimensions[id] || getDefaultDimensionConfigs()[id];
        const fsL = (cfg.fontPt ?? fontPt) * stIso.k;
        const w = measureLabel(String(cfg.labelText), fsL);
        const pad = 4 * stIso.k;
        let x = pts.reduce((t, p) => t + p.x, 0) / pts.length;
        x = Math.min(panelX + docPanelW - pad - w / 2, Math.max(panelX + pad + w / 2, x));
        return drawCallout(pts, { x, y: bottom }, cfg.labelText, stIso, id);
      };

      // (a) the two sacrificial terminal units, one label
      {
        // The far unit shows only in the strip beside the lattice; the near one
        // is in front of everything, so its anchor sits clear of its edge, on
        // the next filament's column.
        const targets = [
          anchorAt(lo[along] + off / 2 - gap, Math.min(rFil + (params.filament_spacing || 1), 0.3 * (hi[lat] - lo[lat])), 0.35),
          anchorAt(hi[along] - off / 2 + gap, Math.min(rFil + (params.filament_spacing || 1), 0.3 * (hi[lat] - lo[lat])), 0.35),
        ];
        // Land each leader on the unit itself: the point of the drawn unit
        // nearest to a probe set in front of the target, i.e. on its face to
        // the reader. A target alone can fall in a gap of the unit (a diamond
        // cut at its x ends leaves only a sliver of filament at the corner).
        const units: [number, number, number][][] = (a as { unitPoints?: [number, number, number][][] }).unitPoints ?? [];
        const vd: [number, number, number] = (a as { viewDir?: [number, number, number] }).viewDir ?? [0, 0, 1];
        const onUnit = (t: [number, number, number]): [number, number, number] => {
          // Of the unit on the target's end: a point in its bulk (most
          // neighbours within one filament diameter - not the sliver of the
          // outermost filament a cut leaves at the corner), away from the top
          // and bottom layers, toward the reader's side; nearest the reader.
          const latSpan = hi[lat] - lo[lat];
          const zSpan = hi[2] - lo[2];
          const rr = (params.filament_diameter || 0.5) ** 2;
          let best: [number, number, number] | null = null;
          let bestS = -Infinity;
          for (const u of units) {
            const c = u.reduce((m, p) => m + p[along], 0) / Math.max(1, u.length);
            if (Math.abs(c - t[along]) > 0.5 * (hi[along] - lo[along])) continue;
            const cand = u.filter((p) => {
              const l = seenIn * (p[lat] - seenLat) / latSpan;
              const zf = (p[2] - lo[2]) / zSpan;
              return l > 0 && l < 0.5 && zf > 0.2 && zf < 0.6;
            });
            const step = Math.max(1, Math.floor(cand.length / 500));
            for (let i = 0; i < cand.length; i += step) {
              const p = cand[i];
              let nb = 0;
              for (const q of u) if ((p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2 < rr) nb++;
              const sc = nb + 0.01 * (p[0] * vd[0] + p[1] * vd[1] + p[2] * vd[2]);
              if (sc > bestS) { bestS = sc; best = p; }
            }
          }
          return best ?? t;
        };
        const pts = targets.map((t) => partA(onUnit(t))).sort((p, q) => p.x - q.x);
        const ext = { min: [...lo], max: [...hi] };
        ext.min[along] -= gap;
        ext.max[along] += gap;
        body += pairLabel(pts, "ptr_border", lowest(partA, [ext]), 0);
      }
      // (b) the two plates in front of the faces they will cover, one label
      if (b.plateBoxes && b.plateBoxes.length >= 2) {
        const pbs = b.plateBoxes as { min: [number, number, number]; max: [number, number, number] }[];
        const inPlate = 0.04 * (hi[lat] - lo[lat]);
        const pts = pbs
          .map((pb) => partB(anchorAt((pb.min[along] + pb.max[along]) / 2, inPlate, 0.15)))
          .sort((p, q) => p.x - q.x);
        body += pairLabel(pts, "ptr_electrode", lowest(partB, [{ min: [...lo], max: [...hi] }, ...pbs]), docPanelW);
      }

      const activeTitle = customTitle || "";
      const svg = assembleFigureSvg({ w: doc.w, h: doc.h, images, body, title: activeTitle, titlePt, background: figLook === "publication" ? "#ffffff" : undefined });
      setFigure({ svg, width: r.w, height: r.h, modelPng: a.png });
      return;
    }

    if (type === "domain") {
      // Boundary-condition figure of a conduction model, laid out as the
      // paper's own figure (the author's Ansys views): the current runs left to
      // right, the view is from the front, a little from the inlet end and from
      // above, so the inlet terminal faces the reader on the left end face and
      // the outlet plate shows edge-on at the right.
      //   (a) the assembly in its air region - a volume, washed light;
      //   (b) the same region closed at both ends along the current by the
      //       electrical-insulation zones: slabs outside the region, with
      //       windows where the terminals are (V is given there, not n.J = 0).
      // Both panels share one scale and one set of axes, so one triad serves
      // both, and each panel is only as wide as what it shows - the two sit
      // close together.
      const pf = sceneRef.get()?.getPartFrame();
      const along = ({ x: 0, y: 1, z: 2 } as const)[params.electrode_axis ?? "y"] ?? 1;
      if (!pf || along === 2) {
        setFigure(null);
        return;
      }
      const toWorld = (q: [number, number, number]): [number, number, number] => applyMat4(pf.matrix, q);
      const toWorldDir = (v: [number, number, number]): [number, number, number] => {
        const o = applyMat4(pf.matrix, [0, 0, 0]);
        const e = applyMat4(pf.matrix, v);
        return [e[0] - o[0], e[1] - o[1], e[2] - o[2]];
      };
      type V3 = [number, number, number];
      type Box = { min: V3; max: V3 };
      const dot = (p: V3, q: V3) => p[0] * q[0] + p[1] * q[1] + p[2] * q[2];
      const unit = (p: V3): V3 => {
        const l = Math.hypot(p[0], p[1], p[2]) || 1;
        return [p[0] / l, p[1] / l, p[2] / l];
      };
      const crossV = (p: V3, q: V3): V3 => [p[1] * q[2] - p[2] * q[1], p[2] * q[0] - p[0] * q[2], p[0] * q[1] - p[1] * q[0]];

      // u = along the current (left to right on the page), v = across it,
      // receding; (u, v, z) right-handed.
      const AZ = (DOMAIN_VIEW.azimuthDeg * Math.PI) / 180;
      const EL = (DOMAIN_VIEW.elevationDeg * Math.PI) / 180;
      const vAxis = along === 0 ? 1 : 0;
      const vSign = along === 0 ? 1 : -1;
      const viewDir: V3 = [0, 0, 0];
      viewDir[along] = -Math.sin(AZ) * Math.cos(EL);
      viewDir[vAxis] = -vSign * Math.cos(AZ) * Math.cos(EL);
      viewDir[2] = Math.sin(EL);

      // The region and the insulation zones, known before anything is drawn.
      const padding: V3 = [domPad[0] / 100, domPad[1] / 100, domPad[2] / 100];
      const ext = [0, 1, 2].map((i) => pf.box.max[i] - pf.box.min[i]);
      const region: Box = {
        min: [0, 1, 2].map((i) => pf.box.min[i] - padding[i] * ext[i]) as V3,
        max: [0, 1, 2].map((i) => pf.box.max[i] + padding[i] * ext[i]) as V3,
      };
      const insT = (insThick / 100) * ext[along];
      const closed: Box = { min: [...region.min] as V3, max: [...region.max] as V3 };
      closed.min[along] -= insT;
      closed.max[along] += insT;

      // Picture-plane extents of the two panels' contents.
      const dW = unit(toWorldDir(viewDir));
      const rightW = unit(crossV([0, 0, 1], dW));
      const upW = crossV(dW, rightW);
      const extentOf = (bx: Box) => {
        let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
        for (let i = 0; i < 8; i++) {
          const q = toWorld([i & 1 ? bx.max[0] : bx.min[0], i & 2 ? bx.max[1] : bx.min[1], i & 4 ? bx.max[2] : bx.min[2]]);
          const u = dot(q, rightW);
          const v = dot(q, upW);
          u0 = Math.min(u0, u); u1 = Math.max(u1, u);
          v0 = Math.min(v0, v); v1 = Math.max(v1, v);
        }
        return { u0, u1, v0, v1 };
      };
      const eA = extentOf(region);
      const eB = extentOf(closed);
      const k = st.k;
      const mLa = DOMAIN_VIEW.marginA[0] * k;
      const mRa = DOMAIN_VIEW.marginA[1] * k;
      const mLb = DOMAIN_VIEW.marginB[0] * k;
      const mRb = DOMAIN_VIEW.marginB[1] * k;
      const mT = DOMAIN_VIEW.marginTop * k;
      const mB = DOMAIN_VIEW.marginBottom * k;
      const wSum = eA.u1 - eA.u0 + (eB.u1 - eB.u0);
      const hMax = Math.max(eA.v1 - eA.v0, eB.v1 - eB.v0);
      // One scale (figure units per mm) that fits both width and height; what
      // is left over goes to the outer margins.
      const sc = Math.min((doc.w - mLa - mRa - mLb - mRb) / wSum, (doc.h - mT - mB) / hMax);
      const spare = Math.max(0, doc.w - wSum * sc - (mLa + mRa + mLb + mRb));
      const la = mLa + spare / 2;
      const rb = mRb + spare / 2;
      const WA = (eA.u1 - eA.u0) * sc + la + mRa;
      const WB = doc.w - WA;
      const halfH = doc.h / sc / 2;
      const vC = (eA.v0 - mB / sc + (eA.v1 + mT / sc)) / 2;
      const uA = (eA.u0 - la / sc + (eA.u1 + mRa / sc)) / 2;
      const uB = (eB.u0 - mLb / sc + (eB.u1 + rb / sc)) / 2;
      const midW = toWorld([
        (region.min[0] + region.max[0]) / 2,
        (region.min[1] + region.max[1]) / 2,
        (region.min[2] + region.max[2]) / 2,
      ]);
      const depthW = dot(midW, dW);
      const at = (u: number, v: number): V3 =>
        [0, 1, 2].map((i) => rightW[i] * u + upW[i] * v + dW[i] * depthW) as V3;
      const rA = Math.max(1, Math.round((r.w * WA) / doc.w));
      const rB = Math.max(1, r.w - rA);
      // The edges of the region and zones are drawn in the render, where the
      // model hides them: front edges solid, back edges dashed. Widths are in
      // the figure's units, as a fraction of the panel they are drawn in.
      const edgesFor = (W: number) => ({
        visibleFrac: (edgeW * k) / W,
        hiddenFrac: (hiddenW * k) / W,
        dashFrac: (Math.max(2.2, 4.5 * hiddenW) * k) / W,
        gapFrac: (Math.max(1.6, 3.2 * hiddenW) * k) / W,
        hiddenOpacity: 0.75,
      });
      const a = getCachedFigureView("iso", rA, r.h, {
        assemblyMode: "final",
        domain: { padding, mode: "air", edges: edgesFor(WA) },
        frame: { center: at(uA, vC), halfH },
        viewDir,
      });
      const b = a
        ? getCachedFigureView("iso", rB, r.h, {
            assemblyMode: "final",
            domain: { padding, mode: "insulation", edges: edgesFor(WB), insulation: { thickness: insT } },
            frame: { center: at(uB, vC), halfH },
            viewDir,
          })
        : null;
      if (!a || !b || !a.domainBox || !b.domainBox) {
        setFigure(null);
        return;
      }
      const projA = scaleProject(a.project, WA / rA, doc.h / r.h);
      const projB = scaleProject(b.project, WB / rB, doc.h / r.h, WA);
      const partA = (q: V3) => projA(toWorld(q));
      const partB = (q: V3) => projB(toWorld(q));

      const images = imagePanel(a.png, 0, 0, WA, doc.h) + imagePanel(b.png, WA, 0, WB, doc.h);
      let body =
        panelLabel(labelOffsetX * k, labelOffsetY * k, "(a)", st, labelPt) +
        panelLabel(WA + labelOffsetX * k * 0.35, labelOffsetY * k, "(b)", st, labelPt);
      const stIso: FigStyle = { ...st, axisFont: axisConfigs.iso.fontPt, triadArm: 0.8 };
      const slabs = (b.insulationBoxes ?? []) as Box[];
      if (triadIn("a")) body += annotate("iso", projA, scaleAxes(a.axes), a.bounds, params, 0, doc.h, stIso, axisConfigs.iso.offsetX, axisConfigs.iso.offsetY);
      if (triadIn("b")) body += annotate("iso", projB, scaleAxes(b.axes), b.bounds, params, WA, doc.h, stIso, axisConfigs.iso.offsetX, axisConfigs.iso.offsetY);

      const box = pf.box;
      const cxm = (box.min[0] + box.max[0]) / 2;
      const cym = (box.min[1] + box.max[1]) / 2;
      const pointer = (pts: Pt[], id: string) => {
        const cfg = customDimensions[id] || getDefaultDimensionConfigs()[id];
        // One anchor: offset from it. Several: offset from below their middle.
        const base = pts.length > 1
          ? { x: pts.reduce((t, p) => t + p.x, 0) / pts.length, y: Math.max(...pts.map((p) => p.y)) }
          : pts[0];
        return drawCallout(pts, base, cfg.labelText, stIso, id);
      };
      // The face of a box turned to the reader across the current.
      const front = (bx: Box) => (vSign > 0 ? bx.min[vAxis] : bx.max[vAxis]);
      const mid = (bx: Box): V3 => [(bx.min[0] + bx.max[0]) / 2, (bx.min[1] + bx.max[1]) / 2, (bx.min[2] + bx.max[2]) / 2];
      const plates = (a.plateBoxes ?? []) as Box[];
      const sorted = [...plates].sort((p, q) => p.min[along] - q.min[along]);
      const inlet = sorted[0];
      const outlet = sorted[sorted.length - 1];
      const dom = a.domainBox as Box;

      // (a) scaffold, terminals, region
      body += pointer([partA([cxm, cym, box.max[2]])], "ptr_dom_scaffold");
      if (plates.length >= 2) {
        const qi = mid(inlet);
        qi[along] = inlet.min[along];
        body += pointer([partA(qi)], "ptr_dom_in");
        const qo = mid(outlet);
        qo[vAxis] = front(outlet);
        body += pointer([partA(qo)], "ptr_dom_out");
      }
      const airPt: V3 = [0, 0, 0];
      airPt[along] = dom.min[along] + 0.8 * (dom.max[along] - dom.min[along]);
      airPt[vAxis] = front(dom);
      airPt[2] = dom.min[2] + 0.2 * (dom.max[2] - dom.min[2]);
      body += pointer([partA(airPt)], "ptr_dom_air");

      // (b) the insulation zones, one label below the box with a leader rising
      // to each zone, low down, so neither crosses the box: the outer face of
      // the inlet-side zone (turned to the reader) near its front bottom
      // corner, and the front side of the outlet-side zone near its bottom.
      if (slabs.length >= 2 && plates.length >= 2) {
        const zIn = [...slabs].sort((p, q) => p.min[along] - q.min[along]);
        const s0 = zIn[0];
        const s1 = zIn[zIn.length - 1];
        const hD = dom.max[2] - dom.min[2];
        const qa = mid(s0);
        qa[along] = s0.min[along];
        qa[vAxis] = front(s0) + vSign * 0.22 * (s0.max[vAxis] - s0.min[vAxis]);
        qa[2] = dom.min[2] + 0.12 * hD;
        const qb = mid(s1);
        qb[vAxis] = front(s1);
        qb[2] = dom.min[2] + 0.12 * hD;
        // Below the whole box, not just the anchors.
        const pa = partB(qa);
        const pb = partB(qb);
        let yLow = -Infinity;
        for (let i = 0; i < 8; i++) {
          const c: V3 = [i & 1 ? closed.max[0] : closed.min[0], i & 2 ? closed.max[1] : closed.min[1], i & 4 ? closed.max[2] : closed.min[2]];
          yLow = Math.max(yLow, partB(c).y);
        }
        const cfgI = customDimensions["ptr_dom_ins"] || getDefaultDimensionConfigs()["ptr_dom_ins"];
        // Centred under the zones, kept inside panel (b).
        const wI = measureLabel(String(cfgI.labelText), (cfgI.fontPt ?? fontPt) * stIso.k);
        const padI = 4 * k;
        const xI = Math.min(doc.w - padI - wI / 2, Math.max(WA + padI + wI / 2, (pa.x + pb.x) / 2));
        body += drawCallout([pa, pb].sort((p, q) => p.x - q.x), { x: xI, y: yLow }, cfgI.labelText, stIso, "ptr_dom_ins");
      }

      const activeTitle = customTitle || "";
      const svg = assembleFigureSvg({ w: doc.w, h: doc.h, images, body, title: activeTitle, titlePt, background: figLook === "publication" ? "#ffffff" : undefined });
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

    const titles: Record<Exclude<FigType, "combined" | "layer_by_layer" | "assembly" | "domain" | "fem" | "conduction" | "scheme">, string> = {
      top: t("figures.top_view_title", { name }),
      front: t("figures.front_view_title", { name }),
      iso: t("figures.iso_view_title", { name }),
    };
    const activeTitle = customTitle || titles[type as Exclude<FigType, "combined" | "layer_by_layer" | "assembly" | "domain" | "fem" | "conduction" | "scheme">];
    const svg = assembleFigureSvg({ w: doc.w, h: doc.h, images, body, title: activeTitle, titlePt, background: figLook === "publication" ? "#ffffff" : undefined });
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
      current: fieldScale(report, "current", viz.colormap),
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
        // A printed figure carries fewer, readable arrows than the viewport:
        // one about every 8 filament diameters, so the colour scale still shows.
        { ...viz, arrows: viz.arrows || viz.flow, flow: false, arrowSpacing: viz.arrowSpacing ?? 8 },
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
    const scale = mode === "current" || mode === "bottlenecks" ? fieldScale(report, mode, viz.colormap) : unit;
    const legendKey = isLoadView(mode, viz.colormap) ? "load" : mode;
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
            colormap: effectiveColormap(mode, viz.colormap),
            title: t(`cond.legend_${legendKey}`),
            note: t(`cond.legend_${legendKey}_note`),
            load: legendKey === "load"
              ? { even: t("cond.load_even"), double: t("cond.load_double"), none: t("cond.load_none"), noneColour: "#7c8693" }
              : undefined,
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
    const svgContent = standaloneSvg();
    if (!svgContent) return;
    try {
      const p = await saveSvgFile(svgContent, `${name}_${type}`);
      if (p) setStatus({ ok: true, msg: t("figures.saved_svg") });
    } catch (e) {
      setStatus({ ok: false, msg: String(e) });
    }
  }

  /** The figure as one self-contained SVG: every embedded raster inlined as a
   *  data URI, so the file carries its own pictures instead of pointing at
   *  blobs that only exist while the app is running; and without the
   *  preview's selection and mouse targets (`exportSvg`). */
  function standaloneSvg(): string | null {
    const fig = useApp.getState().figure;
    if (!fig) return null;
    let svg = fig.svg;
    for (const [blobUrl, dataUrl] of Object.entries(blobToDataUrlMapRef.current)) {
      svg = svg.split(blobUrl).join(dataUrl);
    }
    return exportSvg(svg);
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
      const title = customTitle || `${name} — ${type}`;
      const p = pptxEditable
        ? await saveEditablePptxFile(svg, (pptxWidthMm / 25.4) * 72, `${name}_${type}`, {
            slide: SLIDES[slideIdx],
            title,
          })
        : await savePptxFile(svg, pt.w, pt.h, `${name}_${type}`, {
            slide: SLIDES[slideIdx],
            pixelWidth: px.w,
            title,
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
            const isDisabled = false;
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
                  <MathText>{t(`figures.type_${ft.key}`)}</MathText>
                  {isDisabled && <span className="text-[10px] text-destructive">{t("figures.requires_electrodes")}</span>}
                </div>
              </button>
            );
          })}
        </div>
      </Section>

      {type === "scheme" && (
        <Section title={t("figures.type_scheme")}>
          <div className="flex flex-col gap-2.5">
            <Segmented
              label={t("figures.scheme_preset")}
              value={schemeId}
              options={Object.keys(SCHEMES).map((id) => ({ value: id, label: t(`figures.scheme_${id}`) }))}
              onChange={(v) => setSchemeId(v)}
              columns={1}
            />
            <Segmented
              label={t("figures.scheme_panel")}
              value={schemePanel ? "on" : "off"}
              options={[
                { value: "on", label: t("figures.scheme_on") },
                { value: "off", label: t("figures.scheme_off") },
              ]}
              onChange={(v) => setSchemePanel(v === "on")}
            />
            <Slider
              label={t("figures.scheme_font")}
              unit="pt"
              value={schemeFontPt}
              min={6}
              max={14}
              step={0.5}
              digits={1}
              onChange={setSchemeFontPt}
            />
            <Slider
              label={t("figures.scheme_contour")}
              unit="mm"
              value={schemeContour}
              min={0}
              max={0.2}
              step={0.01}
              digits={2}
              onChange={setSchemeContour}
            />
            <Segmented
              label={t("figures.scheme_shadow")}
              value={schemeShadow ? "on" : "off"}
              options={[
                { value: "on", label: t("figures.scheme_on") },
                { value: "off", label: t("figures.scheme_off") },
              ]}
              onChange={(v) => setSchemeShadow(v === "on")}
            />
            <p className="text-[11px] text-muted-foreground leading-snug">{t("figures.scheme_hint")}</p>
          </div>
        </Section>
      )}

      {type !== "scheme" && (
      <Section title={t("figures.look")}>
        <div className="grid grid-cols-2 gap-1.5">
          {(["publication", "viewport"] as const).map((lk) => (
            <button
              key={lk}
              type="button"
              onClick={() => setFigLook(lk)}
              className={cn(
                "h-8 rounded-md text-[12px] font-medium border transition-colors",
                figLook === lk
                  ? "bg-primary text-primary-foreground border-primary"
                  : "bg-card/40 border-border/60 text-muted-foreground hover:bg-accent/40",
              )}
            >
              {t(`figures.look_${lk}`)}
            </button>
          ))}
        </div>
        {figLook === "publication" && (
          <div className="grid grid-cols-2 gap-1.5 mt-1.5">
            {(Object.keys(FIGURE_PALETTES) as PaletteName[]).map((pn) => {
              const pal = FIGURE_PALETTES[pn];
              return (
                <button
                  key={pn}
                  type="button"
                  onClick={() => setPaletteName(pn)}
                  className={cn(
                    "h-8 px-2 min-w-0 rounded-md text-[11px] font-medium border transition-colors flex items-center justify-center gap-1.5",
                    paletteName === pn
                      ? "border-primary bg-primary/10 text-foreground"
                      : "border-border/50 bg-card/40 text-muted-foreground hover:bg-card/70",
                  )}
                >
                  <span className="flex shrink-0 overflow-hidden rounded-sm border border-black/10">
                    {[pal.alongX, pal.alongY, pal.sacrificial, pal.silver].map((c) => (
                      <span key={c} className="w-1.5 h-2.5" style={{ background: c }} />
                    ))}
                  </span>
                  <span className="truncate">{t(`figures.palette_${pn}`)}</span>
                </button>
              );
            })}
          </div>
        )}
        <p className="text-[11px] text-muted-foreground">{t(`figures.look_hint_${figLook}`)}</p>
        {solidsBusy && <p className="text-[11px] text-muted-foreground">{t("figures.look_building")}</p>}
      </Section>
      )}

      {type === "domain" && (
        <Section title={t("figures.domain_section")}>
          {(["x", "y", "z"] as const).map((ax, i) => (
            <Slider
              key={ax}
              label={t(`figures.domain_pad_${ax}`)}
              value={domPad[i]} min={0} max={150} step={5} digits={0}
              onChange={(v) => setDomPad((d) => {
                const n = [...d] as [number, number, number];
                n[i] = v;
                return n;
              })}
            />
          ))}
          <Slider
            label={t("figures.insulation_thickness")}
            value={insThick} min={0} max={30} step={0.5} digits={1}
            onChange={setInsThick}
          />
          <Slider
            label={t("figures.domain_edge_w")}
            value={edgeW} min={0} max={3} step={0.05} digits={2}
            onChange={setEdgeW}
          />
          <Slider
            label={t("figures.domain_hidden_w")}
            value={hiddenW} min={0} max={3} step={0.05} digits={2}
            onChange={setHiddenW}
          />
        </Section>
      )}

      {type !== "scheme" && (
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
      )}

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
                  <MathText>{label.split(" ")[0]}</MathText>
                </button>
              );
            })}
          </div>

          <div className="flex flex-col gap-3">
            {/* 1. If "All" tab is selected (selectedDimIds.length === 0) */}
            {selectedDimIds.length === 0 && (
              <>
                {type === "assembly" || type === "domain" ? (
                  // A strip of three panels is reduced more than a single view
                  // when it is set at column width, so its text and lines need
                  // larger values to print at the size of the other figures.
                  <>
                    {/* Every pointer carries its own size (the store seeds them all),
                        so "All" writes the value into each pointer of the figure. */}
                    <Slider
                      label={t("figures.pointer_line_thickness")}
                      value={pointerLineW} min={0.2} max={5.0} step={0.05} digits={2}
                      onChange={(v) => { setPointerLineW(v); setAllPointers({ lineW: v }); }}
                    />
                    <Slider
                      label={t("figures.target_dot_radius")}
                      value={pointerDotR} min={0.5} max={8.0} step={0.1} digits={1}
                      onChange={(v) => { setPointerDotR(v); setAllPointers({ arrowSize: v / 1.8 }); }}
                    />
                    <Slider
                      label={t("figures.text_size")}
                      value={fontPt} min={8} max={48} step={0.5} digits={1}
                      onChange={(v) => { setFontPt(v); setAllPointers({ fontPt: v }); }}
                    />
                    <Segmented
                      label={t("figures.leader_end")}
                      value={pointerEnd}
                      options={(["dot", "arrow", "none"] as const).map((v) => ({ value: v, label: t(`figures.leader_end_${v}`) }))}
                      onChange={(v) => { setPointerEnd(v); setAllPointers({ end: v }); }}
                    />
                    <Slider
                      label={t("figures.leader_shelf")}
                      value={pointerShelf} min={0} max={40} step={1} digits={0}
                      onChange={(v) => { setPointerShelf(v); setAllPointers({ shelf: v }); }}
                    />
                    <p className="text-[11px] text-muted-foreground">{t("figures.pointer_drag_hint")}</p>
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
                      value={fontPt} min={8} max={48} step={0.5} digits={1}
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
                        ids.push("ptr_border", "ptr_electrode");
                      }
                      if (type === "domain") {
                        ids.push("ptr_dom_scaffold", "ptr_dom_in", "ptr_dom_out", "ptr_dom_air", "ptr_dom_ins");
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
                  min={6} max={48} step={0.5} digits={1}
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

                {selectedDimIds[0].startsWith("ptr_") && (() => {
                  const id = selectedDimIds[0];
                  const cfg = customDimensions[id] || ({} as Partial<DimensionConfig>);
                  const def = getDefaultDimensionConfigs()[id] || ({} as Partial<DimensionConfig>);
                  const anc = cfg.anc ?? def.anc ?? [];
                  const nAnc = Math.max(1, pointerAnchorsRef.current[id] ?? 1);
                  const setAnc = (i: number, axis: 0 | 1, v: number) => {
                    const next = Array.from({ length: Math.max(nAnc, anc.length) }, (_, j) => [anc[j]?.[0] ?? 0, anc[j]?.[1] ?? 0] as [number, number]);
                    next[i][axis] = v;
                    setCustomDimensions({ [id]: { anc: next } });
                  };
                  return (
                    <>
                      <Segmented
                        label={t("figures.label_position")}
                        value={cfg.textPos ?? def.textPos ?? "auto"}
                        options={(["auto", "left", "right", "above", "below"] as const).map((v) => ({ value: v, label: t(`figures.label_pos_${v}`) }))}
                        onChange={(v) => setCustomDimensions({ [id]: { textPos: v } })}
                        columns={5}
                      />
                      <Segmented
                        label={t("figures.leader_end")}
                        value={cfg.end ?? def.end ?? pointerEnd}
                        options={(["dot", "arrow", "none"] as const).map((v) => ({ value: v, label: t(`figures.leader_end_${v}`) }))}
                        onChange={(v) => setCustomDimensions({ [id]: { end: v } })}
                      />
                      <Slider
                        label={t("figures.leader_shelf")}
                        value={cfg.shelf ?? def.shelf ?? pointerShelf} min={0} max={40} step={1} digits={0}
                        onChange={(v) => setCustomDimensions({ [id]: { shelf: v } })}
                      />
                      {Array.from({ length: nAnc }, (_, i) => (
                        <div key={i} className="contents">
                          <Slider
                            label={t("figures.anchor_x", { n: i + 1 })}
                            value={anc[i]?.[0] ?? 0} min={-100} max={100} step={1} digits={0}
                            onChange={(v) => setAnc(i, 0, v)}
                          />
                          <Slider
                            label={t("figures.anchor_y", { n: i + 1 })}
                            value={anc[i]?.[1] ?? 0} min={-100} max={100} step={1} digits={0}
                            onChange={(v) => setAnc(i, 1, v)}
                          />
                        </div>
                      ))}
                      <p className="text-[11px] text-muted-foreground">{t("figures.pointer_drag_hint")}</p>
                    </>
                  );
                })()}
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
                          end: undefined,
                          shelf: undefined,
                          textPos: undefined,
                          anc: undefined,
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
                  min={6} max={48} step={0.5} digits={1}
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

      {(type === "layer_by_layer" || type === "assembly") && figLook === "viewport" && (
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

      {type !== "fem" && type !== "scheme" && (
      <Section title={t("figures.axis_triad_layout")}>
        {(type === "assembly" || type === "domain" || type === "layer_by_layer") && (
          <div className="mb-2.5">
            <Segmented
              label={t("figures.triad_panel")}
              value={triadPanel}
              options={(type === "domain" ? (["all", "a", "b"] as const) : (["all", "a", "b", "c"] as const)).map((v) => ({
                value: v,
                label: v === "all" ? t("figures.triad_panel_all") : `(${v})`,
              }))}
              onChange={(v) => setTriadPanels((m) => ({ ...m, [type]: v }))}
            />
          </div>
        )}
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
          value={currentAxisConfig.fontPt} min={6} max={40} step={0.5} digits={1}
          onChange={(v) => updateAxisConfig({ fontPt: v })}
        />
        <Slider
          label={t("figures.axis_scale")}
          value={axisScale} min={0.5} max={3} step={0.05} digits={2}
          onChange={setAxisScale}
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

      {type !== "fem" && type !== "scheme" && (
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

          {(type === "combined" || type === "layer_by_layer" || type === "assembly" || type === "domain") && (
            <>
              <Slider
                label={t("figures.panel_label_size")}
                value={labelPt} min={10} max={48} step={0.5} digits={1}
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

      {/* Download buttons: pinned under the scroller (see InspectorFooter). */}
      <InspectorFooter>
        <div className="grid grid-cols-3 gap-1.5">
          {([
            ["svg", dlSvg, Download, t("figures.download_svg"), "SVG"],
            ["png", dlPng, FileImage, t("figures.download_png"), "PNG"],
            ["pptx", dlPptx, Presentation, t("figures.download_pptx"), "PPTX"],
          ] as const).map(([key, onClick, Icon, title, label]) => (
            <button
              key={key}
              type="button"
              onClick={onClick}
              title={title}
              disabled={type === "fem" || type === "conduction" || type === "scheme" ? !figure : !parsed}
              className={cn(
                "h-9 inline-flex items-center justify-center gap-1.5 rounded-lg border text-[12px] font-medium transition-colors disabled:opacity-40",
                key === "svg"
                  ? "border-primary bg-primary/10 text-foreground hover:bg-primary/20"
                  : "border-border/60 bg-card/60 text-foreground/85 hover:bg-accent/60",
              )}
            >
              <Icon className="w-3.5 h-3.5" />
              {label}
            </button>
          ))}
        </div>
        {status && (
          <p className={cn(
            "text-[11px] flex items-center gap-1.5 mt-1.5",
            status.ok ? "text-success" : "text-destructive",
          )}>
            {status.ok ? <CheckCircle2 className="w-3.5 h-3.5 shrink-0" /> : <AlertCircle className="w-3.5 h-3.5 shrink-0" />}
            {status.msg}
          </p>
        )}
      </InspectorFooter>

      <Section title={t("figures.export")}>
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
          <Segmented
            label={t("figures.pptx_content")}
            value={pptxEditable ? "editable" : "picture"}
            onChange={(v) => setPptxEditable(v === "editable")}
            options={[
              { value: "editable", label: t("figures.pptx_editable") },
              { value: "picture", label: t("figures.pptx_picture") },
            ]}
          />
          {pptxEditable && (
            <>
              <Slider
                label={t("figures.pptx_width")}
                value={pptxWidthMm} min={40} max={330} step={1} digits={0}
                onChange={setPptxWidthMm}
              />
              <p className="text-[11px] text-muted-foreground">{t("figures.pptx_editable_hint")}</p>
            </>
          )}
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

