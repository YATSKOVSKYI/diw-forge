import { useState, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { Section }  from "@/components/ui/Section";
import { Slider }   from "@/components/ui/Slider";
import { Switch }   from "@/components/ui/Toggle";
import { Button }   from "@/components/ui/Button";
import { useApp }   from "@/store";
import {
  ShieldCheck,
  Info,
  AlertTriangle,
  CheckCircle2,
  AlertOctagon,
  Activity,
  RefreshCw,
  ChevronDown,
  ChevronUp,
  Ruler,
  BarChart3,
  XCircle,
  Copy,
  Check,
} from "lucide-react";
import {
  sectionVisibilityMask,
  type TrimSide,
  type TrimDiagnostics,
  type TrimPlanesInfo,
  type ClipStats,
  type ToolpathClipDetail,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import { sceneRef } from "@/lib/sceneRef";
import { FemSimulation } from "@/components/tabs/FemSimulation";

// ── Sub-components ────────────────────────────────────────────────────────────

function fmt(v: number, d = 3) { return v.toFixed(d); }

function PlanesPanel({ info }: { info: TrimPlanesInfo }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(true);

  const hasY = info.cut_y_min !== null || info.cut_y_max !== null;
  const hasX = info.cut_x_min !== null || info.cut_x_max !== null;
  const arcRaised = info.offset_raised_by_arc;

  return (
    <div className="space-y-1.5">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="w-full flex items-center justify-between p-2 rounded-lg border border-border/40 bg-muted/5 hover:bg-muted/10 transition text-left focus:outline-none"
      >
        <div className="flex items-center gap-2">
          <Ruler className="w-4 h-4 shrink-0 text-sky-400" />
          <span className="text-[11px] font-medium text-foreground">{t("fem.trim_planes")}</span>
          <span className="text-[9px] font-semibold px-1.5 py-0.5 rounded-full bg-sky-500/10 text-sky-400">
            {info.planes_active} active
          </span>
        </div>
        {open ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
      </button>

      {open && (
        <div className="pl-1.5 pr-1 space-y-2 text-[10px]">

          {/* Reference bounds */}
          <div className="rounded-md border border-border/30 bg-muted/5 p-2 space-y-1">
            <div className="text-[9px] font-semibold uppercase tracking-wider text-muted-foreground/60 mb-1">{t("fem.reference_bounds")}</div>
            <div className="flex justify-between text-muted-foreground font-mono">
              <span>Y</span>
              <span>{fmt(info.ref_y_lo)} → {fmt(info.ref_y_hi)} mm</span>
            </div>
            <div className="flex justify-between text-muted-foreground font-mono">
              <span>X</span>
              <span>{fmt(info.ref_x_lo)} → {fmt(info.ref_x_hi)} mm</span>
            </div>
          </div>

          {/* Y cut planes */}
          {hasY && (
            <div className="rounded-md border border-sky-500/20 bg-sky-500/5 p-2 space-y-1">
              <div className="text-[9px] font-semibold uppercase tracking-wider text-sky-400/80 mb-1">{t("fem.y_cut_planes")}</div>
              {info.cut_y_min !== null && (
                <div className="flex justify-between font-mono text-foreground/80">
                  <span className="text-muted-foreground">{t("fem.lower_front")}</span>
                  <span className="text-sky-300">y = {fmt(info.cut_y_min)}</span>
                </div>
              )}
              {info.cut_y_max !== null && (
                <div className="flex justify-between font-mono text-foreground/80">
                  <span className="text-muted-foreground">{t("fem.upper_back")}</span>
                  <span className="text-sky-300">y = {fmt(info.cut_y_max)}</span>
                </div>
              )}
            </div>
          )}

          {/* X cut planes */}
          {hasX && (
            <div className="rounded-md border border-violet-500/20 bg-violet-500/5 p-2 space-y-1">
              <div className="text-[9px] font-semibold uppercase tracking-wider text-violet-400/80 mb-1">{t("fem.x_cut_planes")}</div>
              {info.cut_x_min !== null && (
                <div className="flex justify-between font-mono text-foreground/80">
                  <span className="text-muted-foreground">{t("fem.left")}</span>
                  <span className="text-violet-300">x = {fmt(info.cut_x_min)}</span>
                </div>
              )}
              {info.cut_x_max !== null && (
                <div className="flex justify-between font-mono text-foreground/80">
                  <span className="text-muted-foreground">Right</span>
                  <span className="text-violet-300">x = {fmt(info.cut_x_max)}</span>
                </div>
              )}
            </div>
          )}

          {/* Offset derivation */}
          <div className="rounded-md border border-border/30 bg-muted/5 p-2 space-y-1">
            <div className="text-[9px] font-semibold uppercase tracking-wider text-muted-foreground/60 mb-1">Offset derivation</div>
            <div className="flex justify-between font-mono text-muted-foreground">
              <span>Requested</span>
              <span>{fmt(info.requested_offset)} mm</span>
            </div>
            {info.arc_radius > 0 && (
              <div className={cn(
                "flex justify-between font-mono",
                arcRaised ? "text-amber-400" : "text-muted-foreground"
              )}>
                <span>Arc radius guard</span>
                <span>{fmt(info.arc_radius)} mm{arcRaised ? " ↑" : ""}</span>
              </div>
            )}
            <div className="flex justify-between font-mono text-foreground/90">
              <span>Effective Y / X</span>
              <span>{fmt(info.effective_offset_y)} / {fmt(info.effective_offset_x)} mm</span>
            </div>
            {arcRaised && (
              <p className="text-[9px] text-amber-400/80 leading-normal mt-0.5">
                Offset was raised to arc_radius ({fmt(info.arc_radius)} mm) to keep the cut on the straight leg — arc was not clipped.
              </p>
            )}
          </div>

          {info.planes_active === 0 && (
            <p className="text-[10px] text-destructive/80 leading-normal">
              No clip planes generated — check that trim is enabled and a trim side is selected.
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function ClipStatsPanel({ stats }: { stats: ClipStats }) {
  const totalCaps = stats.flat_caps_start + stats.flat_caps_end;
  const nothingClipped = stats.paths_clipped === 0 && stats.paths_dropped === 0;

  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2 px-0.5">
        <BarChart3 className="w-4 h-4 shrink-0 text-emerald-400" />
        <span className="text-[11px] font-medium text-foreground">Clip Statistics</span>
      </div>

      {/* Pill grid */}
      <div className="grid grid-cols-4 gap-1 text-center text-[9px] font-semibold">
        <div className={cn(
          "py-1.5 px-0.5 rounded-md",
          stats.paths_clipped > 0 ? "bg-emerald-500/10 text-emerald-400" : "bg-muted/20 text-muted-foreground"
        )}>
          <div className="uppercase tracking-wide text-[8px] mb-0.5">Clipped</div>
          <div className="text-[13px]">{stats.paths_clipped}</div>
        </div>
        <div className={cn(
          "py-1.5 px-0.5 rounded-md",
          stats.paths_unchanged > 0 && stats.paths_clipped === 0
            ? "bg-amber-500/10 text-amber-400"
            : "bg-muted/20 text-muted-foreground"
        )}>
          <div className="uppercase tracking-wide text-[8px] mb-0.5">Intact</div>
          <div className="text-[13px]">{stats.paths_unchanged}</div>
        </div>
        <div className={cn(
          "py-1.5 px-0.5 rounded-md",
          stats.paths_dropped > 0 ? "bg-orange-500/10 text-orange-400" : "bg-muted/20 text-muted-foreground"
        )}>
          <div className="uppercase tracking-wide text-[8px] mb-0.5">Dropped</div>
          <div className="text-[13px]">{stats.paths_dropped}</div>
        </div>
        <div className={cn(
          "py-1.5 px-0.5 rounded-md",
          totalCaps > 0 ? "bg-sky-500/10 text-sky-400" : "bg-muted/20 text-muted-foreground"
        )}>
          <div className="uppercase tracking-wide text-[8px] mb-0.5">Flat caps</div>
          <div className="text-[13px]">{totalCaps}</div>
        </div>
      </div>

      {/* Flat cap breakdown + STEP-only note */}
      {totalCaps > 0 && (
        <div className="space-y-1.5">
          <div className="text-[9px] text-muted-foreground font-mono flex gap-3 pl-1">
            <span>start caps: {stats.flat_caps_start}</span>
            <span>end caps: {stats.flat_caps_end}</span>
            <span>sub-polys: {stats.sub_polys_total}</span>
          </div>
          {/* Explain why the 3D preview looks rounded even when trim is working */}
          <div className="flex items-start gap-2 rounded-lg border border-sky-500/20 bg-sky-500/5 p-2">
            <Info className="w-3.5 h-3.5 text-sky-400 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <p className="text-[10px] font-semibold text-sky-400">
                {totalCaps} flat PLANE cap{totalCaps !== 1 ? "s" : ""} confirmed — kernel is working
              </p>
              <p className="text-[9px] text-muted-foreground leading-normal">
                Flat planar торцы (PLANE faces) exist <span className="font-semibold text-foreground/70">only in the STEP export</span>. The 3D viewport preview always shows rounded hemisphere ends for both tube-mesh and B-Rep capsule modes — this is a preview limitation, not a trim failure. Export to STEP to get the true flat-faced geometry.
              </p>
            </div>
          </div>
        </div>
      )}

      {/* "Nothing was clipped" warning */}
      {nothingClipped && stats.paths_total > 0 && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-500/20 bg-amber-500/5 p-2">
          <XCircle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
          <div className="space-y-0.5">
            <p className="text-[10px] font-semibold text-amber-400">No paths were clipped</p>
            <p className="text-[9px] text-muted-foreground leading-normal">
              All {stats.paths_total} toolpaths are entirely within the trim slab — the cut planes don't intersect any geometry. Check the plane positions above and try a smaller offset.
            </p>
          </div>
        </div>
      )}

      {/* Too aggressive warning */}
      {stats.paths_dropped > 0 && stats.paths_clipped === 0 && (
        <div className="flex items-start gap-2 rounded-lg border border-orange-500/20 bg-orange-500/5 p-2">
          <AlertTriangle className="w-3.5 h-3.5 text-orange-400 shrink-0 mt-0.5" />
          <div className="space-y-0.5">
            <p className="text-[10px] font-semibold text-orange-400">Offset too large — all paths dropped</p>
            <p className="text-[9px] text-muted-foreground leading-normal">
              The slab between the two planes is empty. Reduce the trim offset.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}

function ToolpathTable({ details }: { details: ToolpathClipDetail[] }) {
  const [open, setOpen] = useState(false);
  if (details.length === 0) return null;

  return (
    <div className="space-y-1.5">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="w-full flex items-center justify-between p-2 rounded-lg border border-border/40 bg-muted/5 hover:bg-muted/10 transition text-left focus:outline-none"
      >
        <div className="flex items-center gap-2">
          <BarChart3 className="w-4 h-4 shrink-0 text-violet-400" />
          <span className="text-[11px] font-medium text-foreground">Per-layer clip detail</span>
          <span className="text-[9px] font-semibold px-1.5 py-0.5 rounded-full bg-violet-500/10 text-violet-400">
            {details.length} layers
          </span>
        </div>
        {open ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
      </button>

      {open && (
        <div className="overflow-x-auto rounded-lg border border-border/30">
          <table className="w-full text-[9px] font-mono">
            <thead>
              <tr className="border-b border-border/30 bg-muted/20 text-muted-foreground/60 text-[8px] uppercase tracking-wider">
                <th className="px-2 py-1 text-left">Layer</th>
                <th className="px-2 py-1 text-left">Axis</th>
                <th className="px-2 py-1 text-right">Sub-polys</th>
                <th className="px-2 py-1 text-right">Caps↓</th>
                <th className="px-2 py-1 text-right">Caps↑</th>
                <th className="px-2 py-1 text-right">Parallel removed</th>
                <th className="px-2 py-1 text-right">Removed mm</th>
              </tr>
            </thead>
            <tbody>
              {details.map((d) => {
                const hasRemoval = d.parallel_segs_removed > 0;
                const hasCaps = d.caps_at_lo + d.caps_at_hi > 0;
                return (
                  <tr
                    key={d.toolpath_index}
                    className={cn(
                      "border-b border-border/20",
                      hasRemoval ? "bg-amber-500/5" : "bg-transparent"
                    )}
                  >
                    <td className="px-2 py-1 text-foreground/70">#{d.toolpath_index}</td>
                    <td className="px-2 py-1">
                      <span className={cn(
                        "px-1 py-0.5 rounded text-[8px] font-semibold",
                        d.dominant_axis === "X" ? "bg-violet-500/10 text-violet-400"
                          : d.dominant_axis === "Y" ? "bg-emerald-500/10 text-emerald-400"
                          : "bg-muted text-muted-foreground"
                      )}>
                        {d.dominant_axis}
                      </span>
                    </td>
                    <td className="px-2 py-1 text-right text-foreground/80">{d.sub_poly_count}</td>
                    <td className={cn("px-2 py-1 text-right", hasCaps && d.caps_at_lo > 0 ? "text-sky-400" : "text-muted-foreground/50")}>
                      {d.caps_at_lo}
                    </td>
                    <td className={cn("px-2 py-1 text-right", hasCaps && d.caps_at_hi > 0 ? "text-sky-400" : "text-muted-foreground/50")}>
                      {d.caps_at_hi}
                    </td>
                    <td className={cn("px-2 py-1 text-right", hasRemoval ? "text-amber-400" : "text-muted-foreground/50")}>
                      {d.parallel_segs_removed > 0 ? d.parallel_segs_removed : "—"}
                    </td>
                    <td className={cn("px-2 py-1 text-right", hasRemoval ? "text-amber-400" : "text-muted-foreground/50")}>
                      {d.removed_length_mm > 0 ? `${d.removed_length_mm.toFixed(1)}` : "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Insight: if X-directed layers have removals, explain the U-turn cap */}
      {open && details.some(d => d.dominant_axis === "X" && d.parallel_segs_removed > 0) && (
        <div className="flex items-start gap-2 rounded-lg border border-violet-500/20 bg-violet-500/5 p-2">
          <Info className="w-3.5 h-3.5 text-violet-400 shrink-0 mt-0.5" />
          <p className="text-[9px] text-muted-foreground leading-normal">
            <span className="font-semibold text-violet-400">X-directed layers</span> have their terminal X-leg (at y=filament_radius) removed. Their contribution to the terminal face comes from the <span className="font-semibold">U-turn junction</span> that crosses the trim plane y→0.40 — this junction IS included in the flat caps count (Caps↓) for those layers.
          </p>
        </div>
      )}
    </div>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

export function FemTab() {
  const scaffold    = useApp((s) => s.scaffold);
  const setScaffold = useApp((s) => s.setScaffold);

  const parsed      = useApp((s) => s.parsed);
  const tube        = useApp((s) => s.tube);
  const layerMin    = useApp((s) => s.layerMin);
  const layerMax    = useApp((s) => s.layerMax);
  const secVis      = useApp((s) => s.sectionVisible);
  const precision   = useApp((s) => s.precision);
  const femMode     = useApp((s) => s.femMode);

  const stepVal = precision === 4 ? 0.0001 : precision === 3 ? 0.001 : precision === 2 ? 0.01 : 0.1;

  // ── Trim Diagnostics State ────────────────────────────────────────────────
  const fileName = useApp((s) => s.fileName);
  const [diagnostics, setDiagnostics] = useState<TrimDiagnostics | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandLongitudinal, setExpandLongitudinal] = useState(false);
  const [expandErrors, setExpandErrors] = useState(false);
  const [copied, setCopied] = useState(false);
  const trimControlsAvailable = true;
  const fuseControlsAvailable = false;
  const trimActive = trimControlsAvailable && scaffold.trim_enabled && scaffold.trim_applied;

  const handleCopyDump = () => {
    const threeState = sceneRef.get()?.getThreeClippingDiagnostics();
    
    let md = `# Trimming Diagnostics Dump\n`;
    md += `Generated: ${new Date().toLocaleString()}\n\n`;
    
    md += `## 1. File & Parameters\n`;
    md += `- File: \`${fileName ?? "Unknown"}\`\n`;
    md += `- Trim Enabled: \`${trimActive}\`\n`;
    md += `- Trim Applied: \`${trimActive}\`\n`;
    md += `- Trim Offset: \`${scaffold.trim_offset} mm\`\n`;
    md += `- Trim Side: \`${scaffold.trim_side ?? "both"}\`\n`;
    md += `- Fuse Layers: \`false\`\n\n`;

    md += `## 2. Real-time GPU & Three.js State\n`;
    if (threeState) {
      md += `- Renderer Local Clipping Enabled: \`${threeState.rendererLocalClippingEnabled}\`\n`;
      md += `- Mesh Loaded: \`${threeState.hasMesh}\` (Vertices: ${threeState.meshVertexCount})\n`;
      md += `- Material Clipping Planes Count: \`${threeState.materialClippingPlanesCount}\`\n`;
      md += `- Material Needs Update: \`${threeState.materialNeedsUpdate}\`\n`;
      md += `- Stencil Caps Group Active: \`${threeState.hasStencilCapsGroup}\` (Children: ${threeState.stencilCapsChildrenCount})\n`;
      md += `- Visual Planes Group Active: \`${threeState.hasTrimPlanesGroup}\` (Children: ${threeState.trimPlanesChildrenCount})\n`;
      md += `- Clean Y Bounds: \`${threeState.cleanYBounds ? JSON.stringify(threeState.cleanYBounds) : "null"}\`\n`;
      md += `- Clean X Bounds: \`${threeState.cleanXBounds ? JSON.stringify(threeState.cleanXBounds) : "null"}\`\n`;
    } else {
      md += `*Three.js view state unavailable (sceneRef inactive).*\n`;
    }
    md += `\n`;

    md += `## 3. Rust Backend Diagnostics\n`;
    if (diagnostics) {
      md += `- Total Toolpaths: \`${diagnostics.total_toolpaths}\`\n`;
      md += `- Passed: \`${diagnostics.successful_toolpaths}\`\n`;
      md += `- Failed: \`${diagnostics.failed_toolpaths}\`\n`;
      md += `- Terminal-row Filaments Removed: \`${diagnostics.longitudinal_disappeared.length}\`\n`;
      md += `- Clip Stats:\n`;
      md += `  - Clipped: \`${diagnostics.clip_stats.paths_clipped}\`\n`;
      md += `  - Intact: \`${diagnostics.clip_stats.paths_unchanged}\`\n`;
      md += `  - Dropped: \`${diagnostics.clip_stats.paths_dropped}\`\n`;
      md += `  - Flat Caps: \`${diagnostics.clip_stats.flat_caps_start + diagnostics.clip_stats.flat_caps_end}\` (\`${diagnostics.clip_stats.flat_caps_start}\` start, \`${diagnostics.clip_stats.flat_caps_end}\` end)\n`;
      md += `- Transverse Cut Errors: \`${diagnostics.errors.length}\`\n`;
    } else {
      md += `*Rust diagnostics inactive (trim not yet applied).* \n`;
    }
    md += `\n`;

    md += `## 4. Automated Troubleshooting Checks\n`;
    let checks = [];
    if (threeState) {
      if (!threeState.rendererLocalClippingEnabled) {
        checks.push(`⚠️ **CRITICAL ERROR**: localClippingEnabled is FALSE on WebGLRenderer. GPU clipping will not execute!`);
      }
      if (trimActive && threeState.materialClippingPlanesCount === 0) {
        checks.push(`⚠️ **ERROR**: Material is compiled with 0 clipping planes. Needs recompile (\`needsUpdate = true\`).`);
      }
      if (trimActive && !threeState.hasStencilCapsGroup) {
        checks.push(`⚠️ **WARNING**: Stencil capping group is missing in ThreeScene!`);
      }
      if (trimActive && threeState.stencilCapsChildrenCount === 0) {
        checks.push(`⚠️ **WARNING**: Stencil capping group contains 0 children. No caps rendering.`);
      }
    }
    if (diagnostics && diagnostics.failed_toolpaths > 0) {
      checks.push(`⚠️ **ERROR**: There are ${diagnostics.failed_toolpaths} failed toolpath sweeps. Look under "Transverse Cut Errors" for precise locations.`);
    }
    if (checks.length === 0) {
      checks.push(`✅ **All checks green**: GPU local clipping is active, materials are compiled with clipping planes, and stencil capping meshes are fully active.`);
    }
    md += checks.map(c => `- ${c}`).join('\n') + `\n`;

    navigator.clipboard.writeText(md).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  useEffect(() => {
    if (!parsed || !trimActive) {
      setDiagnostics(null);
      return;
    }

    let active = true;
    const fetchDiagnostics = async () => {
      setLoading(true);
      setError(null);
      try {
        const brepParams = {
          radius: tube.diameter / 2,
          simplify_eps: 0.0,
          max_segments: 0,
          fuse_mode: "per_path",
          fuzzy_tolerance: 0.002,
          use_pipe_shell: false,
          line_path_radius: scaffold.line_path_radius,
          corner_fillet_radius: 0.0,
          fillet_radius: scaffold.line_path_radius,
          solid_fillet_radius: 0.0,
          corner_mode: "auto",
          structure_length: scaffold.structure_length,
          structure_width: scaffold.structure_width,
          trim_enabled: trimActive,
          trim_offset: scaffold.applied_trim_offset ?? scaffold.trim_offset,
          trim_side: scaffold.trim_side,
          electrodes_enabled:      scaffold.electrodes_enabled,
          electrode_thickness:     scaffold.electrode_thickness,
          electrode_corner_radius: scaffold.electrode_corner_radius ?? 0,
          electrode_corner_mode:   scaffold.electrode_corner_mode ?? "vertical",
          electrode_width:         scaffold.electrode_width,
          electrode_height:        scaffold.electrode_height,
          fuse_layers: false,
          layer_spacing: scaffold.layer_spacing,
        };

        const result = await invoke<TrimDiagnostics>("get_trim_diagnostics", {
          parsed,
          brepParams,
          sectionVisible: sectionVisibilityMask(secVis),
          layerMin,
          layerMax,
        });

        if (active) {
          setDiagnostics(result);
        }
      } catch (err) {
        console.error("Failed to fetch trim diagnostics:", err);
        if (active) {
          setError(String(err));
        }
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    };

    fetchDiagnostics();

    return () => {
      active = false;
    };
  }, [
    parsed,
    tube.diameter,
    scaffold.line_path_radius,
    scaffold.structure_length,
    scaffold.structure_width,
    trimActive,
    scaffold.applied_trim_offset,
    scaffold.trim_side,
    scaffold.electrodes_enabled,
    scaffold.electrode_thickness,
    scaffold.layer_spacing,
    secVis,
    layerMin,
    layerMax,
  ]);

  return (
    <>
      {/* ── Steady-state DC conduction solver (V, E, J, I, R, σ_eff) ─────────── */}
      <FemSimulation />

      {femMode === "scaffold" && (
        <>
          <Section title="Simulation preparation">
        <Switch
          label="Trim terminals"
          hint="Trim filaments at terminal boundaries"
          checked={scaffold.trim_enabled}
          onChange={(v) =>
            setScaffold({
              trim_enabled: v,
              trim_applied: v ? scaffold.trim_applied : false,
              applied_trim_offset: v ? scaffold.applied_trim_offset : null,
            })
          }
        />
        {trimControlsAvailable && scaffold.trim_enabled && (
          <>
            <Slider
              label="Trimming offset" unit="mm"
              value={scaffold.trim_offset}
              min={0.0} max={5.0} step={stepVal} digits={Math.max(2, precision)}
              onChange={(v) => setScaffold({ trim_offset: v })}
            />
            <div className="space-y-1.5 pt-1">
              <span className="text-[11px] text-muted-foreground leading-none">Trim filaments</span>
              <div className="flex gap-2">
                <Button
                  variant="primary"
                  size="md"
                  className="flex-1 font-semibold"
                  onClick={() => {
                    let nextOffset = scaffold.trim_offset;
                    if (nextOffset <= 1e-4) {
                      nextOffset = scaffold.filament_diameter / 2;
                    }
                    setScaffold({
                      trim_applied: true,
                      applied_trim_offset: nextOffset,
                      trim_offset: nextOffset, // Keep slider in sync
                    });
                  }}
                >
                  Trim filaments
                </Button>
                {scaffold.trim_applied && (
                  <Button
                    variant="outline"
                    size="md"
                    onClick={() => {
                      setScaffold({
                        trim_applied: false,
                        applied_trim_offset: null,
                      });
                    }}
                  >
                    Reset
                  </Button>
                )}
              </div>
              <p className="text-[9px] text-muted-foreground leading-normal mt-0.5">
                Apply plane clipping to the printed filaments at the current offset.
              </p>
            </div>
            <div className="space-y-2.5 pt-0.5">
              <span className="text-[11px] text-muted-foreground leading-none">Trimming side</span>
              
              <div className="space-y-1">
                <div className="flex justify-between items-center text-[9px] font-semibold tracking-wider text-muted-foreground/60 uppercase">
                  <span>X-Axis (Left / Right)</span>
                </div>
                <div className="grid grid-cols-3 gap-1 p-0.5 rounded-lg border border-border/40 bg-muted/10">
                  {(["both_x", "front", "back"] as TrimSide[]).map((side) => {
                    const label = side === "both_x" ? "Both X" : side === "front" ? "Left only" : "Right only";
                    const active = scaffold.trim_side === side;
                    return (
                      <button
                        key={side}
                        type="button"
                        onClick={() => setScaffold({ trim_side: side })}
                        className={cn(
                          "py-1 px-1.5 text-[9px] font-semibold rounded-md transition-all text-center focus:outline-none",
                          active
                            ? "bg-primary text-primary-foreground shadow-sm"
                            : "text-muted-foreground hover:text-foreground hover:bg-secondary/40"
                        )}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-1">
                <div className="flex justify-between items-center text-[9px] font-semibold tracking-wider text-muted-foreground/60 uppercase">
                  <span>Y-Axis (Front / Back)</span>
                </div>
                <div className="grid grid-cols-3 gap-1 p-0.5 rounded-lg border border-border/40 bg-muted/10">
                  {(["both", "left", "right"] as TrimSide[]).map((side) => {
                    const label = side === "both" ? "Both Y" : side === "left" ? "Front only" : "Back only";
                    const active = scaffold.trim_side === side;
                    return (
                      <button
                        key={side}
                        type="button"
                        onClick={() => setScaffold({ trim_side: side })}
                        className={cn(
                          "py-1 px-1.5 text-[9px] font-semibold rounded-md transition-all text-center focus:outline-none",
                          active
                            ? "bg-primary text-primary-foreground shadow-sm"
                            : "text-muted-foreground hover:text-foreground hover:bg-secondary/40"
                        )}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-1">
                <div className="flex justify-between items-center text-[9px] font-semibold tracking-wider text-muted-foreground/60 uppercase">
                  <span>Multi-Axis</span>
                </div>
                <div className="grid grid-cols-1 gap-1 p-0.5 rounded-lg border border-border/40 bg-muted/10">
                  {(["all"] as TrimSide[]).map((side) => {
                    const label = "All 4 sides";
                    const active = scaffold.trim_side === side;
                    return (
                      <button
                        key={side}
                        type="button"
                        onClick={() => setScaffold({ trim_side: side })}
                        className={cn(
                          "py-1 px-1.5 text-[9px] font-semibold rounded-md transition-all text-center focus:outline-none",
                          active
                            ? "bg-primary text-primary-foreground shadow-sm"
                            : "text-muted-foreground hover:text-foreground hover:bg-secondary/40"
                        )}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </>
        )}
        <Switch
          label="Add silver electrodes"
          hint="Attach silver plate contact boundaries"
          checked={scaffold.electrodes_enabled}
          onChange={(v) => setScaffold({ electrodes_enabled: v })}
        />
        {scaffold.electrodes_enabled && (
          <Slider
            label="Electrode thickness" unit="mm"
            value={scaffold.electrode_thickness}
            min={0.05} max={5.0} step={stepVal} digits={Math.max(2, precision)}
            onChange={(v) => setScaffold({ electrode_thickness: v })}
          />
        )}
        {scaffold.electrodes_enabled && (
          <Switch
            label="Custom electrode width"
            hint="Override auto-calculated width (X-axis)"
            checked={scaffold.electrode_width > 0}
            onChange={(v) => setScaffold({ electrode_width: v ? Math.round(scaffold.structure_length) : 0 })}
          />
        )}
        {scaffold.electrodes_enabled && scaffold.electrode_width > 0 && (
          <Slider
            label="Electrode width" unit="mm"
            value={scaffold.electrode_width}
            min={1.0} max={100.0} step={stepVal} digits={precision}
            onChange={(v) => setScaffold({ electrode_width: v })}
          />
        )}
        {scaffold.electrodes_enabled && (
          <Switch
            label="Custom electrode height"
            hint="Override auto-calculated height (Z-axis)"
            checked={scaffold.electrode_height > 0}
            onChange={(v) => setScaffold({ electrode_height: v ? Math.round(scaffold.layer_spacing * (scaffold.layer_count - 1) + scaffold.filament_diameter) : 0 })}
          />
        )}
        {scaffold.electrodes_enabled && scaffold.electrode_height > 0 && (
          <Slider
            label="Electrode height" unit="mm"
            value={scaffold.electrode_height}
            min={1.0} max={100.0} step={stepVal} digits={precision}
            onChange={(v) => setScaffold({ electrode_height: v })}
          />
        )}
        {scaffold.electrodes_enabled && (
          <Slider
            label="Corner fillet radius" unit="mm"
            value={scaffold.electrode_corner_radius ?? 0}
            min={0.0} max={5.0} step={stepVal} digits={Math.max(2, precision)}
            onChange={(v) => setScaffold({ electrode_corner_radius: v })}
          />
        )}
        {scaffold.electrodes_enabled && (scaffold.electrode_corner_radius ?? 0) > 0 && (
          <div className="space-y-1.5">
            <span className="text-[11px] text-muted-foreground leading-none">Corner rounding mode</span>
            <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg border border-border/40 bg-muted/10">
              {(["corners", "full"] as const).map((mode) => {
                const label = mode === "corners" ? "4 corners (front view)" : "All edges (soap)";
                const hint  = mode === "corners"
                  ? "Rounds top-left, top-right, bottom-left, bottom-right when viewed from front"
                  : "Rounds all 12 edges + 8 corners — Minkowski sphere";
                const active = (scaffold.electrode_corner_mode ?? "corners") === mode;
                return (
                  <button
                    key={mode}
                    type="button"
                    title={hint}
                    onClick={() => setScaffold({ electrode_corner_mode: mode })}
                    className={cn(
                      "py-1 px-1.5 text-[9px] font-semibold rounded-md transition-all text-center focus:outline-none leading-snug",
                      active
                        ? "bg-primary text-primary-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground hover:bg-secondary/40"
                    )}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
            <p className="text-[9px] text-muted-foreground leading-normal">
              {(scaffold.electrode_corner_mode ?? "corners") === "corners"
                ? "Rounds the 4 Y-axis edges — top-left, top-right, bottom-left, bottom-right. Front & back faces stay flat."
                : "Rounds all 12 edges and 8 corners — Minkowski sum with a sphere."}
            </p>
          </div>
        )}
        <Switch
          label="Fuse layers"
          hint="Temporarily unavailable; analytic Boolean union will be implemented in CADCore"
          checked={false}
          onChange={() => setScaffold({ fuse_layers: false })}
          disabled={!fuseControlsAvailable}
        />
      </Section>

      {/* ── Trimming Diagnostics Panel ────────────────────────────────────────── */}
      <Section
        title="Trimming Diagnostics"
        action={
          trimActive && diagnostics && (
            <Button
              variant="outline"
              size="sm"
              onClick={handleCopyDump}
              className="h-6 gap-1 px-2 font-medium text-[9px] uppercase tracking-wider text-muted-foreground hover:text-foreground"
            >
              {copied ? (
                <>
                  <Check className="w-2.5 h-2.5 text-emerald-400" />
                  <span className="text-emerald-400">Copied!</span>
                </>
              ) : (
                <>
                  <Copy className="w-2.5 h-2.5" />
                  <span>Copy Dump</span>
                </>
              )}
            </Button>
          )
        }
      >
        {!trimActive ? (
          <div className="rounded-xl border border-dashed border-border/60 bg-muted/5 p-4 text-center">
            <Activity className="w-5 h-5 text-muted-foreground/40 mx-auto mb-2" />
            <h4 className="text-[11px] font-medium text-foreground/80">Diagnostics idle</h4>
            <p className="text-[10px] text-muted-foreground max-w-[200px] mx-auto mt-1 leading-normal">
              Turn on "Trim terminals" and click "Trim filaments" to run boundary analysis.
            </p>
          </div>
        ) : loading ? (
          <div className="flex items-center justify-center py-6 gap-2 text-[11px] text-muted-foreground">
            <RefreshCw className="w-3.5 h-3.5 animate-spin text-primary" />
            <span>Analyzing kernel boundaries…</span>
          </div>
        ) : error ? (
          <div className="rounded-xl border border-destructive/20 bg-destructive/5 p-3 text-left">
            <div className="flex gap-2 text-destructive">
              <AlertOctagon className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="text-[11px] font-semibold leading-tight">Diagnostic Error</div>
            </div>
            <p className="text-[10px] text-muted-foreground mt-1 font-mono break-all leading-normal">
              {error}
            </p>
          </div>
        ) : diagnostics ? (
          <div className="space-y-3">
            {/* Summary pills */}
            <div className="grid grid-cols-3 gap-1 p-0.5 rounded-lg border border-border/40 bg-muted/10 text-center text-[10px] font-semibold">
              <div className="py-1 px-1 bg-muted/20 rounded-md">
                <span className="text-muted-foreground block text-[9px] uppercase tracking-wider">Total</span>
                <span className="text-foreground text-[12px]">{diagnostics.total_toolpaths}</span>
              </div>
              <div className={cn(
                "py-1 px-1 rounded-md transition-colors",
                diagnostics.failed_toolpaths === 0 ? "bg-emerald-500/10 text-emerald-400" : "bg-amber-500/10 text-amber-400"
              )}>
                <span className="text-muted-foreground block text-[9px] uppercase tracking-wider">Passed</span>
                <span className="text-[12px]">{diagnostics.successful_toolpaths}</span>
              </div>
              <div className={cn(
                "py-1 px-1 rounded-md transition-colors",
                diagnostics.failed_toolpaths > 0 ? "bg-destructive/15 text-red-400" : "bg-muted/20 text-muted-foreground"
              )}>
                <span className="text-muted-foreground block text-[9px] uppercase tracking-wider">Failed</span>
                <span className="text-[12px]">{diagnostics.failed_toolpaths}</span>
              </div>
            </div>

            {/* Parallel-to-plane removals (formerly "Longitudinal Cuts") */}
            <div className="space-y-1.5">
              <button
                type="button"
                onClick={() => setExpandLongitudinal(!expandLongitudinal)}
                className="w-full flex items-center justify-between p-2 rounded-lg border border-border/40 bg-muted/5 hover:bg-muted/10 transition text-left focus:outline-none"
              >
                <div className="flex items-center gap-2">
                  {/* Always info-teal: removal of parallel terminal filaments is CORRECT behavior */}
                  <Info className={cn(
                    "w-4 h-4 shrink-0",
                    diagnostics.longitudinal_disappeared.length > 0 ? "text-sky-400" : "text-muted-foreground/60"
                  )} />
                  <span className="text-[11px] font-medium text-foreground">
                    Terminal-row filaments removed
                  </span>
                  <span className={cn(
                    "text-[9px] font-semibold px-1.5 py-0.5 rounded-full",
                    diagnostics.longitudinal_disappeared.length > 0
                      ? "bg-sky-500/10 text-sky-400"
                      : "bg-muted text-muted-foreground"
                  )}>
                    {diagnostics.longitudinal_disappeared.length}
                  </span>
                </div>
                {expandLongitudinal ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
              </button>

              {expandLongitudinal && (
                <div className="space-y-1.5 pl-1.5 pt-0.5 max-h-[180px] overflow-y-auto pr-1">
                  {diagnostics.longitudinal_disappeared.length === 0 ? (
                    <p className="text-[10px] text-muted-foreground italic leading-normal p-1">
                      No parallel-to-plane terminal filaments detected.
                    </p>
                  ) : (
                    <>
                      {/* Summary banner */}
                      <div className="rounded-md bg-sky-500/5 border border-sky-500/15 p-2 text-[10px] text-sky-200/90 leading-relaxed space-y-1.5">
                        <span className="font-semibold text-sky-300 block">This is correct behavior — not an error.</span>
                        <p>
                          These are <span className="font-semibold">{diagnostics.longitudinal_disappeared[0]?.segment_axis}-direction</span> terminal-row filaments parallel to the <span className="font-semibold">{diagnostics.longitudinal_disappeared[0]?.trim_plane_axis}-trim plane</span>.
                          Their centrelines are exactly one radius outside the slab boundary (dist ≈ −radius = −{diagnostics.longitudinal_disappeared[0]?.filament_radius.toFixed(3)} mm), making them tangent to the plane from outside.
                        </p>
                        <p className="text-sky-100/70">
                          <span className="font-semibold text-sky-300">Why they can't produce a flat cap:</span>{" "}
                          A cylinder whose axis is PARALLEL to the cut plane only touches that plane at a single tangent line (zero area). Only cylinders that CROSS the plane perpendicularly (the Y-direction legs) produce a circular cross-section and therefore a valid PLANE cap face.
                        </p>
                        <p className="text-sky-100/70">
                          <span className="font-semibold text-sky-300">Clip decision (for each segment):</span>{" "}
                          centerline at {(diagnostics.longitudinal_disappeared[0]?.lo_minus_margin + diagnostics.longitudinal_disappeared[0]?.gap_from_threshold).toFixed(3)} mm
                          &lt; threshold {diagnostics.longitudinal_disappeared[0]?.lo_minus_margin.toFixed(3)} mm
                          (= plane − 99%·r) → REMOVED.
                          Gap from threshold: {diagnostics.longitudinal_disappeared[0]?.gap_from_threshold.toFixed(4)} mm.
                        </p>
                        {(diagnostics.longitudinal_disappeared[0]?.offset_to_keep ?? 0) > 0 && (
                          <p className="text-amber-300/80">
                            To KEEP these terminal rows, reduce trim offset to &lt; {diagnostics.longitudinal_disappeared[0]?.offset_to_keep.toFixed(3)} mm — but they still can't produce flat caps (they're parallel to the plane).
                          </p>
                        )}
                      </div>
                      {/* Per-segment list */}
                      {diagnostics.longitudinal_disappeared.map((item, idx) => (
                        <div key={idx} className="p-2 rounded-lg border border-sky-500/10 bg-sky-500/5 text-[10px] space-y-1">
                          <div className="flex justify-between items-center text-[9px] font-semibold text-sky-400/90 font-mono">
                            <span>SEG #{item.toolpath_index}-{item.segment_index} ({item.segment_axis}-dir)</span>
                            <span>dist={item.distance_to_plane.toFixed(3)}mm</span>
                          </div>
                          <div className="text-[9px] text-muted-foreground font-mono">
                            ({item.start_point[0].toFixed(2)}, {item.start_point[1].toFixed(2)}, {item.start_point[2].toFixed(2)}) →
                            ({item.end_point[0].toFixed(2)}, {item.end_point[1].toFixed(2)}, {item.end_point[2].toFixed(2)})
                          </div>
                          <div className="text-[9px] text-muted-foreground/60 font-mono">
                            centerline={( item.lo_minus_margin + item.gap_from_threshold).toFixed(3)} &lt; threshold={item.lo_minus_margin.toFixed(3)} (gap={item.gap_from_threshold.toFixed(4)})
                          </div>
                        </div>
                      ))}
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Transverse Cuts: Solid Sweep Failures */}
            <div className="space-y-1.5">
              <button
                type="button"
                onClick={() => setExpandErrors(!expandErrors)}
                className="w-full flex items-center justify-between p-2 rounded-lg border border-border/40 bg-muted/5 hover:bg-muted/10 transition text-left focus:outline-none"
              >
                <div className="flex items-center gap-2">
                  <AlertOctagon className={cn(
                    "w-4 h-4 shrink-0",
                    diagnostics.errors.length > 0 ? "text-red-500" : "text-muted-foreground/60"
                  )} />
                  <span className="text-[11px] font-medium text-foreground">
                    Transverse Cut Errors
                  </span>
                  <span className={cn(
                    "text-[9px] font-semibold px-1.5 py-0.5 rounded-full",
                    diagnostics.errors.length > 0
                      ? "bg-red-500/15 text-red-400"
                      : "bg-muted text-muted-foreground"
                  )}>
                    {diagnostics.errors.length}
                  </span>
                </div>
                {expandErrors ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
              </button>

              {expandErrors && (
                <div className="space-y-1.5 pl-1.5 pt-0.5 max-h-[220px] overflow-y-auto pr-1">
                  {diagnostics.errors.length === 0 ? (
                    <p className="text-[10px] text-muted-foreground italic leading-normal p-1">
                      All transverse cuts swept successfully.
                    </p>
                  ) : (
                    <>
                      <div className="rounded-md bg-destructive/5 border border-destructive/10 p-2 text-[10px] text-red-200/90 leading-relaxed">
                        Transverse cutting near U-turn arcs can create extremely short segments that fail cadcore corner-fillet constraints (e.g. CornerRadiusTooLarge).
                        <br />
                        <span className="font-semibold mt-1 block">Solution:</span>
                        Try adjusting "Trimming offset" slightly or snapping scaffold parameters to a clean tile to shift the trim planes away from vertices.
                      </div>
                      {diagnostics.errors.map((err, idx) => (
                        <div key={idx} className="p-2 rounded-lg border border-destructive/10 bg-destructive/5 text-[10px] space-y-1">
                          <div className="flex justify-between items-center font-semibold text-red-400">
                            <span className="font-mono">PATH #{err.toolpath_index} ({err.error_type})</span>
                          </div>
                          <p className="text-[9px] text-foreground/80 leading-normal">{err.message}</p>
                          <div className="text-[9px] text-muted-foreground font-mono">
                            ({err.start_point[0].toFixed(2)}, {err.start_point[1].toFixed(2)}, {err.start_point[2].toFixed(2)}) →
                            ({err.end_point[0].toFixed(2)}, {err.end_point[1].toFixed(2)}, {err.end_point[2].toFixed(2)})
                          </div>
                        </div>
                      ))}
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Trim Planes derivation */}
            {diagnostics.planes_info ? (
              <PlanesPanel info={diagnostics.planes_info} />
            ) : (
              <div className="flex items-start gap-2 rounded-lg border border-amber-500/20 bg-amber-500/5 p-2">
                <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                <p className="text-[10px] text-amber-400 leading-normal">
                  No clip planes were generated — trim may be disabled or no trim side is selected.
                </p>
              </div>
            )}

            {/* Clip statistics */}
            <ClipStatsPanel stats={diagnostics.clip_stats} />

            {/* Per-layer breakdown */}
            <ToolpathTable details={diagnostics.toolpath_details} />

            {/* Clear diagnostic status indicator */}
            {diagnostics.failed_toolpaths === 0 &&
             diagnostics.longitudinal_disappeared.length === 0 &&
             diagnostics.clip_stats.paths_clipped > 0 && (
              <div className="flex items-center gap-1.5 text-emerald-400 text-[10px] font-semibold bg-emerald-500/5 p-2 rounded-lg border border-emerald-500/10">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                <span>
                  Trimming OK — {diagnostics.clip_stats.flat_caps_start + diagnostics.clip_stats.flat_caps_end} flat cap{(diagnostics.clip_stats.flat_caps_start + diagnostics.clip_stats.flat_caps_end) !== 1 ? "s" : ""} generated.
                </span>
              </div>
            )}
          </div>
        ) : null}
      </Section>

      <Section title="About FEM preparation">
        <div className="space-y-2.5 text-[11px] leading-relaxed text-muted-foreground">
          <div className="flex gap-2">
            <ShieldCheck className="w-4 h-4 text-primary shrink-0 mt-0.5" />
            <p>
              This panel prepares the CAD B-Rep for electromagnetic or thermal Finite Element Method (FEM) analysis.
            </p>
          </div>
          <div className="flex gap-2">
            <Info className="w-4 h-4 text-muted-foreground/60 shrink-0 mt-0.5" />
            <p>
              Sacrificial outer segments are trimmed to guarantee perfect flat contact surfaces at both ends of the scaffold.
            </p>
          </div>
          <div className="flex gap-2">
            <Info className="w-4 h-4 text-muted-foreground/60 shrink-0 mt-0.5" />
            <p>
              Silver contact plates act as electrical boundary conditions for simulation voltage and current measurements.
            </p>
          </div>
        </div>
      </Section>
        </>
      )}
    </>
  );
}
