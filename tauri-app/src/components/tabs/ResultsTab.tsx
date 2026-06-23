import { useState, useCallback } from "react";
import { useTranslation } from "react-i18next";
import { open } from "@tauri-apps/plugin-dialog";
import { readTextFile } from "@tauri-apps/plugin-fs";
import { Section }  from "@/components/ui/Section";
import { Slider }   from "@/components/ui/Slider";
import { Switch }   from "@/components/ui/Toggle";
import { Button }   from "@/components/ui/Button";
import { useApp }   from "@/store";
import { cn } from "@/lib/utils";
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
  AnsysFieldDataset,
  ColormapPreset,
  CrossSectionAxis,
} from "@/lib/types";

// ── CSV parser for ANSYS exported field data ────────────────────────────────

function parseAnsysCsv(
  text: string,
  fileName: string,
): AnsysFieldDataset | null {
  const lines = text.trim().split(/\r?\n/);
  if (lines.length < 2) return null;

  const header = lines[0].toLowerCase().split(",").map((h) => h.trim());
  const xIdx = header.findIndex((h) => h === "x" || h === "x [mm]" || h.startsWith("x_"));
  const yIdx = header.findIndex((h) => h === "y" || h === "y [mm]" || h.startsWith("y_"));
  const zIdx = header.findIndex((h) => h === "z" || h === "z [mm]" || h.startsWith("z_"));

  if (xIdx < 0 || yIdx < 0 || zIdx < 0) return null;

  const vIdx = header.findIndex(
    (h) => h.includes("voltage") || h.includes("potential") || h === "v" || h === "v [v]",
  );
  const jxIdx = header.findIndex((h) => h.includes("jx") || h.includes("j_x") || h.includes("current_density_x"));
  const jyIdx = header.findIndex((h) => h.includes("jy") || h.includes("j_y") || h.includes("current_density_y"));
  const jzIdx = header.findIndex((h) => h.includes("jz") || h.includes("j_z") || h.includes("current_density_z"));
  const jMagIdx = header.findIndex(
    (h) => h === "|j|" || h.includes("current_magnitude") || h.includes("j_mag") || h.includes("j_total"),
  );
  const exIdx = header.findIndex((h) => h.includes("ex") || h.includes("e_x") || h.includes("electric_field_x"));

  let fieldType: AnsysFieldType = "voltage";
  let scalarIdx = vIdx;

  if (vIdx >= 0) {
    fieldType = "voltage";
    scalarIdx = vIdx;
  } else if (jMagIdx >= 0) {
    fieldType = "current_magnitude";
    scalarIdx = jMagIdx;
  } else if (jxIdx >= 0) {
    fieldType = "current_density";
    scalarIdx = jxIdx;
  } else if (exIdx >= 0) {
    fieldType = "electric_field";
    scalarIdx = exIdx;
  } else {
    const firstDataCol = Math.max(0, header.findIndex((_, i) => i !== xIdx && i !== yIdx && i !== zIdx));
    scalarIdx = firstDataCol >= 0 ? firstDataCol : 3;
    fieldType = "voltage";
  }

  const dataLines = lines.slice(1).filter((l) => l.trim().length > 0);
  const n = dataLines.length;

  const nodes = new Float64Array(n * 3);
  const scalars = new Float64Array(n);
  const hasVectors = jxIdx >= 0 && jyIdx >= 0 && jzIdx >= 0;
  const vectors = hasVectors ? new Float64Array(n * 3) : null;

  let sMin = Infinity, sMax = -Infinity;
  const bMin: [number, number, number] = [Infinity, Infinity, Infinity];
  const bMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];

  for (let i = 0; i < n; i++) {
    const cols = dataLines[i].split(",");
    const x = parseFloat(cols[xIdx]);
    const y = parseFloat(cols[yIdx]);
    const z = parseFloat(cols[zIdx]);
    const s = scalarIdx < cols.length ? parseFloat(cols[scalarIdx]) : 0;

    nodes[i * 3] = x;
    nodes[i * 3 + 1] = y;
    nodes[i * 3 + 2] = z;
    scalars[i] = isNaN(s) ? 0 : s;

    if (x < bMin[0]) bMin[0] = x;
    if (y < bMin[1]) bMin[1] = y;
    if (z < bMin[2]) bMin[2] = z;
    if (x > bMax[0]) bMax[0] = x;
    if (y > bMax[1]) bMax[1] = y;
    if (z > bMax[2]) bMax[2] = z;

    const sv = scalars[i];
    if (sv < sMin) sMin = sv;
    if (sv > sMax) sMax = sv;

    if (vectors && hasVectors) {
      vectors[i * 3]     = parseFloat(cols[jxIdx]) || 0;
      vectors[i * 3 + 1] = parseFloat(cols[jyIdx]) || 0;
      vectors[i * 3 + 2] = parseFloat(cols[jzIdx]) || 0;
    }
  }

  return {
    id: `ds-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    name: fileName.replace(/\.[^.]+$/, ""),
    fileName,
    fieldType,
    nodeCount: n,
    bounds: { min: bMin, max: bMax },
    scalarRange: { min: sMin, max: sMax },
    hasVectors,
    nodes,
    scalars,
    vectors,
  };
}

// ── Field type metadata ─────────────────────────────────────────────────────

const FIELD_TYPES: { key: AnsysFieldType; Icon: typeof Zap }[] = [
  { key: "voltage",           Icon: Zap      },
  { key: "current_density",   Icon: Activity  },
  { key: "current_magnitude", Icon: Gauge     },
  { key: "electric_field",    Icon: Waves     },
];

const COLORMAP_PRESETS: ColormapPreset[] = [
  "rainbow", "viridis", "plasma", "coolwarm", "jet", "turbo",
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

  const handleImport = useCallback(async () => {
    setError(null);
    try {
      const path = await open({
        title: t("results.import_dialog_title"),
        filters: [
          { name: "ANSYS CSV", extensions: ["csv", "txt", "dat"] },
          { name: "All files", extensions: ["*"] },
        ],
        multiple: false,
      });
      if (!path) return;

      setImporting(true);
      const filePath = typeof path === "string" ? path : path;
      const text = await readTextFile(filePath);
      const name = filePath.split(/[\\/]/).pop() ?? "data.csv";
      const dataset = parseAnsysCsv(text, name);

      if (!dataset) {
        setError(t("results.parse_error"));
        return;
      }

      addDs(dataset);
    } catch (err) {
      setError(String(err));
    } finally {
      setImporting(false);
    }
  }, [t, addDs]);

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
                    label={t("results.vector_density")} unit=""
                    value={r.vectorDensity} min={1} max={20} step={1} digits={0}
                    onChange={(v) => setR({ vectorDensity: v })}
                  />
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
                  <Slider
                    label={t("results.streamline_density")} unit=""
                    value={r.streamlineDensity} min={5} max={100} step={1} digits={0}
                    onChange={(v) => setR({ streamlineDensity: v })}
                  />
                  <Slider
                    label={t("results.streamline_max_length")} unit=""
                    value={r.streamlineMaxLength} min={50} max={2000} step={10} digits={0}
                    onChange={(v) => setR({ streamlineMaxLength: v })}
                  />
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
