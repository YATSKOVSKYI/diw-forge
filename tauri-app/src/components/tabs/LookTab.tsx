import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { Switch } from "@/components/ui/Toggle";
import { useApp } from "@/store";
import { cn } from "@/lib/utils";
import { type MaterialState } from "@/lib/types";

const PRESETS: { key: MaterialState["preset"]; label: string; m: number; r: number; tip: string }[] = [
  { key: "matte",  label: "Matte",  m: 0.0, r: 0.85, tip: "Painted / matte plastic" },
  { key: "satin",  label: "Satin",  m: 0.0, r: 0.45, tip: "Semi-gloss plastic" },
  { key: "gloss",  label: "Gloss",  m: 0.0, r: 0.12, tip: "Polished plastic" },
  { key: "metal",  label: "Metal",  m: 1.0, r: 0.55, tip: "Brushed metal" },
  { key: "polish", label: "Polish", m: 1.0, r: 0.08, tip: "Mirror metal" },
];

export function LookTab() {
  const mat            = useApp((s) => s.material);
  const setMaterial    = useApp((s) => s.setMaterial);
  const showGrid       = useApp((s) => s.showGrid);
  const showTravel     = useApp((s) => s.showTravel);
  const brepPreview    = useApp((s) => s.brepPreview);
  const setShowGrid    = useApp((s) => s.setShowGrid);
  const setShowTravel  = useApp((s) => s.setShowTravel);
  const setBrepPreview = useApp((s) => s.setBrepPreview);

  return (
    <>
      <Section title="Material preset">
        <div className="grid grid-cols-3 gap-1.5">
          {PRESETS.map((p) => {
            const active = mat.preset === p.key;
            return (
              <button
                key={p.key}
                type="button"
                title={p.tip}
                onClick={() => setMaterial({ preset: p.key, metallic: p.m, roughness: p.r })}
                className={cn(
                  "h-10 rounded-lg text-[12px] font-medium transition-all",
                  "border",
                  active
                    ? "bg-primary text-primary-foreground border-primary shadow-sm"
                    : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40"
                )}
              >
                {p.label}
              </button>
            );
          })}
        </div>
      </Section>

      <Section title="Fine-tune">
        <Slider
          label="Roughness"
          value={mat.roughness}
          min={0} max={1} step={0.01}
          digits={2}
          onChange={(v) => setMaterial({ roughness: v, preset: "custom" })}
        />
        <Slider
          label="Metallic"
          value={mat.metallic}
          min={0} max={1} step={0.01}
          digits={2}
          onChange={(v) => setMaterial({ metallic: v, preset: "custom" })}
        />

        <div className="flex items-center gap-3 pt-1">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={mat.override_color}
              onChange={(e) => setMaterial({ override_color: e.target.checked })}
              className="accent-primary w-3.5 h-3.5"
            />
            <span className="text-[12px]">Override color</span>
          </label>
          {mat.override_color && (
            <input
              type="color"
              value={mat.color}
              onChange={(e) => setMaterial({ color: e.target.value })}
              className="w-7 h-7 rounded-md border border-border bg-transparent cursor-pointer"
            />
          )}
        </div>
      </Section>

      <Section title="Display">
        <Switch
          label="Show grid"
          checked={showGrid}
          onChange={setShowGrid}
        />
        <Switch
          label="B-Rep preview"
          hint="Sphere joints + cylinder segments — same geometry as STEP export"
          checked={brepPreview}
          onChange={setBrepPreview}
        />
        <Switch
          label="Show travel moves"
          checked={showTravel}
          onChange={setShowTravel}
        />
      </Section>
    </>
  );
}
