// ANSYS results — structured-lattice viewer.
//
// Drives the Rust grid pipeline (lib/ansysGrid.ts): the field stays in the
// backend at full export resolution and every panel here asks for exactly the
// payload it draws. That is what lets the density controls run into the tens of
// thousands without the webview stalling, and what makes the readouts real —
// percentiles, volumes and currents come from every solved node, not from a
// subsample taken at import time.
//
// The panels are ordered the way you actually read a result: what the file is
// and whether it can be trusted, then the colour scale, then the layers
// (arrows, streamlines, slice), then the quantitative findings.

import { useState, useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { open } from "@tauri-apps/plugin-dialog";
import { listen } from "@tauri-apps/api/event";
import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { Switch } from "@/components/ui/Toggle";
import { Button } from "@/components/ui/Button";
import { ColourWindow } from "@/components/ColourWindow";
import { useApp } from "@/store";
import { cn } from "@/lib/utils";
import { sceneRef } from "@/lib/sceneRef";
import { ansysBodyRef } from "@/lib/ansysBodyRef";
import * as ag from "@/lib/ansysGrid";
import {
  ARROW_STYLE_CEILING,
  GLYPH_TRIANGLES,
  buildGlyphs,
  buildStreamlines,
  buildSlicePlane,
  buildHotspotMarkers,
  buildConductorShell,
  buildStepBody,
} from "@/lib/ansysGridViz";
import * as THREE from "three";
import {
  FolderOpen,
  RefreshCw,
  Trash2,
  Info,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Crosshair,
  Flame,
  Layers,
  Activity,
  Gauge,
  CheckCircle2,
  Play,
  Terminal,
} from "lucide-react";
import {
  DEFAULT_ANSYS_GRID,
  type AnsysArrowAnchor,
  type AnsysGlyphStyle,
  type AnsysGridState,
  type ColormapPreset,
} from "@/lib/types";

const COLORMAPS: ColormapPreset[] = ["turbo", "viridis", "cividis", "plasma", "coolwarm", "jet", "rainbow"];
const AXES = ["X", "Y", "Z"] as const;
const SEED_MODES: ag.SeedMode[] = ["uniform", "magnitude", "cross_layer", "rake"];
const DERIVED: ag.Derived[] = ["magnitude", "curvature", "transverse", "alignment", "crowding"];
const PLACEMENTS: ag.Placement[] = ["poisson", "poisson_weighted", "lattice"];
const LENGTH_MODES = ["percentile", "linear", "log", "fixed"] as const;
const GLYPH_STYLES: AnsysGlyphStyle[] = ["flat", "arrow", "line"];
const ARROW_ANCHORS: AnsysArrowAnchor[] = ["tail", "centre", "head"];
/** Chord tolerance offered for the imported CAD, mm. 0 = derive it from the
 *  export's cell (a quarter of it). Measured cost on the paper's own 1.0 mm
 *  scaffold at 0.0125 mm: the generator's 14-shell export meshes in 1.2 s and
 *  205 k triangles; the modeller-fused single solid takes 59 s and 12.7 M. */
const STEP_TOLERANCES: number[] = [0, 0.025, 0.0125, 0.005];

/** 0 = continuous. 10 is what AEDT's own published figure measures. */
const COLOUR_LEVELS: number[] = [0, 5, 6, 8, 10];

/**
 * The plot settings ANSYS Electronics Desktop was actually using when it drew
 * the J figure in this project's paper — read out of
 * `C:\Paper1V2.0mm.0mm.aedt` and off the exported image itself.
 *
 * Three of them decide what the picture looks like:
 *
 *   • `ArrowMapSize=false` — length carries **no** information. Every arrow is
 *     the same length; direction is the geometry and magnitude is the colour.
 *   • `ArrowUniform=false` — placement is **not** on a regular grid. In AEDT the
 *     arrows sit on the adaptive mesh, so they crowd wherever it refined, which
 *     is wherever the field varies fastest. The equivalent here is feature-led
 *     placement weighted by crowding — the same physical quantity that drove
 *     that refinement, named rather than implied.
 *   • The plot is **on a plane**, not through the volume. AEDT's figure is a
 *     field plot on the cut face; the arrows in it are two-dimensional.
 *
 * That last one is where an earlier version of this preset was simply wrong.
 * It copied `ArrowSpacing=0.844` across as a three-dimensional blue-noise
 * radius, which over this conductor's 618 mm³ yields **about five hundred
 * arrows in the whole model** — measured, 482 — against the thousands in the
 * figure it claims to reproduce. AEDT's number is a slider position on its own
 * tetrahedral mesh for a surface plot, not a spacing in millimetres between
 * arrows in a volume, and the two cannot be equated.
 *
 * So this preset sets up the **section**: the arrows are confined to the slice
 * slab, where a spacing is a spacing on the plane and comparable to the figure.
 * 0.15 mm puts roughly 2500 arrows on a 15 x 5.4 mm cut, which is the density
 * the published panels have. It is also three export cells apart at 0.05 mm —
 * about as fine as this export can go before the lattice starts showing through
 * the placement. A denser plot needs a finer export, not a smaller number here.
 */
const AEDT_PRESET: Partial<AnsysGridState> = {
  glyphStyle: "flat",
  glyphLengthMode: "fixed",
  glyphLengthScale: 1.0,
  glyphPlacement: "poisson_weighted",
  glyphWeightBy: "crowding",
  glyphColorMode: "magnitude",
  glyphColorBy: "magnitude",
  glyphContrastPct: 100,
  glyphMinColorPct: 0,
  // ArrowSpacing=0.8437 mm, straight out of the project file. The budget is
  // only the ceiling that stops a fine spacing from stalling the window.
  glyphDensityMode: "spacing",
  glyphSpacingMm: 0.15,
  glyphBudget: 1000000,
  // The figure this is named after is a plot on a plane. Confining the arrows
  // to the slab is what makes it one — and what makes the spacing above mean
  // the same thing it means in AEDT.
  showSlice: true,
  glyphsFollowSlice: true,
  // The plane is there to place the arrows, not to be painted over them.
  sliceAsImage: false,
  colormap: "rainbow",
  colormapReverse: false,
  logScale: true,
  colorLevels: 10,
  flatHeadLength: 0.3,
  flatHeadWidth: 0.14,
  flatShaftWidth: 0.035,
  flatMinShaftPx: 1,
  flatTailFade: 0,
  flatAnchor: "tail",
};

/** Top of the glyph colour scale, from the field's own percentiles.
 *  A feature field is heavily zero-weighted, so mapping its full range onto the
 *  colormap would push everything interesting into the last few percent of the
 *  ramp; clamping at p95 or p99 is what makes the contrast usable. */
function glyphColorRange(c: ag.DerivedSummary, contrastPct: number): [number, number] {
  const hi = contrastPct >= 100 ? c.max : contrastPct >= 99 ? c.p99 : c.p95;
  const lo = c.zeroIsUniform ? Math.min(0, c.min) : c.min;
  return [lo, hi > lo ? hi : lo + 1];
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function fmtWhen(unixSec: number): string {
  if (!unixSec) return "";
  return new Date(unixSec * 1000).toLocaleString();
}

/** Segmented button row — the app's standard inline choice pattern. */
function Pills<T extends string | number>({
  items,
  value,
  onChange,
  label,
  cols = 3,
}: {
  items: { key: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
  label?: string;
  cols?: number;
}) {
  return (
    <div className="space-y-1.5">
      {label && <span className="text-[11px] text-muted-foreground leading-none">{label}</span>}
      <div
        className="grid gap-1 p-0.5 rounded-lg border border-border/40 bg-muted/10"
        style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
      >
        {items.map((it) => (
          <button
            key={String(it.key)}
            type="button"
            onClick={() => onChange(it.key)}
            className={cn(
              "py-1 px-1.5 text-[9px] font-semibold rounded-md transition-all text-center focus:outline-none",
              value === it.key
                ? "bg-primary text-primary-foreground shadow-sm"
                : "text-muted-foreground hover:text-foreground hover:bg-secondary/40",
            )}
          >
            {it.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** Turn one JSONL event from the exporter into a line worth reading.
 *  The raw JSON is faithful but unreadable at a glance; the interesting fields
 *  differ per event, and the ones that matter most are the plan (how big a grid
 *  is about to be attempted) and the reason anything was skipped. */
function describeExportEvent(e: Record<string, unknown>): string {
  const s = (k: string) => (e[k] == null ? "" : String(e[k]));
  const base = (p: string) => p.split(/[\/]/).pop() ?? p;
  switch (s("event")) {
    case "start":
      return `→ ${(e.projects as string[] | undefined)?.length ?? 0} project(s), spacing ${s("spacing")}`;
    case "project_planned":
      return `· ${base(s("project"))}`;
    case "project_start":
      return `▶ ${base(s("project"))}`;
    case "project_open":
      return `  designs: ${((e.designs as string[]) ?? []).join(", ")}`;
    case "design_plan": {
      const dims = (e.dims as number[]) ?? [];
      const pts = Number(e.points ?? 0);
      return `  ${s("design")} · ${dims.join("×")} = ${pts.toLocaleString()} pts · ${s("solution")}`;
    }
    case "project_skip":
      return `  ⤫ ${base(s("project"))}: ${s("reason")}`;
    case "session_starting":
      return `  ${s("message")}`;
    case "warning":
      return `  ! ${s("message")}`;
    case "session_open":
      return `  AEDT ${s("version")} ready (pid ${s("pid")})`;
    case "session_closed":
      return `  AEDT session closed`;
    case "design_export_start":
      return `  exporting → ${base(s("file"))}`;
    case "design_done": {
      const mb = Number(e.size ?? 0) / 1024 ** 2;
      return `  ✓ ${base(s("file"))} · ${mb.toFixed(1)} MB · ${s("seconds")} s`;
    }
    case "design_skip":
      return `  ⤫ ${s("design")}: ${s("reason")}`;
    case "design_error":
    case "project_error":
    case "fatal":
      return `  ✕ ${s("error")}`;
    case "finished":
      if (e.nothing_to_do) return "→ nothing to do: every export already exists";
      return e.dryRun || e.dry_run ? "→ check complete (AEDT was not started)" : "→ done";
    default:
      return "";
  }
}

/** How much of the conduction each tenth of the volume actually does.
 *
 *  The percentile ladder says how values are spread; this says where the work
 *  happens. On a printed lattice the quiet half of the body can carry well
 *  under a fifth of the current, and nothing else in the panel states that. */
function VolumeShare({ shares }: { shares: number[] }) {
  const { t } = useTranslation();
  if (!shares || shares.length !== 10) return null;
  const half = shares.slice(0, 5).reduce((a, b) => a + b, 0);
  const top30 = shares.slice(7).reduce((a, b) => a + b, 0);
  const peak = Math.max(...shares, 1e-9);

  return (
    <div className="space-y-1.5">
      <span className="text-[9px] uppercase tracking-wider text-muted-foreground">
        {t("resg.where_current_goes")}
      </span>
      <div className="flex items-end gap-[2px] h-[26px]">
        {shares.map((s, i) => (
          <div
            key={i}
            title={`${((i + 1) * 10)} %: ${(100 * s).toFixed(1)} %`}
            className="flex-1 rounded-sm bg-primary/70"
            style={{ height: `${Math.max(6, (s / peak) * 100)}%` }}
          />
        ))}
      </div>
      <p className="text-[9px] text-muted-foreground leading-normal">
        {t("resg.volume_share", {
          weak: (100 * half).toFixed(0),
          strong: (100 * top30).toFixed(0),
        })}
      </p>
    </div>
  );
}

/** A small labelled readout tile. */
function Stat({ label, value, sub, warn }: { label: string; value: string; sub?: string; warn?: boolean }) {
  return (
    <div className={cn("rounded-md p-2", warn ? "bg-amber-500/10 border border-amber-500/25" : "bg-muted/10")}>
      <span className="text-muted-foreground block text-[9px] uppercase tracking-wider">{label}</span>
      <span className={cn("font-semibold text-[10px] break-all", warn ? "text-amber-400" : "text-foreground")}>
        {value}
      </span>
      {sub && <span className="text-muted-foreground block text-[8px] mt-0.5 leading-tight">{sub}</span>}
    </div>
  );
}

export function ResultsTab() {
  const { t } = useTranslation();
  const gRaw = useApp((s) => s.ansysGrid);
  // Backfill any option this build knows about but the live state does not.
  // A hot reload keeps the store object it already built, so a freshly added
  // key arrives as `undefined` — and one undefined option used to fail the
  // whole request, taking every other layer's geometry down with it.
  const g = { ...DEFAULT_ANSYS_GRID, ...gRaw };
  const setG = useApp((s) => s.setAnsysGrid);
  const fields = useApp((s) => s.ansysFields);
  const addField = useApp((s) => s.addAnsysField);
  const removeField = useApp((s) => s.removeAnsysField);
  const resetGrid = useApp((s) => s.resetAnsysGrid);
  const setGlyphScale = useApp((s) => s.setAnsysGlyphScale);
  const setStepRecord = useApp((s) => s.setAnsysStep);
  // The generated scaffold's own extent, for the offset check below.
  const parsed = useApp((s) => s.parsed);
  // Switching structures must re-run the restore for the new one.
  const activeStructureId = useApp((s) => s.activeId);

  const [scan, setScan] = useState<ag.ScanResult | null>(null);
  const [scanning, setScanning] = useState(false);
  const [importing, setImporting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expandScan, setExpandScan] = useState(true);

  const [stats, setStats] = useState<ag.FieldStats | null>(null);
  const [current, setCurrent] = useState<ag.CurrentSummary | null>(null);
  const [glyphMeta, setGlyphMeta] = useState<ag.GlyphMeta | null>(null);
  const [streamMeta, setStreamMeta] = useState<ag.StreamlineMeta | null>(null);
  const [streamBuild, setStreamBuild] = useState<{ linesDrawn: number; linesRequested: number; vertices: number; reduced: boolean } | null>(null);
  const [hotspots, setHotspots] = useState<ag.HotspotReport | null>(null);
  const [shellMeta, setShellMeta] = useState<ag.SurfaceMeta | null>(null);
  // The CAD body, kept outside the overlay effect: it is loaded once per file
  // rather than rebuilt whenever a display option moves.
  const [stepBody, setStepBody] = useState<ag.StepBody | null>(null);
  const [stepPath, setStepPath] = useState<string | null>(null);
  const [stepScale, setStepScale] = useState(1);
  const [stepBusy, setStepBusy] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  // AEDT batch export
  const [pyPath, setPyPath] = useState<string | null>(null);
  const [pyError, setPyError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportLog, setExportLog] = useState<string[]>([]);
  const [exportSpacing, setExportSpacing] = useState(0.05);
  const [exportOverwrite, setExportOverwrite] = useState(false);

  const active = fields.find((f) => f.id === g.activeId) ?? null;

  // Monotonic guard: a slow response for an older option set must not overwrite
  // the overlay a newer one already produced.
  const reqRef = useRef(0);

  // Payload cache. The overlay is rebuilt whenever *any* display option
  // changes, but the expensive backend work depends on only a few of them —
  // re-extracting a 600k-triangle shell because an arrow-length slider moved
  // would make the panel feel broken. Each entry is keyed by exactly the inputs
  // its payload depends on, so a colour or size change reuses the last result
  // and only the cheap geometry rebuild re-runs.
  const cacheRef = useRef(new Map<string, unknown>());
  const cached = useCallback(async <T,>(key: string, make: () => Promise<T>): Promise<T> => {
    const hit = cacheRef.current.get(key);
    if (hit !== undefined) return hit as T;
    const value = await make();
    // One entry per kind is enough; the key already carries every input.
    const kind = key.slice(0, key.indexOf("|"));
    for (const k of [...cacheRef.current.keys()]) {
      if (k.startsWith(`${kind}|`)) cacheRef.current.delete(k);
    }
    cacheRef.current.set(key, value);
    return value;
  }, []);

  // Probe once for a Python that can import PyAEDT — the button is only
  // offerable if there is one, and the failure message differs by cause.
  useEffect(() => {
    let alive = true;
    void ag
      .exportAvailable()
      .then((p) => alive && setPyPath(p))
      .catch((e) => alive && setPyError(String(e)));
    return () => {
      alive = false;
    };
  }, []);

  // A real export runs for minutes per project; stream its progress rather
  // than leaving a dead dialog on screen.
  useEffect(() => {
    const un = listen<ag.ExportBatch>("ansys-export", (ev) => {
      const lines = (ev.payload?.lines ?? [])
        .map((p) => (p.payload ? describeExportEvent(p.payload) : p.raw))
        .filter(Boolean);
      if (lines.length === 0) return;
      // One state update per batch, and a bounded tail: the log is a progress
      // readout, not a transcript to keep.
      setExportLog((l) => [...l, ...lines].slice(-250));
    });
    return () => {
      void un.then((f) => f());
    };
  }, []);

  // ── Folder linking ───────────────────────────────────────────────────────

  const doScan = useCallback(
    async (folder: string, recursive: boolean) => {
      setScanning(true);
      setError(null);
      try {
        setScan(await ag.scanFolder(folder, recursive));
      } catch (e) {
        setError(String(e));
        setScan(null);
      } finally {
        setScanning(false);
      }
    },
    [],
  );

  const runExport = useCallback(
    async (dryRun: boolean) => {
      if (!g.folder) return;
      setExporting(true);
      setExportLog([]);
      setError(null);
      try {
        const out = await ag.batchExport({
          folder: g.folder,
          spacing: exportSpacing,
          quantity: "J",
          outDir: g.folder,
          dryRun,
          overwrite: exportOverwrite,
        });
        if (out.exitCode !== 0 && out.log) setError(out.log.trim().slice(-500));
        // Whatever landed on disk should show up in the list straight away.
        if (!dryRun) await doScan(g.folder, g.scanRecursive);
      } catch (e) {
        setError(String(e));
      } finally {
        setExporting(false);
      }
    },
    [g.folder, g.scanRecursive, exportSpacing, exportOverwrite, doScan],
  );

  const linkFolder = useCallback(async () => {
    try {
      const picked = await open({ directory: true, multiple: false, title: t("resg.link_folder_title") });
      if (typeof picked !== "string") return;
      setG({ folder: picked });
      await doScan(picked, g.scanRecursive);
    } catch (e) {
      setError(String(e));
    }
  }, [t, setG, doScan, g.scanRecursive]);

  // Re-scan whenever the linked folder or its recursion setting changes.
  useEffect(() => {
    if (g.folder) void doScan(g.folder, g.scanRecursive);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [g.folder, g.scanRecursive]);

  /**
   * Reopen what this structure had: the field export, and the CAD body on it.
   *
   * The project file remembers both by path, and saving them was never the
   * problem — reading them back was. A reopened project restored the settings
   * and then sat there with nothing loaded, so every session began by finding
   * the same two files by hand.
   *
   * Done here rather than on project load, and once per path: a field export is
   * a gigabyte, and opening a project to change a filament diameter must not
   * spend a minute reading one. Coming to this tab is the moment the field is
   * actually wanted.
   *
   * The saved colour window is re-applied *after* the load, because registering
   * a field resets the window to the data's full range — correct for a file
   * being opened for the first time, wrong for one being restored.
   */
  const restoredRef = useRef<string | null>(null);
  useEffect(() => {
    const st = useApp.getState();
    const a = st.structures.find((x) => x.id === st.activeId)?.ansys;
    const path = a?.activePath;
    if (!path || restoredRef.current === path) return;
    if (fields.some((f) => f.path === path)) return;
    restoredRef.current = path;
    const savedGrid = a.grid;
    const savedStep = a.stepPath;
    const savedScale = a.stepScale || 1;

    void (async () => {
      setBusy("restore");
      setError(null);
      try {
        const summary = await ag.loadGrid(path);
        addField(summary);
        setG({ ...savedGrid, activeId: summary.id });
        if (savedStep) {
          setStepBusy(true);
          try {
            const body = await ag.loadStep(summary.id, savedStep, {
              scale: savedScale,
              offset: [0, 0, 0],
              force: false,
              chordTol: savedGrid.stepChordTol > 0 ? savedGrid.stepChordTol : null,
            });
            setStepBody(body);
            setStepPath(savedStep);
            setStepScale(savedScale);
            if (body.report.accepted && body.indices.length > 0) {
              ansysBodyRef.setLoaded(summary.id, {
                mesh: {
                  positions: body.positions,
                  indices: body.indices,
                  normals: body.normals,
                  source: "step",
                  tolerance: body.report.chordTolMm || 0.01,
                },
                positions: body.positions,
                normals: body.normals,
                indices: body.indices,
                report: body.report,
                path: savedStep,
                scale: savedScale,
              });
            }
          } catch (e) {
            // A missing CAD must not cost the field that did load.
            setError(String(e));
          } finally {
            setStepBusy(false);
          }
        }
      } catch (e) {
        setError(String(e));
      } finally {
        setBusy(null);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fields, activeStructureId]);

  /** Load a path, replacing any field already loaded from the same file.
   *  A reload after an AEDT re-solve gets a fresh id, so the previous one has
   *  to be released explicitly or its full-resolution copy stays resident in
   *  the backend for the rest of the session. */
  const importPath = useCallback(
    async (path: string) => {
      setImporting(path);
      setError(null);
      try {
        const previous = useApp.getState().ansysFields.filter((f) => f.path === path);
        const summary = await ag.loadGrid(path);
        for (const old of previous) {
          void ag.releaseGrid(old.id).catch(() => {});
          removeField(old.id);
        }
        addField(summary);
      } catch (e) {
        setError(String(e));
      } finally {
        setImporting(null);
      }
    },
    [addField, removeField],
  );

  const loadStepBody = useCallback(
    async (scale: number, force: boolean) => {
      if (!active) return;
      let path = stepPath;
      if (!path) {
        const picked = await open({
          title: t("resg.step_pick"),
          multiple: false,
          filters: [{ name: "STEP", extensions: ["step", "stp"] }],
        });
        if (typeof picked !== "string") return;
        path = picked;
        setStepPath(picked);
      }
      setStepBusy(true);
      setError(null);
      try {
        const body = await ag.loadStep(active.id, path, {
          scale,
          offset: [0, 0, 0],
          force,
          chordTol: g.stepChordTol > 0 ? g.stepChordTol : null,
        });
        setStepBody(body);
        // Publish the CAD to the figure code: a section outline taken from the
        // real geometry beats one contoured out of the export's own sampling of
        // it, and only the Results tab knows the file was loaded.
        const usable = body.report.accepted && body.indices.length > 0;
        setStepRecord(usable ? path : null, scale);
        ansysBodyRef.setLoaded(
          active?.id ?? null,
          usable
            ? {
                mesh: {
                  positions: body.positions,
                  indices: body.indices,
                  normals: body.normals,
                  source: "step",
                  tolerance: body.report.chordTolMm || 0.01,
                },
                positions: body.positions,
                normals: body.normals,
                indices: body.indices,
                report: body.report,
                path,
                scale,
              }
            : null,
        );
      } catch (e) {
        setError(String(e));
        setStepBody(null);
        setStepRecord(null);
        ansysBodyRef.setLoaded(active?.id ?? null, null);
      } finally {
        setStepBusy(false);
      }
    },
    [active, stepPath, t, g.stepChordTol, setStepRecord],
  );

  const importSingleFile = useCallback(async () => {
    try {
      const picked = await open({
        title: t("resg.import_file_title"),
        multiple: false,
        filters: [
          { name: "ANSYS field export", extensions: ["fld", "csv", "txt", "dat", "reg"] },
          { name: "All files", extensions: ["*"] },
        ],
      });
      if (typeof picked !== "string") return;
      await importPath(picked);
    } catch (e) {
      setError(String(e));
    }
  }, [t, importPath]);

  const dropField = useCallback(
    (id: number) => {
      void ag.releaseGrid(id).catch(() => {});
      removeField(id);
    },
    [removeField],
  );

  // ── Per-field analysis: stats + where the current goes ────────────────────

  useEffect(() => {
    if (!active) {
      setStats(null);
      setCurrent(null);
      return;
    }
    let alive = true;
    setBusy("stats");
    void (async () => {
      try {
        const s = await ag.fieldStats(active.id, 64);
        if (!alive) return;
        setStats(s);
        // Open on the robust window so a handful of extreme cells cannot wash
        // the whole colour map out; the exact range stays one click away.
        const lo = s.percentiles[0];
        const hi = s.percentiles[6];
        if (Number.isFinite(lo) && Number.isFinite(hi) && hi > lo) {
          setG({ clampMin: lo, clampMax: hi });
        }
        if (active.hasVectors) {
          const c = await ag.currentSummary(active.id, g.currentRefine);
          if (alive) setCurrent(c);
        } else if (alive) {
          setCurrent(null);
        }
      } catch (e) {
        if (alive) setError(String(e));
      } finally {
        if (alive) setBusy(null);
      }
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.id]);

  // A different field invalidates every cached payload.
  useEffect(() => {
    cacheRef.current.clear();
  }, [active?.id]);

  // Put the imported CAD back after a remount.
  //
  // The Inspector unmounts this tab on every switch, so a body loaded before a
  // trip to Figures came back as `null`: the viewport quietly reverted to the
  // mask shell and the panel offered to load a file it already had. The mesh
  // itself never went anywhere — `ansysBodyRef` is module-level — so this is
  // restoring the panel's knowledge of it, not re-reading the file.
  useEffect(() => {
    const keep = ansysBodyRef.getLoaded(active?.id ?? null);
    if (!keep) {
      // Nothing cached, but the structure may remember which file it was.
      // Offering "reload" beats offering "load" and making the user find a
      // path they already chose — and it is all a reopened project can honestly
      // do, since the mesh itself was never in the file.
      const remembered = useApp.getState().structures
        .find((st) => st.id === useApp.getState().activeId)?.ansys ?? null;
      if (remembered?.stepPath) {
        setStepPath(remembered.stepPath);
        setStepScale(remembered.stepScale || 1);
      }
      return;
    }
    setStepBody({
      report: keep.report,
      positions: keep.positions,
      normals: keep.normals,
      indices: keep.indices,
    });
    setStepPath(keep.path);
    setStepScale(keep.scale);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.id]);

  // Frame the camera on the conductor when a field becomes active.
  useEffect(() => {
    if (!active) return;
    sceneRef.get()?.frameExternalBounds(active.boundsMin, active.boundsMax);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.id]);

  // ── Overlay rebuild ──────────────────────────────────────────────────────

  const colorOpts = {
    colormap: g.colormap,
    reverse: g.colormapReverse,
    clampMin: g.clampMin,
    clampMax: g.clampMax,
    logScale: g.logScale,
    colorLevels: g.colorLevels,
  };

  useEffect(() => {
    const scene = sceneRef.get();
    if (!scene) return;
    if (!active) {
      scene.clearAnsysOverlay();
      scene.setAnsysFlow(null);
      return;
    }

    const req = ++reqRef.current;
    let cancelled = false;
    setBusy("overlay");

    void (async () => {
      const group = new THREE.Group();
      group.name = "ansysGridOverlay";
      let flow: { uniforms: { uTime: { value: number } } } | null = null;

      const currentAxis = current?.axis ?? 0;
      const failed: string[] = [];
      /** Run one layer; a failure costs that layer, never the whole picture. */
      const layer = async (name: string, build: () => Promise<void>) => {
        try {
          await build();
        } catch (e) {
          failed.push(`${name}: ${e}`);
        }
      };
      try {
        const sliceWorld =
          active.boundsMin[g.sliceAxis] +
          (active.boundsMax[g.sliceAxis] - active.boundsMin[g.sliceAxis]) * g.slicePos;

        await layer("shell", async () => {
        if (g.showShell && stepBody?.report.accepted && stepBody.indices.length > 0) {
          // The CAD stands in for the mask shell; the field layers are
          // untouched and still stop at the solved boundary.
          const body = buildStepBody(stepBody, {
            style: g.shellStyle,
            fixedColor: g.shellColor,
            opacity: g.shellOpacity,
            rimStrength: g.shellRim,
          });
          if (body) group.add(body);
          setShellMeta(null);
        } else if (g.showShell) {
          const data = await cached(
            `shell|${active.id}|${Math.round(g.shellBudgetTris)}|${Math.round(g.shellSmooth)}`,
            () =>
              ag.surface(active.id, {
                stride: null,
                budgetTris: Math.round(g.shellBudgetTris),
                smoothIterations: Math.round(g.shellSmooth),
              }),
          );
          if (cancelled || req !== reqRef.current) return;
          setShellMeta(data.meta);
          const shell = buildConductorShell(data, {
            ...colorOpts,
            style: g.shellStyle,
            colorSource: g.shellColorSource,
            fixedColor: g.shellColor,
            opacity: g.shellOpacity,
            rimStrength: g.shellRim,
          });
          if (shell) group.add(shell);
        } else {
          setShellMeta(null);
        }
        });

        await layer("arrows", async () => {
        if (g.showGlyphs && active.hasVectors) {
          const clipAxis = g.showSlice && g.glyphsFollowSlice ? g.sliceAxis : null;
          const clipPos = g.showSlice && g.glyphsFollowSlice ? sliceWorld : null;
          const clipThickness =
            g.showSlice && g.glyphsFollowSlice ? Math.max(...active.step) * 2 : null;
          // Spacing only reaches the blue-noise placements; the lattice has its
          // own stride, and passing both would be two answers to one question.
          const spacingMm =
            g.glyphDensityMode === "spacing" && g.glyphPlacement !== "lattice"
              ? g.glyphSpacingMm
              : null;
          const data = await cached(
            `glyphs|${active.id}|${Math.round(g.glyphBudget)}|${g.glyphStride}|${spacingMm}|${g.glyphPlacement}|${g.glyphColorBy}|${g.glyphWeightBy}|${currentAxis}|${g.glyphMinMagnitudePct}|${g.glyphMinColorPct}|${clipAxis}|${clipPos}|${clipThickness}`,
            () =>
              ag.glyphs(active.id, {
                budget: Math.round(g.glyphBudget),
                stride: g.glyphStride,
                spacingMm,
                placement: g.glyphPlacement,
                colorBy: g.glyphColorBy,
                weightBy: g.glyphWeightBy,
                axis: currentAxis,
                minMagnitudeFrac: g.glyphMinMagnitudePct / 100,
                minColorPercentile: g.glyphMinColorPct,
                clipAxis,
                clipPos,
                clipThickness,
              }),
          );
          if (cancelled || req !== reqRef.current) return;
          setGlyphMeta(data.meta);
          // Arrows coloured by |J| take the *scale* window, because that is the
          // window the legend draws — a colour a reader cannot find on the bar
          // is not a measurement, it is decoration. A feature field keeps its
          // own range: curvature is 1/mm and has no business on a A/m² scale,
          // and the legend says so when one is in use.
          const onScale = g.glyphColorBy === "magnitude";
          const [cLo, cHi] = onScale
            ? [g.clampMin, g.clampMax]
            : glyphColorRange(data.meta.color, g.glyphContrastPct);
          setGlyphScale(
            onScale || g.glyphColorMode !== "magnitude"
              ? null
              : {
                  label: data.meta.color.label,
                  unit: data.meta.color.unit,
                  min: cLo,
                  max: cHi,
                },
          );
          const mesh = buildGlyphs(data, {
            ...colorOpts,
            lengthScale: g.glyphLengthScale,
            lengthMode: g.glyphLengthMode,
            thicknessScale: g.glyphThickness,
            headSize: g.glyphHeadSize,
            colorMode: g.glyphColorMode,
            fixedColor: g.glyphColor,
            style: g.glyphStyle,
            scalarMin: cLo,
            scalarMax: cHi,
            flatHeadLength: g.flatHeadLength,
            flatHeadWidth: g.flatHeadWidth,
            flatShaftWidth: g.flatShaftWidth,
            flatMinShaftPx: g.flatMinShaftPx,
            // AEDT's head is about four times the shaft; keep that ratio at the
            // pixel floor too, or a zoomed-out plot degenerates into a field of
            // one-pixel dashes with no readable direction.
            flatMinHeadPx: g.flatMinShaftPx * 4,
            flatTailFade: g.flatTailFade,
            flatAnchor: g.flatAnchor,
          });
          if (mesh) group.add(mesh);
        } else {
          setGlyphMeta(null);
          setGlyphScale(null);
        }
        });

        await layer("streamlines", async () => {
        if (g.showStreamlines && active.hasVectors) {
          const rakeAxis = g.seedMode === "rake" ? g.sliceAxis : null;
          const rakePos = g.seedMode === "rake" ? sliceWorld : null;
          const data = await cached(
            `stream|${active.id}|${g.seedMode}|${Math.round(g.seedCount)}|${g.maxLengthMm}|${g.stepFrac}|${g.bidirectional}|${g.streamMinMagnitudePct}|${rakeAxis}|${rakePos}`,
            () =>
              ag.streamlines(active.id, {
                seedMode: g.seedMode,
                count: Math.round(g.seedCount),
                maxLengthMm: g.maxLengthMm,
                stepFrac: g.stepFrac,
                bidirectional: g.bidirectional,
                rakeAxis,
                rakePos,
                points: null,
                minMagnitudeFrac: g.streamMinMagnitudePct / 100,
              }),
          );
          if (cancelled || req !== reqRef.current) return;
          setStreamMeta(data.meta);
          const built = buildStreamlines(data, {
            ...colorOpts,
            radius: Math.max(...active.step) * 0.35 * g.streamRadiusScale,
            colorMode: g.streamColorMode,
            fixedColor: g.streamColor,
            animate: g.streamAnimate,
          });
          if (built) {
            group.add(built.object);
            flow = built.flow;
            setStreamBuild(built.report);
          } else {
            setStreamBuild(null);
          }
        } else {
          setStreamMeta(null);
          setStreamBuild(null);
        }
        });

        await layer("slice", async () => {
        // The plane can be in use for clipping and for arrow placement without
        // being painted; see `sliceAsImage`.
        if (g.showSlice && g.sliceAsImage) {
          const data = await cached(
            `slice|${active.id}|${g.sliceAxis}|${sliceWorld}|${g.sliceRefine}`,
            () => ag.slice(active.id, g.sliceAxis, sliceWorld, g.sliceRefine),
          );
          if (cancelled || req !== reqRef.current) return;
          const plane = buildSlicePlane(data, colorOpts);
          if (plane) group.add(plane);
        }
        });

        await layer("concentrations", async () => {
        if (g.showHotspots) {
          const rep = await cached(
            `hot|${active.id}|${g.hotspotPercentile}|${g.hotspotMinVolumeMm3}|${Math.round(g.hotspotLimit)}`,
            () =>
              ag.hotspots(active.id, {
                percentile: g.hotspotPercentile,
                threshold: null,
                // Convert the physical threshold into this export's cells.
                minCells: Math.max(
                  1,
                  Math.round(g.hotspotMinVolumeMm3 / (active.step[0] * active.step[1] * active.step[2])),
                ),
                limit: Math.round(g.hotspotLimit),
              }),
          );
          if (cancelled || req !== reqRef.current) return;
          setHotspots(rep);
          const markers = buildHotspotMarkers(rep);
          if (markers) group.add(markers);
        } else {
          setHotspots(null);
        }
        });

        if (cancelled || req !== reqRef.current) return;
        scene.setAnsysOverlay(group);
        scene.setAnsysFlow(flow);
        setError(failed.length ? failed.join("\n") : null);
        // A slice is only useful if you can see it, so clip the model at the
        // same plane unless the user asked to keep the solid intact.
        scene.setAnsysClip(
          g.showSlice && g.sliceClipsModel
            ? { axis: g.sliceAxis, position: g.slicePos, invert: false, bothHalves: false }
            : null,
        );
      } catch (e) {
        if (!cancelled) setError(String(e));
      } finally {
        if (!cancelled && req === reqRef.current) setBusy(null);
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    active?.id,
    g.colormap, g.colormapReverse, g.clampMin, g.clampMax, g.logScale, g.colorLevels,
    stepBody,
    g.showShell, g.shellStyle, g.shellColorSource, g.shellColor, g.shellOpacity,
    g.shellRim, g.shellBudgetTris, g.shellSmooth,
    g.showGlyphs, g.glyphBudget, g.glyphStride, g.glyphDensityMode, g.glyphSpacingMm,
    g.glyphLengthScale, g.glyphLengthMode,
    g.glyphThickness, g.glyphHeadSize, g.glyphMinMagnitudePct, g.glyphColorMode, g.glyphColor,
    g.glyphsFollowSlice, g.glyphPlacement, g.glyphColorBy, g.glyphWeightBy, g.glyphStyle,
    g.glyphMinColorPct, g.glyphContrastPct, current?.axis,
    g.flatHeadLength, g.flatHeadWidth, g.flatShaftWidth, g.flatMinShaftPx,
    g.flatTailFade, g.flatAnchor,
    g.showStreamlines, g.seedMode, g.seedCount, g.maxLengthMm, g.stepFrac, g.bidirectional,
    g.streamMinMagnitudePct, g.streamRadiusScale, g.streamColorMode, g.streamColor, g.streamAnimate,
    g.showSlice, g.sliceAsImage, g.sliceAxis, g.slicePos, g.sliceRefine, g.sliceClipsModel,
    g.showHotspots, g.hotspotPercentile, g.hotspotMinVolumeMm3, g.hotspotLimit,
  ]);

  // Model fade, so the field is visible through the scaffold.
  useEffect(() => {
    const scene = sceneRef.get();
    if (!scene || !active) return;
    scene.setModelOpacity(g.showGeometry ? g.geometryOpacity : 0);
    const edges = scene.getEdgeLines();
    if (edges) edges.visible = g.showGeometry && g.geometryWireframe;
  }, [active, g.showGeometry, g.geometryOpacity, g.geometryWireframe]);

  // No unmount cleanup, deliberately.
  //
  // This used to wipe the overlay, the clip and the model opacity when the tab
  // was left — and the Inspector unmounts a tab on every switch, so walking to
  // Figures emptied the viewport of the very field the figure is about. The
  // field belongs to the scene, not to this panel: the figure renders that
  // scene to make its section, and a reader who tabs away and back expects to
  // find the picture they set up. The overlay is cleared where it should be,
  // when there is no active field (see the rebuild effect above).

  const kind = (active?.fieldType ?? 0) as ag.AnsysFieldKind;
  const flyTo = useCallback((c: ag.Hotspot) => {
    sceneRef.get()?.frameExternalBounds(c.bboxMin, c.bboxMax);
  }, []);

  return (
    <>
      {/* ── Linked ANSYS folder ─────────────────────────────────────────── */}
      <Section title={t("resg.source")}>
        <Button variant="primary" size="md" className="w-full font-semibold gap-2" onClick={linkFolder}>
          <FolderOpen className="w-3.5 h-3.5" />
          {g.folder ? t("resg.relink_folder") : t("resg.link_folder")}
        </Button>
        {g.folder && (
          <p className="text-[9px] text-muted-foreground font-mono break-all leading-normal">{g.folder}</p>
        )}
        <p className="text-[9px] text-muted-foreground leading-normal">{t("resg.link_folder_hint")}</p>

        {g.folder && (
          <>
            <div className="flex gap-1.5">
              <Button
                variant="outline"
                size="sm"
                className="flex-1 gap-1.5"
                disabled={scanning}
                onClick={() => void doScan(g.folder!, g.scanRecursive)}
              >
                <RefreshCw className={cn("w-3 h-3", scanning && "animate-spin")} />
                {t("resg.rescan")}
              </Button>
            </div>
            <Switch
              label={t("resg.recursive")}
              hint={t("resg.recursive_hint")}
              checked={g.scanRecursive}
              onChange={(v) => setG({ scanRecursive: v })}
            />
          </>
        )}

        <Button variant="outline" size="sm" className="w-full gap-1.5" onClick={importSingleFile}>
          {t("resg.import_single")}
        </Button>

        {error && (
          <div className="flex items-start gap-2 rounded-lg border border-destructive/20 bg-destructive/5 p-2">
            <AlertTriangle className="w-3.5 h-3.5 text-destructive shrink-0 mt-0.5" />
            <p className="text-[10px] text-destructive leading-normal break-all">{error}</p>
          </div>
        )}
      </Section>

      {/* ── Have AEDT make the exports ──────────────────────────────────── */}
      {g.folder && (
        <Section title={t("resg.export_from_aedt")}>
          <p className="text-[10px] text-muted-foreground leading-normal">
            {t("resg.export_from_aedt_hint")}
          </p>

          {pyError && !pyPath && (
            <div className="flex items-start gap-2 rounded-lg border border-border/40 bg-muted/5 p-2">
              <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
              <p className="text-[9px] text-muted-foreground leading-normal whitespace-pre-wrap break-all">
                {pyError}
              </p>
            </div>
          )}

          {pyPath && (
            <>
              <Slider
                label={t("resg.export_spacing")}
                unit="mm"
                value={exportSpacing}
                min={0.02}
                max={0.4}
                step={0.005}
                digits={3}
                onChange={setExportSpacing}
              />
              <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
                {t("resg.export_spacing_hint")}
              </p>

              <Switch
                label={t("resg.export_overwrite")}
                hint={t("resg.export_overwrite_hint")}
                checked={exportOverwrite}
                onChange={setExportOverwrite}
              />

              <div className="flex gap-1.5">
                <Button
                  variant="outline"
                  size="sm"
                  className="flex-1 gap-1.5"
                  disabled={exporting}
                  onClick={() => void runExport(true)}
                >
                  {t("resg.export_check")}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  className="flex-1 gap-1.5"
                  disabled={exporting}
                  onClick={() => void runExport(false)}
                >
                  {exporting ? (
                    <RefreshCw className="w-3 h-3 animate-spin" />
                  ) : (
                    <Play className="w-3 h-3" />
                  )}
                  {t("resg.export_run")}
                </Button>
              </div>
              <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
                {t("resg.export_licence_note")}
              </p>
            </>
          )}

          {exportLog.length > 0 && (
            <div className="rounded-lg border border-border/40 bg-background/60 p-2 max-h-[200px] overflow-y-auto">
              <div className="flex items-center gap-1.5 mb-1">
                <Terminal className="w-3 h-3 text-muted-foreground" />
                <span className="text-[9px] uppercase tracking-wider text-muted-foreground">
                  {t("resg.export_log")}
                </span>
              </div>
              {exportLog.map((l, i) => (
                <p key={i} className="text-[9px] font-mono text-muted-foreground leading-tight break-all">
                  {l}
                </p>
              ))}
            </div>
          )}
        </Section>
      )}

      {/* ── Files found in the folder ───────────────────────────────────── */}
      {scan && scan.entries.length > 0 && (
        <Section title={undefined}>
          <button
            type="button"
            onClick={() => setExpandScan(!expandScan)}
            className="w-full flex items-center justify-between p-1 rounded-lg hover:bg-muted/10 transition text-left focus:outline-none"
          >
            <div className="flex items-center gap-2">
              <Layers className="w-4 h-4 shrink-0 text-primary" />
              <span className="text-[11px] font-medium text-foreground">{t("resg.found_exports")}</span>
              <span className="text-[9px] font-semibold px-1.5 py-0.5 rounded-full bg-primary/10 text-primary">
                {scan.entries.length}
              </span>
            </div>
            {expandScan ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>

          {expandScan && (
            <div className="space-y-1 max-h-[240px] overflow-y-auto">
              {scan.entries.map((e) => {
                const loaded = fields.find((f) => f.path === e.path);
                return (
                  <div
                    key={e.path}
                    className={cn(
                      "p-2 rounded-lg border transition",
                      loaded ? "border-primary/30 bg-primary/5" : "border-border/30 bg-muted/5",
                    )}
                  >
                    <div className="flex items-center gap-2">
                      <div className="flex-1 min-w-0">
                        <p className="text-[10px] font-semibold text-foreground truncate">{e.fileName}</p>
                        <p className="text-[9px] text-muted-foreground">
                          {fmtBytes(e.size)}
                          {e.dims ? ` · ${e.dims.join("×")}` : ` · ${t("resg.not_a_grid")}`}
                          {e.step ? ` · ${e.step[0]} mm` : ""}
                        </p>
                        <p className="text-[8px] text-muted-foreground/70">{fmtWhen(e.mtime)}</p>
                      </div>
                      <Button
                        variant={loaded ? "outline" : "primary"}
                        size="sm"
                        disabled={importing === e.path || !e.isGrid}
                        onClick={() => void importPath(e.path)}
                      >
                        {importing === e.path ? (
                          <RefreshCw className="w-3 h-3 animate-spin" />
                        ) : loaded ? (
                          t("resg.reimport")
                        ) : (
                          t("resg.load")
                        )}
                      </Button>
                    </div>
                    {!e.isGrid && (
                      <p className="text-[8px] text-amber-400/90 mt-1 leading-tight">{t("resg.not_a_grid_hint")}</p>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </Section>
      )}

      {/* ── Nothing found: say so, and say what to do about it ──────────── */}
      {scan && scan.entries.length === 0 && !scanning && (
        <div className="rounded-xl border border-amber-500/25 bg-amber-500/5 p-3 space-y-2">
          <div className="flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <h4 className="text-[11px] font-semibold text-amber-300">{t("resg.nothing_found")}</h4>
              <p className="text-[10px] text-muted-foreground leading-normal">
                {t("resg.nothing_found_detail", {
                  dirs: scan.dirsScanned,
                  examined: scan.examined,
                })}
              </p>
              {scan.truncated && (
                <p className="text-[10px] text-amber-300/90 leading-normal">
                  {t("resg.scan_truncated")}
                </p>
              )}
              {scan.rootIsResultsFolder && (
                <p className="text-[10px] text-amber-300/90 leading-normal">
                  {t("resg.picked_results_folder")}
                </p>
              )}
            </div>
          </div>

          {scan.projects.length > 0 && (
            <div className="rounded-lg bg-background/40 p-2 space-y-1">
              <p className="text-[10px] text-foreground/90 leading-normal">
                {t("resg.projects_but_no_exports", { n: scan.projects.length })}
              </p>
              <p className="text-[9px] text-muted-foreground font-mono break-all">
                {scan.projects.slice(0, 4).join(", ")}
                {scan.projects.length > 4 ? " …" : ""}
              </p>
            </div>
          )}

          <div className="space-y-1">
            <p className="text-[10px] font-semibold text-foreground/90">{t("resg.how_to_export")}</p>
            <ol className="text-[10px] text-muted-foreground leading-relaxed list-decimal pl-4 space-y-0.5">
              <li>{t("resg.how_to_export_1")}</li>
              <li>{t("resg.how_to_export_2")}</li>
              <li>{t("resg.how_to_export_3")}</li>
              <li>{t("resg.how_to_export_4")}</li>
            </ol>
          </div>
        </div>
      )}

      {/* ── Loaded fields ───────────────────────────────────────────────── */}
      {fields.length > 0 && (
        <Section title={t("resg.loaded_fields")}>
          <div className="space-y-1">
            {fields.map((f) => (
              <div
                key={f.id}
                onClick={() => setG({ activeId: f.id, clampMin: f.scalarMin, clampMax: f.scalarMax })}
                className={cn(
                  "flex items-center gap-2 p-2 rounded-lg border transition cursor-pointer",
                  f.id === g.activeId
                    ? "border-primary/30 bg-primary/5"
                    : "border-border/30 bg-muted/5 hover:bg-muted/10",
                )}
              >
                <div className="flex-1 min-w-0">
                  <p className="text-[10px] font-semibold text-foreground truncate">{f.fileName}</p>
                  <p className="text-[9px] text-muted-foreground">
                    {f.dims.join("×")} · {f.validCells.toLocaleString()} {t("resg.solved_nodes")}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    dropField(f.id);
                  }}
                  className="p-1 rounded hover:bg-destructive/10 text-muted-foreground hover:text-destructive transition"
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
            ))}
          </div>
        </Section>
      )}

      {!active && (
        <div className="rounded-xl border border-dashed border-border/60 bg-muted/5 p-4 text-center">
          <FolderOpen className="w-5 h-5 text-muted-foreground/40 mx-auto mb-2" />
          <h4 className="text-[11px] font-medium text-foreground/80">{t("resg.empty_title")}</h4>
          <p className="text-[10px] text-muted-foreground max-w-[220px] mx-auto mt-1 leading-normal">
            {t("resg.empty_hint")}
          </p>
        </div>
      )}

      {active && (
        <>
          {/* ── Data trust ───────────────────────────────────────────────── */}
          <Section title={t("resg.data_quality")}>
            <div className="grid grid-cols-2 gap-1">
              <Stat label={t("resg.lattice")} value={active.dims.join(" × ")} sub={`${active.step[0]} mm`} />
              <Stat
                label={t("resg.solved_nodes")}
                value={active.validCells.toLocaleString()}
                sub={`${((100 * active.validCells) / active.latticeCells).toFixed(1)} % ${t("resg.of_box")}`}
              />
              <Stat label={t("resg.conductor_volume")} value={`${active.conductorVolumeMm3.toFixed(2)} mm³`} />
              <Stat
                label={t("resg.cells_across")}
                value={`${active.cellsAcrossFeature.toFixed(0)}`}
                sub={t("resg.cells_across_sub")}
                warn={stats?.underResolved}
              />
            </div>

            {stats?.underResolved && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/5 p-2">
                <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                <p className="text-[9px] text-amber-300/90 leading-normal">
                  {t("resg.under_resolved_warning", {
                    cells: active.cellsAcrossFeature.toFixed(0),
                    step: active.step[0],
                  })}
                </p>
              </div>
            )}

            {stats && (
              <div className="grid grid-cols-2 gap-1">
                <Stat label={t("resg.median")} value={ag.fmtField(stats.percentiles[3], kind)} />
                <Stat label="p99" value={ag.fmtField(stats.percentiles[6], kind)} />
                <Stat label={t("resg.minimum")} value={ag.fmtField(stats.min, kind)} />
                <Stat label={t("resg.maximum")} value={ag.fmtField(stats.max, kind)} />
              </div>
            )}

            {stats && <VolumeShare shares={stats.shareByDecile} />}

            {current && (
              <div className="rounded-lg border border-border/40 bg-muted/5 p-2 space-y-1.5">
                <div className="flex items-center gap-1.5">
                  <Activity className="w-3.5 h-3.5 text-primary" />
                  <span className="text-[10px] font-semibold text-foreground">{t("resg.charge_balance")}</span>
                </div>
                <div className="grid grid-cols-2 gap-1">
                  <Stat label={t("resg.current_axis")} value={AXES[current.axis]} />
                  <Stat label={t("resg.total_current")} value={ag.fmtCurrent(current.totalCurrentA)} />
                </div>
                <div className="flex items-start gap-1.5">
                  {current.conservationError < 0.05 ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                  )}
                  <p className="text-[9px] text-muted-foreground leading-normal">
                    {t("resg.conservation", {
                      err: (100 * current.conservationError).toFixed(1),
                      planes: current.livePlanes,
                    })}
                  </p>
                </div>
                <p className="text-[8px] text-muted-foreground/70 leading-tight">{t("resg.conservation_hint")}</p>
              </div>
            )}
          </Section>

          {/* ── Colour scale ─────────────────────────────────────────────── */}
          <Section title={t("resg.colour_scale")}>
            <Pills
              items={COLORMAPS.map((c) => ({ key: c, label: c }))}
              value={g.colormap}
              onChange={(v) => setG({ colormap: v })}
            />
            <Switch
              label={t("resg.reverse")}
              checked={g.colormapReverse}
              onChange={(v) => setG({ colormapReverse: v })}
            />
            <Switch
              label={t("resg.log_scale")}
              hint={t("resg.log_scale_hint")}
              checked={g.logScale}
              onChange={(v) => setG({ logScale: v })}
            />
            <Pills
              label={t("resg.colour_levels")}
              cols={5}
              items={COLOUR_LEVELS.map((n) => ({
                key: n,
                label: n === 0 ? t("resg.levels_smooth") : String(n),
              }))}
              value={COLOUR_LEVELS.includes(g.colorLevels) ? g.colorLevels : 0}
              onChange={(v) => setG({ colorLevels: v })}
            />
            <p className="text-[9px] text-muted-foreground leading-normal">
              {g.colorLevels >= 2 ? t("resg.colour_levels_hint") : t("resg.levels_smooth_hint")}
            </p>
            {stats ? (
              <ColourWindow
                stats={stats}
                kind={kind}
                lo={g.clampMin}
                hi={g.clampMax}
                levels={g.colorLevels}
                colormap={g.colormap}
                reverse={g.colormapReverse}
                onChange={(lo, hi) => setG({ clampMin: lo, clampMax: hi })}
              />
            ) : (
              <p className="text-[9px] text-muted-foreground leading-normal">
                {t("resg.range_current", {
                  lo: ag.fmtField(g.clampMin, kind),
                  hi: ag.fmtField(g.clampMax, kind),
                })}
              </p>
            )}
            <Switch label={t("resg.show_legend")} checked={g.showLegend} onChange={(v) => setG({ showLegend: v })} />
          </Section>

          {/* ── Geometry ─────────────────────────────────────────────────── */}
          <Section title={t("resg.geometry")}>
            <Switch label={t("resg.show_model")} checked={g.showGeometry} onChange={(v) => setG({ showGeometry: v })} />
            <p className="text-[9px] text-muted-foreground leading-normal">
              {t("resg.show_model_hint")}
            </p>
            {/* How far apart the two bodies are. The generated scaffold is
                placed by the structure's own transform and the field sits where
                AEDT exported it; nothing has ever made those agree, so the
                honest thing is to measure the gap rather than let the viewport
                imply there is none. */}
            {g.showGeometry && parsed && (() => {
              const fc = [0, 1, 2].map((i) => (active.boundsMin[i] + active.boundsMax[i]) / 2);
              const mc = [0, 1, 2].map(
                (i) => (parsed.bounds_min[i] + parsed.bounds_max[i]) / 2,
              );
              const d = Math.hypot(fc[0] - mc[0], fc[1] - mc[1], fc[2] - mc[2]);
              const cell = Math.max(...active.step);
              if (d <= cell) return null;
              return (
                <div className="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/5 p-2">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                  <p className="text-[9px] text-amber-300/90 leading-normal">
                    {t("resg.model_offset", {
                      d: d.toFixed(2),
                      dx: (mc[0] - fc[0]).toFixed(2),
                      dy: (mc[1] - fc[1]).toFixed(2),
                      dz: (mc[2] - fc[2]).toFixed(2),
                    })}
                  </p>
                </div>
              );
            })()}
            {g.showGeometry && (
              <>
                <Slider
                  label={t("resg.model_opacity")}
                  unit={t("common.percent")}
                  value={g.geometryOpacity}
                  min={0}
                  max={1}
                  step={0.01}
                  digits={2}
                  onChange={(v) => setG({ geometryOpacity: v })}
                />
                <Switch
                  label={t("resg.wireframe")}
                  checked={g.geometryWireframe}
                  onChange={(v) => setG({ geometryWireframe: v })}
                />
              </>
            )}
          </Section>

          {/* ── The solved body ──────────────────────────────────────────── */}
          <Section title={t("resg.shell")}>
            <Switch
              label={t("resg.show_shell")}
              hint={t("resg.show_shell_hint")}
              checked={g.showShell}
              onChange={(v) => setG({ showShell: v })}
            />
            {g.showShell && (
              <>
                <Pills
                  label={t("resg.shell_style")}
                  cols={2}
                  items={[
                    { key: "ghost" as const, label: t("resg.shell_ghost") },
                    { key: "solid" as const, label: t("resg.shell_solid") },
                  ]}
                  value={g.shellStyle}
                  onChange={(v) => setG({ shellStyle: v })}
                />
                <p className="text-[9px] text-muted-foreground leading-normal">
                  {t(`resg.shell_${g.shellStyle}_hint`)}
                </p>
                <Pills
                  label={t("resg.shell_colour_source")}
                  cols={2}
                  items={[
                    { key: "fixed" as const, label: t("resg.fixed") },
                    { key: "field" as const, label: t("resg.by_field") },
                  ]}
                  value={g.shellColorSource}
                  onChange={(v) => setG({ shellColorSource: v })}
                />
                {g.shellColorSource === "fixed" ? (
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-[11px] text-muted-foreground">{t("resg.colour")}</span>
                    <input
                      type="color"
                      value={g.shellColor}
                      onChange={(e) => setG({ shellColor: e.target.value })}
                      className="w-8 h-8 rounded-lg border border-border bg-transparent cursor-pointer"
                    />
                  </div>
                ) : (
                  <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
                    {t("resg.shell_field_hint")}
                  </p>
                )}
                <Slider
                  label={t("resg.shell_opacity")}
                  unit={t("common.percent")}
                  value={g.shellOpacity}
                  min={0}
                  max={1}
                  step={0.01}
                  digits={2}
                  onChange={(v) => setG({ shellOpacity: v })}
                />
                {g.shellStyle === "ghost" && (
                  <Slider
                    label={t("resg.shell_rim")}
                    unit=""
                    value={g.shellRim}
                    min={0}
                    max={1}
                    step={0.01}
                    digits={2}
                    onChange={(v) => setG({ shellRim: v })}
                  />
                )}
                <Slider
                  label={t("resg.shell_detail")}
                  unit=""
                  value={g.shellBudgetTris}
                  min={20000}
                  max={2000000}
                  step={20000}
                  digits={0}
                  onChange={(v) => setG({ shellBudgetTris: v })}
                />
                <Slider
                  label={t("resg.shell_smooth")}
                  unit=""
                  value={g.shellSmooth}
                  min={0}
                  max={12}
                  step={1}
                  digits={0}
                  onChange={(v) => setG({ shellSmooth: v })}
                />
                <div className="pt-1 border-t border-border/30 space-y-1.5">
                  <span className="text-[9px] uppercase tracking-wider text-muted-foreground">
                    {t("resg.step_section")}
                  </span>
                  <p className="text-[9px] text-muted-foreground leading-normal">
                    {t("resg.step_hint")}
                  </p>
                  <Pills
                    label={t("resg.step_quality")}
                    cols={4}
                    items={STEP_TOLERANCES.map((v) => ({
                      key: v,
                      label: v === 0 ? t("resg.step_quality_auto") : `${v}`,
                    }))}
                    value={STEP_TOLERANCES.includes(g.stepChordTol) ? g.stepChordTol : 0}
                    onChange={(v) => setG({ stepChordTol: v })}
                  />
                  <p className="text-[9px] text-muted-foreground leading-normal">
                    {t("resg.step_quality_hint")}
                  </p>
                  <div className="flex gap-1.5">
                    <Button
                      variant="outline"
                      size="sm"
                      className="flex-1"
                      disabled={stepBusy}
                      onClick={() => void loadStepBody(stepScale, false)}
                    >
                      {stepBusy ? <RefreshCw className="w-3 h-3 animate-spin" /> : null}
                      {stepPath ? t("resg.step_reload") : t("resg.step_load")}
                    </Button>
                    {stepBody && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setStepBody(null);
                          setStepPath(null);
                          setStepRecord(null);
                          // Clear the shared copy too, or the next remount
                          // brings the body straight back.
                          ansysBodyRef.setLoaded(active.id, null);
                        }}
                      >
                        {t("resg.step_clear")}
                      </Button>
                    )}
                  </div>
                  {stepPath && (
                    <p className="text-[8px] text-muted-foreground font-mono break-all">
                      {stepPath.split(/[\\/]/).pop()}
                    </p>
                  )}
                  {stepBody && (
                    <div
                      className={cn(
                        "rounded-lg border p-2 space-y-1",
                        stepBody.report.accepted
                          ? "border-emerald-500/25 bg-emerald-500/5"
                          : "border-amber-500/25 bg-amber-500/5",
                      )}
                    >
                      <div className="flex items-start gap-1.5">
                        {stepBody.report.accepted ? (
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                        ) : (
                          <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                        )}
                        <p className="text-[9px] text-muted-foreground leading-normal">
                          {stepBody.report.verdict}
                        </p>
                      </div>
                      <p className="text-[8px] text-muted-foreground/80 leading-tight">
                        {t("resg.step_numbers", {
                          on: (stepBody.report.onSurface * 100).toFixed(0),
                          out: (stepBody.report.outside * 100).toFixed(0),
                          deep: (stepBody.report.inside * 100).toFixed(0),
                          tris: stepBody.report.triangles.toLocaleString(),
                        })}
                      </p>
                      <p className="text-[8px] text-muted-foreground/80 leading-tight">
                        {t("resg.step_cost", {
                          tol: stepBody.report.chordTolMm,
                          secs: (stepBody.report.importMs / 1000).toFixed(1),
                        })}
                      </p>
                      {/* How the file was read, separately from whether it lines
                          up: a body that only partly imported is worth knowing
                          about before it is trusted as the solved shape. */}
                      {stepBody.report.import && (
                        <div className="border-t border-border/40 pt-1 space-y-0.5">
                          <p className="text-[8px] text-muted-foreground/80 leading-tight">
                            {t("resg.step_import", {
                              meshed: stepBody.report.import.facesMeshed.toLocaleString(),
                              total: stepBody.report.import.facesTotal.toLocaleString(),
                              solids: stepBody.report.import.solids,
                              tris: stepBody.report.import.triangles.toLocaleString(),
                              unit: stepBody.report.import.lengthScaleMm,
                            })}
                          </p>
                          <p
                            className={cn(
                              "text-[8px] leading-tight",
                              stepBody.report.import.openEdges === 0
                                ? "text-emerald-400/80"
                                : "text-amber-400/90",
                            )}
                          >
                            {stepBody.report.import.openEdges === 0
                              ? t("resg.step_closed")
                              : t("resg.step_gaps", {
                                  open: stepBody.report.import.openEdges.toLocaleString(),
                                })}
                          </p>
                          {stepBody.report.import.facesFailed > 0 && (
                            <div className="text-[8px] text-amber-400/90 leading-tight">
                              <p>
                                {t("resg.step_refused", {
                                  n: stepBody.report.import.facesFailed.toLocaleString(),
                                })}
                              </p>
                              <ul className="list-disc pl-3">
                                {stepBody.report.import.failures.slice(0, 4).map((f) => (
                                  <li key={f}>{f}</li>
                                ))}
                              </ul>
                            </div>
                          )}
                          {stepBody.report.import.warnings.map((w) => (
                            <p key={w} className="text-[8px] text-muted-foreground/70 leading-tight">
                              {w}
                            </p>
                          ))}
                        </div>
                      )}
                      {!stepBody.report.accepted && stepBody.report.suggestedScale != null && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="w-full"
                          onClick={() => {
                            const sc = stepBody.report.suggestedScale!;
                            setStepScale(sc);
                            void loadStepBody(sc, false);
                          }}
                        >
                          {t("resg.step_try_scale", { scale: stepBody.report.suggestedScale })}
                        </Button>
                      )}
                      {!stepBody.report.accepted && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="w-full text-amber-400"
                          onClick={() => void loadStepBody(stepScale, true)}
                        >
                          {t("resg.step_force")}
                        </Button>
                      )}
                    </div>
                  )}
                </div>

                {shellMeta && (
                  <>
                    <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
                      {t("resg.shell_report", {
                        tris: shellMeta.triangleCount.toLocaleString(),
                        cell: shellMeta.cellMm.toFixed(2),
                        shift: shellMeta.maxShiftMm.toFixed(3),
                      })}
                    </p>
                    {/* The number that decides whether a junction is a junction
                        or a blob. The extraction lattice is the export's own
                        divided by the stride, so how many of its cells span a
                        filament follows straight from the two. */}
                    {(() => {
                      const across =
                        active.cellsAcrossFeature / Math.max(1, shellMeta.stride);
                      return (
                        <p
                          className={cn(
                            "text-[9px] -mt-1 leading-normal",
                            across < 4 ? "text-amber-300/90" : "text-muted-foreground",
                          )}
                        >
                          {t(across < 4 ? "resg.shell_coarse" : "resg.shell_across", {
                            n: across.toFixed(1),
                          })}
                        </p>
                      );
                    })()}
                  </>
                )}
              </>
            )}
          </Section>

          {/* ── Vector glyphs ────────────────────────────────────────────── */}
          {active.hasVectors && (
            <Section title={t("resg.vectors")}>
              <Switch
                label={t("resg.show_vectors")}
                hint={t("resg.show_vectors_hint")}
                checked={g.showGlyphs}
                onChange={(v) => setG({ showGlyphs: v })}
              />
              {g.showGlyphs && (
                <>
                  <Button
                    variant="outline"
                    size="sm"
                    className="w-full"
                    onClick={() => setG(AEDT_PRESET)}
                  >
                    {t("resg.aedt_preset")}
                  </Button>
                  <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
                    {t("resg.aedt_preset_hint")}
                  </p>

                  <Pills
                    label={t("resg.placement")}
                    cols={3}
                    items={PLACEMENTS.map((m) => ({ key: m, label: t(`resg.place_${m}`) }))}
                    value={g.glyphPlacement}
                    onChange={(v) => setG({ glyphPlacement: v })}
                  />
                  <p className="text-[9px] text-muted-foreground leading-normal">
                    {t(`resg.place_${g.glyphPlacement}_hint`)}
                  </p>

                  {g.glyphPlacement === "poisson_weighted" && (
                    <>
                      <Pills
                        label={t("resg.weight_by")}
                        cols={2}
                        items={DERIVED.filter((d) => d !== "alignment").map((d) => ({
                          key: d,
                          label: t(`resg.field_${d}`),
                        }))}
                        value={g.glyphWeightBy}
                        onChange={(v) => setG({ glyphWeightBy: v })}
                      />
                      <div className="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/5 p-2">
                        <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                        <p className="text-[9px] text-amber-300/90 leading-normal">
                          {t("resg.weighted_warning")}
                        </p>
                      </div>
                    </>
                  )}

                  <Pills
                    label={t("resg.glyph_style")}
                    cols={3}
                    items={GLYPH_STYLES.map((s) => ({ key: s, label: t(`resg.style_${s}`) }))}
                    value={g.glyphStyle}
                    onChange={(v) => setG({ glyphStyle: v })}
                  />
                  <p className="text-[9px] text-muted-foreground leading-normal">
                    {t(`resg.style_${g.glyphStyle}_hint`)}
                  </p>
                  {g.glyphStyle === "arrow" && g.glyphBudget > ARROW_STYLE_CEILING && (
                    <div className="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/5 p-2">
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                      <p className="text-[9px] text-amber-300/90 leading-normal">
                        {t("resg.arrow_ceiling", {
                          n: ARROW_STYLE_CEILING.toLocaleString(),
                          tris: Math.round((g.glyphBudget * GLYPH_TRIANGLES.arrow) / 1e6),
                        })}
                      </p>
                    </div>
                  )}

                  {g.glyphStyle === "flat" && (
                    <>
                      <Slider
                        label={t("resg.flat_head_length")}
                        unit=""
                        value={g.flatHeadLength}
                        min={0.1}
                        max={0.6}
                        step={0.01}
                        digits={2}
                        onChange={(v) => setG({ flatHeadLength: v })}
                      />
                      <Slider
                        label={t("resg.flat_head_width")}
                        unit=""
                        value={g.flatHeadWidth}
                        min={0.04}
                        max={0.4}
                        step={0.005}
                        digits={3}
                        onChange={(v) => setG({ flatHeadWidth: v })}
                      />
                      <Slider
                        label={t("resg.flat_shaft_width")}
                        unit=""
                        value={g.flatShaftWidth}
                        min={0}
                        max={0.15}
                        step={0.005}
                        digits={3}
                        onChange={(v) => setG({ flatShaftWidth: v })}
                      />
                      <Slider
                        label={t("resg.flat_min_shaft_px")}
                        unit="px"
                        value={g.flatMinShaftPx}
                        min={0}
                        max={4}
                        step={0.25}
                        digits={2}
                        onChange={(v) => setG({ flatMinShaftPx: v })}
                      />
                      <Slider
                        label={t("resg.flat_tail_fade")}
                        unit={t("common.percent")}
                        value={g.flatTailFade}
                        min={0}
                        max={1}
                        step={0.05}
                        digits={2}
                        onChange={(v) => setG({ flatTailFade: v })}
                      />
                      <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
                        {t("resg.flat_tail_fade_hint")}
                      </p>
                      <Pills
                        label={t("resg.flat_anchor")}
                        cols={3}
                        items={ARROW_ANCHORS.map((a) => ({ key: a, label: t(`resg.anchor_${a}`) }))}
                        value={g.flatAnchor}
                        onChange={(v) => setG({ flatAnchor: v })}
                      />
                    </>
                  )}

                  {g.glyphPlacement !== "lattice" && (
                    <Pills
                      label={t("resg.density_mode")}
                      cols={2}
                      items={[
                        { key: "budget" as const, label: t("resg.density_budget") },
                        { key: "spacing" as const, label: t("resg.density_spacing") },
                      ]}
                      value={g.glyphDensityMode}
                      onChange={(v) => setG({ glyphDensityMode: v })}
                    />
                  )}
                  {g.glyphDensityMode === "spacing" && g.glyphPlacement !== "lattice" && (
                    <>
                      <Slider
                        label={t("resg.glyph_spacing")}
                        unit={t("common.mm")}
                        value={g.glyphSpacingMm}
                        min={0.05}
                        max={3}
                        step={0.005}
                        digits={3}
                        onChange={(v) => setG({ glyphSpacingMm: v })}
                      />
                      <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
                        {t("resg.glyph_spacing_hint")}
                      </p>
                    </>
                  )}
                  <Slider
                    label={
                      g.glyphDensityMode === "spacing" && g.glyphPlacement !== "lattice"
                        ? t("resg.glyph_budget_cap")
                        : t("resg.glyph_budget")
                    }
                    unit=""
                    value={g.glyphBudget}
                    min={500}
                    max={5000000}
                    step={500}
                    digits={0}
                    onChange={(v) => setG({ glyphBudget: v, glyphStride: null })}
                  />
                  {glyphMeta && (
                    <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
                      {glyphMeta.stride > 0
                        ? t("resg.glyph_sampling", {
                            count: glyphMeta.count.toLocaleString(),
                            stride: glyphMeta.stride,
                            cube: glyphMeta.stride ** 3,
                            total: glyphMeta.totalValid.toLocaleString(),
                            spacing: glyphMeta.sampleSpacing.toFixed(3),
                          })
                        : t("resg.glyph_sampling_poisson", {
                            count: glyphMeta.count.toLocaleString(),
                            total: glyphMeta.totalValid.toLocaleString(),
                            spacing: glyphMeta.sampleSpacing.toFixed(3),
                          })}
                    </p>
                  )}
                  {/* The reason a field of arrows comes out in ranks.
                      Blue noise can only decorrelate positions it has room to
                      move: once the spacing approaches the export's own cell,
                      every valid cell has to take a point and the lattice shows
                      through whatever the placement is set to. Clusters need
                      room between them, and that is a density decision, not a
                      style one. */}
                  {glyphMeta && g.glyphPlacement !== "lattice" && (() => {
                    const cell = Math.max(...active.step);
                    const ratio = glyphMeta.sampleSpacing / (cell || 1);
                    if (ratio > 2.5) return null;
                    return (
                      <div className="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/5 p-2">
                        <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                        <p className="text-[9px] text-amber-300/90 leading-normal">
                          {t("resg.spacing_at_lattice", {
                            spacing: glyphMeta.sampleSpacing.toFixed(3),
                            cell: cell.toFixed(3),
                            ratio: ratio.toFixed(1),
                          })}
                        </p>
                      </div>
                    );
                  })()}
                  {/* What the density means, in the terms the plot is judged
                      in. A spacing is a spacing in three dimensions, and a
                      solver's own figure is a plot on a plane: the same number
                      buys a few hundred arrows in one and tens of thousands in
                      the other. Saying which of the two this is, and how many
                      arrows per square millimetre it works out at, is the
                      difference between a number that can be copied from a
                      published figure and one that only looks as if it can. */}
                  {glyphMeta && (
                    <p className="text-[9px] text-muted-foreground leading-normal">
                      {(() => {
                        const onPlane = g.showSlice && g.glyphsFollowSlice;
                        const r = glyphMeta.sampleSpacing || 1;
                        if (onPlane) {
                          const perMm2 = 0.7 / (r * r);
                          return t("resg.density_plane", {
                            spacing: r.toFixed(3),
                            per: perMm2.toFixed(0),
                          });
                        }
                        const perMm3 = 0.5 / (r * r * r);
                        return t("resg.density_volume", {
                          spacing: r.toFixed(3),
                          per: perMm3.toFixed(1),
                        });
                      })()}
                    </p>
                  )}
                  {glyphMeta && g.glyphPlacement === "poisson" && (
                    <p className="text-[9px] text-muted-foreground leading-normal">
                      {t("resg.poisson_is_uniform")}
                    </p>
                  )}
                  {glyphMeta &&
                    g.glyphDensityMode === "spacing" &&
                    g.glyphPlacement !== "lattice" &&
                    glyphMeta.count >= Math.round(g.glyphBudget) && (
                      <div className="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/5 p-2">
                        <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                        <p className="text-[9px] text-amber-300/90 leading-normal">
                          {t("resg.spacing_capped", {
                            n: Math.round(g.glyphBudget).toLocaleString(),
                          })}
                        </p>
                      </div>
                    )}
                  <Slider
                    label={t("resg.glyph_length")}
                    unit="×"
                    value={g.glyphLengthScale}
                    min={0.1}
                    max={3}
                    step={0.05}
                    digits={2}
                    onChange={(v) => setG({ glyphLengthScale: v })}
                  />
                  <Pills
                    label={t("resg.length_mode")}
                    cols={4}
                    items={LENGTH_MODES.map((m) => ({ key: m, label: t(`resg.len_${m}`) }))}
                    value={g.glyphLengthMode}
                    onChange={(v) => setG({ glyphLengthMode: v })}
                  />
                  <p className="text-[9px] text-muted-foreground leading-normal">
                    {t(`resg.len_${g.glyphLengthMode}_hint`)}
                  </p>
                  {g.glyphStyle === "arrow" && (
                    <>
                      <Slider
                        label={t("resg.glyph_thickness")}
                        unit="×"
                        value={g.glyphThickness}
                        min={0.2}
                        max={4}
                        step={0.1}
                        digits={1}
                        onChange={(v) => setG({ glyphThickness: v })}
                      />
                      <Slider
                        label={t("resg.glyph_head")}
                        unit=""
                        value={g.glyphHeadSize}
                        min={0.1}
                        max={0.6}
                        step={0.01}
                        digits={2}
                        onChange={(v) => setG({ glyphHeadSize: v })}
                      />
                    </>
                  )}
                  <Slider
                    label={t("resg.glyph_min_magnitude")}
                    unit={t("common.percent")}
                    value={g.glyphMinMagnitudePct}
                    min={0}
                    max={95}
                    step={1}
                    digits={0}
                    onChange={(v) => setG({ glyphMinMagnitudePct: v })}
                  />
                  <Pills
                    label={t("resg.glyph_colour")}
                    items={[
                      { key: "magnitude" as const, label: t("resg.by_field") },
                      { key: "direction" as const, label: t("resg.by_direction") },
                      { key: "fixed" as const, label: t("resg.fixed") },
                    ]}
                    value={g.glyphColorMode}
                    onChange={(v) => setG({ glyphColorMode: v })}
                  />
                  {g.glyphColorMode === "magnitude" && (
                    <>
                      <Pills
                        label={t("resg.colour_field")}
                        cols={3}
                        items={DERIVED.map((d) => ({ key: d, label: t(`resg.field_${d}`) }))}
                        value={g.glyphColorBy}
                        onChange={(v) => setG({ glyphColorBy: v })}
                      />
                      <p className="text-[9px] text-muted-foreground leading-normal">
                        {t(`resg.field_${g.glyphColorBy}_hint`)}
                      </p>
                      {glyphMeta && (
                        <p className="text-[9px] text-muted-foreground leading-normal">
                          {t("resg.colour_field_range", {
                            label: glyphMeta.color.label,
                            unit: glyphMeta.color.unit || "—",
                            p50: glyphMeta.color.p50.toPrecision(3),
                            p99: glyphMeta.color.p99.toPrecision(3),
                            defined: (
                              (100 * glyphMeta.color.defined) /
                              Math.max(1, glyphMeta.color.defined + glyphMeta.color.undefined)
                            ).toFixed(0),
                          })}
                        </p>
                      )}
                      {g.glyphColorBy === "magnitude" ? (
                        <p className="text-[9px] text-muted-foreground leading-normal">
                          {t("resg.glyph_uses_scale")}
                        </p>
                      ) : (
                        <Pills
                          label={t("resg.contrast")}
                          cols={3}
                          items={[
                            { key: 95, label: "p95" },
                            { key: 99, label: "p99" },
                            { key: 100, label: t("resg.contrast_max") },
                          ]}
                          value={g.glyphContrastPct}
                          onChange={(v) => setG({ glyphContrastPct: v })}
                        />
                      )}
                      <Slider
                        label={t("resg.hide_below_percentile")}
                        unit="%"
                        value={g.glyphMinColorPct}
                        min={0}
                        max={99}
                        step={1}
                        digits={0}
                        onChange={(v) => setG({ glyphMinColorPct: v })}
                      />
                      <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
                        {t("resg.hide_below_percentile_hint")}
                      </p>
                    </>
                  )}
                  {g.glyphColorMode === "fixed" && (
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[11px] text-muted-foreground">{t("resg.colour")}</span>
                      <input
                        type="color"
                        value={g.glyphColor}
                        onChange={(e) => setG({ glyphColor: e.target.value })}
                        className="w-8 h-8 rounded-lg border border-border bg-transparent cursor-pointer"
                      />
                    </div>
                  )}
                  {g.showSlice && (
                    <Switch
                      label={t("resg.glyphs_follow_slice")}
                      hint={t("resg.glyphs_follow_slice_hint")}
                      checked={g.glyphsFollowSlice}
                      onChange={(v) => setG({ glyphsFollowSlice: v })}
                    />
                  )}
                </>
              )}
            </Section>
          )}

          {/* ── Streamlines ──────────────────────────────────────────────── */}
          {active.hasVectors && (
            <Section title={t("resg.streamlines")}>
              <Switch
                label={t("resg.show_streamlines")}
                hint={t("resg.show_streamlines_hint")}
                checked={g.showStreamlines}
                onChange={(v) => setG({ showStreamlines: v })}
              />
              {g.showStreamlines && (
                <>
                  <Pills
                    label={t("resg.seeding")}
                    cols={2}
                    items={SEED_MODES.map((m) => ({ key: m, label: t(`resg.seed_${m}`) }))}
                    value={g.seedMode}
                    onChange={(v) => setG({ seedMode: v })}
                  />
                  <p className="text-[9px] text-muted-foreground leading-normal">{t(`resg.seed_${g.seedMode}_hint`)}</p>
                  {g.seedMode === "magnitude" && (
                    <div className="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/5 p-2">
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                      <p className="text-[9px] text-amber-300/90 leading-normal">{t("resg.biased_warning")}</p>
                    </div>
                  )}
                  <Slider
                    label={t("resg.seed_count")}
                    unit=""
                    value={g.seedCount}
                    min={10}
                    max={20000}
                    step={10}
                    digits={0}
                    onChange={(v) => setG({ seedCount: v })}
                  />
                  {streamMeta && (
                    <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
                      {t("resg.stream_report", {
                        lines: streamMeta.lineCount.toLocaleString(),
                        points: streamMeta.pointCount.toLocaleString(),
                        step: streamMeta.stepMm.toFixed(3),
                      })}
                      {streamBuild?.reduced && (
                        <>
                          {" "}
                          <span className="text-amber-400">
                            {t("resg.stream_reduced", {
                              drawn: streamBuild.linesDrawn.toLocaleString(),
                              asked: streamBuild.linesRequested.toLocaleString(),
                            })}
                          </span>
                        </>
                      )}
                      {streamMeta.truncated > 0 && (
                        <>
                          {" "}
                          <span className="text-amber-400">
                            {t("resg.stream_truncated", { n: streamMeta.truncated })}
                          </span>
                        </>
                      )}
                    </p>
                  )}
                  <Slider
                    label={t("resg.max_length")}
                    unit="mm"
                    value={g.maxLengthMm}
                    min={1}
                    max={400}
                    step={1}
                    digits={0}
                    onChange={(v) => setG({ maxLengthMm: v })}
                  />
                  <Slider
                    label={t("resg.step_frac")}
                    unit="× h"
                    value={g.stepFrac}
                    min={0.05}
                    max={1}
                    step={0.05}
                    digits={2}
                    onChange={(v) => setG({ stepFrac: v })}
                  />
                  <Switch
                    label={t("resg.bidirectional")}
                    hint={t("resg.bidirectional_hint")}
                    checked={g.bidirectional}
                    onChange={(v) => setG({ bidirectional: v })}
                  />
                  <Slider
                    label={t("resg.stream_min_magnitude")}
                    unit={t("common.percent")}
                    value={g.streamMinMagnitudePct}
                    min={0}
                    max={50}
                    step={1}
                    digits={0}
                    onChange={(v) => setG({ streamMinMagnitudePct: v })}
                  />
                  <Slider
                    label={t("resg.tube_radius")}
                    unit="×"
                    value={g.streamRadiusScale}
                    min={0.2}
                    max={4}
                    step={0.1}
                    digits={1}
                    onChange={(v) => setG({ streamRadiusScale: v })}
                  />
                  <Pills
                    label={t("resg.stream_colour")}
                    cols={2}
                    items={[
                      { key: "magnitude" as const, label: t("resg.by_magnitude") },
                      { key: "fixed" as const, label: t("resg.fixed") },
                    ]}
                    value={g.streamColorMode}
                    onChange={(v) => setG({ streamColorMode: v })}
                  />
                  {g.streamColorMode === "fixed" && (
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[11px] text-muted-foreground">{t("resg.colour")}</span>
                      <input
                        type="color"
                        value={g.streamColor}
                        onChange={(e) => setG({ streamColor: e.target.value })}
                        className="w-8 h-8 rounded-lg border border-border bg-transparent cursor-pointer"
                      />
                    </div>
                  )}
                  <Switch
                    label={t("resg.animate")}
                    hint={t("resg.animate_hint")}
                    checked={g.streamAnimate}
                    onChange={(v) => setG({ streamAnimate: v })}
                  />
                </>
              )}
            </Section>
          )}

          {/* ── Slice ────────────────────────────────────────────────────── */}
          <Section title={t("resg.slice")}>
            <Switch
              label={t("resg.show_slice")}
              hint={t("resg.show_slice_hint")}
              checked={g.showSlice}
              onChange={(v) => setG({ showSlice: v })}
            />
            {g.showSlice && (
              <>
                <Switch
                  label={t("resg.slice_as_image")}
                  hint={t("resg.slice_as_image_hint")}
                  checked={g.sliceAsImage}
                  onChange={(v) => setG({ sliceAsImage: v })}
                />
                <Pills
                  label={t("resg.slice_axis")}
                  items={AXES.map((a, i) => ({ key: i as 0 | 1 | 2, label: a }))}
                  value={g.sliceAxis}
                  onChange={(v) => setG({ sliceAxis: v })}
                />
                <Slider
                  label={t("resg.slice_position")}
                  unit={t("common.percent")}
                  value={g.slicePos}
                  min={0}
                  max={1}
                  step={0.005}
                  digits={3}
                  onChange={(v) => setG({ slicePos: v })}
                />
                <Slider
                  label={t("resg.slice_refine")}
                  unit="×"
                  value={g.sliceRefine}
                  min={1}
                  max={6}
                  step={1}
                  digits={0}
                  onChange={(v) => setG({ sliceRefine: v })}
                />
                <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">{t("resg.slice_refine_hint")}</p>
                <Switch
                  label={t("resg.slice_clips_model")}
                  checked={g.sliceClipsModel}
                  onChange={(v) => setG({ sliceClipsModel: v })}
                />
              </>
            )}
          </Section>

          {/* ── Hotspots ─────────────────────────────────────────────────── */}
          <Section title={t("resg.hotspots")}>
            <Switch
              label={t("resg.show_hotspots")}
              hint={t("resg.show_hotspots_hint")}
              checked={g.showHotspots}
              onChange={(v) => setG({ showHotspots: v })}
            />
            {g.showHotspots && (
              <>
                <Slider
                  label={t("resg.hotspot_percentile")}
                  unit="%"
                  value={g.hotspotPercentile}
                  min={50}
                  max={99.9}
                  step={0.1}
                  digits={1}
                  onChange={(v) => setG({ hotspotPercentile: v })}
                />
                <Slider
                  label={t("resg.hotspot_min_volume")}
                  unit="mm³"
                  value={g.hotspotMinVolumeMm3}
                  min={0}
                  max={0.05}
                  step={0.0005}
                  digits={4}
                  onChange={(v) => setG({ hotspotMinVolumeMm3: v })}
                />
                <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
                  {t("resg.hotspot_min_volume_hint", {
                    cells: Math.max(
                      1,
                      Math.round(
                        g.hotspotMinVolumeMm3 / (active.step[0] * active.step[1] * active.step[2]),
                      ),
                    ).toLocaleString(),
                  })}
                </p>

                {hotspots && (
                  <>
                    <div className="grid grid-cols-2 gap-1">
                      <Stat label={t("resg.threshold")} value={ag.fmtField(hotspots.threshold, kind)} />
                      <Stat
                        label={t("resg.clusters")}
                        value={`${hotspots.clusterCount}`}
                        sub={t("resg.clusters_found", { n: hotspots.clustersFound })}
                      />
                    </div>
                    <div className="space-y-1 max-h-[260px] overflow-y-auto">
                      {hotspots.clusters.map((c, i) => (
                        <button
                          key={i}
                          type="button"
                          onClick={() => flyTo(c)}
                          className="w-full text-left p-2 rounded-lg border border-border/30 bg-muted/5 hover:bg-muted/15 transition focus:outline-none"
                        >
                          <div className="flex items-center gap-1.5">
                            <Flame className="w-3 h-3 text-orange-400 shrink-0" />
                            <span className="text-[10px] font-semibold text-foreground">
                              #{i + 1} · {c.concentration.toFixed(2)}× {t("resg.the_mean")}
                            </span>
                            <Crosshair className="w-3 h-3 ml-auto text-muted-foreground" />
                          </div>
                          <p className="text-[9px] text-muted-foreground mt-0.5">
                            {c.volumeMm3.toFixed(4)} mm³ · {t("resg.peak")} {ag.fmtField(c.peak, kind, 2)}
                          </p>
                          <p className="text-[8px] text-muted-foreground/70 font-mono">
                            [{c.centroid.map((v) => v.toFixed(2)).join(", ")}]
                          </p>
                        </button>
                      ))}
                    </div>
                    {hotspots.clustersFound > hotspots.clusterCount * 4 && (
                      <p className="text-[8px] text-amber-400/80 leading-tight">{t("resg.speckle_warning")}</p>
                    )}
                  </>
                )}
              </>
            )}
          </Section>

          {busy && (
            <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
              <RefreshCw className="w-3 h-3 animate-spin" />
              {t(`resg.busy_${busy}`)}
            </div>
          )}

          <Button
            variant="outline"
            size="md"
            className="w-full gap-2 text-destructive hover:text-destructive"
            onClick={() => {
              fields.forEach((f) => void ag.releaseGrid(f.id).catch(() => {}));
              resetGrid();
            }}
          >
            <Trash2 className="w-3.5 h-3.5" />
            {t("resg.clear_all")}
          </Button>
        </>
      )}

      {/* ── How to read this ─────────────────────────────────────────────── */}
      <Section title={t("resg.about_title")}>
        <div className="space-y-2.5 text-[11px] leading-relaxed text-muted-foreground">
          <div className="flex gap-2">
            <Info className="w-4 h-4 text-primary shrink-0 mt-0.5" />
            <p>{t("resg.about_1")}</p>
          </div>
          <div className="flex gap-2">
            <Gauge className="w-4 h-4 text-muted-foreground/60 shrink-0 mt-0.5" />
            <p>{t("resg.about_2")}</p>
          </div>
          <div className="flex gap-2">
            <Flame className="w-4 h-4 text-muted-foreground/60 shrink-0 mt-0.5" />
            <p>{t("resg.about_3")}</p>
          </div>
        </div>
      </Section>
    </>
  );
}
