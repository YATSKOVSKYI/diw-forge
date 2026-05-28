import { Play, Square, Route } from "lucide-react";
import { Section }  from "@/components/ui/Section";
import { Slider }   from "@/components/ui/Slider";
import { Button }   from "@/components/ui/Button";
import { useApp }   from "@/store";
import { SECTION_LABEL, SECTION_COLOR, type SectionType } from "@/lib/types";
import { fmtCount } from "@/lib/utils";
import { cn }       from "@/lib/utils";
import { Switch }   from "@/components/ui/Toggle";

/** Stats about the loaded path shown in the inspect panel. */
function PathStats() {
  const parsed = useApp((s) => s.parsed);
  if (!parsed) {
    return (
      <p className="text-[12px] text-muted-foreground">
        No model loaded — open a G-code file or generate a scaffold first.
      </p>
    );
  }

  // Count by section type
  const counts = new Map<string, number>();
  let extrudeCount = 0;
  let travelCount  = 0;
  for (const seg of parsed.segments) {
    counts.set(seg.section, (counts.get(seg.section) ?? 0) + 1);
    if (seg.is_extrusion) extrudeCount++;
    else                  travelCount++;
  }

  return (
    <>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1">
        <Stat label="Layers"    value={String(parsed.layer_count)} />
        <Stat label="Segments"  value={fmtCount(parsed.segments.length)} />
        <Stat label="Extrusion" value={fmtCount(extrudeCount)} />
        <Stat label="Travel"    value={fmtCount(travelCount)} />
      </div>
      {/* Section breakdown */}
      <div className="flex flex-wrap gap-1 pt-0.5">
        {(Array.from(counts.entries()) as [SectionType, number][])
          .filter(([, n]) => n > 0)
          .sort(([, a], [, b]) => b - a)
          .map(([type, n]) => (
            <span
              key={type}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[10px] bg-secondary/50 border border-border/40"
            >
              <span
                className="w-1.5 h-1.5 rounded-full flex-shrink-0"
                style={{ background: SECTION_COLOR[type] ?? "#888" }}
              />
              {SECTION_LABEL[type] ?? type}: {fmtCount(n)}
            </span>
          ))}
      </div>
    </>
  );
}

export function SimulateTab() {
  const sim         = useApp((s) => s.sim);
  const setSim      = useApp((s) => s.setSim);
  const resetSim    = useApp((s) => s.resetSim);
  const parsed      = useApp((s) => s.parsed);
  const scaffold    = useApp((s) => s.scaffold);
  const setScaffold = useApp((s) => s.setScaffold);

  const canSim = !!parsed;

  function enterSim() {
    resetSim();
    setSim({ mode: true, playing: false, progress: 0 });
  }

  function exitSim() {
    setSim({ mode: false, playing: false });
  }

  return (
    <>
      {/* ── Simulation preparation ───────────────────────────────────────────── */}
      <Section title="Simulation preparation">
        <Switch
          label="Trim terminals"
          hint="Cut sacrificial outer serpentine segments"
          checked={scaffold.trim_enabled}
          onChange={(v) => setScaffold({ trim_enabled: v })}
        />
        {scaffold.trim_enabled && (
          <Slider
            label="Trimming offset" unit="mm"
            value={scaffold.trim_offset}
            min={0.01} max={5.0} step={0.01} digits={2}
            onChange={(v) => setScaffold({ trim_offset: v })}
          />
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

      {/* ── Activation ─────────────────────────────────────────────────────── */}
      <Section title="Simulation">
        {!sim.mode ? (
          <>
            <Button
              variant="primary"
              size="lg"
              full
              disabled={!canSim}
              icon={<Play className="w-4 h-4" />}
              onClick={enterSim}
            >
              Start simulation
            </Button>
            <p className="text-[11px] text-muted-foreground -mt-1">
              Replays the print path segment by segment with an animated nozzle.
              Use the playback bar at the bottom of the viewport.
            </p>
          </>
        ) : (
          <>
            <div className={cn(
              "flex items-center gap-2 px-3 py-2 rounded-xl",
              "bg-primary/10 border border-primary/20 text-primary",
              "text-[12px] font-medium",
            )}>
              <div className="w-1.5 h-1.5 rounded-full bg-primary animate-pulse" />
              Simulation active
            </div>
            <Button
              variant="outline"
              size="md"
              full
              icon={<Square className="w-3.5 h-3.5" />}
              onClick={exitSim}
            >
              Exit simulation
            </Button>
          </>
        )}
      </Section>

      {/* ── Speed ──────────────────────────────────────────────────────────── */}
      <Section title="Playback speed">
        <Slider
          label="Speed multiplier"
          unit="x"
          value={sim.speed}
          min={0.1}
          max={20}
          step={0.1}
          digits={1}
          onChange={(v) => setSim({ speed: v })}
        />
        <p className="text-[11px] text-muted-foreground -mt-1">
          1.0x = real-time printing (based on print speeds set in the Build tab). Use the preset buttons on the playback bar for quick switching.
        </p>
      </Section>

      {/* ── Path info ──────────────────────────────────────────────────────── */}
      <Section title="Path info">
        <div className="flex items-center gap-2 pb-0.5">
          <Route className="w-3.5 h-3.5 text-muted-foreground" />
          <span className="text-[12px] text-muted-foreground font-medium">Loaded model</span>
        </div>
        <PathStats />
      </Section>

      {/* ── How-to ─────────────────────────────────────────────────────────── */}
      <Section title="Controls">
        <div className="space-y-1.5">
          {[
            ["Space",      "Play / Pause"],
            ["Click bar",  "Seek to position"],
            ["Drag bar",   "Scrub through path"],
            ["×N buttons", "Change speed"],
            ["↺ Reset",    "Return to start"],
          ].map(([key, desc]) => (
            <div key={key} className="flex items-center gap-2.5">
              <kbd className={cn(
                "px-1.5 py-0.5 rounded text-[10px] font-mono font-medium",
                "bg-secondary border border-border/60 text-foreground/80 flex-shrink-0",
              )}>
                {key}
              </kbd>
              <span className="text-[11px] text-muted-foreground">{desc}</span>
            </div>
          ))}
        </div>
      </Section>

      {/* ── Legend ─────────────────────────────────────────────────────────── */}
      <Section title="Color legend">
        <div className="grid grid-cols-2 gap-x-2 gap-y-1">
          {(Object.entries(SECTION_COLOR) as [SectionType, string][])
            .filter(([k]) => k !== "travel")
            .map(([type, color]) => (
              <div key={type} className="flex items-center gap-1.5">
                <span
                  className="w-2.5 h-2.5 rounded-sm flex-shrink-0"
                  style={{ background: color }}
                />
                <span className="text-[11px] text-muted-foreground">
                  {SECTION_LABEL[type] ?? type}
                </span>
              </div>
            ))}
        </div>
      </Section>
    </>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <span className="text-[12px] font-mono tabular-nums text-foreground/90">{value}</span>
    </div>
  );
}
