import { useEffect, useState, useRef } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { Sparkles, Play, RotateCcw, CheckCircle2, AlertCircle, FileCode2, Scale, Ruler, Activity, Check, ChevronDown } from "lucide-react";
import { Section }  from "@/components/ui/Section";
import { Slider }   from "@/components/ui/Slider";
import { Button }   from "@/components/ui/Button";
import { Switch }   from "@/components/ui/Toggle";
import { useApp }   from "@/store";
import {
  type GcodeExportResult, type LayoutSummary, type ParseResult, type PShapeScaffoldParams,
} from "@/lib/types";
import { cn } from "@/lib/utils";

type SolveVar = "spacing" | "diameter" | "layers" | "length" | "width";

const SOLVE_KEYS = ["spacing", "diameter", "layers", "length", "width"] as const;
const PATH_RADIUS_STEP = 0.01;

function clamp(v: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, v));
}

function floorToStep(v: number, step: number) {
  return Math.floor((v + 1e-9) / step) * step;
}

function ceilToStep(v: number, step: number) {
  return Math.ceil((v - 1e-9) / step) * step;
}

const OrthogonalIcon = ({ className }: { className?: string }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
  >
    <rect x="2" y="2" width="20" height="20" rx="3.5" strokeWidth="1.5" className="opacity-25" />
    <line x1="8" y1="2" x2="8" y2="22" strokeWidth="2.2" />
    <line x1="16" y1="2" x2="16" y2="22" strokeWidth="2.2" />
    <line x1="2" y1="8" x2="22" y2="8" strokeWidth="2.2" />
    <line x1="2" y1="16" x2="22" y2="16" strokeWidth="2.2" />
  </svg>
);

const DiamondIcon = ({ className }: { className?: string }) => (
  <svg
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
  >
    <rect x="2" y="2" width="20" height="20" rx="3.5" strokeWidth="1.5" className="opacity-25" />
    <line x1="2" y1="10" x2="14" y2="22" strokeWidth="2.2" />
    <line x1="10" y1="2" x2="22" y2="14" strokeWidth="2.2" />
    <line x1="2" y1="14" x2="14" y2="2" strokeWidth="2.2" />
    <line x1="10" y1="22" x2="22" y2="10" strokeWidth="2.2" />
  </svg>
);

export function ScaffoldTab() {
  const tauriReady  = isTauri();
  const params      = useApp((s) => s.scaffold);
  const setScaffold = useApp((s) => s.setScaffold);
  const resetScaffold = useApp((s) => s.resetScaffold);
  const setLoaded   = useApp((s) => s.setLoaded);
  const setTube     = useApp((s) => s.setTube);

  const [layout, setLayout] = useState<LayoutSummary | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  const minLinePathRadius = ceilToStep(params.filament_diameter * 0.5 + 0.01, PATH_RADIUS_STEP);
  const maxLinePathRadius = floorToStep(Math.max(0, params.u_shape_width * 0.5), PATH_RADIUS_STEP);
  const linePathAvailable = maxLinePathRadius >= minLinePathRadius;
  const isRadiusInvalid = params.line_path_radius > 0
    && (params.line_path_radius < minLinePathRadius - 1e-6
      || params.line_path_radius > maxLinePathRadius + 1e-6);

  const [filterMode, setFilterMode] = useState<"all" | "infill">("all");
  const [densityType, setDensityType] = useState<"clay" | "pla" | "water" | "custom">("clay");
  const [customDensity, setCustomDensity] = useState<number>(1.8);
  const [targetVolumeInput, setTargetVolumeInput] = useState<string>("");
  interface SolveResult {
    variable: SolveVar;
    targetVolume: number;
    continuous?: { value: number; volume: number };
    clean?: { value: number; volume: number };
    other?: { value: number; volume: number };
  }
  const [solveResult, setSolveResult] = useState<SolveResult | null>(null);
  const [solveError, setSolveError] = useState<string | null>(null);

  const [dropdownOpen, setDropdownOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setDropdownOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const [lockedParams, setLockedParams] = useState<Record<string, boolean>>({
    length: true,
    width: true,
    diameter: true,
    layers: true,
    spacing: false, // Spacing is free by default
  });

  const [solveVariable, setSolveVariable] = useState<SolveVar>("spacing");

  function sanitizeScaffold(next: PShapeScaffoldParams): PShapeScaffoldParams {
    const filamentDiameter = Math.max(0.05, next.filament_diameter);
    const minPath = ceilToStep(filamentDiameter * 0.5 + 0.01, PATH_RADIUS_STEP);

    // Usable bounds
    const edgeOffset = Math.max(0, next.edge_offset);
    const usableL = Math.max(0.01, next.structure_length - 2 * edgeOffset);
    const usableW = Math.max(0.01, next.structure_width - 2 * edgeOffset);

    // Restrict spacing so it fits perpendicular to both orientations
    let maxSpacing = next.alternate_layer_rotation ? Math.min(usableL, usableW) : usableL;
    const minSpacing = filamentDiameter + 0.01;

    // Determine if we can have a line path radius
    const canHaveLinePath = next.filament_spacing >= minPath * 2;
    const wantsLinePath = next.line_path_radius > 0 && canHaveLinePath;

    // Clamp spacing
    const spacing = clamp(
      next.filament_spacing,
      Math.max(minSpacing, wantsLinePath ? minPath * 2 : 0),
      Math.max(minSpacing, maxSpacing)
    );

    const uShapeWidth = spacing;
    const maxPath = floorToStep(Math.max(0, uShapeWidth * 0.5), PATH_RADIUS_STEP);
    const linePathRadius =
      wantsLinePath && maxPath >= minPath
        ? clamp(next.line_path_radius, minPath, maxPath)
        : 0;

    return {
      ...next,
      filament_diameter: filamentDiameter,
      filament_spacing: spacing,
      diamond_angle_1: next.diamond_angle_1 ?? 45.0,
      diamond_angle_2: next.diamond_angle_2 ?? 135.0,
      u_shape_width: uShapeWidth,
      line_path_radius: parseFloat(linePathRadius.toFixed(4)),
      layer_count: Math.max(1, Math.round(next.layer_count)),
      edge_offset: edgeOffset,
    };
  }

  function commitScaffold(patch: Partial<PShapeScaffoldParams>) {
    const current = useApp.getState().scaffold;
    setScaffold(sanitizeScaffold({ ...current, ...patch }));
  }

  // Reconcile solveVariable if the currently selected variable is locked
  useEffect(() => {
    if (lockedParams[solveVariable]) {
      const firstUnlocked = SOLVE_KEYS.find((k) => !lockedParams[k]);
      if (firstUnlocked) {
        setSolveVariable(firstUnlocked);
      }
    }
  }, [lockedParams, solveVariable]);

  // --- Live Mass & Geometry Calculations ---
  let skirtLengthMm = 0;
  if (params.skirt_loops > 0) {
    for (let k = 0; k < params.skirt_loops; k++) {
      const e = params.skirt_gap + k * params.filament_diameter;
      const loopLen = 2 * (params.structure_length + 2 * e) + 2 * (params.structure_width + 2 * e);
      skirtLengthMm += loopLen;
    }
  }

  function calculateLayerLength(layoutObj: { u_count: number; u_length: number }) {
    const N = layoutObj.u_count;
    if (N === 0) return 0;
    
    const centerlineLegLen = Math.max(0, layoutObj.u_length - params.filament_diameter);
    let len = N * centerlineLegLen;
    
    if (N > 1) {
      len += (N - 1) * params.filament_spacing;
      
      if (params.line_path_radius > 1e-6) {
        const shorterSegment = Math.min(centerlineLegLen, params.filament_spacing);
        const R = Math.min(params.line_path_radius, shorterSegment * 0.45);
        const numCorners = 2 * (N - 1);
        const reduction = numCorners * (2 - Math.PI / 2) * R;
        len -= reduction;
      }
    }
    
    if (params.extend_leg_ends) {
      len += params.filament_diameter;
    }
    
    return len;
  }

  let infillLengthMm = 0;
  if (layout) {
    for (let layer = 0; layer < params.layer_count; layer++) {
      const rotated = params.alternate_layer_rotation && ((layer & 1) === 1);
      const layerLayout = rotated ? layout.x_oriented : layout.y_oriented;
      infillLengthMm += calculateLayerLength(layerLayout);
    }
  }

  const totalLengthMm = infillLengthMm + (filterMode === "all" ? skirtLengthMm : 0);
  const filamentDiameter = params.filament_diameter;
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

  // ── Unified volume calculator ──────────────────────────────────────────────
  // Used by BOTH the live display (via infillLengthMm) and the solver.
  // Any override for {length, width, diameter, spacing, layers} is applied;
  // everything else comes from the current `params`.
  // The layout (filament count + leg length) is computed exactly as the Rust
  // backend does it so the solver result always matches the live preview.
  function computeVolumeCm3(overrides: {
    length?: number; width?: number; diameter?: number;
    spacing?: number; layers?: number;
  } = {}, base: PShapeScaffoldParams = params): number {
    const raw = {
      ...base,
      structure_length: overrides.length   ?? base.structure_length,
      structure_width: overrides.width    ?? base.structure_width,
      filament_diameter: overrides.diameter ?? base.filament_diameter,
      filament_spacing: overrides.spacing  ?? base.filament_spacing,
      layer_count: overrides.layers   ?? base.layer_count,
    };
    const sanitized = sanitizeScaffold(raw);

    const length  = sanitized.structure_length;
    const width   = sanitized.structure_width;
    const d       = sanitized.filament_diameter;
    const spacing = sanitized.filament_spacing;
    const layers  = sanitized.layer_count;

    const usableX = Math.max(0, length - 2 * sanitized.edge_offset);
    const usableY = Math.max(0, width  - 2 * sanitized.edge_offset);

    // Build lightweight layout objects (mirrors Rust orientation_layout).
    const yLay = {
      u_length: sanitized.fit_to_structure ? usableY : sanitized.u_shape_length,
      u_count:  Math.floor(Math.max(0, usableX - d) / spacing) + 1,
    };
    const xLay = sanitized.alternate_layer_rotation ? {
      u_length: sanitized.fit_to_structure ? usableX : sanitized.u_shape_length,
      u_count:  Math.floor(Math.max(0, usableY - d) / spacing) + 1,
    } : yLay;

    // Reuse the same calculateLayerLength that drives the live display,
    // but with overridden diameter/spacing injected via a thin wrapper.
    const layerLen = (lObj: { u_count: number; u_length: number }): number => {
      const N = lObj.u_count;
      if (N === 0) return 0;
      const legLen = Math.max(0, lObj.u_length - d);
      let len = N * legLen;
      if (N > 1) {
        len += (N - 1) * spacing;
        if (sanitized.line_path_radius > 1e-6) {
          const R = Math.min(sanitized.line_path_radius, Math.min(legLen, spacing) * 0.45);
          len -= 2 * (N - 1) * (2 - Math.PI / 2) * R;
        }
      }
      if (sanitized.extend_leg_ends) len += d;
      return len;
    };

    let infillMm = 0;
    for (let layer = 0; layer < layers; layer++) {
      const rotated = sanitized.alternate_layer_rotation && ((layer & 1) === 1);
      infillMm += layerLen(rotated ? xLay : yLay);
    }

    // Skirt (same formula as the skirtLengthMm above).
    let skirtMm = 0;
    if (filterMode === "all" && sanitized.skirt_loops > 0) {
      for (let k = 0; k < sanitized.skirt_loops; k++) {
        const e = sanitized.skirt_gap + k * d;
        skirtMm += 2 * (length + 2 * e) + 2 * (width + 2 * e);
      }
    }

    const r = d / 2;
    return (Math.PI * r * r * (infillMm + skirtMm)) / 1000;
  }

  function getCleanPitches(current: PShapeScaffoldParams = params): number[] {
    const usableX = Math.max(0, current.structure_length - 2 * current.edge_offset);
    const usableY = Math.max(0, current.structure_width - 2 * current.edge_offset);

    const candidates = new Set<number>();
    const d = current.filament_diameter;

    for (const extent of [usableX, usableY]) {
      if (extent <= d) continue;
      const span = extent - d;
      const nMax = Math.floor(span / d) + 1;
      for (let n = 2; n <= nMax; n++) {
        const pitch = span / (n - 1);
        if (pitch >= d + 0.01) {
          candidates.add(parseFloat(pitch.toFixed(4)));
        }
      }
    }

    candidates.add(current.filament_spacing);
    return Array.from(candidates).sort((a, b) => a - b);
  }

  function solveForTargetVolume(targetVolCm3: number) {
    setSolveError(null);
    const STEPS = 1000;
    const current = useApp.getState().scaffold;

    type SolveVar = "spacing" | "diameter" | "layers" | "length" | "width";
    const variable: SolveVar = solveVariable;

    let bestVal = 0;
    let bestVol = 0;
    let minDiff = Infinity;

    const sweep = (lo: number, hi: number, integer: boolean) => {
      const n = integer ? Math.round(hi - lo) : STEPS;
      for (let i = 0; i <= n; i++) {
        const v = integer ? lo + i : lo + (hi - lo) * (i / n);
        const overrides: Parameters<typeof computeVolumeCm3>[0] = {};
        if (variable === "spacing")  overrides.spacing  = v;
        if (variable === "diameter") overrides.diameter = v;
        if (variable === "layers")   overrides.layers   = Math.round(v);
        if (variable === "length")   overrides.length   = v;
        if (variable === "width")    overrides.width    = v;
        const vol = computeVolumeCm3(overrides, current);
        const diff = Math.abs(vol - targetVolCm3);
        if (diff < minDiff) { minDiff = diff; bestVal = v; bestVol = vol; }
      }
    };

    const d = current.filament_diameter;
    const p = current.filament_spacing;

    if (variable === "spacing") {
      // Continuous solution
      const lo = d + 0.01;
      const hi = Math.max(lo + 1.0, Math.min(current.structure_length, current.structure_width) * 0.5);
      sweep(lo, hi, false);
      const continuousVal = bestVal;
      const continuousVol = bestVol;

      // Clean tiling pitches solution
      const cleanPitches = getCleanPitches(current);
      let bestCleanVal = current.filament_spacing;
      let bestCleanVol = computeVolumeCm3({ spacing: bestCleanVal }, current);
      let minCleanDiff = Math.abs(bestCleanVol - targetVolCm3);

      for (const pitch of cleanPitches) {
        const vol = computeVolumeCm3({ spacing: pitch }, current);
        const diff = Math.abs(vol - targetVolCm3);
        if (diff < minCleanDiff) {
          minCleanDiff = diff;
          bestCleanVal = pitch;
          bestCleanVol = vol;
        }
      }

      setSolveResult({
        variable,
        targetVolume: targetVolCm3,
        continuous: { value: continuousVal, volume: continuousVol },
        clean: { value: bestCleanVal, volume: bestCleanVol },
      });

      // Default to clean tiling pitch but let them switch in the result card
      setScaffold(sanitizeScaffold({ ...current, filament_spacing: bestCleanVal, u_shape_width: bestCleanVal }));
    } else {
      let lo = 0;
      let hi = 0;
      if (variable === "diameter") {
        lo = 0.05;
        hi = Math.max(0.06, p - 0.01);
        sweep(lo, hi, false);
      } else if (variable === "layers") {
        sweep(1, 100, true);
        bestVal = Math.round(bestVal);
      } else if (variable === "length") {
        sweep(0.5, 200, false);
      } else if (variable === "width") {
        sweep(0.5, 200, false);
      }

      setSolveResult({
        variable,
        targetVolume: targetVolCm3,
        other: { value: bestVal, volume: bestVol },
      });

      const patch: Partial<PShapeScaffoldParams> = {};
      if (variable === "diameter") patch.filament_diameter = bestVal;
      if (variable === "layers")   patch.layer_count = bestVal;
      if (variable === "length")   patch.structure_length = bestVal;
      if (variable === "width")    patch.structure_width = bestVal;

      setScaffold(sanitizeScaffold({ ...current, ...patch }));
    }
  }

  // Live layout preview — debounced to avoid IPC spam while dragging
  useEffect(() => {
    if (!tauriReady) { setLayout(null); return; }
    const id = setTimeout(() => {
      invoke<LayoutSummary>("compute_scaffold_layout", { params })
        .then(setLayout)
        .catch(console.error);
    }, 60);
    return () => clearTimeout(id);
  }, [params]);

  async function generate() {
    if (!tauriReady) {
      setStatus({ ok: false, msg: "Generation uses Tauri IPC. Start the desktop app with `npm run tauri dev`." });
      return;
    }
    try {
      const result = await invoke<ParseResult>("generate_scaffold", { params });
      const tag = `Scaffold ${params.structure_length}×${params.structure_width} mm`;
      setLoaded(tag, result);
      // Sync the viewport tube diameter to the scaffold's filament diameter so
      // the user doesn't have to manually match it in the Render tab.
      setTube({ diameter: params.filament_diameter });
      setStatus({ ok: true, msg: `Generated · ${result.segments.length} segments · ${result.layer_count} layers` });
    } catch (e) {
      setStatus({ ok: false, msg: String(e) });
    }
  }

  async function suggest() {
    if (!tauriReady) {
      setStatus({ ok: false, msg: "Suggest uses Tauri IPC. Start the desktop app with `npm run tauri dev`." });
      return;
    }
    try {
      const targetVolume = parseFloat(targetVolumeInput);
      const unlocked = SOLVE_KEYS.filter((key) => !lockedParams[key]);
      if (Number.isFinite(targetVolume) && targetVolume > 0 && unlocked.length > 0) {
        solveForTargetVolume(targetVolume);
        setStatus({ ok: true, msg: `Suggested ${solveVariable} for ${targetVolume.toFixed(3)} cm³ target volume` });
        return;
      }

      if (lockedParams.spacing) {
        setStatus({ ok: false, msg: "Spacing is locked, so Suggest cannot change the clean-tile pitch. Unlock Spacing or use target volume solving." });
        return;
      }

      const updated = await invoke<PShapeScaffoldParams>("snap_scaffold_pitch", { params });
      setScaffold(sanitizeScaffold(updated));
      setStatus({ ok: true, msg: "Suggested clean-tile spacing and clamped dependent radii" });
    } catch (e) {
      console.error(e);
      setStatus({ ok: false, msg: String(e) });
    }
  }

  function reset() { resetScaffold(); setStatus(null); }

  async function exportGcode() {
    if (!tauriReady) {
      setStatus({ ok: false, msg: "Export uses Tauri IPC. Start the desktop app with `npm run tauri dev`." });
      return;
    }
    const path = await save({
      defaultPath: `scaffold_${params.structure_length}x${params.structure_width}.gcode`,
      filters: [{ name: "G-code", extensions: ["gcode", "gc"] }],
    });
    if (!path) return;
    try {
      const res = await invoke<GcodeExportResult>("export_scaffold_gcode", { params, path });
      setStatus({
        ok: true,
        msg: `Exported · ${res.extrude_moves} extrusion + ${res.travel_moves} travel moves`,
      });
    } catch (e) {
      setStatus({ ok: false, msg: String(e) });
    }
  }

  return (
    <>
      {/* ── Topology ────────────────────────────────────────────────────────── */}
      <Section title="Topology" className={cn("transition-all duration-200", dropdownOpen && "relative z-50")}>
        <div className="relative" ref={dropdownRef}>
          <button
            type="button"
            onClick={() => setDropdownOpen(!dropdownOpen)}
            className="flex items-center justify-between w-full px-2.5 py-1.5 text-xs font-medium rounded-lg border border-border/50 bg-secondary/35 hover:bg-secondary/50 hover:border-border transition-all duration-200 shadow-sm"
          >
            <div className="flex items-center gap-2.5">
              <span className="p-1 rounded bg-background/50 border border-border/30 text-primary flex items-center justify-center shrink-0">
                {params.pattern === "orthogonal" ? (
                  <OrthogonalIcon className="w-3.5 h-3.5" />
                ) : (
                  <DiamondIcon className="w-3.5 h-3.5" />
                )}
              </span>
              <span className="text-foreground font-medium text-[11px]">
                {params.pattern === "orthogonal" ? "Orthogonal Grid" : "Diamond Grid"}
              </span>
            </div>
            <ChevronDown
              className={cn(
                "w-3.5 h-3.5 text-muted-foreground transition-transform duration-200 mr-0.5",
                dropdownOpen && "rotate-180"
              )}
            />
          </button>

          {dropdownOpen && (
            <div className="absolute left-0 right-0 z-50 mt-1.5 p-1 bg-background/95 backdrop-blur-md border border-border rounded-lg shadow-xl animate-in fade-in slide-in-from-top-1 duration-100 flex flex-col gap-0.5">
              <button
                type="button"
                onClick={() => {
                  commitScaffold({ pattern: "orthogonal" });
                  setDropdownOpen(false);
                }}
                className={cn(
                  "flex items-center justify-between w-full p-2 rounded-md transition-colors text-left",
                  params.pattern === "orthogonal"
                    ? "bg-primary/10 text-primary"
                    : "hover:bg-secondary/40 text-foreground"
                )}
              >
                <div className="flex items-center gap-3">
                  <span className="p-1.5 rounded-md bg-secondary/50 border border-border/40 text-primary shrink-0 flex items-center justify-center">
                    <OrthogonalIcon className="w-4 h-4" />
                  </span>
                  <div>
                    <div className="text-[11px] font-semibold">Orthogonal Grid</div>
                    <div className="text-[9px] text-muted-foreground leading-normal mt-0.5">
                      Standard perpendicular grid crossing at 90°
                    </div>
                  </div>
                </div>
                {params.pattern === "orthogonal" && (
                  <Check className="w-3.5 h-3.5 text-primary shrink-0 mr-1" />
                )}
              </button>

              <button
                type="button"
                onClick={() => {
                  commitScaffold({ pattern: "diamond" });
                  setDropdownOpen(false);
                }}
                className={cn(
                  "flex items-center justify-between w-full p-2 rounded-md transition-colors text-left",
                  params.pattern === "diamond"
                    ? "bg-primary/10 text-primary"
                    : "hover:bg-secondary/40 text-foreground"
                )}
              >
                <div className="flex items-center gap-3">
                  <span className="p-1.5 rounded-md bg-secondary/50 border border-border/40 text-primary shrink-0 flex items-center justify-center">
                    <DiamondIcon className="w-4 h-4" />
                  </span>
                  <div>
                    <div className="text-[11px] font-semibold">Diamond Grid</div>
                    <div className="text-[9px] text-muted-foreground leading-normal mt-0.5">
                      Inclined meanders crossing at 90° (Paper Model)
                    </div>
                  </div>
                </div>
                {params.pattern === "diamond" && (
                  <Check className="w-3.5 h-3.5 text-primary shrink-0 mr-1" />
                )}
              </button>
            </div>
          )}
        </div>
        {params.pattern === "diamond" && (
          <div className="mt-4 pt-3.5 border-t border-border/30 flex flex-col gap-3.5">
            <Slider
              label="Layer 1 angle" unit="°"
              value={params.diamond_angle_1}
              min={-180} max={180} step={5} digits={0}
              onChange={(v) => commitScaffold({ diamond_angle_1: v })}
            />
            <Slider
              label="Layer 2 angle" unit="°"
              value={params.diamond_angle_2}
              min={-180} max={180} step={5} digits={0}
              onChange={(v) => commitScaffold({ diamond_angle_2: v })}
            />
          </div>
        )}
      </Section>

      {/* ── Structure ───────────────────────────────────────────────────────── */}
      <Section title="Structure">
        <Slider
          label="Length" unit="mm"
          value={params.structure_length}
          min={0.5} max={200} step={0.5} digits={1}
          locked={lockedParams.length}
          onLockToggle={(locked) => setLockedParams((prev) => ({ ...prev, length: locked }))}
          onChange={(v) => commitScaffold({ structure_length: v })}
        />
        <Slider
          label="Width" unit="mm"
          value={params.structure_width}
          min={0.5} max={200} step={0.5} digits={1}
          locked={lockedParams.width}
          onLockToggle={(locked) => setLockedParams((prev) => ({ ...prev, width: locked }))}
          onChange={(v) => commitScaffold({ structure_width: v })}
        />
        <Slider
          label="Edge offset" unit="mm"
          value={params.edge_offset}
          min={0} max={20} step={0.1} digits={1}
          onChange={(v) => commitScaffold({ edge_offset: v })}
        />
      </Section>

      {/* ── Filament ────────────────────────────────────────────────────────── */}
      <Section title="Filament">
        <Slider
          label="Diameter" unit="mm"
          value={params.filament_diameter}
          min={0.05} max={5} step={0.01} digits={2}
          locked={lockedParams.diameter}
          onLockToggle={(locked) => setLockedParams((prev) => ({ ...prev, diameter: locked }))}
          onChange={(v) => commitScaffold({ filament_diameter: v })}
        />
        <Slider
          label="Spacing" unit="mm"
          value={params.filament_spacing}
          min={0.05} max={20} step={0.05} digits={2}
          locked={lockedParams.spacing}
          onLockToggle={(locked) => setLockedParams((prev) => ({ ...prev, spacing: locked }))}
          onChange={(v) => commitScaffold({ filament_spacing: v, u_shape_width: v })}
        />
        <Switch
          label="Line path radius"
          hint={`Safe CAD sweep range ${minLinePathRadius.toFixed(2)}-${maxLinePathRadius.toFixed(2)} mm from current diameter and spacing`}
          checked={params.line_path_radius > 0 && linePathAvailable}
          onChange={(v) => commitScaffold({ line_path_radius: v ? Math.min(Math.max(params.line_path_radius, minLinePathRadius), Math.max(maxLinePathRadius, minLinePathRadius)) : 0 })}
        />
        {params.line_path_radius > 0 && linePathAvailable && (
          <Slider
            label="Path radius" unit="mm"
            value={clamp(params.line_path_radius, minLinePathRadius, maxLinePathRadius)}
            min={minLinePathRadius} max={maxLinePathRadius} step={PATH_RADIUS_STEP} digits={2}
            onChange={(v) => commitScaffold({ line_path_radius: v })}
          />
        )}
        {isRadiusInvalid && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 text-amber-500 p-3 text-[12px] flex items-start gap-2 mt-2">
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
            <span>
              Path radius (<strong>{params.line_path_radius.toFixed(2)} mm</strong>) must be between <strong>{minLinePathRadius.toFixed(2)}</strong> and <strong>{maxLinePathRadius.toFixed(2)} mm</strong>. Increase spacing or adjust the radius.
            </span>
          </div>
        )}
      </Section>

      {/* ── Leg length ──────────────────────────────────────────────────────── */}
      <Section title="Leg length">
        <Switch
          label="Fit to structure"
          hint="Legs span the perpendicular extent per layer"
          checked={params.fit_to_structure}
          onChange={(v) => commitScaffold({ fit_to_structure: v })}
        />
        <Slider
          label="Manual length" unit="mm"
          value={params.u_shape_length}
          min={0.1} max={200} step={0.1} digits={1}
          disabled={params.fit_to_structure}
          onChange={(v) => commitScaffold({ u_shape_length: v })}
        />
      </Section>

      {/* ── Layers ──────────────────────────────────────────────────────────── */}
      <Section title="Layers">
        <Slider
          label="Count"
          value={params.layer_count}
          min={1} max={100} step={1} digits={0}
          locked={lockedParams.layers}
          onLockToggle={(locked) => setLockedParams((prev) => ({ ...prev, layers: locked }))}
          onChange={(v) => commitScaffold({ layer_count: Math.max(1, Math.round(v)) })}
        />
        <Slider
          label="Spacing" unit="mm"
          value={params.layer_spacing}
          min={0.01} max={5} step={0.01} digits={2}
          onChange={(v) => commitScaffold({ layer_spacing: v })}
        />

        <div className="pt-1 space-y-2">
          <Switch
            label="Alternate orientation (90°)"
            checked={params.alternate_layer_rotation}
            onChange={(v) => commitScaffold({ alternate_layer_rotation: v })}
          />
          <Switch
            label="Alternate direction (180°)"
            checked={params.alternate_path_direction}
            onChange={(v) => commitScaffold({ alternate_path_direction: v })}
          />
          <Switch
            label="Extend end-caps to edge"
            checked={params.extend_leg_ends}
            onChange={(v) => commitScaffold({ extend_leg_ends: v })}
          />
          <Switch
            label="Clean layer start"
            hint="Each new layer starts at the XY point closest to where the previous one ended — minimises inter-layer travel. Use Suggest to guarantee a perfect clean tile."
            checked={params.clean_layer_start}
            onChange={(v) => commitScaffold({ clean_layer_start: v })}
          />
          {params.clean_layer_start && layout && !layout.fully_clean && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 text-amber-500 p-2.5 text-[11px] flex items-start gap-2">
              <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>
                Layers don't tile cleanly — the start point may shift slightly each layer.
                Press <strong>Suggest</strong> to auto-set a clean-tiling pitch.
              </span>
            </div>
          )}
        </div>
      </Section>

      {/* ── Live preview ────────────────────────────────────────────────────── */}
      {layout && (
        <Section title="Live preview">
          <PreviewLine
            ok={layout.y_oriented.clean_tile}
            text={`Y-layer · ${layout.y_oriented.u_count} filaments · leg ${layout.y_oriented.u_length.toFixed(2)} mm`}
          />
          {params.alternate_layer_rotation && (
            <PreviewLine
              ok={layout.x_oriented.clean_tile}
              text={`X-layer · ${layout.x_oriented.u_count} filaments · leg ${layout.x_oriented.u_length.toFixed(2)} mm`}
            />
          )}
          <p className="text-[11px] text-muted-foreground pt-0.5">
            Bounds: {params.structure_length.toFixed(1)} × {params.structure_width.toFixed(1)} ×{" "}
            {layout.total_height.toFixed(1)} mm
          </p>
          {layout.fully_clean ? (
            <p className="text-[11px] text-success flex items-center gap-1">
              <CheckCircle2 className="w-3 h-3" /> Tiles cleanly
            </p>
          ) : (
            <p className="text-[11px] text-warning flex items-center gap-1">
              <AlertCircle className="w-3 h-3" />
              Suggested pitch for clean tile: {layout.suggested_pitch.toFixed(3)} mm
            </p>
          )}
        </Section>
      )}

      {/* ── Mass & Geometry Properties ────────────────────────────────────────── */}
      {layout && (
        <Section title="Mass & Geometry Properties">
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
              All Extrusions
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
              Infill Only
            </button>
          </div>

          {/* Calculations Grid */}
          <div className="grid grid-cols-2 gap-2 bg-card/30 p-2.5 rounded-xl border border-border/40">
            <div className="space-y-0.5">
              <p className="text-[10px] text-muted-foreground uppercase tracking-wider flex items-center gap-1">
                <Ruler className="w-3.5 h-3.5 text-primary/80" /> Path Length
              </p>
              <p className="text-[13px] font-semibold font-mono tabular-nums text-foreground/90">
                {totalLengthM.toFixed(2)} <span className="text-[10px] font-normal text-muted-foreground">m</span>
              </p>
            </div>

            <div className="space-y-0.5">
              <p className="text-[10px] text-muted-foreground uppercase tracking-wider flex items-center gap-1">
                <Activity className="w-3.5 h-3.5 text-primary/80" /> Surface Area
              </p>
              <p className="text-[13px] font-semibold font-mono tabular-nums text-foreground/90">
                {surfaceAreaCm2.toFixed(2)} <span className="text-[10px] font-normal text-muted-foreground">cm²</span>
              </p>
            </div>

            <div className="space-y-0.5">
              <p className="text-[10px] text-muted-foreground uppercase tracking-wider flex items-center gap-1">
                <Scale className="w-3.5 h-3.5 text-primary/80" /> Volume
              </p>
              <p className="text-[13px] font-semibold font-mono tabular-nums text-foreground/90">
                {volumeCm3.toFixed(3)} <span className="text-[10px] font-normal text-muted-foreground">cm³</span>
              </p>
            </div>

            <div className="space-y-0.5">
              <p className="text-[10px] text-muted-foreground uppercase tracking-wider flex items-center gap-1">
                <Scale className="w-3.5 h-3.5 text-primary/80" /> Est. Weight
              </p>
              <p className="text-[13px] font-semibold font-mono tabular-nums text-foreground/90">
                {massGrams.toFixed(2)} <span className="text-[10px] font-normal text-muted-foreground">g</span>
              </p>
            </div>
          </div>

          {/* Density Configurator */}
          <div className="space-y-1.5 mt-2">
            <p className="text-[11px] text-muted-foreground">Material Density (g/cm³)</p>
            <div className="grid grid-cols-4 gap-1">
              {(["clay", "pla", "water", "custom"] as const).map((type) => {
                const labels = { clay: "Clay", pla: "PLA", water: "Water", custom: "Custom" };
                return (
                  <button
                    key={type}
                    type="button"
                    onClick={() => setDensityType(type)}
                    className={cn(
                      "py-1 text-[10px] font-medium rounded-md transition-colors border",
                      densityType === type
                        ? "bg-secondary text-secondary-foreground border-border/80"
                        : "bg-transparent border-border/30 text-muted-foreground hover:bg-secondary/40 hover:text-foreground",
                    )}
                  >
                    {labels[type]}
                  </button>
                );
              })}
            </div>

            {densityType === "custom" && (
              <div className="flex items-center gap-2 mt-1.5">
                <input
                  type="number"
                  min={0.1}
                  max={10.0}
                  step={0.05}
                  value={customDensity}
                  onChange={(e) => setCustomDensity(parseFloat(e.target.value) || 1.0)}
                  className="w-full h-7 px-2 text-[12px] bg-card/60 border border-border/40 rounded-md text-foreground font-mono focus:outline-none focus:border-primary/50"
                />
                <span className="text-[11px] text-muted-foreground shrink-0">g/cm³</span>
              </div>
            )}
          </div>

          {/* Volumetric Target Design Tool */}
          <div className="mt-3 pt-3 border-t border-border/40 space-y-2.5">
            <p className="text-[11px] font-semibold text-foreground flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-primary animate-pulse" /> Volumetric Target Design
            </p>

            {/* Describe locked/unlocked state */}
            {(() => {
              const paramKeys = ["spacing", "diameter", "layers", "length", "width"] as const;
              const unlockedKeys = paramKeys.filter((k) => !lockedParams[k]);
              const allLocked = unlockedKeys.length === 0;

              const PARAM_LABELS: Record<string, string> = {
                spacing:  "Spacing",
                diameter: "Diameter",
                layers:   "Layers",
                length:   "Length",
                width:    "Width",
              };

              if (allLocked) {
                return (
                  <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 text-amber-500 p-2.5 text-[11px] flex items-start gap-2">
                    <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                    <span>All parameters are locked. Unlock at least one parameter using the 🔓 icon on the slider to allow solving.</span>
                  </div>
                );
              }

              return (
                <>
                  <p className="text-[11px] text-muted-foreground leading-snug">
                    Select which <strong>unlocked</strong> parameter the solver should adjust to hit your target volume. Locked (🔒) parameters stay fixed.
                  </p>

                  {/* Solve variable selector — only unlocked params */}
                  <div className="space-y-1">
                    <p className="text-[10px] text-muted-foreground uppercase tracking-wider">Solve for</p>
                    <div className="flex flex-wrap gap-1">
                      {unlockedKeys.map((key) => (
                        <button
                          key={key}
                          type="button"
                          onClick={() => setSolveVariable(key)}
                          className={cn(
                            "px-2.5 py-1 text-[11px] font-medium rounded-lg border transition-all",
                            solveVariable === key
                              ? "bg-primary text-primary-foreground border-primary/80 shadow-sm shadow-primary/30"
                              : "bg-transparent border-border/40 text-muted-foreground hover:bg-secondary/40 hover:text-foreground hover:border-border/70"
                          )}
                        >
                          {PARAM_LABELS[key]}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Target volume input + Solve button */}
                  <div className="flex gap-1.5 items-center">
                    <div className="relative flex-1">
                      <input
                        type="text"
                        value={targetVolumeInput}
                        onChange={(e) => setTargetVolumeInput(e.target.value)}
                        placeholder="e.g. 3.0"
                        className="w-full h-8 px-2 pr-10 text-[12px] bg-card/60 border border-border/40 rounded-md text-foreground font-mono focus:outline-none focus:border-primary/50"
                      />
                      <span className="absolute right-2.5 top-2 text-[9px] text-muted-foreground uppercase font-semibold">cm³</span>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        const val = parseFloat(targetVolumeInput);
                        if (isNaN(val) || val <= 0) {
                          setSolveError("⚠ Invalid volume input. Please enter a positive number.");
                          setSolveResult(null);
                          return;
                        }
                        setSolveError(null);
                        solveForTargetVolume(val);
                      }}
                    >
                      Solve
                    </Button>
                  </div>

                  {solveError && (
                    <div className="rounded-xl border border-destructive/30 bg-destructive/5 text-destructive p-2.5 text-[11px] flex items-start gap-2 mt-2">
                      <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                      <span>{solveError}</span>
                    </div>
                  )}

                  {solveResult && (
                    <div className="space-y-2 mt-2">
                      {solveResult.variable === "spacing" ? (
                        <>
                          <p className="text-[11px] text-muted-foreground leading-snug">
                            Select a solved pitch to apply to Spacing:
                          </p>
                          <div className="grid grid-cols-2 gap-2">
                            {/* Clean-tiling spacing option card */}
                            {solveResult.clean && (
                              <button
                                type="button"
                                onClick={() => {
                                  const v = solveResult.clean!.value;
                                  commitScaffold({ filament_spacing: v, u_shape_width: v });
                                }}
                                className={cn(
                                  "text-left p-2.5 rounded-xl border text-[11px] transition-all flex flex-col justify-between hover:bg-secondary/20",
                                  Math.abs(params.filament_spacing - solveResult.clean.value) < 1e-4
                                    ? "border-primary bg-primary/5 shadow-sm shadow-primary/20"
                                    : "border-border/40 bg-card/30"
                                )}
                              >
                                <div className="w-full">
                                  <div className="flex items-center justify-between mb-1">
                                    <span className="font-semibold text-foreground">Clean-Tiling</span>
                                    {Math.abs(params.filament_spacing - solveResult.clean.value) < 1e-4 && (
                                      <span className="w-1.5 h-1.5 rounded-full bg-primary" />
                                    )}
                                  </div>
                                  <p className="font-mono font-medium text-[12px] text-foreground/90">
                                    {solveResult.clean.value.toFixed(3)} mm
                                  </p>
                                  <p className="text-[10px] text-muted-foreground mt-0.5">
                                    Vol: {solveResult.clean.volume.toFixed(3)} cm³
                                  </p>
                                </div>
                                <span className="text-[9px] text-success font-medium mt-1.5 flex items-center gap-0.5">
                                  <Check className="w-3 h-3" /> Tiles cleanly
                                </span>
                              </button>
                            )}

                            {/* Continuous spacing option card */}
                            {solveResult.continuous && (
                              <button
                                type="button"
                                onClick={() => {
                                  const v = solveResult.continuous!.value;
                                  commitScaffold({ filament_spacing: v, u_shape_width: v });
                                }}
                                className={cn(
                                  "text-left p-2.5 rounded-xl border text-[11px] transition-all flex flex-col justify-between hover:bg-secondary/20",
                                  Math.abs(params.filament_spacing - solveResult.continuous.value) < 1e-4
                                    ? "border-primary bg-primary/5 shadow-sm shadow-primary/20"
                                    : "border-border/40 bg-card/30"
                                )}
                              >
                                <div className="w-full">
                                  <div className="flex items-center justify-between mb-1">
                                    <span className="font-semibold text-foreground">Continuous</span>
                                    {Math.abs(params.filament_spacing - solveResult.continuous.value) < 1e-4 && (
                                      <span className="w-1.5 h-1.5 rounded-full bg-primary" />
                                    )}
                                  </div>
                                  <p className="font-mono font-medium text-[12px] text-foreground/90">
                                    {solveResult.continuous.value.toFixed(3)} mm
                                  </p>
                                  <p className="text-[10px] text-muted-foreground mt-0.5">
                                    Vol: {solveResult.continuous.volume.toFixed(3)} cm³
                                  </p>
                                </div>
                                <span className="text-[9px] text-muted-foreground font-medium mt-1.5 flex items-center gap-0.5">
                                  Err: {Math.abs(solveResult.continuous.volume - solveResult.targetVolume).toFixed(4)} cm³
                                </span>
                              </button>
                            )}
                          </div>
                        </>
                      ) : (
                        solveResult.other && (
                          <div className="bg-emerald-500/5 border border-emerald-500/20 text-emerald-500 rounded-xl p-3 text-[11px] space-y-1">
                            <div className="flex items-center gap-1.5 font-medium text-[12px]">
                              <CheckCircle2 className="w-4 h-4 shrink-0" />
                              <span>Solved for {solveResult.variable} successfully!</span>
                            </div>
                            <p className="text-[11px] text-muted-foreground">
                              Target Volume: <strong>{solveResult.targetVolume.toFixed(3)} cm³</strong>
                            </p>
                            <p className="text-foreground/90 font-mono text-[12px]">
                              {solveResult.variable}: <strong>{solveResult.other.value.toFixed(solveResult.variable === "layers" ? 0 : 3)}</strong> {solveResult.variable === "layers" ? "" : "mm"}
                            </p>
                            <p className="text-[11px] text-muted-foreground">
                              Resulting Volume: <strong>{solveResult.other.volume.toFixed(3)} cm³</strong> (error: {Math.abs(solveResult.other.volume - solveResult.targetVolume).toFixed(4)} cm³)
                            </p>
                          </div>
                        )
                      )}
                    </div>
                  )}
                </>
              );
            })()}
          </div>
        </Section>
      )}

      {/* ── Skirt ───────────────────────────────────────────────────────────── */}
      <Section title="Skirt">
        <Slider
          label="Loops"
          value={params.skirt_loops}
          min={0} max={10} step={1} digits={0}
          onChange={(v) => commitScaffold({ skirt_loops: Math.max(0, Math.round(v)) })}
        />
        <Slider
          label="Gap from part" unit="mm"
          value={params.skirt_gap}
          min={0} max={20} step={0.1} digits={1}
          disabled={params.skirt_loops === 0}
          onChange={(v) => commitScaffold({ skirt_gap: Math.max(0, v) })}
        />
      </Section>

      {/* ── Simulation preparation ───────────────────────────────────────────── */}
      <Section title="Simulation preparation">
        <Switch
          label="Trim terminals"
          hint="Cut sacrificial outer serpentine segments"
          checked={params.trim_enabled}
          onChange={(v) => commitScaffold({ trim_enabled: v })}
        />
        {params.trim_enabled && (
          <Slider
            label="Trimming offset" unit="mm"
            value={params.trim_offset}
            min={0.01} max={5.0} step={0.01} digits={2}
            onChange={(v) => commitScaffold({ trim_offset: v })}
          />
        )}
        <Switch
          label="Add silver electrodes"
          hint="Attach silver plate contact boundaries"
          checked={params.electrodes_enabled}
          onChange={(v) => commitScaffold({ electrodes_enabled: v })}
        />
        {params.electrodes_enabled && (
          <Slider
            label="Electrode thickness" unit="mm"
            value={params.electrode_thickness}
            min={0.05} max={5.0} step={0.05} digits={2}
            onChange={(v) => commitScaffold({ electrode_thickness: v })}
          />
        )}
        <Switch
          label="Fuse layers"
          hint="Fuse overlapping filaments into a single continuous solid body"
          checked={params.fuse_layers}
          onChange={(v) => commitScaffold({ fuse_layers: v })}
        />
      </Section>

      {/* ── Print settings ──────────────────────────────────────────────────── */}
      <Section title="Print settings">
        <Slider
          label="Infill speed" unit="mm/min"
          value={params.print_speed}
          min={60} max={1200} step={10} digits={0}
          onChange={(v) => commitScaffold({ print_speed: v })}
        />
        <Slider
          label="Skirt speed" unit="mm/min"
          value={params.skirt_speed}
          min={60} max={1200} step={10} digits={0}
          onChange={(v) => commitScaffold({ skirt_speed: v })}
        />
        <Slider
          label="Travel speed" unit="mm/min"
          value={params.travel_speed}
          min={60} max={3600} step={60} digits={0}
          onChange={(v) => commitScaffold({ travel_speed: v })}
        />
        <Slider
          label="Z speed" unit="mm/min"
          value={params.z_speed}
          min={60} max={3600} step={60} digits={0}
          onChange={(v) => commitScaffold({ z_speed: v })}
        />
        <Slider
          label="First layer" unit="%"
          value={Math.round(params.first_layer_speed * 100)}
          min={10} max={100} step={5} digits={0}
          onChange={(v) => commitScaffold({ first_layer_speed: v / 100 })}
        />
        <Slider
          label="Extrusion mult."
          value={params.extrusion_multiplier}
          min={0.1} max={5.0} step={0.05} digits={2}
          onChange={(v) => commitScaffold({ extrusion_multiplier: v })}
        />
        <Slider
          label="Feed ø (syringe/fil)" unit="mm"
          value={params.feed_diameter}
          min={0.5} max={20.0} step={0.1} digits={2}
          onChange={(v) => commitScaffold({ feed_diameter: v })}
        />
      </Section>

      {/* ── Actions ─────────────────────────────────────────────────────────── */}
      <Section>
        <div className="grid grid-cols-3 gap-1.5">
          <Button variant="primary" size="md" icon={<Play className="w-3.5 h-3.5" />} onClick={generate} disabled={isRadiusInvalid}>
            Generate
          </Button>
          <Button
            variant="outline" size="md"
            icon={<Sparkles className="w-3.5 h-3.5" />}
            onClick={suggest}
            title="Snap pitch to a value that tiles the structure exactly"
          >
            Suggest
          </Button>
          <Button variant="ghost" size="md" icon={<RotateCcw className="w-3.5 h-3.5" />} onClick={reset}>
            Reset
          </Button>
        </div>
        <Button
          variant="outline" size="md"
          icon={<FileCode2 className="w-3.5 h-3.5" />}
          className="w-full mt-1.5"
          onClick={exportGcode}
          disabled={isRadiusInvalid}
          title="Generate G-code and save to file"
        >
          Export G-code
        </Button>
        {status && (
          <p className={cn(
            "text-[12px] flex items-start gap-1.5 mt-1",
            status.ok ? "text-success" : "text-destructive",
          )}>
            {status.ok
              ? <CheckCircle2 className="w-3.5 h-3.5 mt-0.5" />
              : <AlertCircle  className="w-3.5 h-3.5 mt-0.5" />}
            {status.msg}
          </p>
        )}
      </Section>
    </>
  );
}

function PreviewLine({ ok, text }: { ok: boolean; text: string }) {
  return (
    <p className={cn(
      "text-[12px] font-mono flex items-center gap-1.5",
      ok ? "text-foreground/85" : "text-warning",
    )}>
      <span className="text-[10px]">{ok ? "✓" : "⚠"}</span>
      {text}
    </p>
  );
}
