import { useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { Button } from "@/components/ui/Button";
import { Switch } from "@/components/ui/Toggle";
import { useApp } from "@/store";
import {
  SECTION_COLOR, SECTION_TYPES, type SectionType, type ParseResult,
} from "@/lib/types";
import { cn } from "@/lib/utils";

/** Maps SectionType to its i18n key under the "sections." namespace. */
const SECTION_I18N: Record<SectionType, string> = {
  perimeter:       "sections.perimeter",
  inner_perimeter: "sections.inner_perimeter",
  infill:          "sections.infill",
  solid_infill:    "sections.solid_infill",
  support:         "sections.support",
  skirt:           "sections.skirt",
  brim:            "sections.brim",
  bridge:          "sections.bridge",
  raft:            "sections.raft",
  travel:          "sections.travel",
  unknown:         "sections.unknown",
  overlap:         "sections.overlap",
};

/**
 * G-code tab — the single place to manage an imported G-code file:
 *   • imported-part handling + filament diameter (drives the B-Rep STEP build),
 *   • which layers are exported (range),
 *   • which feature sections are included / excluded.
 *
 * All controls write to the shared store, so the Export tab simply consumes the
 * resulting state.  None of this touches the generated-scaffold settings.
 */
export function GcodeTab() {
  const { t } = useTranslation();
  const parsed = useApp((s) => s.parsed);
  const layerMin = useApp((s) => s.layerMin);
  const layerMax = useApp((s) => s.layerMax);
  const setLayerMin = useApp((s) => s.setLayerMin);
  const setLayerMax = useApp((s) => s.setLayerMax);
  const sectionVisible  = useApp((s) => s.sectionVisible);
  const toggleSection   = useApp((s) => s.toggleSection);
  const setAllSections  = useApp((s) => s.setAllSections);
  const invertSections  = useApp((s) => s.invertSections);

  const tube         = useApp((s) => s.tube);
  const setTube      = useApp((s) => s.setTube);
  const importedMode = useApp((s) => s.importedMode);
  const setImported  = useApp((s) => s.setImportedMode);
  const fuseBandMm       = useApp((s) => s.importedFuseBandMm);
  const setFuseBandMm    = useApp((s) => s.setImportedFuseBandMm);
  const fuseOnlyCaps     = useApp((s) => s.importedFuseOnlyCaps);
  const setFuseOnlyCaps  = useApp((s) => s.setImportedFuseOnlyCaps);

  const gcodePath          = useApp((s) => s.gcodePath);
  const highlightOverlaps  = useApp((s) => s.highlightOverlaps);
  const setHighlightOverlaps = useApp((s) => s.setHighlightOverlaps);
  const setParsed          = useApp((s) => s.setParsed);
  const [reparsing, setReparsing] = useState(false);

  // Toggling overlap highlighting re-parses the same file with retrace
  // detection on/off, then swaps in the new geometry without touching the
  // user's layer range / transform / imported-part mode.
  async function toggleOverlaps(v: boolean) {
    setHighlightOverlaps(v);
    if (!gcodePath) return;
    setReparsing(true);
    try {
      const result = await invoke<ParseResult>("parse_gcode_file", {
        path: gcodePath,
        detectOverlap: v,
      });
      setParsed(result);
    } catch (e) {
      console.error("re-parse for overlap highlight failed:", e);
    } finally {
      setReparsing(false);
    }
  }

  // Only show chips for section types that actually occur in the parsed file —
  // an empty model shows nothing, a continuous print shows e.g. perimeter /
  // infill / skirt / overlap and not the full fixed list.  Travel is excluded
  // (it has its own toggle).  Derived from the real `segment.section` tags, so
  // the chip set + its colour always mirror what is drawn on the model.
  const presentSections = useMemo<SectionType[]>(() => {
    if (!parsed) return [];
    const seen = new Set<SectionType>();
    for (const seg of parsed.segments) {
      if (seg.section !== "travel") seen.add(seg.section);
    }
    return SECTION_TYPES.filter((s) => seen.has(s));
  }, [parsed]);

  return (
    <>
      {/* ── Import & filament ───────────────────────────────────────────── */}
      <Section title={t("gcode.import_settings")}>
        <div className="flex flex-col gap-3">
          <Switch
            label={t("export.imported_part")}
            hint={t("export.imported_part_hint")}
            checked={importedMode}
            onChange={setImported}
          />
          {importedMode && (
            <>
              <Slider
                label={t("export.filament_diameter")}
                unit="mm"
                value={tube.diameter}
                min={0.1} max={5} step={0.05} digits={2}
                onChange={(v) => setTube({ diameter: v })}
              />
              <Slider
                label={t("export.fuse_band")}
                unit="mm"
                value={fuseBandMm}
                min={0} max={10} step={0.3} digits={1}
                onChange={setFuseBandMm}
              />
              <p className="text-[11px] text-muted-foreground -mt-1">
                {t("export.fuse_band_hint")}
              </p>
              <Switch
                label={t("export.fuse_only_caps")}
                hint={t("export.fuse_only_caps_hint")}
                checked={fuseOnlyCaps}
                onChange={setFuseOnlyCaps}
              />
            </>
          )}
          {gcodePath && (
            <Switch
              label={t("gcode.highlight_overlaps")}
              hint={t("gcode.highlight_overlaps_hint")}
              checked={highlightOverlaps}
              disabled={reparsing}
              onChange={toggleOverlaps}
            />
          )}
        </div>
      </Section>

      {/* ── Layer range ─────────────────────────────────────────────────── */}
      {parsed ? (
        <Section title={t("layers.layer_range")}>
          <Slider
            label={t("layers.from")} unit=""
            value={layerMin} min={0} max={layerMax} step={1} digits={0}
            onChange={(v) => setLayerMin(Math.round(v))}
          />
          <Slider
            label={t("layers.to")} unit=""
            value={layerMax} min={layerMin} max={parsed.layer_count - 1}
            step={1} digits={0}
            onChange={(v) => setLayerMax(Math.round(v))}
          />
          <p className="text-[11px] text-muted-foreground -mt-1">
            {t("layers.visible_count", { visible: layerMax - layerMin + 1, total: parsed.layer_count })}
          </p>
        </Section>
      ) : (
        <Section title={t("layers.layer_range")}>
          <p className="text-[12px] text-muted-foreground">
            {t("layers.no_file")}
          </p>
        </Section>
      )}

      {/* ── Section filters ─────────────────────────────────────────────── */}
      {parsed && (
      <Section
        title={t("layers.section_filters")}
        action={
          presentSections.length > 0 ? (
            <div className="flex gap-1">
              <Button size="sm" variant="ghost" onClick={() => setAllSections(true)}>{t("layers.all")}</Button>
              <Button size="sm" variant="ghost" onClick={() => setAllSections(false)}>{t("layers.none")}</Button>
              <Button size="sm" variant="ghost" onClick={invertSections}>{t("layers.invert")}</Button>
            </div>
          ) : undefined
        }
      >
        {presentSections.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {presentSections.map((sec: SectionType) => (
              <SectionChip
                key={sec}
                section={sec}
                label={t(SECTION_I18N[sec])}
                visible={sectionVisible[sec]}
                onClick={() => toggleSection(sec)}
              />
            ))}
          </div>
        ) : (
          <p className="text-[12px] text-muted-foreground">
            {t("layers.no_file")}
          </p>
        )}
      </Section>
      )}
    </>
  );
}

function SectionChip({
  section, label, visible, onClick,
}: { section: SectionType; label: string; visible: boolean; onClick: () => void }) {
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
      {label}
    </button>
  );
}
