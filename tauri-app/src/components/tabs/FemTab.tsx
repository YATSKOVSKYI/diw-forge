import { useState, useEffect } from "react";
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
  ChevronUp
} from "lucide-react";
import {
  sectionVisibilityMask,
  type TrimSide,
  type TrimDiagnostics
} from "@/lib/types";
import { cn } from "@/lib/utils";

export function FemTab() {
  const scaffold    = useApp((s) => s.scaffold);
  const setScaffold = useApp((s) => s.setScaffold);

  const parsed      = useApp((s) => s.parsed);
  const tube        = useApp((s) => s.tube);
  const layerMin    = useApp((s) => s.layerMin);
  const layerMax    = useApp((s) => s.layerMax);
  const secVis      = useApp((s) => s.sectionVisible);

  // ── Trim Diagnostics State ────────────────────────────────────────────────
  const [diagnostics, setDiagnostics] = useState<TrimDiagnostics | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expandLongitudinal, setExpandLongitudinal] = useState(false);
  const [expandErrors, setExpandErrors] = useState(false);

  useEffect(() => {
    if (!parsed || !scaffold.trim_enabled || !scaffold.trim_applied) {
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
          trim_enabled: scaffold.trim_enabled && scaffold.trim_applied,
          trim_offset: scaffold.applied_trim_offset ?? scaffold.trim_offset,
          trim_side: scaffold.trim_side,
          electrodes_enabled: scaffold.electrodes_enabled,
          electrode_thickness: scaffold.electrode_thickness,
          fuse_layers: scaffold.fuse_layers,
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
    scaffold.trim_enabled,
    scaffold.trim_applied,
    scaffold.applied_trim_offset,
    scaffold.trim_side,
    scaffold.electrodes_enabled,
    scaffold.electrode_thickness,
    scaffold.fuse_layers,
    scaffold.layer_spacing,
    secVis,
    layerMin,
    layerMax,
  ]);

  return (
    <>
      <Section title="Simulation preparation">
        <Switch
          label="Trim terminals"
          hint="Cut sacrificial outer serpentine segments"
          checked={scaffold.trim_enabled}
          onChange={(v) => setScaffold({ trim_enabled: v })}
        />
        {scaffold.trim_enabled && (
          <>
            <Slider
              label="Trimming offset" unit="mm"
              value={scaffold.trim_offset}
              min={0.0} max={5.0} step={0.01} digits={2}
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
            min={0.05} max={5.0} step={0.05} digits={2}
            onChange={(v) => setScaffold({ electrode_thickness: v })}
          />
        )}
        <Switch
          label="Fuse layers"
          hint="Fuse overlapping filaments into a single continuous solid body"
          checked={scaffold.fuse_layers}
          onChange={(v) => setScaffold({ fuse_layers: v })}
        />
      </Section>

      {/* ── Trimming Diagnostics Panel ────────────────────────────────────────── */}
      <Section title="Trimming Diagnostics">
        {!scaffold.trim_enabled || !scaffold.trim_applied ? (
          <div className="rounded-xl border border-dashed border-border/60 bg-muted/5 p-4 text-center">
            <Activity className="w-5 h-5 text-muted-foreground/40 mx-auto mb-2" />
            <h4 className="text-[11px] font-medium text-foreground/80">Diagnostics idle</h4>
            <p className="text-[10px] text-muted-foreground max-w-[200px] mx-auto mt-1 leading-normal">
              Enable "Trim terminals" and "Trim filaments" to run real-time solid kernel diagnostics.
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

            {/* Longitudinal Cuts: Disappeared Cylinders */}
            <div className="space-y-1.5">
              <button
                type="button"
                onClick={() => setExpandLongitudinal(!expandLongitudinal)}
                className="w-full flex items-center justify-between p-2 rounded-lg border border-border/40 bg-muted/5 hover:bg-muted/10 transition text-left focus:outline-none"
              >
                <div className="flex items-center gap-2">
                  <AlertTriangle className={cn(
                    "w-4 h-4 shrink-0",
                    diagnostics.longitudinal_disappeared.length > 0 ? "text-amber-500" : "text-muted-foreground/60"
                  )} />
                  <span className="text-[11px] font-medium text-foreground">
                    Longitudinal Cuts
                  </span>
                  <span className={cn(
                    "text-[9px] font-semibold px-1.5 py-0.5 rounded-full",
                    diagnostics.longitudinal_disappeared.length > 0
                      ? "bg-amber-500/10 text-amber-400"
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
                      No longitudinally cut cylinders disappeared.
                    </p>
                  ) : (
                    <>
                      <div className="rounded-md bg-amber-500/5 border border-amber-500/10 p-2 text-[10px] text-amber-200/90 leading-relaxed">
                        Cylinders parallel to the trim plane whose centerlines fall on the discarded side and are outside the physical envelope margin (99% of radius {diagnostics.longitudinal_disappeared[0].filament_radius.toFixed(3)} mm) are completely removed by the centerline-clipping algorithm.
                      </div>
                      {diagnostics.longitudinal_disappeared.map((item, idx) => (
                        <div key={idx} className="p-2 rounded-lg border border-amber-500/10 bg-amber-500/5 text-[10px] space-y-1 font-mono">
                          <div className="flex justify-between items-center text-[9px] font-semibold text-amber-400/95">
                            <span>CYLINDER #{item.toolpath_index}-{item.segment_index}</span>
                            <span>DIST: {item.distance_to_plane.toFixed(3)}mm</span>
                          </div>
                          <div className="text-[9px] text-muted-foreground">
                            Start: ({item.start_point[0].toFixed(2)}, {item.start_point[1].toFixed(2)}, {item.start_point[2].toFixed(2)})
                            <br />
                            End: ({item.end_point[0].toFixed(2)}, {item.end_point[1].toFixed(2)}, {item.end_point[2].toFixed(2)})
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
                        Transverse cutting near U-turn arcs can create extremely short segments that fail `cadcore` corner-fillet constraints (e.g. `CornerRadiusTooLarge`).
                        <br />
                        <span className="font-semibold mt-1 block">💡 Solution:</span>
                        Try adjusting "Trimming offset" slightly or snapping scaffold parameters to a clean tile to shift the trim planes away from vertices.
                      </div>
                      {diagnostics.errors.map((err, idx) => (
                        <div key={idx} className="p-2 rounded-lg border border-destructive/10 bg-destructive/5 text-[10px] space-y-1">
                          <div className="flex justify-between items-center font-semibold text-red-400">
                            <span className="font-mono">PATH #{err.toolpath_index} ({err.error_type})</span>
                          </div>
                          <p className="text-[9px] text-foreground/80 leading-normal">{err.message}</p>
                          <div className="text-[9px] text-muted-foreground font-mono">
                            Start: ({err.start_point[0].toFixed(2)}, {err.start_point[1].toFixed(2)}, {err.start_point[2].toFixed(2)})
                            <br />
                            End: ({err.end_point[0].toFixed(2)}, {err.end_point[1].toFixed(2)}, {err.end_point[2].toFixed(2)})
                          </div>
                        </div>
                      ))}
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Clear diagnostic status indicator */}
            {diagnostics.failed_toolpaths === 0 && diagnostics.longitudinal_disappeared.length === 0 && (
              <div className="flex items-center gap-1.5 text-emerald-400 text-[10px] font-semibold bg-emerald-500/5 p-2 rounded-lg border border-emerald-500/10">
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                <span>Trimming matches solid B-Rep export criteria perfectly!</span>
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
  );
}
