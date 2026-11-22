import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { useTranslation } from "react-i18next";
import {
  FolderOpen, MousePointerClick, Move, ZoomIn, Scale, Ruler, Activity,
  Save, ChevronDown, ChevronUp, FilePlus2, CheckCircle2, AlertCircle,
} from "lucide-react";
import { Section } from "@/components/ui/Section";
import { Button } from "@/components/ui/Button";
import { NumberField } from "@/components/ui/NumberField";
import { useApp } from "@/store";
import { rememberGenerated } from "@/lib/generatedParams";
import { type ParseResult, type PShapeScaffoldParams } from "@/lib/types";
import {
  openProjectFromDisk, saveProjectAsToDisk, saveProjectToPath, pathStem,
} from "@/lib/project";
import { fmtCount } from "@/lib/utils";
import { cn } from "@/lib/utils";

function tagFor(p: PShapeScaffoldParams): string {
  return `Scaffold ${p.structure_length}×${p.structure_width} mm`;
}

export function FileTab() {
  const { t } = useTranslation();
  const parsed   = useApp((s) => s.parsed);
  const fileName = useApp((s) => s.fileName);
  const setLoaded = useApp((s) => s.setLoaded);
  const setTube = useApp((s) => s.setTube);
  const tube     = useApp((s) => s.tube);
  const projectName = useApp((s) => s.projectName);
  const projectPath = useApp((s) => s.projectPath);
  const projectDirty = useApp((s) => s.projectDirty);
  const autosaveEnabled = useApp((s) => s.autosaveEnabled);
  const autosaveMinutes = useApp((s) => s.autosaveMinutes);
  const setProjectName = useApp((s) => s.setProjectName);
  const setAutosaveEnabled = useApp((s) => s.setAutosaveEnabled);
  const setAutosaveMinutes = useApp((s) => s.setAutosaveMinutes);
  const markProjectSaved = useApp((s) => s.markProjectSaved);
  const loadProject = useApp((s) => s.loadProject);
  const getProject = useApp((s) => s.getProject);

  const [filterMode, setFilterMode] = useState<"all" | "infill">("all");
  const [densityType, setDensityType] = useState<"clay" | "pla" | "water" | "custom">("clay");
  const [customDensity, setCustomDensity] = useState<number>(1.8);
  const [showProject, setShowProject] = useState(true);
  const [busy, setBusy] = useState<"save" | "saveAs" | "open" | null>(null);
  const [projectStatus, setProjectStatus] = useState<{ ok: boolean; msg: string } | null>(null);

  async function generateActiveIfMissing() {
    const st = useApp.getState();
    const active = st.structures.find((s) => s.id === st.activeId);
    if (!active || active.parsed) return;
    try {
      const result = await invoke<ParseResult>("generate_scaffold", {
        params: active.scaffold,
      });
      if (useApp.getState().activeId !== active.id) return;
      rememberGenerated(result, active.scaffold);
      setTube({ diameter: active.scaffold.filament_diameter });
      setLoaded(tagFor(active.scaffold), result);
    } catch (e) {
      console.error("[project] generate missing active geometry failed:", e);
    }
  }

  async function saveCurrentProject(mode: "save" | "saveAs" = "save") {
    setBusy(mode);
    try {
      const snapshot = getProject();
      const res = mode === "save" && projectPath
        ? await saveProjectToPath(projectPath, snapshot)
        : await saveProjectAsToDisk(snapshot, projectName);
      if (res.path) {
        markProjectSaved(res.path, pathStem(res.path));
        setProjectStatus({ ok: true, msg: mode === "saveAs" || !projectPath ? t("file.saved_project") : t("file.saved_short") });
      } else if (res.error) {
        setProjectStatus({ ok: false, msg: res.error });
      }
    } finally {
      setBusy(null);
    }
  }

  async function openProject() {
    setBusy("open");
    try {
      const res = await openProjectFromDisk();
      if (res.project) {
        loadProject(res.project);
        if (res.path) markProjectSaved(res.path, pathStem(res.path));
        setTimeout(generateActiveIfMissing, 0);
        setProjectStatus({ ok: true, msg: t("file.opened_project") });
      } else if (res.error) {
        setProjectStatus({ ok: false, msg: res.error });
      }
    } finally {
      setBusy(null);
    }
  }

  // Periodic autosave is handled globally in App.tsx (tab-independent, every
  // `autosaveMinutes`).  Nothing to do here per-tab.

  async function pickAndOpen() {
    const path = await open({
      multiple: false,
      filters: [{ name: "G-code", extensions: ["gcode", "gc", "g", "gco", "ngc"] }],
    });
    if (!path || typeof path !== "string") return;
    try {
      const result = await invoke<ParseResult>("parse_gcode_file", { path });
      const base = path.split(/[\\/]/).pop() ?? path;
      setLoaded(base, result, path);
    } catch (e) {
      console.error("parse_gcode_file failed:", e);
    }
  }

  // --- Mass & Geometry Calculations ---
  let totalLengthMm = 0;
  if (parsed) {
    for (const seg of parsed.segments) {
      if (!seg.is_extrusion) continue;
      if (filterMode === "infill" && seg.section !== "infill") continue;

      const dx = seg.end[0] - seg.start[0];
      const dy = seg.end[1] - seg.start[1];
      const dz = seg.end[2] - seg.start[2];
      const len = Math.sqrt(dx*dx + dy*dy + dz*dz);
      totalLengthMm += len;
    }
  }

  const filamentDiameter = tube.diameter; // in mm
  const totalLengthM = totalLengthMm / 1000;
  const radiusMm = filamentDiameter / 2;
  const volumeMm3 = Math.PI * radiusMm * radiusMm * totalLengthMm;
  const volumeCm3 = volumeMm3 / 1000; // cm³ or mL

  const surfaceAreaMm2 = Math.PI * filamentDiameter * totalLengthMm;
  const surfaceAreaCm2 = surfaceAreaMm2 / 100; // cm²

  const density = 
    densityType === "clay" ? 1.8 :
    densityType === "pla" ? 1.24 :
    densityType === "water" ? 1.0 :
    customDensity;

  const massGrams = volumeCm3 * density;

  return (
    <>
      <Section
        title={
          <button
            type="button"
            onClick={() => setShowProject((v) => !v)}
            className="flex items-center justify-between w-full text-left text-[10px] uppercase tracking-wider font-semibold text-muted-foreground hover:text-foreground transition-colors"
          >
            <span>{t("file.project_file")}</span>
            {showProject
              ? <ChevronUp className="w-3 h-3 text-muted-foreground" />
              : <ChevronDown className="w-3 h-3 text-muted-foreground" />}
          </button>
        }
      >
        {showProject && (
          <div className="space-y-2">
            <div className="rounded-lg border border-border/40 bg-card/30 px-2.5 py-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-muted-foreground">{t("file.current")}</span>
                <span className={cn(
                  "text-[10px] font-medium",
                  projectDirty ? "text-warning" : "text-success",
                )}>
                  {projectDirty ? t("file.unsaved") : t("file.saved")}
                </span>
              </div>
              <input
                type="text"
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
                className="mt-1 w-full h-7 px-2 rounded-md border border-border/40 bg-background/60 text-[12px] text-foreground focus:outline-none focus:border-primary/50"
              />
              <p className="mt-1 text-[10px] text-muted-foreground truncate" title={projectPath ?? undefined}>
                {projectPath ?? t("file.no_path")}
              </p>
            </div>

            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={openProject}
                disabled={busy !== null}
                className="h-8 rounded-md border border-border/60 bg-card/50 text-[11px] font-medium text-foreground/85 hover:bg-accent/50 disabled:opacity-50 flex-auto px-2 whitespace-nowrap inline-flex items-center justify-center gap-1.5"
              >
                <FolderOpen className="w-3.5 h-3.5" />
                {t("file.open")}
              </button>
              <button
                type="button"
                onClick={() => saveCurrentProject("save")}
                disabled={busy !== null}
                className="h-8 rounded-md border border-primary/50 bg-primary/10 text-[11px] font-medium text-foreground hover:bg-primary/20 disabled:opacity-50 flex-auto px-2 whitespace-nowrap inline-flex items-center justify-center gap-1.5"
              >
                <Save className="w-3.5 h-3.5" />
                {t("file.save")}
              </button>
              <button
                type="button"
                onClick={() => saveCurrentProject("saveAs")}
                disabled={busy !== null}
                className="h-8 rounded-md border border-border/60 bg-card/50 text-[11px] font-medium text-foreground/85 hover:bg-accent/50 disabled:opacity-50 flex-auto px-2 whitespace-nowrap inline-flex items-center justify-center gap-1.5"
              >
                <FilePlus2 className="w-3.5 h-3.5" />
                {t("file.save_as")}
              </button>
            </div>

            <label className="flex items-center gap-2 text-[11px] text-muted-foreground cursor-pointer">
              <input
                type="checkbox"
                checked={autosaveEnabled}
                onChange={(e) => setAutosaveEnabled(e.target.checked)}
                className="accent-primary w-3.5 h-3.5"
              />
              {t("file.autosave")}
            </label>
            {autosaveEnabled && (
              <label className="flex items-center gap-2 text-[11px] text-muted-foreground pl-[22px]">
                {t("file.autosave_every")}
                <NumberField
                  min={1}
                  max={120}
                  step={1}
                  digits={0}
                  quantize={0}
                  value={autosaveMinutes}
                  onChange={setAutosaveMinutes}
                  className="w-14 h-7 px-2 text-right text-[12px] rounded-md border border-border/50 bg-card/50 focus:outline-none focus:ring-1 focus:ring-primary/40"
                />
                {t("file.autosave_min_suffix")}
              </label>
            )}

            {projectStatus && (
              <p className={cn(
                "text-[11px] flex items-center gap-1.5",
                projectStatus.ok ? "text-success" : "text-destructive",
              )}>
                {projectStatus.ok ? <CheckCircle2 className="w-3.5 h-3.5" /> : <AlertCircle className="w-3.5 h-3.5" />}
                {projectStatus.msg}
              </p>
            )}
          </div>
        )}
      </Section>

      <Section title={t("file.section_open")}>
        <Button
          variant="primary"
          size="lg"
          full
          icon={<FolderOpen className="w-4 h-4" />}
          onClick={pickAndOpen}
        >
          {t("file.open_gcode")}
        </Button>
        <p className="text-[11px] text-muted-foreground -mt-1">
          {t("file.drag_drop_hint")}
        </p>
      </Section>

      {parsed && (
        <>
          <Section title={t("file.statistics")}>
            <StatRow label={t("file.stat_layers")}    value={String(parsed.layer_count)} />
            <StatRow label={t("file.stat_segments")}  value={fmtCount(parsed.segments.length)} />
            <StatRow label={t("file.stat_bounds_x")}  value={`${parsed.bounds_min[0].toFixed(1)} → ${parsed.bounds_max[0].toFixed(1)} ${t("common.mm")}`} />
            <StatRow label={t("file.stat_bounds_y")}  value={`${parsed.bounds_min[1].toFixed(1)} → ${parsed.bounds_max[1].toFixed(1)} ${t("common.mm")}`} />
            <StatRow label={t("file.stat_bounds_z")}  value={`${parsed.bounds_min[2].toFixed(1)} → ${parsed.bounds_max[2].toFixed(1)} ${t("common.mm")}`} />
          </Section>

          <Section title={t("file.mass_geometry")}>
            {/* Filter Mode Selector */}
            <div className="grid grid-cols-2 gap-1 mb-2 bg-secondary/30 p-0.5 rounded-lg border border-border/40">
              <button
                type="button"
                onClick={() => setFilterMode("all")}
                className={cn(
                  "py-1 text-[11px] font-medium rounded-md transition-colors",
                  filterMode === "all"
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t("file.all_extrusions")}
              </button>
              <button
                type="button"
                onClick={() => setFilterMode("infill")}
                className={cn(
                  "py-1 text-[11px] font-medium rounded-md transition-colors",
                  filterMode === "infill"
                    ? "bg-primary text-primary-foreground shadow-sm"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t("file.infill_only")}
              </button>
            </div>

            {/* Calculations Grid */}
            <div className="grid grid-cols-2 gap-2 bg-card/30 p-2.5 rounded-xl border border-border/40">
              <div className="flex flex-col justify-between gap-0.5 min-w-0">
                <p className="text-[10px] text-muted-foreground uppercase tracking-wider flex items-start gap-1 leading-tight">
                  <Ruler className="w-3.5 h-3.5 shrink-0 text-primary/80" /> {t("file.path_length")}
                </p>
                <p className="text-[13px] font-semibold font-mono tabular-nums text-foreground/90">
                  {totalLengthM.toFixed(2)} <span className="text-[10px] font-normal text-muted-foreground">{t("common.m")}</span>
                </p>
              </div>

              <div className="flex flex-col justify-between gap-0.5 min-w-0">
                <p className="text-[10px] text-muted-foreground uppercase tracking-wider flex items-start gap-1 leading-tight">
                  <Activity className="w-3.5 h-3.5 shrink-0 text-primary/80" /> {t("file.surface_area")}
                </p>
                <p className="text-[13px] font-semibold font-mono tabular-nums text-foreground/90">
                  {surfaceAreaCm2.toFixed(2)} <span className="text-[10px] font-normal text-muted-foreground">{t("common.cm2")}</span>
                </p>
              </div>

              <div className="flex flex-col justify-between gap-0.5 min-w-0">
                <p className="text-[10px] text-muted-foreground uppercase tracking-wider flex items-start gap-1 leading-tight">
                  <Scale className="w-3.5 h-3.5 shrink-0 text-primary/80" /> {t("file.volume")}
                </p>
                <p className="text-[13px] font-semibold font-mono tabular-nums text-foreground/90">
                  {volumeCm3.toFixed(3)} <span className="text-[10px] font-normal text-muted-foreground">{t("common.cm3")}</span>
                </p>
              </div>

              <div className="flex flex-col justify-between gap-0.5 min-w-0">
                <p className="text-[10px] text-muted-foreground uppercase tracking-wider flex items-start gap-1 leading-tight">
                  <Scale className="w-3.5 h-3.5 shrink-0 text-primary/80" /> {t("file.est_weight")}
                </p>
                <p className="text-[13px] font-semibold font-mono tabular-nums text-foreground/90">
                  {massGrams.toFixed(2)} <span className="text-[10px] font-normal text-muted-foreground">{t("common.g")}</span>
                </p>
              </div>
            </div>

            {/* Density Configurator */}
            <div className="space-y-1.5 mt-2">
              <p className="text-[11px] text-muted-foreground">{t("file.density_label")}</p>
              <div className="grid grid-cols-4 gap-1">
                {(["clay", "pla", "water", "custom"] as const).map((type) => {
                  const labels = { clay: t("file.density_clay"), pla: t("file.density_pla"), water: t("file.density_water"), custom: t("file.density_custom") };
                  return (
                    <button
                      key={type}
                      type="button"
                      onClick={() => setDensityType(type)}
                      className={cn(
                        "min-w-0 truncate px-1 py-1 text-[10px] font-medium rounded-md transition-colors border",
                        densityType === type
                          ? "bg-secondary text-secondary-foreground border-border/80"
                          : "bg-transparent border-border/30 text-muted-foreground hover:bg-secondary/40 hover:text-foreground",
                      )}
                      title={labels[type]}
                    >
                      {labels[type]}
                    </button>
                  );
                })}
              </div>

              {densityType === "custom" && (
                <div className="flex items-center gap-2 mt-1.5">
                  <NumberField
                    min={0.1}
                    max={10.0}
                    step={0.05}
                    digits={3}
                    value={customDensity}
                    onChange={setCustomDensity}
                    className="w-full h-7 px-2 text-[12px] bg-card/60 border border-border/40 rounded-md text-foreground focus:outline-none focus:border-primary/50"
                  />
                  <span className="text-[11px] text-muted-foreground shrink-0">{t("common.g_cm3")}</span>
                </div>
              )}
            </div>
          </Section>
        </>
      )}

      <Section title={t("file.mouse")}>
        <HintRow Icon={MousePointerClick} label={t("file.orbit")}  hint={t("file.orbit_hint")} />
        <HintRow Icon={Move}               label={t("file.pan")}    hint={t("file.pan_hint")} />
        <HintRow Icon={ZoomIn}             label={t("file.zoom")}   hint={t("file.zoom_hint")} />
      </Section>

      {fileName && (
        <p className="text-[11px] text-muted-foreground px-1">
          {t("file.loaded")} <span className="text-foreground/80 font-mono">{fileName}</span>
        </p>
      )}
    </>
  );
}

function StatRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <span className="text-[12px] font-mono tabular-nums text-foreground/90">{value}</span>
    </div>
  );
}

function HintRow({ Icon, label, hint }: { Icon: typeof MousePointerClick; label: string; hint: string }) {
  return (
    <div className="flex items-center gap-2.5">
      <div className="w-6 h-6 rounded-md bg-secondary/60 flex items-center justify-center">
        <Icon className="w-3.5 h-3.5 text-muted-foreground" />
      </div>
      <span className="text-[12px] flex-1">{label}</span>
      <span className="text-[11px] text-muted-foreground">{hint}</span>
    </div>
  );
}
