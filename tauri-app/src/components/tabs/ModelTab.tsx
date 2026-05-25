import { RotateCcw } from "lucide-react";
import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { Switch } from "@/components/ui/Toggle";
import { Button } from "@/components/ui/Button";
import { useApp } from "@/store";
import { cn } from "@/lib/utils";
import { type XyPlacement } from "@/lib/types";

const XY_PLACEMENTS: { key: XyPlacement; label: string; tip: string }[] = [
  { key: "corner", label: "Corner", tip: "Move bbox min corner to (0, 0)" },
  { key: "center", label: "Center", tip: "Centre the bbox at (0, 0)" },
  { key: "keep",   label: "Keep",   tip: "Don't translate in XY" },
];

export function ModelTab() {
  const tube      = useApp((s) => s.tube);
  const setTube   = useApp((s) => s.setTube);
  const brep      = useApp((s) => s.brepPreview);
  const parsed    = useApp((s) => s.parsed);
  const tr        = useApp((s) => s.transform);
  const setTr     = useApp((s) => s.setTransform);
  const resetTr   = useApp((s) => s.resetTransform);

  const modelLoaded = parsed !== null;

  return (
    <>
      <Section title="Filament tube">
        <Slider
          label="Diameter" unit="mm"
          value={tube.diameter} min={0.05} max={3.0} step={0.05} digits={2}
          onChange={(v) => setTube({ diameter: v })}
        />
        <Slider
          label="Sides" unit=""
          value={tube.sides} min={3} max={16} step={1} digits={0}
          onChange={(v) => setTube({ sides: Math.round(v) })}
        />
        {!brep && (
          <Slider
            label="Corner sharpness" unit=""
            value={tube.miter_limit} min={1.0} max={5.0} step={0.1} digits={1}
            onChange={(v) => setTube({ miter_limit: v })}
          />
        )}
        <p className="text-[11px] text-muted-foreground">
          {brep
            ? "Corners: spherical joints (B-Rep preview)"
            : "1 = bevel  ·  5 = sharp miter"}
        </p>
      </Section>

      <Section
        title="Transform"
        action={
          <Button
            size="sm"
            variant="ghost"
            icon={<RotateCcw className="w-3 h-3" />}
            onClick={resetTr}
            disabled={!modelLoaded}
          >
            Reset
          </Button>
        }
      >
        <Slider
          label="Rotate X" unit="°"
          value={tr.rx} min={-180} max={180} step={1} digits={0}
          disabled={!modelLoaded}
          onChange={(v) => setTr({ rx: v })}
        />
        <Slider
          label="Rotate Y" unit="°"
          value={tr.ry} min={-180} max={180} step={1} digits={0}
          disabled={!modelLoaded}
          onChange={(v) => setTr({ ry: v })}
        />
        <Slider
          label="Rotate Z" unit="°"
          value={tr.rz} min={-180} max={180} step={1} digits={0}
          disabled={!modelLoaded}
          onChange={(v) => setTr({ rz: v })}
        />

        <div>
          <p className="text-[11px] text-muted-foreground mb-1.5">Quick rotations</p>
          <div className="grid grid-cols-3 gap-1">
            {(["X", "Y", "Z"] as const).map((axis) =>
              ([90, -90] as const).map((deg) => (
                <Button
                  key={`${axis}${deg}`}
                  size="sm"
                  variant="outline"
                  disabled={!modelLoaded}
                  onClick={() => {
                    const k = `r${axis.toLowerCase()}` as "rx" | "ry" | "rz";
                    setTr({ [k]: deg } as Partial<typeof tr>);
                  }}
                >
                  {axis}{deg >= 0 ? "+" : "−"}90°
                </Button>
              ))
            )}
          </div>
        </div>

        <Switch
          label="Place on bed"
          hint="Translate so Z min sits at 0"
          checked={tr.place_on_bed}
          onChange={(v) => setTr({ place_on_bed: v })}
          disabled={!modelLoaded}
        />

        <div>
          <p className="text-[11px] text-muted-foreground mb-1.5">XY placement</p>
          <div className="grid grid-cols-3 gap-1">
            {XY_PLACEMENTS.map((p) => (
              <button
                key={p.key}
                type="button"
                disabled={!modelLoaded}
                title={p.tip}
                onClick={() => setTr({ xy: p.key })}
                className={cn(
                  "h-8 text-[12px] rounded-md transition-colors border",
                  tr.xy === p.key
                    ? "bg-primary text-primary-foreground border-primary"
                    : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
                  !modelLoaded && "opacity-50",
                )}
              >
                {p.label}
              </button>
            ))}
          </div>
        </div>
      </Section>
    </>
  );
}
