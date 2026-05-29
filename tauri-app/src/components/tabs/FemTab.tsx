import { Section }  from "@/components/ui/Section";
import { Slider }   from "@/components/ui/Slider";
import { Switch }   from "@/components/ui/Toggle";
import { useApp }   from "@/store";
import { ShieldCheck, Info } from "lucide-react";
import { type TrimSide } from "@/lib/types";
import { cn } from "@/lib/utils";

export function FemTab() {
  const scaffold    = useApp((s) => s.scaffold);
  const setScaffold = useApp((s) => s.setScaffold);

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
            <Switch
              label="Trim filaments"
              hint="Apply plane clipping to the printed filaments"
              checked={scaffold.trim_applied}
              onChange={(v) => {
                // When the user turns the cut on with a zero offset, auto-bump
                // to line_path_radius (≈ 0.5 mm default) which removes the
                // entire U-turn arc and produces a clean flat face.
                // The trim is now anchored to structure dimensions so offset 0
                // already cuts at the structural face; a small positive value
                // trims slightly inward (removes the arc).
                const patch: Partial<typeof scaffold> = { trim_applied: v };
                if (v && scaffold.trim_offset <= 1e-4) {
                  patch.trim_offset = Math.max(0.5, scaffold.line_path_radius ?? 0.5);
                }
                setScaffold(patch);
              }}
            />
            <div className="space-y-2.5 pt-0.5">
              <span className="text-[11px] text-muted-foreground leading-none">Trimming side</span>
              
              <div className="space-y-1">
                <div className="flex justify-between items-center text-[9px] font-semibold tracking-wider text-muted-foreground/60 uppercase">
                  <span>Y-Axis (Left / Right)</span>
                </div>
                <div className="grid grid-cols-3 gap-1 p-0.5 rounded-lg border border-border/40 bg-muted/10">
                  {(["both", "left", "right"] as TrimSide[]).map((side) => {
                    const label = side === "both" ? "Both Y" : side === "left" ? "Left only" : "Right only";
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
                  <span>X-Axis (Front / Back)</span>
                </div>
                <div className="grid grid-cols-3 gap-1 p-0.5 rounded-lg border border-border/40 bg-muted/10">
                  {(["both_x", "front", "back"] as TrimSide[]).map((side) => {
                    const label = side === "both_x" ? "Both X" : side === "front" ? "Front only" : "Back only";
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
