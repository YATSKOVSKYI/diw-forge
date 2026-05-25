import { FileDown, Download } from "lucide-react";
import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { Switch } from "@/components/ui/Toggle";
import { Button } from "@/components/ui/Button";
import { useApp } from "@/store";

export function ExportTab() {
  const parsed = useApp((s) => s.parsed);
  const brep   = useApp((s) => s.brepFillet);
  const setBrep = useApp((s) => s.setBrepFillet);

  const disabled = !parsed;

  return (
    <>
      <Section title="Mesh export">
        <div className="grid grid-cols-3 gap-1.5">
          <Button size="md" variant="outline" disabled={disabled} icon={<FileDown className="w-3.5 h-3.5" />}>
            STL
          </Button>
          <Button size="md" variant="outline" disabled={disabled} icon={<FileDown className="w-3.5 h-3.5" />}>
            OBJ
          </Button>
          <Button size="md" variant="outline" disabled={disabled} icon={<FileDown className="w-3.5 h-3.5" />}>
            STEP
          </Button>
        </div>
        <p className="text-[11px] text-muted-foreground -mt-1">
          Triangle mesh from the live viewport.
        </p>
      </Section>

      <Section title="B-Rep STEP (CAD)">
        <Switch
          label="Per-path fillet"
          hint="Round each path solid after sweeping"
          checked={brep.per_path_enabled}
          onChange={(v) => setBrep({ per_path_enabled: v })}
        />
        {brep.per_path_enabled && (
          <Slider
            label="Radius" unit="mm"
            value={brep.per_path_radius}
            min={0.05} max={2.0} step={0.05} digits={2}
            onChange={(v) => setBrep({ per_path_radius: v })}
          />
        )}

        <Switch
          label="Final-solid fillet"
          hint="Round all edges of the fused solid (post-fuse)"
          checked={brep.solid_enabled}
          onChange={(v) => setBrep({ solid_enabled: v })}
        />
        {brep.solid_enabled && (
          <Slider
            label="Radius" unit="mm"
            value={brep.solid_radius}
            min={0.01} max={1.0} step={0.01} digits={2}
            onChange={(v) => setBrep({ solid_radius: v })}
          />
        )}

        <Button
          size="lg"
          variant="primary"
          full
          disabled={disabled}
          icon={<Download className="w-4 h-4" />}
        >
          Export B-Rep STEP
        </Button>
        <p className="text-[11px] text-muted-foreground">
          Real OCCT sweep-solid B-Rep (for SpaceClaim / FEM).
        </p>
      </Section>

      <p className="text-[11px] text-muted-foreground/70 px-1">
        Note: export IPC wiring lands in Phase 4. Buttons disabled until then.
      </p>
    </>
  );
}
