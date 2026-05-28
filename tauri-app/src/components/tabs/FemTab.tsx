import { Section }  from "@/components/ui/Section";
import { Slider }   from "@/components/ui/Slider";
import { Switch }   from "@/components/ui/Toggle";
import { useApp }   from "@/store";
import { ShieldCheck, Info } from "lucide-react";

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
