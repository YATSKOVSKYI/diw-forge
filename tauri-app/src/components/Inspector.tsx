import { useState } from "react";
import { useTranslation } from "react-i18next";
import { InspectorFooterSlot } from "@/components/InspectorFooter";
import { AnimatePresence, motion } from "framer-motion";
import { useApp } from "@/store";
import { type Tab } from "@/lib/types";
import { FileTab }     from "@/components/tabs/FileTab";
import { SettingsTab } from "@/components/tabs/SettingsTab";
import { MaterialTab } from "@/components/tabs/MaterialTab";
import { SubstrateTab }from "@/components/tabs/SubstrateTab";
import { GcodeTab }    from "@/components/tabs/GcodeTab";
import { ExportTab }   from "@/components/tabs/ExportTab";
import { ScaffoldTab } from "@/components/tabs/ScaffoldTab";
import { SimulateTab } from "@/components/tabs/SimulateTab";
import { FemTab }      from "@/components/tabs/FemTab";
import { ProjectTab }  from "@/components/tabs/ProjectTab";
import { FiguresTab }  from "@/components/tabs/FiguresTab";
import { ResultsTab }  from "@/components/tabs/ResultsTab";
import { MaterialBall } from "@/components/ui/MaterialBall";
import { PRESET_COLORS } from "@/lib/materialBallRenderer";

// ── Spring presets ──────────────────────────────────────────────────────────
const CONTENT_SPRING = {
  y:       { type: "spring" as const, stiffness: 360, damping: 26, mass: 0.65 },
  opacity: { duration: 0.14, ease: "easeOut" as const },
};

export function Inspector() {
  const { t } = useTranslation();
  const tab  = useApp((s) => s.tab);
  // Pinned slot for the active tab's primary actions (see InspectorFooter).
  const [footer, setFooter] = useState<HTMLDivElement | null>(null);

  return (
    <InspectorFooterSlot.Provider value={footer}>
    <div data-doc="inspector" className="w-[320px] h-full flex flex-col glass-panel">

      {/* ── Panel header — crossfades title on tab switch ─────────────────── */}
      <div
        className="px-4 pt-[18px] pb-3.5 flex-shrink-0 relative overflow-hidden"
        style={{ borderBottom: "1px solid var(--gp-border)" }}
      >
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={tab}
            initial={{ opacity: 0, y: 5 }}
            animate={{ opacity: 1, y: 0 }}
            exit   ={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.13, ease: [0.16, 1, 0.3, 1] }}
          >
            <h2 className="text-[14px] font-semibold tracking-tight leading-none">
              {t(`tabs.${tab}`)}
            </h2>
            <p className="text-[11px] text-muted-foreground mt-[7px] leading-snug">
              {t(`tabs_sub.${tab}`)}
            </p>
          </motion.div>
        </AnimatePresence>
      </div>

      {/* ── Material live preview — pinned, not part of scroll area ─────── */}
      <AnimatePresence initial={false}>
        {tab === "material" && (
          <motion.div
            key="mat-preview"
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit   ={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.18 }}
            className="overflow-hidden flex-shrink-0"
          >
            <MatPreviewBar />
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── Scrollable content — spring enter, instant fade exit ─────────── */}
      <div className="flex-1 overflow-y-auto px-3 py-3">
        <AnimatePresence mode="wait">
          <motion.div
            key={tab}
            initial={{ opacity: 0, y: 18 }}
            animate={{ opacity: 1, y: 0 }}
            exit   ={{ opacity: 0, transition: { duration: 0.09 } }}
            transition={CONTENT_SPRING}
            className="space-y-2.5"
          >
            <TabContent tab={tab} />
          </motion.div>
        </AnimatePresence>
      </div>

      {/* ── Pinned actions of the active tab — never scroll away ────────── */}
      <div
        ref={setFooter}
        data-doc="inspector-footer"
        className="flex-shrink-0 empty:hidden px-3 pt-2.5 pb-3"
        style={{ borderTop: "1px solid var(--gp-border)" }}
      />

    </div>
    </InspectorFooterSlot.Provider>
  );
}

function TabContent({ tab }: { tab: Tab }) {
  switch (tab) {
    case "file":      return <FileTab />;
    case "material":  return <MaterialTab />;
    case "settings":  return <SettingsTab />;
    case "gcode":     return <GcodeTab />;
    case "export":    return <ExportTab />;
    case "scaffold":  return <ScaffoldTab />;
    case "substrate": return <SubstrateTab />;
    case "simulate":  return <SimulateTab />;
    case "fem":       return <FemTab />;
    case "results":   return <ResultsTab />;
    case "project":   return <ProjectTab />;
    case "figures":   return <FiguresTab />;
  }
}

// ── Live material preview bar (shown above scroll area for Material tab) ──────
// Reads directly from the store so it sits outside the scrollable motion.div
// and is never scrolled out of view.
function MatPreviewBar() {
  const mat              = useApp((s) => s.material);
  const customTexVersion = useApp((s) => s.customTexVersion);

  const label =
    mat.preset !== "custom"
      ? (mat.preset.charAt(0).toUpperCase() + mat.preset.slice(1))
      : "Custom";

  return (
    <div
      className="flex items-center gap-3 px-3 py-2.5"
      style={{ borderBottom: "1px solid var(--gp-border)" }}
    >
      <MaterialBall
        material={mat}
        size={80}
        customTexVersion={customTexVersion}
        className="flex-shrink-0"
      />
      <div className="flex-1 min-w-0 space-y-[3px]">
        <p className="text-[13px] font-semibold text-foreground truncate">{label}</p>
        <p className="text-[11px] text-muted-foreground">
          R&nbsp;{mat.roughness.toFixed(2)}
          &nbsp;·&nbsp;M&nbsp;{mat.metallic.toFixed(2)}
          {mat.clearcoat > 0.01
            ? <>&nbsp;·&nbsp;CC&nbsp;{mat.clearcoat.toFixed(2)}</>
            : null}
        </p>
        {mat.texture !== "none" && (
          <p className="text-[11px] font-medium capitalize"
             style={{ color: PRESET_COLORS[mat.preset] ?? "hsl(var(--primary))" }}>
            {mat.texture}
          </p>
        )}
      </div>
    </div>
  );
}
