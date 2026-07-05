import { useState, useCallback, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { open } from "@tauri-apps/plugin-dialog";
import { Section }  from "@/components/ui/Section";
import { Slider }   from "@/components/ui/Slider";
import { Switch }   from "@/components/ui/Toggle";
import { Button }   from "@/components/ui/Button";
import { useApp }   from "@/store";
import { cn } from "@/lib/utils";
import { sceneRef } from "@/lib/sceneRef";
import { buildAnsysOverlay, robustScalarRange } from "@/lib/ansysViz";
import { importAnsysField } from "@/lib/ansysImport";
import {
  FileUp,
  Trash2,
  RefreshCw,
  Download,
  Info,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Zap,
  Gauge,
  Activity,
  Waves,
} from "lucide-react";
import type {
  AnsysFieldType,
  ColormapPreset,
  CrossSectionAxis,
} from "@/lib/types";

// ── Field type metadata ─────────────────────────────────────────────────────

const FIELD_TYPES: { key: AnsysFieldType; Icon: typeof Zap }[] = [
  { key: "voltage",           Icon: Zap      },
  { key: "current_density",   Icon: Activity  },
  { key: "current_magnitude", Icon: Gauge     },
  { key: "electric_field",    Icon: Waves     },
];

const COLORMAP_PRESETS: ColormapPreset[] = [
  "turbo", "viridis", "cividis", "plasma", "coolwarm", "jet", "rainbow",
];

const CROSS_AXES: CrossSectionAxis[] = ["X", "Y", "Z"];

// ── Main component ──────────────────────────────────────────────────────────

export function ResultsTab() {
  const { t } = useTranslation();
  const r         = useApp((s) => s.ansysResults);
  const setR      = useApp((s) => s.setAnsysResults);
  const addDs     = useApp((s) => s.addAnsysDataset);
  const removeDs  = useApp((s) => s.removeAnsysDataset);
  const resetAll  = useApp((s) => s.resetAnsysResults);

  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandDatasets, setExpandDatasets] = useState(true);

  const activeDs = r.datasets.find((d) => d.id === r.activeDatasetId) ?? null;

  // Build/rebuild the 3D overlay (point cloud + vector glyphs + streamlines)
  // whenever the active dataset or any display option changes.
  useEffect(() => {
    const scene = sceneRef.get();
    if (!scene) return;
    if (!activeDs) {
      scene.clearAnsysOverlay();
      scene.setAnsysClip(null);
      return;
    }
    try {
      const { group, flow } = buildAnsysOverlay(activeDs, {
        showField: r.showField,
        colormap: r.colormap,
        colormapReverse: r.colormapReverse,
        fieldOpacity: r.fieldOpacity,
        clampMin: r.clampMin,
        clampMax: r.clampMax,
        scalarLogScale: r.scalarLogScale,
        pointSize: r.pointSize,
        pointDensityPct: r.pointDensityPct,
        showVectors: r.showVectors,
        vectorDensity: r.vectorDensity,
        vectorScale: r.vectorScale,
        vectorNormalize: r.vectorNormalize,
        vectorColorMode: r.vectorColorMode,
        vectorColor: r.vectorColor,
        vectorMinMagnitudePct: r.vectorMinMagnitudePct,
        vectorThicknessScale: r.vectorThicknessScale,
        vectorHeadSize: r.vectorHeadSize,
        showStreamlines: r.showStreamlines,
        streamlineDensity: r.streamlineDensity,
        streamlineMaxLength: r.streamlineMaxLength,
        streamlineSeedMode: r.streamlineSeedMode,
        streamlineColorMode: r.streamlineColorMode,
        streamlineColor: r.streamlineColor,
        streamlineRadius: r.streamlineRadius,
        streamlineAnimate: r.streamlineAnimate,
      });
      scene.setAnsysOverlay(group);
      scene.setAnsysFlow(flow);
      scene.setAnsysClip(
        r.crossSectionEnabled
          ? {
              axis: r.crossSectionAxis === "X" ? 0 : r.crossSectionAxis === "Y" ? 1 : 2,
              position: r.crossSectionPos,
              invert: false,
              bothHalves: r.crossSectionShowBothHalves,
            }
          : null,
      );
    } catch (e) {
      console.error("ANSYS overlay build failed:", e);
      scene.clearAnsysOverlay();
    }
  }, [
    activeDs,
    r.showField, r.colormap, r.colormapReverse, r.fieldOpacity, r.clampMin, r.clampMax,
    r.scalarLogScale, r.pointSize, r.pointDensityPct,
    r.showVectors, r.vectorDensity, r.vectorScale, r.vectorNormalize,
    r.vectorColorMode, r.vectorColor, r.vectorMinMagnitudePct,
    r.vectorThicknessScale, r.vectorHeadSize,
    r.showStreamlines, r.streamlineDensity, r.streamlineMaxLength, r.streamlineSeedMode,
    r.streamlineColorMode, r.streamlineColor, r.streamlineRadius, r.streamlineAnimate,
    r.crossSectionEnabled, r.crossSectionAxis, r.crossSectionPos, r.crossSectionShowBothHalves,
  ]);

  // Frame the camera on the newly-activated dataset (no-op if a scaffold
  // model is already loaded — its own framing takes priority).
  useEffect(() => {
    const scene = sceneRef.get();
    if (!scene || !activeDs) return;
    scene.frameExternalBounds(activeDs.bounds.min, activeDs.bounds.max);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeDs?.id]);

  // Fade/hide the scaffold model itself per the "Geometry display" section.
  useEffect(() => {
    const scene = sceneRef.get();
    if (!scene) return;
    if (!activeDs) return;
    scene.setModelOpacity(r.showGeometry ? r.geometryOpacity : 0);
    const edges = scene.getEdgeLines();
    if (edges) edges.visible = r.showGeometry && r.geometryWireframe;
  }, [activeDs, r.showGeometry, r.geometryOpacity, r.geometryWireframe]);

  // Clear the overlay + restore model opacity when leaving the tab.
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

  const handleImport = useCallback(async () => {
    setError(null);
    try {
      const path = await open({
        title: t("results.import_dialog_title"),
        filters: [
          { name: "ANSYS field export", extensions: ["fld", "csv", "txt", "dat", "reg"] },
          { name: "All files", extensions: ["*"] },
        ],
        multiple: false,
      });
      if (!path) return;

      setImporting(true);
      const filePath = typeof path === "string" ? path : path;
      const budget = Math.round((r.importMaxPointsM ?? 3) * 1_000_000);
      const result = await importAnsysField(filePath, budget);

      if (!result) {
        setError(t("results.parse_error"));
        return;
      }

      addDs(result.dataset);
    } catch (err) {
      setError(String(err));
    } finally {
      setImporting(false);
    }
  }, [t, addDs, r.importMaxPointsM]);

  const hasData = r.datasets.length > 0;

  return (
    <>
      {/* ── Import & Datasets ─────────────────────────────────────────────── */}
      <Section title={t("results.data_import")}>
        <Button
          variant="primary"
          size="md"
          className="w-full font-semibold gap-2"
          onClick={handleImport}
          disabled={importing}
        >
          {importing ? (
            <>
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
              {t("results.importing")}
            </>
          ) : (
            <>
              <FileUp className="w-3.5 h-3.5" />
              {t("results.import_ansys")}
            </>
          )}
        </Button>
        <p className="text-[9px] text-muted-foreground leading-normal">
          {t("results.import_hint")}
        </p>

        <Slider
          label={t("results.import_budget")} unit={t("results.import_budget_unit")}
          value={r.importMaxPointsM} min={0.5} max={50} step={0.5} digits={1}
          onChange={(v) => setR({ importMaxPointsM: v })}
        />
        <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
          {t("results.import_budget_hint")}
        </p>

        {error && (
          <div className="flex items-start gap-2 rounded-lg border border-destructive/20 bg-destructive/5 p-2">
            <AlertTriangle className="w-3.5 h-3.5 text-destructive shrink-0 mt-0.5" />
            <p className="text-[10px] text-destructive leading-normal break-all">{error}</p>
          </div>
        )}

        {/* Loaded datasets list */}
        {hasData && (
          <div className="space-y-1.5">
            <button
              type="button"
              onClick={() => setExpandDatasets(!expandDatasets)}
              className="w-full flex items-center justify-between p-2 rounded-lg border border-border/40 bg-muted/5 hover:bg-muted/10 transition text-left focus:outline-none"
            >
              <div className="flex items-center gap-2">
                <Activity className="w-4 h-4 shrink-0 text-primary" />
                <span className="text-[11px] font-medium text-foreground">
                  {t("results.loaded_datasets")}
                </span>
                <span className="text-[9px] font-semibold px-1.5 py-0.5 rounded-full bg-primary/10 text-primary">
                  {r.datasets.length}
                </span>
              </div>
              {expandDatasets ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            </button>

            {expandDatasets && (
              <div className="space-y-1 max-h-[200px] overflow-y-auto">
                {r.datasets.map((ds) => (
                  <div
                    key={ds.id}
                    className={cn(
                      "flex items-center gap-2 p-2 rounded-lg border transition cursor-pointer",
                      ds.id === r.activeDatasetId
                        ? "border-primary/30 bg-primary/5"
                        : "border-border/30 bg-muted/5 hover:bg-muted/10",
                    )}
                    onClick={() => setR({
                      activeDatasetId: ds.id,
                      activeFieldType: ds.fieldType,
                      clampMin: ds.scalarRange.min,
                      clampMax: ds.scalarRange.max,
                    })}
                  >
                    <div className="flex-1 min-w-0">
                      <p className="text-[10px] font-semibold text-foreground truncate">{ds.name}</p>
                      <p className="text-[9px] text-muted-foreground">
                        {t(`results.field_${ds.fieldType}`)} · {ds.nodeCount.toLocaleString()} {t("results.nodes")}
                        {ds.hasVectors && ` · ${t("results.has_vectors")}`}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); removeDs(ds.id); }}
                      className="p-1 rounded hover:bg-destructive/10 text-muted-foreground hover:text-destructive transition"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </Section>

      {/* ── Empty state ───────────────────────────────────────────────────── */}
      {!hasData && (
        <div className="rounded-xl border border-dashed border-border/60 bg-muted/5 p-4 text-center">
          <FileUp className="w-5 h-5 text-muted-foreground/40 mx-auto mb-2" />
          <h4 className="text-[11px] font-medium text-foreground/80">
            {t("results.no_data_title")}
          </h4>
          <p className="text-[10px] text-muted-foreground max-w-[200px] mx-auto mt-1 leading-normal">
            {t("results.no_data_hint")}
          </p>
        </div>
      )}

      {/* ── Active dataset info ───────────────────────────────────────────── */}
      {activeDs && (
        <>
          <Section title={t("results.dataset_info")}>
            <div className="grid grid-cols-2 gap-1 text-[10px]">
              <div className="rounded-md bg-muted/10 p-2">
                <span className="text-muted-foreground block text-[9px] uppercase tracking-wider">{t("results.nodes")}</span>
                <span className="text-foreground font-semibold">{activeDs.nodeCount.toLocaleString()}</span>
                {activeDs.sourceNodeCount != null && activeDs.sourceNodeCount > activeDs.nodeCount && (
                  <span className="text-muted-foreground block text-[8px] mt-0.5">
                    {t("results.decimated_from")} {activeDs.sourceNodeCount.toLocaleString()}
                  </span>
                )}
              </div>
              <div className="rounded-md bg-muted/10 p-2">
                <span className="text-muted-foreground block text-[9px] uppercase tracking-wider">{t("results.field_type")}</span>
                <span className="text-foreground font-semibold">{t(`results.field_${activeDs.fieldType}`)}</span>
              </div>
              <div className="rounded-md bg-muted/10 p-2">
                <span className="text-muted-foreground block text-[9px] uppercase tracking-wider">{t("results.scalar_min")}</span>
                <span className="text-foreground font-mono text-[9px]">{activeDs.scalarRange.min.toExponential(3)}</span>
              </div>
              <div className="rounded-md bg-muted/10 p-2">
                <span className="text-muted-foreground block text-[9px] uppercase tracking-wider">{t("results.scalar_max")}</span>
                <span className="text-foreground font-mono text-[9px]">{activeDs.scalarRange.max.toExponential(3)}</span>
              </div>
            </div>
            <div className="text-[9px] text-muted-foreground font-mono p-1">
              {t("results.bounds_label")}: [{activeDs.bounds.min.map((v) => v.toFixed(2)).join(", ")}]
              → [{activeDs.bounds.max.map((v) => v.toFixed(2)).join(", ")}]
            </div>
          </Section>

          {/* ── Field selection ──────────────────────────────────────────── */}
          <Section title={t("results.field_selection")}>
            <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg border border-border/40 bg-muted/10">
              {FIELD_TYPES.map(({ key, Icon }) => {
                const active = r.activeFieldType === key;
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setR({ activeFieldType: key })}
                    className={cn(
                      "flex items-center gap-1.5 py-1.5 px-2 text-[9px] font-semibold rounded-md transition-all focus:outline-none",
                      active
                        ? "bg-primary text-primary-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground hover:bg-secondary/40",
                    )}
                  >
                    <Icon className="w-3 h-3" />
                    {t(`results.field_${key}`)}
                  </button>
                );
              })}
            </div>
          </Section>

          {/* ── Geometry display ─────────────────────────────────────────── */}
          <Section title={t("results.geometry_display")}>
            <Switch
              label={t("results.show_geometry")}
              hint={t("results.show_geometry_hint")}
              checked={r.showGeometry}
              onChange={(v) => setR({ showGeometry: v })}
            />
            {r.showGeometry && (
              <>
                <Slider
                  label={t("results.geometry_opacity")} unit={t("common.percent")}
                  value={r.geometryOpacity} min={0} max={1} step={0.01} digits={2}
                  onChange={(v) => setR({ geometryOpacity: v })}
                />
                <Switch
                  label={t("results.geometry_wireframe")}
                  hint={t("results.geometry_wireframe_hint")}
                  checked={r.geometryWireframe}
                  onChange={(v) => setR({ geometryWireframe: v })}
                />
              </>
            )}
          </Section>

          {/* ── Scalar field colormap ────────────────────────────────────── */}
          <Section title={t("results.colormap")}>
            <Switch
              label={t("results.show_field")}
              hint={t("results.show_field_hint")}
              checked={r.showField}
              onChange={(v) => setR({ showField: v })}
            />
            {r.showField && (
              <>
                <div className="space-y-1.5">
                  <span className="text-[11px] text-muted-foreground leading-none">{t("results.colormap_preset")}</span>
                  <div className="grid grid-cols-3 gap-1 p-0.5 rounded-lg border border-border/40 bg-muted/10">
                    {COLORMAP_PRESETS.map((cm) => (
                      <button
                        key={cm}
                        type="button"
                        onClick={() => setR({ colormap: cm })}
                        className={cn(
                          "py-1 px-1.5 text-[9px] font-semibold rounded-md transition-all text-center focus:outline-none capitalize",
                          r.colormap === cm
                            ? "bg-primary text-primary-foreground shadow-sm"
                            : "text-muted-foreground hover:text-foreground hover:bg-secondary/40",
                        )}
                      >
                        {cm}
                      </button>
                    ))}
                  </div>
                </div>
                <Switch
                  label={t("results.reverse_colormap")}
                  checked={r.colormapReverse}
                  onChange={(v) => setR({ colormapReverse: v })}
                />
                <Slider
                  label={t("results.field_opacity")} unit={t("common.percent")}
                  value={r.fieldOpacity} min={0} max={1} step={0.01} digits={2}
                  onChange={(v) => setR({ fieldOpacity: v })}
                />
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full gap-2"
                  onClick={() => {
                    const { min, max } = robustScalarRange(activeDs, 2, 98);
                    setR({ clampMin: min, clampMax: max });
                  }}
                >
                  {t("results.auto_range_robust")}
                </Button>
                <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
                  {t("results.auto_range_robust_hint")}
                </p>
                <Slider
                  label={t("results.clamp_min")} unit=""
                  value={r.clampMin}
                  min={activeDs.scalarRange.min}
                  max={activeDs.scalarRange.max}
                  step={(activeDs.scalarRange.max - activeDs.scalarRange.min) / 200}
                  digits={4}
                  onChange={(v) => setR({ clampMin: v })}
                />
                <Slider
                  label={t("results.clamp_max")} unit=""
                  value={r.clampMax}
                  min={activeDs.scalarRange.min}
                  max={activeDs.scalarRange.max}
                  step={(activeDs.scalarRange.max - activeDs.scalarRange.min) / 200}
                  digits={4}
                  onChange={(v) => setR({ clampMax: v })}
                />
                <Switch
                  label={t("results.scalar_log_scale")}
                  hint={t("results.scalar_log_scale_hint")}
                  checked={r.scalarLogScale}
                  onChange={(v) => setR({ scalarLogScale: v })}
                />
                <Slider
                  label={t("results.point_size")} unit="×"
                  value={r.pointSize} min={0.2} max={4} step={0.1} digits={1}
                  onChange={(v) => setR({ pointSize: v })}
                />
                <Slider
                  label={t("results.point_density")} unit={t("common.percent")}
                  value={r.pointDensityPct} min={5} max={100} step={5} digits={0}
                  onChange={(v) => setR({ pointDensityPct: v })}
                />
                <Switch
                  label={t("results.show_legend")}
                  checked={r.showLegend}
                  onChange={(v) => setR({ showLegend: v })}
                />
              </>
            )}
          </Section>

          {/* ── Vector field (J) ─────────────────────────────────────────── */}
          {activeDs.hasVectors && (
            <Section title={t("results.vector_field")}>
              <Switch
                label={t("results.show_vectors")}
                hint={t("results.show_vectors_hint")}
                checked={r.showVectors}
                onChange={(v) => setR({ showVectors: v })}
              />
              {r.showVectors && (
                <>
                  <Slider
                    label={t("results.vector_density")} unit={t("results.vector_density_unit")}
                    value={r.vectorDensity} min={50} max={200000} step={250} digits={0}
                    onChange={(v) => setR({ vectorDensity: v })}
                  />
                  <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
                    {t("results.vector_density_hint")}
                  </p>
                  <Slider
                    label={t("results.vector_scale")} unit=""
                    value={r.vectorScale} min={0.1} max={5.0} step={0.1} digits={1}
                    onChange={(v) => setR({ vectorScale: v })}
                  />
                  <Switch
                    label={t("results.vector_normalize")}
                    hint={t("results.vector_normalize_hint")}
                    checked={r.vectorNormalize}
                    onChange={(v) => setR({ vectorNormalize: v })}
                  />
                  <Slider
                    label={t("results.vector_thickness")} unit="×"
                    value={r.vectorThicknessScale} min={0.2} max={4} step={0.1} digits={1}
                    onChange={(v) => setR({ vectorThicknessScale: v })}
                  />
                  <Slider
                    label={t("results.vector_head_size")} unit=""
                    value={r.vectorHeadSize} min={0.1} max={0.6} step={0.01} digits={2}
                    onChange={(v) => setR({ vectorHeadSize: v })}
                  />
                  <Slider
                    label={t("results.vector_min_magnitude")} unit={t("common.percent")}
                    value={r.vectorMinMagnitudePct} min={0} max={95} step={1} digits={0}
                    onChange={(v) => setR({ vectorMinMagnitudePct: v })}
                  />
                  <p className="text-[9px] text-muted-foreground -mt-1 leading-normal">
                    {t("results.vector_min_magnitude_hint")}
                  </p>
                  <div className="space-y-1.5">
                    <span className="text-[11px] text-muted-foreground leading-none">{t("results.vector_color_mode")}</span>
                    <div className="grid grid-cols-3 gap-1 p-0.5 rounded-lg border border-border/40 bg-muted/10">
                      {(["magnitude", "direction", "fixed"] as const).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => setR({ vectorColorMode: mode })}
                          className={cn(
                            "py-1 px-1.5 text-[9px] font-semibold rounded-md transition-all text-center focus:outline-none",
                            r.vectorColorMode === mode
                              ? "bg-primary text-primary-foreground shadow-sm"
                              : "text-muted-foreground hover:text-foreground hover:bg-secondary/40",
                          )}
                        >
                          {t(`results.vector_color_${mode}`)}
                        </button>
                      ))}
                    </div>
                  </div>
                  {r.vectorColorMode === "fixed" && (
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[11px] text-muted-foreground">{t("results.vector_fixed_color")}</span>
                      <input
                        type="color"
                        value={r.vectorColor}
                        onChange={(e) => setR({ vectorColor: e.target.value })}
                        className="w-8 h-8 rounded-lg border border-border bg-transparent cursor-pointer"
                      />
                    </div>
                  )}
                </>
              )}
            </Section>
          )}

          {/* ── Streamlines ─────────────────────────────────────────────── */}
          {activeDs.hasVectors && (
            <Section title={t("results.streamlines")}>
              <Switch
                label={t("results.show_streamlines")}
                hint={t("results.show_streamlines_hint")}
                checked={r.showStreamlines}
                onChange={(v) => setR({ showStreamlines: v })}
              />
              {r.showStreamlines && (
                <>
                  <div className="space-y-1.5">
                    <span className="text-[11px] text-muted-foreground leading-none">{t("results.streamline_seed_mode")}</span>
                    <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg border border-border/40 bg-muted/10">
                      {(["uniform", "cross_layer"] as const).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => setR({ streamlineSeedMode: mode })}
                          className={cn(
                            "py-1 px-1.5 text-[9px] font-semibold rounded-md transition-all text-center focus:outline-none",
                            r.streamlineSeedMode === mode
                              ? "bg-primary text-primary-foreground shadow-sm"
                              : "text-muted-foreground hover:text-foreground hover:bg-secondary/40",
                          )}
                        >
                          {t(`results.seed_${mode}`)}
                        </button>
                      ))}
                    </div>
                    <p className="text-[9px] text-muted-foreground leading-normal">
                      {t(`results.seed_${r.streamlineSeedMode}_hint`)}
                    </p>
                  </div>
                  <Slider
                    label={t("results.streamline_density")} unit=""
                    value={r.streamlineDensity} min={5} max={3000} step={5} digits={0}
                    onChange={(v) => setR({ streamlineDensity: v })}
                  />
                  <Slider
                    label={t("results.streamline_max_length")} unit=""
                    value={r.streamlineMaxLength} min={50} max={5000} step={10} digits={0}
                    onChange={(v) => setR({ streamlineMaxLength: v })}
                  />
                  <Slider
                    label={t("results.streamline_tube_radius")} unit="×"
                    value={r.streamlineRadius} min={0.2} max={4} step={0.1} digits={1}
                    onChange={(v) => setR({ streamlineRadius: v })}
                  />
                  <Switch
                    label={t("results.streamline_animate")}
                    hint={t("results.streamline_animate_hint")}
                    checked={r.streamlineAnimate}
                    onChange={(v) => setR({ streamlineAnimate: v })}
                  />
                  <div className="space-y-1.5">
                    <span className="text-[11px] text-muted-foreground leading-none">{t("results.streamline_color_mode")}</span>
                    <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg border border-border/40 bg-muted/10">
                      {(["magnitude", "fixed"] as const).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => setR({ streamlineColorMode: mode })}
                          className={cn(
                            "py-1 px-1.5 text-[9px] font-semibold rounded-md transition-all text-center focus:outline-none",
                            r.streamlineColorMode === mode
                              ? "bg-primary text-primary-foreground shadow-sm"
                              : "text-muted-foreground hover:text-foreground hover:bg-secondary/40",
                          )}
                        >
                          {t(`results.vector_color_${mode}`)}
                        </button>
                      ))}
                    </div>
                  </div>
                  {r.streamlineColorMode === "fixed" && (
                    <div className="flex items-center justify-between gap-3">
                      <span className="text-[11px] text-muted-foreground">{t("results.streamline_fixed_color")}</span>
                      <input
                        type="color"
                        value={r.streamlineColor}
                        onChange={(e) => setR({ streamlineColor: e.target.value })}
                        className="w-8 h-8 rounded-lg border border-border bg-transparent cursor-pointer"
                      />
                    </div>
                  )}
                </>
              )}
            </Section>
          )}

          {/* ── Cross-section ───────────────────────────────────────────── */}
          <Section title={t("results.cross_section")}>
            <Switch
              label={t("results.enable_cross_section")}
              hint={t("results.cross_section_hint")}
              checked={r.crossSectionEnabled}
              onChange={(v) => setR({ crossSectionEnabled: v })}
            />
            {r.crossSectionEnabled && (
              <>
                <div className="space-y-1.5">
                  <span className="text-[11px] text-muted-foreground leading-none">{t("results.section_axis")}</span>
                  <div className="grid grid-cols-3 gap-1 p-0.5 rounded-lg border border-border/40 bg-muted/10">
                    {CROSS_AXES.map((axis) => (
                      <button
                        key={axis}
                        type="button"
                        onClick={() => setR({ crossSectionAxis: axis })}
                        className={cn(
                          "py-1 px-1.5 text-[9px] font-semibold rounded-md transition-all text-center focus:outline-none",
                          r.crossSectionAxis === axis
                            ? "bg-primary text-primary-foreground shadow-sm"
                            : "text-muted-foreground hover:text-foreground hover:bg-secondary/40",
                        )}
                      >
                        {axis}
                      </button>
                    ))}
                  </div>
                </div>
                <Slider
                  label={t("results.section_position")} unit={t("common.percent")}
                  value={r.crossSectionPos} min={0} max={1} step={0.01} digits={2}
                  onChange={(v) => setR({ crossSectionPos: v })}
                />
                <Switch
                  label={t("results.show_both_halves")}
                  hint={t("results.show_both_halves_hint")}
                  checked={r.crossSectionShowBothHalves}
                  onChange={(v) => setR({ crossSectionShowBothHalves: v })}
                />
              </>
            )}
          </Section>

          {/* ── Export ───────────────────────────────────────────────────── */}
          <Section title={t("results.export")}>
            <Button
              variant="outline"
              size="md"
              className="w-full gap-2"
              onClick={() => {
                // placeholder — viewport screenshot export
              }}
            >
              <Download className="w-3.5 h-3.5" />
              {t("results.export_png")}
            </Button>
            <p className="text-[9px] text-muted-foreground leading-normal">
              {t("results.export_hint")}
            </p>
          </Section>
        </>
      )}

      {/* ── About ─────────────────────────────────────────────────────────── */}
      <Section title={t("results.about_title")}>
        <div className="space-y-2.5 text-[11px] leading-relaxed text-muted-foreground">
          <div className="flex gap-2">
            <Info className="w-4 h-4 text-primary shrink-0 mt-0.5" />
            <p>{t("results.about_1")}</p>
          </div>
          <div className="flex gap-2">
            <Info className="w-4 h-4 text-muted-foreground/60 shrink-0 mt-0.5" />
            <p>{t("results.about_2")}</p>
          </div>
          <div className="flex gap-2">
            <Info className="w-4 h-4 text-muted-foreground/60 shrink-0 mt-0.5" />
            <p>{t("results.about_3")}</p>
          </div>
        </div>
      </Section>

      {/* ── Reset all ─────────────────────────────────────────────────────── */}
      {hasData && (
        <Button
          variant="outline"
          size="md"
          className="w-full gap-2 text-destructive hover:text-destructive"
          onClick={resetAll}
        >
          <Trash2 className="w-3.5 h-3.5" />
          {t("results.clear_all")}
        </Button>
      )}
    </>
  );
}
