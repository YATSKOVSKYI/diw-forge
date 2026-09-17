import { useEffect, useState, useRef } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { Sparkles, Play, RotateCcw, CheckCircle2, AlertCircle, FileCode2, Scale, Ruler, Activity, Check, ChevronDown } from "lucide-react";
import { Section }  from "@/components/ui/Section";
import { Slider }   from "@/components/ui/Slider";
import { Button }   from "@/components/ui/Button";
import { Switch }   from "@/components/ui/Toggle";
import { NumberField, sanitizeNumeric } from "@/components/ui/NumberField";
import { SciLabel, SYM, SYM_PLAIN } from "@/lib/sci";
import { ConductionAdvisor } from "@/components/tabs/ConductionAdvisor";
import {
  fitsFlush, honeycombAmplitude, honeycombInfillLength, honeycombWallAngle, legLayout,
} from "@/lib/scaffoldMetrics";
import { useApp }   from "@/store";
import { rememberGenerated } from "@/lib/generatedParams";
import {
  type GcodeExportResult, type LayoutSummary, type ParseResult, type PShapeScaffoldParams,
} from "@/lib/types";
import { cn } from "@/lib/utils";
import { useTranslation } from "react-i18next";

type SolveVar = "spacing" | "diameter" | "layers" | "length" | "width";

const SOLVE_KEYS = ["spacing", "diameter", "layers", "length", "width"] as const;
const PATH_RADIUS_STEP = 0.01;
/** Layer-height limits — shared by the hℓ slider and the H field that solves it. */
const LAYER_HEIGHT_MIN = 0.01;
const LAYER_HEIGHT_MAX = 5;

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

/** Two zigzag rows joined by the bonds that close the hexagons between them. */
const HoneycombIcon = ({ className }: { className?: string }) => (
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
    {/* zigzag rows */}
    <polyline points="2,6 6,3.5 10,6 14,3.5 18,6 22,3.5" strokeWidth="2" />
    <polyline points="2,12 6,14.5 10,12 14,14.5 18,12 22,14.5" strokeWidth="2" />
    <polyline points="2,20.5 6,18 10,20.5 14,18 18,20.5 22,18" strokeWidth="2" />
    {/* bonds */}
    <line x1="6" y1="3.5" x2="6" y2="14.5" strokeWidth="2" />
    <line x1="14" y1="3.5" x2="14" y2="14.5" strokeWidth="2" />
    <line x1="10" y1="12" x2="10" y2="20.5" strokeWidth="2" />
    <line x1="18" y1="12" x2="18" y2="20.5" strokeWidth="2" />
  </svg>
);

/** Pattern picker rows, in the order the dropdown lists them. */
const PATTERNS = [
  { id: "orthogonal", Icon: OrthogonalIcon },
  { id: "diamond",    Icon: DiamondIcon },
  { id: "honeycomb",  Icon: HoneycombIcon },
] as const;

const PATTERN_LABEL: Record<(typeof PATTERNS)[number]["id"], string> = {
  orthogonal: "scaffold.orthogonal_grid",
  diamond:    "scaffold.diamond_grid",
  honeycomb:  "scaffold.honeycomb",
};

export function ScaffoldTab() {
  const { t } = useTranslation();
  const tauriReady  = isTauri();
  const params      = useApp((s) => s.scaffold);
  const setScaffold = useApp((s) => s.setScaffold);
  const resetScaffold = useApp((s) => s.resetScaffold);
  const setLoaded   = useApp((s) => s.setLoaded);
  const setTube     = useApp((s) => s.setTube);
  const precision   = useApp((s) => s.precision);
  const printerProfile = useApp((s) => s.printerProfile);

  const [layout, setLayout] = useState<LayoutSummary | null>(null);
  const [status, setStatus] = useState<{ ok: boolean; msg: string } | null>(null);
  const isHoneycomb = params.pattern === "honeycomb";
  const minLinePathRadius = ceilToStep(params.filament_diameter * 0.5 + 0.01, PATH_RADIUS_STEP);
  // A honeycomb turns between its own walls, so the tightest pair of them caps
  // the corner radius — not the leg pitch a raster turns across.
  const maxLinePathRadius = floorToStep(
    isHoneycomb
      ? 0.45 * Math.min(
          params.honeycomb_wall_length,
          Math.max(0, params.filament_spacing - honeycombAmplitude(params)),
        )
      : Math.max(0, params.u_shape_width * 0.5),
    PATH_RADIUS_STEP,
  );
  const linePathAvailable = maxLinePathRadius >= minLinePathRadius;
  const isRadiusInvalid = params.line_path_radius > 0
    && (params.line_path_radius < minLinePathRadius - 1e-6
      || params.line_path_radius > maxLinePathRadius + 1e-6);

  // ── Overall height ──────────────────────────────────────────────────────────
  // H is not stored: the generator's solid spans H = (N−1)·hℓ + d.  Entering H
  // therefore back-solves the layer height, and its slider bounds are hℓ's own
  // limits mapped through that relation so every reachable H — and only those —
  // can be dialled in.  With a single layer hℓ has nothing to span, so H is
  // pinned to the filament diameter and the field is inert.
  // Projects saved before the phase control existed carry no field — those
  // scaffolds were generated with the travel-optimised behaviour, i.e. "auto".
  const uTurnPhase    = params.u_turn_phase ?? "auto";
  // Must match the Rust serde default: a project saved before this setting
  // existed regenerates flush, the same as the backend will build it.
  const edgeFit       = params.edge_fit ?? "flush";

  // ── Honeycomb cell ────────────────────────────────────────────────────────
  // `layout.honeycomb` is what the backend actually built.  The same numbers are
  // derived locally as a fallback so the readout never blanks between a slider
  // move and the debounced round-trip landing.
  const hcLayout     = isHoneycomb ? layout?.honeycomb ?? null : null;
  // θc is the crossing angle between filaments of adjacent layers — the letter
  // the papers tabulate against the grids' 90°, not the wall's own inclination.
  const hcCrossAngle = hcLayout?.crossing_angle ?? params.honeycomb_cell_angle / 2;
  const hcWallAngle  = hcLayout?.wall_angle ?? honeycombWallAngle(params);
  const hcAmplitude  = honeycombAmplitude(params);
  const hcBondLength = hcLayout?.bond_length ?? Math.max(0, params.filament_spacing - hcAmplitude);
  const hcCellX      = hcLayout?.cell_pitch_x
    ?? 2 * params.honeycomb_wall_length * Math.cos((honeycombWallAngle(params) * Math.PI) / 180);
  const hcCellY      = hcLayout?.cell_pitch_y ?? params.filament_spacing + hcAmplitude;
  // Below one diameter the two rows meet in a blob instead of a wall — still
  // printable, so it warns rather than blocking.
  const hcBondTooShort = isHoneycomb && hcBondLength < params.filament_diameter - 1e-4;

  // How far the two orientations end up offset from each other at the side
  // walls — half the tiling leftover, mirrored on both edges.  This is exactly
  // the step the user sees as ribbing, so it is worth naming in the warning.
  const ribStepMm = layout
    ? Math.max(
        (layout.y_oriented.usable_extent - layout.y_oriented.used_extent) / 2,
        (layout.x_oriented.usable_extent - layout.x_oriented.used_extent) / 2,
      )
    : 0;

  // Flush reaches the boundary by moving the pitch off the entered hₚ, and the
  // two orientations tile different axes, so they land on different pitches.
  // The readout keeps showing what was entered, which would otherwise make the
  // adjustment invisible — on a scaffold the pitch *is* the pore size.
  const builtPitchL = layout?.y_oriented.effective_pitch ?? params.filament_spacing;
  const builtPitchW = params.alternate_layer_rotation
    ? (layout?.x_oriented.effective_pitch ?? params.filament_spacing)
    : builtPitchL;
  const pitchWasAdjusted = !!layout && (
    Math.abs(builtPitchL - params.filament_spacing) > 5e-4 ||
    Math.abs(builtPitchW - params.filament_spacing) > 5e-4);

  const singleLayer   = params.layer_count <= 1;
  const totalHeight   = (params.layer_count - 1) * params.layer_spacing + params.filament_diameter;
  const minTotalHeight = singleLayer ? params.filament_diameter
    : params.filament_diameter + (params.layer_count - 1) * LAYER_HEIGHT_MIN;
  const maxTotalHeight = singleLayer ? params.filament_diameter + 1
    : params.filament_diameter + (params.layer_count - 1) * LAYER_HEIGHT_MAX;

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
    // For the honeycomb hₚ is the row pitch, so it also has to clear the
    // zigzag's own climb plus a bond of at least one diameter — the backend
    // rejects anything tighter, and a slider should not be able to reach it.
    const minSpacing = next.pattern === "honeycomb"
      ? honeycombAmplitude(next) + filamentDiameter
      : filamentDiameter + 0.01;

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

  function calculateLayerLength(layoutObj: { u_count: number; u_length: number; effective_pitch?: number }) {
    const N = layoutObj.u_count;
    if (N === 0) return 0;

    // The generator may stretch the pitch to sit flush with the edges, so the
    // connector runs are measured with the pitch that was actually built.
    const pitch = layoutObj.effective_pitch ?? params.filament_spacing;
    const centerlineLegLen = Math.max(0, layoutObj.u_length - params.filament_diameter);
    let len = N * centerlineLegLen;

    if (N > 1) {
      len += (N - 1) * pitch;

      if (params.line_path_radius > 1e-6) {
        const shorterSegment = Math.min(centerlineLegLen, pitch);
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
  if (isHoneycomb) {
    // The lattice is derived from (ℓ, α, hₚ) rather than counted off a raster —
    // `honeycombLayerLengths` mirrors the generator and is proven against it by
    // `honeycomb_analytic_length_matches_the_built_paths` (Rust).
    infillLengthMm = honeycombInfillLength(params);
  } else if (layout) {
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
    // Flush moves the pitch off the entered one, so each orientation carries
    // the pitch it is actually built at — that is what the connector runs cost.
    const flush = fitsFlush(sanitized);
    const yAxis = legLayout(usableX, d, spacing, flush);
    const xAxis = legLayout(usableY, d, spacing, flush);

    const yLay = {
      u_length: sanitized.fit_to_structure ? usableY : sanitized.u_shape_length,
      u_count:  yAxis.count,
      pitch:    yAxis.pitch,
    };
    const xLay = sanitized.alternate_layer_rotation ? {
      u_length: sanitized.fit_to_structure ? usableX : sanitized.u_shape_length,
      u_count:  xAxis.count,
      pitch:    xAxis.pitch,
    } : yLay;

    // Reuse the same calculateLayerLength that drives the live display,
    // but with overridden diameter/spacing injected via a thin wrapper.
    const layerLen = (lObj: { u_count: number; u_length: number; pitch: number }): number => {
      const N = lObj.u_count;
      if (N === 0) return 0;
      const legLen = Math.max(0, lObj.u_length - d);
      let len = N * legLen;
      if (N > 1) {
        len += (N - 1) * lObj.pitch;
        if (sanitized.line_path_radius > 1e-6) {
          const R = Math.min(sanitized.line_path_radius, Math.min(legLen, lObj.pitch) * 0.45);
          len -= 2 * (N - 1) * (2 - Math.PI / 2) * R;
        }
      }
      if (sanitized.extend_leg_ends) len += d;
      return len;
    };

    let infillMm = 0;
    if (sanitized.pattern === "honeycomb") {
      infillMm = honeycombInfillLength(sanitized);
    } else {
      for (let layer = 0; layer < layers; layer++) {
        const rotated = sanitized.alternate_layer_rotation && ((layer & 1) === 1);
        infillMm += layerLen(rotated ? xLay : yLay);
      }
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
      rememberGenerated(result, params);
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

  /** Regenerate from whatever the store holds now — callers may have just
   *  committed a patch this render has not seen yet. */
  async function regenerateLatest() {
    if (!tauriReady) return;
    const latest = useApp.getState().scaffold;
    try {
      const result = await invoke<ParseResult>("generate_scaffold", { params: latest });
      rememberGenerated(result, latest);
      setLoaded(`Scaffold ${latest.structure_length}×${latest.structure_width} mm`, result);
      setTube({ diameter: latest.filament_diameter });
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
      // Name every field it moved.  Suggest rewrites the pitch *and* the layer
      // height, and a value changing under you with no explanation reads as a
      // bug in the app rather than as the button doing its job.
      const moved = [
        [SYM_PLAIN.hp, params.filament_spacing, updated.filament_spacing],
        [SYM_PLAIN.hl, params.layer_spacing, updated.layer_spacing],
      ] as const;
      const msg = moved
        .filter(([, from, to]) => Math.abs(from - to) > 5e-4)
        .map(([sym, from, to]) => `${sym} ${from.toFixed(3)} → ${to.toFixed(3)} mm`)
        .join(" · ");
      setStatus({ ok: true, msg: msg ? `Suggested · ${msg}` : "Already the closest fit — nothing to change" });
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
      const res = await invoke<GcodeExportResult>("export_scaffold_gcode", {
        params,
        printerProfile,
        path,
      });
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
      <Section title={t("scaffold.topology")} className={cn("transition-all duration-200", dropdownOpen && "relative z-50")}>
        <div className="relative" ref={dropdownRef}>
          <button
            type="button"
            onClick={() => setDropdownOpen(!dropdownOpen)}
            className="flex items-center justify-between w-full px-2.5 py-1.5 text-xs font-medium rounded-lg border border-border/50 bg-secondary/35 hover:bg-secondary/50 hover:border-border transition-all duration-200 shadow-sm"
          >
            <div className="flex items-center gap-2.5">
              <span className="p-1 rounded bg-background/50 border border-border/30 text-primary flex items-center justify-center shrink-0">
                {(() => {
                  const Active = (PATTERNS.find((q) => q.id === params.pattern) ?? PATTERNS[0]).Icon;
                  return <Active className="w-3.5 h-3.5" />;
                })()}
              </span>
              <span className="text-foreground font-medium text-[11px]">
                {t(PATTERN_LABEL[params.pattern] ?? PATTERN_LABEL.orthogonal)}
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
              {PATTERNS.map(({ id, Icon }) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    commitScaffold({ pattern: id });
                    setDropdownOpen(false);
                  }}
                  className={cn(
                    "flex items-center justify-between w-full p-2 rounded-md transition-colors text-left",
                    params.pattern === id
                      ? "bg-primary/10 text-primary"
                      : "hover:bg-secondary/40 text-foreground"
                  )}
                >
                  <div className="flex items-center gap-3">
                    <span className="p-1.5 rounded-md bg-secondary/50 border border-border/40 text-primary shrink-0 flex items-center justify-center">
                      <Icon className="w-4 h-4" />
                    </span>
                    <div>
                      <div className="text-[11px] font-semibold">{t(PATTERN_LABEL[id])}</div>
                      <div className="text-[9px] text-muted-foreground leading-normal mt-0.5">
                        {t(`scaffold.${id === "orthogonal" ? "orthogonal" : id === "diamond" ? "diamond" : "honeycomb"}_desc`)}
                      </div>
                    </div>
                  </div>
                  {params.pattern === id && (
                    <Check className="w-3.5 h-3.5 text-primary shrink-0 mr-1" />
                  )}
                </button>
              ))}
            </div>
          )}
        </div>
        {params.pattern === "diamond" && (
          <div className="mt-4 pt-3.5 border-t border-border/30 flex flex-col gap-3.5">
            <Slider
              label={t("scaffold.layer1_angle")} unit={t("common.deg")}
              value={params.diamond_angle_1}
              min={-180} max={180} step={5} digits={0}
              onChange={(v) => commitScaffold({ diamond_angle_1: v })}
            />
            <Slider
              label={t("scaffold.layer2_angle")} unit={t("common.deg")}
              value={params.diamond_angle_2}
              min={-180} max={180} step={5} digits={0}
              onChange={(v) => commitScaffold({ diamond_angle_2: v })}
            />
          </div>
        )}

        {/* ── Honeycomb cell ──────────────────────────────────────────────
            ℓ and α are the cell; the row pitch hₚ that closes it into a
            hexagon lives with the other spacings under Filament, so the two
            readouts below name what the entered numbers came out as. */}
        {params.pattern === "honeycomb" && (
          <div className="mt-4 pt-3.5 border-t border-border/30 flex flex-col gap-3.5">
            <Slider
              label={<SciLabel sym={SYM.l} desc={t("scaffold.hc_wall_length")} />} unit={t("common.mm")}
              value={params.honeycomb_wall_length}
              min={0.1} max={10} step={0.05} digits={2}
              onChange={(v) => commitScaffold({ honeycomb_wall_length: v })}
            />
            <Slider
              label={<SciLabel sym={SYM.alpha} desc={t("scaffold.hc_cell_angle")} />} unit={t("common.deg")}
              value={params.honeycomb_cell_angle}
              min={30} max={170} step={1} digits={0}
              onChange={(v) => commitScaffold({ honeycomb_cell_angle: v })}
            />

            <div className="rounded-lg border border-border/40 bg-secondary/20 px-2.5 py-2 text-[11px] leading-relaxed">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-muted-foreground">
                  {SYM.thetac} <span className="text-[10px]">{t("scaffold.hc_crossing_angle")}</span>
                </span>
                <span className="font-mono text-foreground/90">{hcCrossAngle.toFixed(1)}°</span>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-muted-foreground text-[10px]">{t("scaffold.hc_wall_angle")}</span>
                <span className="font-mono text-foreground/90">{hcWallAngle.toFixed(1)}°</span>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-muted-foreground">
                  {SYM.h} <span className="text-[10px]">{t("scaffold.hc_bond_length")}</span>
                </span>
                <span className={cn("font-mono", hcBondTooShort ? "text-amber-500" : "text-foreground/90")}>
                  {hcBondLength.toFixed(3)} {t("common.mm")}
                </span>
              </div>
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-muted-foreground text-[10px]">{t("scaffold.hc_cell_size")}</span>
                <span className="font-mono text-foreground/90">
                  {hcCellX.toFixed(3)} × {hcCellY.toFixed(3)} {t("common.mm")}
                </span>
              </div>
              {hcLayout && (
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-muted-foreground text-[10px]">{t("scaffold.hc_counts")}</span>
                  <span className="font-mono text-foreground/90">
                    {t("scaffold.hc_counts_value", {
                      rows: hcLayout.rows,
                      cells: hcLayout.cells,
                      pore: hcLayout.pore_area.toFixed(3),
                    })}
                  </span>
                </div>
              )}
              {hcBondTooShort && (
                <p className="mt-1 text-amber-500">{t("scaffold.hc_bond_short_warning")}</p>
              )}
            </div>

            <Switch
              label={t("scaffold.hc_bond_layers")}
              hint={t("scaffold.hc_bond_layers_hint")}
              checked={params.honeycomb_bond_layers}
              onChange={(v) => commitScaffold({ honeycomb_bond_layers: v })}
            />
            <Switch
              label={t("scaffold.hc_rotate_90")}
              hint={t("scaffold.hc_rotate_90_hint")}
              checked={params.honeycomb_rotate_90}
              onChange={(v) => commitScaffold({ honeycomb_rotate_90: v })}
            />
          </div>
        )}
      </Section>

      {/* ── Conduction advisor ──────────────────────────────────────────────── */}
      <ConductionAdvisor
        onApply={(patch) => commitScaffold(patch)}
        onRegenerate={regenerateLatest}
      />

      {/* ── Structure ───────────────────────────────────────────────────────── */}
      <Section title={t("scaffold.structure")}>
        <Slider
          label={<SciLabel sym={SYM.L} desc={t("scaffold.length")} />} unit={t("common.mm")}
          value={params.structure_length}
          min={0.5} max={200} step={0.5} digits={1}
          locked={lockedParams.length}
          onLockToggle={(locked) => setLockedParams((prev) => ({ ...prev, length: locked }))}
          onChange={(v) => commitScaffold({ structure_length: v })}
        />
        <Slider
          label={<SciLabel sym={SYM.W} desc={t("scaffold.width")} />} unit={t("common.mm")}
          value={params.structure_width}
          min={0.5} max={200} step={0.5} digits={1}
          locked={lockedParams.width}
          onLockToggle={(locked) => setLockedParams((prev) => ({ ...prev, width: locked }))}
          onChange={(v) => commitScaffold({ structure_width: v })}
        />
        <Slider
          label={t("scaffold.edge_offset")} unit={t("common.mm")}
          value={params.edge_offset}
          min={0} max={20} step={0.1} digits={1}
          onChange={(v) => commitScaffold({ edge_offset: v })}
        />

        {/* Where the tiling leftover goes.  A single pitch can only sit flush
            on both axes when the structure is square, so on a non-square one
            the leftover shows up as a step between the two orientations. */}
        <div className="space-y-1.5 pt-1">
          <p className="text-[11px] text-foreground/80">{t("scaffold.edge_fit")}</p>
          <div className="grid grid-cols-2 gap-1">
            {(["centred", "flush"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => commitScaffold({ edge_fit: mode })}
                className={cn(
                  "py-1 text-[10px] font-medium rounded-md transition-colors border",
                  edgeFit === mode
                    ? "bg-secondary text-secondary-foreground border-border/80"
                    : "bg-transparent border-border/30 text-muted-foreground hover:bg-secondary/40 hover:text-foreground",
                )}
              >
                {t(`scaffold.edge_fit_${mode}`)}
              </button>
            ))}
          </div>
          <p className="text-[11px] text-muted-foreground">
            {t(`scaffold.edge_fit_${edgeFit}_hint`)}
          </p>
          {edgeFit === "centred" && ribStepMm > 0.005 && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 text-amber-500 p-2.5 text-[11px] flex items-start gap-2">
              <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>{t("scaffold.edge_fit_rib_warning", { step: ribStepMm.toFixed(3) })}</span>
            </div>
          )}
        </div>
      </Section>

      {/* ── Filament ────────────────────────────────────────────────────────── */}
      <Section title={t("scaffold.filament")}>
        <Slider
          label={<SciLabel sym={SYM.d} desc={t("scaffold.diameter")} />} unit={t("common.mm")}
          value={params.filament_diameter}
          min={0.05} max={5} step={0.01} digits={Math.max(2, precision)}
          locked={lockedParams.diameter}
          onLockToggle={(locked) => setLockedParams((prev) => ({ ...prev, diameter: locked }))}
          onChange={(v) => commitScaffold({ filament_diameter: v })}
        />
        <Slider
          label={<SciLabel
            sym={SYM.hp}
            desc={isHoneycomb ? t("scaffold.hc_row_pitch") : t("scaffold.filament_spacing")}
          />} unit={t("common.mm")}
          value={params.filament_spacing}
          min={isHoneycomb ? Math.max(0.05, hcAmplitude + params.filament_diameter) : 0.05}
          max={20} step={precision === 4 ? 0.0001 : precision === 3 ? 0.001 : precision === 2 ? 0.01 : 0.1} digits={precision}
          locked={lockedParams.spacing}
          onLockToggle={(locked) => setLockedParams((prev) => ({ ...prev, spacing: locked }))}
          onChange={(v) => commitScaffold({ filament_spacing: v, u_shape_width: v })}
        />
        {pitchWasAdjusted && (
          <p className="text-[11px] text-muted-foreground -mt-0.5">
            {/* At least 3 decimals: at 1 the readout would show the built pitch
                as the entered one and the line would read as nonsense. */}
            {/* One lattice, one pitch — the honeycomb has no second orientation
                to report separately. */}
            {!isHoneycomb && params.alternate_layer_rotation
              ? t("scaffold.built_pitch_both", {
                  l: builtPitchL.toFixed(Math.max(3, precision)),
                  w: builtPitchW.toFixed(Math.max(3, precision)),
                })
              : t("scaffold.built_pitch_one", {
                  value: builtPitchL.toFixed(Math.max(3, precision)),
                })}
          </p>
        )}
        <Switch
          label={t("scaffold.line_path_radius")}
          hint={t("scaffold.line_path_radius_hint", { min: minLinePathRadius.toFixed(2), max: maxLinePathRadius.toFixed(2) })}
          checked={params.line_path_radius > 0 && linePathAvailable}
          onChange={(v) => commitScaffold({ line_path_radius: v ? Math.min(Math.max(params.line_path_radius, minLinePathRadius), Math.max(maxLinePathRadius, minLinePathRadius)) : 0 })}
        />
        {params.line_path_radius > 0 && linePathAvailable && (
          <Slider
            label={<SciLabel sym={SYM.Rp} desc={t("scaffold.path_radius")} />} unit={t("common.mm")}
            value={clamp(params.line_path_radius, minLinePathRadius, maxLinePathRadius)}
            min={minLinePathRadius} max={maxLinePathRadius} step={PATH_RADIUS_STEP} digits={Math.max(2, precision)}
            onChange={(v) => commitScaffold({ line_path_radius: v })}
          />
        )}
        {isRadiusInvalid && (
          <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 text-amber-500 p-3 text-[12px] flex items-start gap-2 mt-2">
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
            <span>
              {t("scaffold.path_radius_warning", { current: params.line_path_radius.toFixed(2), min: minLinePathRadius.toFixed(2), max: maxLinePathRadius.toFixed(2) })}
            </span>
          </div>
        )}
      </Section>

      {/* ── Leg length ────────────────────────────────────────────────────────
          A U-shape leg spans the structure; the honeycomb's walls are all one
          cell long, so there is nothing here for it to set. */}
      {!isHoneycomb && (
      <Section title={t("scaffold.leg_length")}>
        <Switch
          label={t("scaffold.fit_to_structure")}
          hint={t("scaffold.fit_to_structure_hint")}
          checked={params.fit_to_structure}
          onChange={(v) => commitScaffold({ fit_to_structure: v })}
        />
        <Slider
          label={t("scaffold.manual_length")} unit={t("common.mm")}
          value={params.u_shape_length}
          min={0.1} max={200} step={0.1} digits={1}
          disabled={params.fit_to_structure}
          onChange={(v) => commitScaffold({ u_shape_length: v })}
        />
      </Section>
      )}

      {/* ── Layers ──────────────────────────────────────────────────────────── */}
      <Section title={t("scaffold.layers_title")}>
        <Slider
          label={<SciLabel sym={SYM.N} desc={t("scaffold.layer_count")} />}
          value={params.layer_count}
          min={1} max={100} step={1} digits={0}
          locked={lockedParams.layers}
          onLockToggle={(locked) => setLockedParams((prev) => ({ ...prev, layers: locked }))}
          onChange={(v) => commitScaffold({ layer_count: Math.max(1, Math.round(v)) })}
        />
        <Slider
          label={<SciLabel sym={SYM.hl} desc={t("scaffold.layer_height")} />} unit={t("common.mm")}
          value={params.layer_spacing}
          min={LAYER_HEIGHT_MIN} max={LAYER_HEIGHT_MAX} step={0.01} digits={Math.max(2, precision)}
          onChange={(v) => commitScaffold({ layer_spacing: v })}
        />
        <Slider
          label={<SciLabel sym={SYM.H} desc={t("scaffold.total_height")} />} unit={t("common.mm")}
          value={totalHeight}
          min={minTotalHeight} max={maxTotalHeight} step={0.01} digits={Math.max(2, precision)}
          disabled={singleLayer}
          onChange={(v) => commitScaffold({
            layer_spacing: clamp(
              (v - params.filament_diameter) / (params.layer_count - 1),
              LAYER_HEIGHT_MIN, LAYER_HEIGHT_MAX,
            ),
          })}
        />
        <p className="text-[11px] text-muted-foreground">
          {singleLayer
            ? t("scaffold.total_height_single")
            : t("scaffold.total_height_hint")}
        </p>

        <div className="pt-1 space-y-2">
          {isHoneycomb ? (
            <p className="text-[11px] text-muted-foreground">
              {params.honeycomb_bond_layers
                ? t("scaffold.hc_layer_alternation")
                : t("scaffold.hc_layer_full_network")}
            </p>
          ) : (
          <>
          <Switch
            label={t("scaffold.alternate_orientation")}
            checked={params.alternate_layer_rotation}
            onChange={(v) => commitScaffold({ alternate_layer_rotation: v })}
          />
          <Switch
            label={t("scaffold.alternate_direction")}
            checked={params.alternate_path_direction}
            onChange={(v) => commitScaffold({ alternate_path_direction: v })}
          />

          {/* Where the П-shaped turns land.  Within a layer they must alternate
              between the two leg ends; the free choice is which end starts —
              flipping it mirrors that layer's turns to the opposite side. */}
          <div className="space-y-1.5 pt-0.5">
            <p className="text-[11px] text-foreground/80">{t("scaffold.uturn_phase")}</p>
            <div className="grid grid-cols-3 gap-1">
              {(["auto", "aligned", "mirrored"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => commitScaffold({ u_turn_phase: mode })}
                  className={cn(
                    "py-1 text-[10px] font-medium rounded-md transition-colors border",
                    uTurnPhase === mode
                      ? "bg-secondary text-secondary-foreground border-border/80"
                      : "bg-transparent border-border/30 text-muted-foreground hover:bg-secondary/40 hover:text-foreground",
                  )}
                >
                  {t(`scaffold.uturn_phase_${mode}`)}
                </button>
              ))}
            </div>
            <p className="text-[11px] text-muted-foreground">
              {t(`scaffold.uturn_phase_${uTurnPhase}_hint`)}
            </p>
          </div>
          <Switch
            label={t("scaffold.extend_end_caps")}
            checked={params.extend_leg_ends}
            onChange={(v) => commitScaffold({ extend_leg_ends: v })}
          />
          <Switch
            label={t("scaffold.clean_layer_start")}
            hint={t("scaffold.clean_layer_start_hint")}
            checked={params.clean_layer_start}
            onChange={(v) => commitScaffold({ clean_layer_start: v })}
          />
          {params.clean_layer_start && layout && !layout.fully_clean && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 text-amber-500 p-2.5 text-[11px] flex items-start gap-2">
              <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
              <span>
                {t("scaffold.clean_tile_warning")}
              </span>
            </div>
          )}
          </>
          )}
        </div>
      </Section>

      {/* ── Live preview ────────────────────────────────────────────────────── */}
      {layout && (
        <Section title={t("scaffold.live_preview")}>
          {hcLayout ? (
            <>
              <PreviewLine
                ok={layout.y_oriented.clean_tile}
                text={t("scaffold.hc_rows_line", {
                  rows: hcLayout.rows,
                  length: layout.y_oriented.u_length.toFixed(2),
                })}
              />
              <PreviewLine
                ok={hcLayout.cells > 0}
                text={t("scaffold.hc_cells_line", {
                  cells: hcLayout.cells,
                  bonds: hcLayout.bond_columns,
                })}
              />
            </>
          ) : (
            <>
              <PreviewLine
                ok={layout.y_oriented.clean_tile}
                text={t("scaffold.y_layer", { count: layout.y_oriented.u_count, length: layout.y_oriented.u_length.toFixed(2) })}
              />
              {params.alternate_layer_rotation && (
                <PreviewLine
                  ok={layout.x_oriented.clean_tile}
                  text={t("scaffold.x_layer", { count: layout.x_oriented.u_count, length: layout.x_oriented.u_length.toFixed(2) })}
                />
              )}
            </>
          )}
          <p className="text-[11px] text-muted-foreground pt-0.5">
            {t("scaffold.bounds", { l: params.structure_length.toFixed(1), w: params.structure_width.toFixed(1), h: layout.total_height.toFixed(1) })}
          </p>
          {layout.fully_clean ? (
            <p className="text-[11px] text-success flex items-center gap-1">
              <CheckCircle2 className="w-3 h-3" /> {t("scaffold.tiles_cleanly")}
            </p>
          ) : (
            <p className="text-[11px] text-warning flex items-center gap-1">
              <AlertCircle className="w-3 h-3" />
              {t("scaffold.suggested_pitch", { value: layout.suggested_pitch.toFixed(precision) })}
            </p>
          )}
        </Section>
      )}

      {/* ── Mass & Geometry Properties ────────────────────────────────────────── */}
      {layout && (
        <Section title={t("scaffold.mass_geometry")}>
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
              {t("scaffold.all_extrusions")}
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
              {t("scaffold.infill_only")}
            </button>
          </div>

          {/* Calculations Grid */}
          <div className="grid grid-cols-2 gap-2 bg-card/30 p-2.5 rounded-xl border border-border/40">
            <div className="space-y-0.5">
              <p className="text-[10px] text-muted-foreground uppercase tracking-wider flex items-center gap-1">
                <Ruler className="w-3.5 h-3.5 text-primary/80" /> {t("scaffold.path_length")}
              </p>
              <p className="text-[13px] font-semibold font-mono tabular-nums text-foreground/90">
                {totalLengthM.toFixed(2)} <span className="text-[10px] font-normal text-muted-foreground">{t("common.m")}</span>
              </p>
            </div>

            <div className="space-y-0.5">
              <p className="text-[10px] text-muted-foreground uppercase tracking-wider flex items-center gap-1">
                <Activity className="w-3.5 h-3.5 text-primary/80" /> {t("scaffold.surface_area")}
              </p>
              <p className="text-[13px] font-semibold font-mono tabular-nums text-foreground/90">
                {surfaceAreaCm2.toFixed(2)} <span className="text-[10px] font-normal text-muted-foreground">{t("common.cm2")}</span>
              </p>
            </div>

            <div className="space-y-0.5">
              <p className="text-[10px] text-muted-foreground uppercase tracking-wider flex items-center gap-1">
                <Scale className="w-3.5 h-3.5 text-primary/80" /> {t("scaffold.volume")}
              </p>
              <p className="text-[13px] font-semibold font-mono tabular-nums text-foreground/90">
                {volumeCm3.toFixed(3)} <span className="text-[10px] font-normal text-muted-foreground">{t("common.cm3")}</span>
              </p>
            </div>

            <div className="space-y-0.5">
              <p className="text-[10px] text-muted-foreground uppercase tracking-wider flex items-center gap-1">
                <Scale className="w-3.5 h-3.5 text-primary/80" /> {t("scaffold.est_weight")}
              </p>
              <p className="text-[13px] font-semibold font-mono tabular-nums text-foreground/90">
                {massGrams.toFixed(2)} <span className="text-[10px] font-normal text-muted-foreground">{t("common.g")}</span>
              </p>
            </div>
          </div>

          {/* Density Configurator */}
          <div className="space-y-1.5 mt-2">
            <p className="text-[11px] text-muted-foreground">{t("scaffold.density_label")}</p>
            <div className="grid grid-cols-4 gap-1">
              {(["clay", "pla", "water", "custom"] as const).map((type) => {
                const labels = { clay: t("scaffold.density_clay"), pla: t("scaffold.density_pla"), water: t("scaffold.density_water"), custom: t("scaffold.density_custom") };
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

          {/* Volumetric Target Design Tool */}
          <div className="mt-3 pt-3 border-t border-border/40 space-y-2.5">
            <p className="text-[11px] font-semibold text-foreground flex items-center gap-1.5">
              <Sparkles className="w-3.5 h-3.5 text-primary animate-pulse" /> {t("scaffold.volumetric_target")}
            </p>

            {/* Describe locked/unlocked state */}
            {(() => {
              const paramKeys = ["spacing", "diameter", "layers", "length", "width"] as const;
              const unlockedKeys = paramKeys.filter((k) => !lockedParams[k]);
              const allLocked = unlockedKeys.length === 0;

              const PARAM_LABELS: Record<string, string> = {
                spacing:  t("scaffold.solve_var_spacing"),
                diameter: t("scaffold.solve_var_diameter"),
                layers:   t("scaffold.solve_var_layers"),
                length:   t("scaffold.solve_var_length"),
                width:    t("scaffold.solve_var_width"),
              };

              if (allLocked) {
                return (
                  <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 text-amber-500 p-2.5 text-[11px] flex items-start gap-2">
                    <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                    <span>{t("scaffold.all_locked_warning")}</span>
                  </div>
                );
              }

              return (
                <>
                  <p className="text-[11px] text-muted-foreground leading-snug">
                    {t("scaffold.solver_instruction")}
                  </p>

                  {/* Solve variable selector — only unlocked params */}
                  <div className="space-y-1">
                    <p className="text-[10px] text-muted-foreground uppercase tracking-wider">{t("scaffold.solve_for")}</p>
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
                        inputMode="decimal"
                        // Sanitised so a pasted "12,5 cm³" doesn't parseFloat to 12.
                        onChange={(e) => setTargetVolumeInput(sanitizeNumeric(e.target.value))}
                        placeholder={t("scaffold.target_placeholder")}
                        className="w-full h-8 px-2 pr-10 text-[12px] bg-card/60 border border-border/40 rounded-md text-foreground font-mono focus:outline-none focus:border-primary/50"
                      />
                      <span className="absolute right-2.5 top-2 text-[9px] text-muted-foreground uppercase font-semibold">{t("common.cm3")}</span>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => {
                        const val = parseFloat(targetVolumeInput);
                        if (isNaN(val) || val <= 0) {
                          setSolveError(t("scaffold.invalid_volume"));
                          setSolveResult(null);
                          return;
                        }
                        setSolveError(null);
                        solveForTargetVolume(val);
                      }}
                    >
                      {t("scaffold.solve")}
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
                            {t("scaffold.select_pitch")}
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
                                    <span className="font-semibold text-foreground">{t("scaffold.clean_tiling")}</span>
                                    {Math.abs(params.filament_spacing - solveResult.clean.value) < 1e-4 && (
                                      <span className="w-1.5 h-1.5 rounded-full bg-primary" />
                                    )}
                                  </div>
                                  <p className="font-mono font-medium text-[12px] text-foreground/90">
                                    {solveResult.clean.value.toFixed(precision)} mm
                                  </p>
                                  <p className="text-[10px] text-muted-foreground mt-0.5">
                                    {t("scaffold.vol_label", { value: solveResult.clean.volume.toFixed(3) })}
                                  </p>
                                </div>
                                <span className="text-[9px] text-success font-medium mt-1.5 flex items-center gap-0.5">
                                  <Check className="w-3 h-3" /> {t("scaffold.tiles_cleanly")}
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
                                    <span className="font-semibold text-foreground">{t("scaffold.continuous")}</span>
                                    {Math.abs(params.filament_spacing - solveResult.continuous.value) < 1e-4 && (
                                      <span className="w-1.5 h-1.5 rounded-full bg-primary" />
                                    )}
                                  </div>
                                  <p className="font-mono font-medium text-[12px] text-foreground/90">
                                    {solveResult.continuous.value.toFixed(precision)} mm
                                  </p>
                                  <p className="text-[10px] text-muted-foreground mt-0.5">
                                    {t("scaffold.vol_label", { value: solveResult.continuous.volume.toFixed(3) })}
                                  </p>
                                </div>
                                <span className="text-[9px] text-muted-foreground font-medium mt-1.5 flex items-center gap-0.5">
                                  {t("scaffold.err_label", { value: Math.abs(solveResult.continuous.volume - solveResult.targetVolume).toFixed(4) })}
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
                              <span>{t("scaffold.solved_success", { variable: solveResult.variable })}</span>
                            </div>
                            <p className="text-[11px] text-muted-foreground">
                              {t("scaffold.target_volume", { value: solveResult.targetVolume.toFixed(3) })}
                            </p>
                            <p className="text-foreground/90 font-mono text-[12px]">
                              {solveResult.variable}: <strong>{solveResult.other.value.toFixed(solveResult.variable === "layers" ? 0 : precision)}</strong> {solveResult.variable === "layers" ? "" : t("common.mm")}
                            </p>
                            <p className="text-[11px] text-muted-foreground">
                              {t("scaffold.resulting_volume", { value: solveResult.other.volume.toFixed(3), error: Math.abs(solveResult.other.volume - solveResult.targetVolume).toFixed(4) })}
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
      <Section title={t("scaffold.skirt")}>
        <Slider
          label={t("scaffold.skirt_loops")}
          value={params.skirt_loops}
          min={0} max={10} step={1} digits={0}
          onChange={(v) => commitScaffold({ skirt_loops: Math.max(0, Math.round(v)) })}
        />
        <Slider
          label={t("scaffold.skirt_gap")} unit={t("common.mm")}
          value={params.skirt_gap}
          min={0} max={20} step={0.1} digits={1}
          disabled={params.skirt_loops === 0}
          onChange={(v) => commitScaffold({ skirt_gap: Math.max(0, v) })}
        />
      </Section>

      {/* ── Print settings ──────────────────────────────────────────────────── */}
      <Section title={t("scaffold.print_settings")}>
        <Slider
          label={t("scaffold.infill_speed")} unit={t("common.mm_min")}
          value={params.print_speed}
          min={60} max={1200} step={10} digits={0}
          onChange={(v) => commitScaffold({ print_speed: v })}
        />
        <Slider
          label={t("scaffold.skirt_speed")} unit={t("common.mm_min")}
          value={params.skirt_speed}
          min={60} max={1200} step={10} digits={0}
          onChange={(v) => commitScaffold({ skirt_speed: v })}
        />
        <Slider
          label={t("scaffold.travel_speed")} unit={t("common.mm_min")}
          value={params.travel_speed}
          min={60} max={3600} step={60} digits={0}
          onChange={(v) => commitScaffold({ travel_speed: v })}
        />
        <Slider
          label={t("scaffold.z_speed")} unit={t("common.mm_min")}
          value={params.z_speed}
          min={60} max={3600} step={60} digits={0}
          onChange={(v) => commitScaffold({ z_speed: v })}
        />
        <Slider
          label={t("scaffold.first_layer")} unit={t("common.percent")}
          value={Math.round(params.first_layer_speed * 100)}
          min={10} max={100} step={5} digits={0}
          onChange={(v) => commitScaffold({ first_layer_speed: v / 100 })}
        />
        <Slider
          label={t("scaffold.extrusion_mult")}
          value={params.extrusion_multiplier}
          min={0.1} max={5.0} step={0.05} digits={2}
          onChange={(v) => commitScaffold({ extrusion_multiplier: v })}
        />
        <Slider
          label={t("scaffold.feed_diameter")} unit={t("common.mm")}
          value={params.feed_diameter}
          min={0.5} max={20.0} step={0.1} digits={2}
          onChange={(v) => commitScaffold({ feed_diameter: v })}
        />
      </Section>

      {/* ── Actions ─────────────────────────────────────────────────────────── */}
      <Section>
        <div className="grid grid-cols-3 gap-1.5">
          <Button variant="primary" size="md" icon={<Play className="w-3.5 h-3.5" />} onClick={generate} disabled={isRadiusInvalid}>
            {t("scaffold.generate")}
          </Button>
          <Button
            variant="outline" size="md"
            icon={<Sparkles className="w-3.5 h-3.5" />}
            onClick={suggest}
            title={t("scaffold.suggest_tip")}
          >
            {t("scaffold.suggest")}
          </Button>
          <Button variant="ghost" size="md" icon={<RotateCcw className="w-3.5 h-3.5" />} onClick={reset}>
            {t("scaffold.reset")}
          </Button>
        </div>
        <Button
          variant="outline" size="md"
          icon={<FileCode2 className="w-3.5 h-3.5" />}
          className="w-full mt-1.5"
          onClick={exportGcode}
          disabled={isRadiusInvalid}
          title={t("scaffold.export_gcode_tip")}
        >
          {t("scaffold.export_gcode")}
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
