import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { Button } from "@/components/ui/Button";
import { useApp } from "@/store";
import {
  SECTION_COLOR, SECTION_LABEL, SECTION_TYPES, type SectionType,
} from "@/lib/types";
import { cn } from "@/lib/utils";

export function LayersTab() {
  const parsed = useApp((s) => s.parsed);
  const layerMin = useApp((s) => s.layerMin);
  const layerMax = useApp((s) => s.layerMax);
  const setLayerMin = useApp((s) => s.setLayerMin);
  const setLayerMax = useApp((s) => s.setLayerMax);
  const sectionVisible  = useApp((s) => s.sectionVisible);
  const toggleSection   = useApp((s) => s.toggleSection);
  const setAllSections  = useApp((s) => s.setAllSections);
  const invertSections  = useApp((s) => s.invertSections);

  return (
    <>
      {parsed ? (
        <Section title="Layer range">
          <Slider
            label="From" unit=""
            value={layerMin} min={0} max={layerMax} step={1} digits={0}
            onChange={(v) => setLayerMin(Math.round(v))}
          />
          <Slider
            label="To" unit=""
            value={layerMax} min={layerMin} max={parsed.layer_count - 1}
            step={1} digits={0}
            onChange={(v) => setLayerMax(Math.round(v))}
          />
          <p className="text-[11px] text-muted-foreground -mt-1">
            {layerMax - layerMin + 1} / {parsed.layer_count} layers visible
          </p>
        </Section>
      ) : (
        <Section>
          <p className="text-[12px] text-muted-foreground">
            Load a G-code file to filter by layer.
          </p>
        </Section>
      )}

      <Section
        title="Section filters"
        action={
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" onClick={() => setAllSections(true)}>All</Button>
            <Button size="sm" variant="ghost" onClick={() => setAllSections(false)}>None</Button>
            <Button size="sm" variant="ghost" onClick={invertSections}>Invert</Button>
          </div>
        }
      >
        <div className="flex flex-wrap gap-1.5">
          {SECTION_TYPES.map((sec: SectionType) => (
            <SectionChip
              key={sec}
              section={sec}
              visible={sectionVisible[sec]}
              onClick={() => toggleSection(sec)}
            />
          ))}
        </div>
      </Section>
    </>
  );
}

function SectionChip({
  section, visible, onClick,
}: { section: SectionType; visible: boolean; onClick: () => void }) {
  const col = SECTION_COLOR[section];
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "h-7 px-2.5 text-[11px] rounded-full transition-all",
        "border inline-flex items-center gap-1.5 font-medium",
        visible
          ? "border-transparent text-foreground"
          : "border-border/60 text-muted-foreground/70 hover:text-foreground",
      )}
      style={visible ? {
        backgroundColor: `${col}28`,
        borderColor:     col,
      } : undefined}
    >
      <span
        className="w-2 h-2 rounded-full"
        style={{ backgroundColor: col, opacity: visible ? 1 : 0.35 }}
      />
      {SECTION_LABEL[section]}
    </button>
  );
}
