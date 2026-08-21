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
import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { Switch } from "@/components/ui/Toggle";
import { Button } from "@/components/ui/Button";
import { useApp } from "@/store";
import { cn } from "@/lib/utils";
import { sceneRef } from "@/lib/sceneRef";
import * as ag from "@/lib/ansysGrid";
import {
  buildGlyphs,
  buildStreamlines,
  buildSlicePlane,
  buildHotspotMarkers,
  buildConductorShell,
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
} from "lucide-react";
import type { ColormapPreset } from "@/lib/types";

const COLORMAPS: ColormapPreset[] = ["turbo", "viridis", "cividis", "plasma", "coolwarm", "jet", "rainbow"];
const AXES = ["X", "Y", "Z"] as const;
const SEED_MODES: ag.SeedMode[] = ["uniform", "magnitude", "cross_layer", "rake"];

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
  const g = useApp((s) => s.ansysGrid);
  const setG = useApp((s) => s.setAnsysGrid);
  const fields = useApp((s) => s.ansysFields);
  const addField = useApp((s) => s.addAnsysField);
  const removeField = useApp((s) => s.removeAnsysField);
  const resetGrid = useApp((s) => s.resetAnsysGrid);

  const [scan, setScan] = useState<ag.ScanEntry[]>([]);
  const [scanning, setScanning] = useState(false);
  const [importing, setImporting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expandScan, setExpandScan] = useState(true);

  const [stats, setStats] = useState<ag.FieldStats | null>(null);
  const [current, setCurrent] = useState<ag.CurrentSummary | null>(null);
  const [glyphMeta, setGlyphMeta] = useState<ag.GlyphMeta | null>(null);
  const [streamMeta, setStreamMeta] = useState<ag.StreamlineMeta | null>(null);
  const [hotspots, setHotspots] = useState<ag.HotspotReport | null>(null);
  const [shellMeta, setShellMeta] = useState<ag.SurfaceMeta | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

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

  // ── Folder linking ───────────────────────────────────────────────────────

  const doScan = useCallback(
    async (folder: string, recursive: boolean) => {
      setScanning(true);
      setError(null);
      try {
        setScan(await ag.scanFolder(folder, recursive));
      } catch (e) {
        setError(String(e));
        setScan([]);
      } finally {
        setScanning(false);
      }
    },
    [],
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

      try {
        const sliceWorld =
          active.boundsMin[g.sliceAxis] +
          (active.boundsMax[g.sliceAxis] - active.boundsMin[g.sliceAxis]) * g.slicePos;

        if (g.showShell) {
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

        if (g.showGlyphs && active.hasVectors) {
          const clipAxis = g.showSlice && g.glyphsFollowSlice ? g.sliceAxis : null;
          const clipPos = g.showSlice && g.glyphsFollowSlice ? sliceWorld : null;
          const clipThickness =
            g.showSlice && g.glyphsFollowSlice ? Math.max(...active.step) * 2 : null;
          const data = await cached(
            `glyphs|${active.id}|${Math.round(g.glyphBudget)}|${g.glyphStride}|${g.glyphMinMagnitudePct}|${clipAxis}|${clipPos}|${clipThickness}`,
            () =>
              ag.glyphs(active.id, {
                budget: Math.round(g.glyphBudget),
                stride: g.glyphStride,
                minMagnitudeFrac: g.glyphMinMagnitudePct / 100,
                clipAxis,
                clipPos,
                clipThickness,
              }),
          );
          if (cancelled || req !== reqRef.current) return;
          setGlyphMeta(data.meta);
          const mesh = buildGlyphs(data, {
            ...colorOpts,
            lengthScale: g.glyphLengthScale,
            normalize: g.glyphNormalize,
            thicknessScale: g.glyphThickness,
            headSize: g.glyphHeadSize,
            colorMode: g.glyphColorMode,
            fixedColor: g.glyphColor,
          });
          if (mesh) group.add(mesh);
        } else {
          setGlyphMeta(null);
        }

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
          }
        } else {
          setStreamMeta(null);
        }

        if (g.showSlice) {
          const data = await cached(
            `slice|${active.id}|${g.sliceAxis}|${sliceWorld}|${g.sliceRefine}`,
            () => ag.slice(active.id, g.sliceAxis, sliceWorld, g.sliceRefine),
          );
          if (cancelled || req !== reqRef.current) return;
          const plane = buildSlicePlane(data, colorOpts);
          if (plane) group.add(plane);
        }

        if (g.showHotspots) {
          const rep = await cached(
            `hot|${active.id}|${g.hotspotPercentile}|${Math.round(g.hotspotMinCells)}|${Math.round(g.hotspotLimit)}`,
            () =>
              ag.hotspots(active.id, {
                percentile: g.hotspotPercentile,
                threshold: null,
                minCells: Math.round(g.hotspotMinCells),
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

        if (cancelled || req !== reqRef.current) return;
        scene.setAnsysOverlay(group);
        scene.setAnsysFlow(flow);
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
    g.colormap, g.colormapReverse, g.clampMin, g.clampMax, g.logScale,
    g.showShell, g.shellStyle, g.shellColorSource, g.shellColor, g.shellOpacity,
    g.shellRim, g.shellBudgetTris, g.shellSmooth,
    g.showGlyphs, g.glyphBudget, g.glyphStride, g.glyphLengthScale, g.glyphNormalize,
    g.glyphThickness, g.glyphHeadSize, g.glyphMinMagnitudePct, g.glyphColorMode, g.glyphColor,
    g.glyphsFollowSlice,
    g.showStreamlines, g.seedMode, g.seedCount, g.maxLengthMm, g.stepFrac, g.bidirectional,
    g.streamMinMagnitudePct, g.streamRadiusScale, g.streamColorMode, g.streamColor, g.streamAnimate,
    g.showSlice, g.sliceAxis, g.slicePos, g.sliceRefine, g.sliceClipsModel,
    g.showHotspots, g.hotspotPercentile, g.hotspotMinCells, g.hotspotLimit,
  ]);

  // Model fade, so the field is visible through the scaffold.
  useEffect(() => {
    const scene = sceneRef.get();
    if (!scene || !active) return;
    scene.setModelOpacity(g.showGeometry ? g.geometryOpacity : 0);
    const edges = scene.getEdgeLines();
    if (edges) edges.visible = g.showGeometry && g.geometryWireframe;
  }, [active, g.showGeometry, g.geometryOpacity, g.geometryWireframe]);

  // Leave the tab clean.
  useEffect(
    () => () => {
      const scene = sceneRef.get();
      scene?.clearAnsysOverlay();
      scene?.setAnsysFlow(null);
      scene?.setAnsysClip(null);
      scene?.setModelOpacity(1);
    },
    [],
  );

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

      {/* ── Files found in the folder ───────────────────────────────────── */}
      {scan.length > 0 && (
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
                {scan.length}
              </span>
            </div>
            {expandScan ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>

          {expandScan && (
            <div className="space-y-1 max-h-[240px] overflow-y-auto">
              {scan.map((e) => {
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
            {stats && (
              <div className="flex gap-1.5">
                <Button
                  variant="outline"
                  size="sm"
                  className="flex-1"
                  onClick={() => setG({ clampMin: stats.percentiles[0], clampMax: stats.percentiles[6] })}
                >
                  {t("resg.range_robust")}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="flex-1"
                  onClick={() => setG({ clampMin: stats.min, clampMax: stats.max })}
                >
                  {t("resg.range_full")}
                </Button>
              </div>
            )}
            <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
              {t("resg.range_current", {
                lo: ag.fmtField(g.clampMin, kind),
                hi: ag.fmtField(g.clampMax, kind),
              })}
            </p>
            <Switch label={t("resg.show_legend")} checked={g.showLegend} onChange={(v) => setG({ showLegend: v })} />
          </Section>

          {/* ── Geometry ─────────────────────────────────────────────────── */}
          <Section title={t("resg.geometry")}>
            <Switch label={t("resg.show_model")} checked={g.showGeometry} onChange={(v) => setG({ showGeometry: v })} />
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
                {shellMeta && (
                  <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
                    {t("resg.shell_report", {
                      tris: shellMeta.triangleCount.toLocaleString(),
                      cell: shellMeta.cellMm.toFixed(2),
                      shift: shellMeta.maxShiftMm.toFixed(3),
                    })}
                  </p>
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
                  <Slider
                    label={t("resg.glyph_budget")}
                    unit=""
                    value={g.glyphBudget}
                    min={200}
                    max={300000}
                    step={200}
                    digits={0}
                    onChange={(v) => setG({ glyphBudget: v, glyphStride: null })}
                  />
                  {glyphMeta && (
                    <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
                      {t("resg.glyph_sampling", {
                        count: glyphMeta.count.toLocaleString(),
                        stride: glyphMeta.stride,
                        cube: glyphMeta.stride ** 3,
                        total: glyphMeta.totalValid.toLocaleString(),
                        spacing: glyphMeta.sampleSpacing.toFixed(2),
                      })}
                    </p>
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
                  <Switch
                    label={t("resg.glyph_normalize")}
                    hint={t("resg.glyph_normalize_hint")}
                    checked={g.glyphNormalize}
                    onChange={(v) => setG({ glyphNormalize: v })}
                  />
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
                      { key: "magnitude" as const, label: t("resg.by_magnitude") },
                      { key: "direction" as const, label: t("resg.by_direction") },
                      { key: "fixed" as const, label: t("resg.fixed") },
                    ]}
                    value={g.glyphColorMode}
                    onChange={(v) => setG({ glyphColorMode: v })}
                  />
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
                  label={t("resg.hotspot_min_cells")}
                  unit=""
                  value={g.hotspotMinCells}
                  min={1}
                  max={200}
                  step={1}
                  digits={0}
                  onChange={(v) => setG({ hotspotMinCells: v })}
                />
                <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
                  {t("resg.hotspot_min_cells_hint")}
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
