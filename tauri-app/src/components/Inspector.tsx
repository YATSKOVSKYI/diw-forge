import { AnimatePresence, motion } from "framer-motion";
import { useApp } from "@/store";
import { type Tab } from "@/lib/types";
import { FileTab }     from "@/components/tabs/FileTab";
import { LookTab }     from "@/components/tabs/LookTab";
import { MaterialTab } from "@/components/tabs/MaterialTab";
import { SubstrateTab }from "@/components/tabs/SubstrateTab";
import { ModelTab }    from "@/components/tabs/ModelTab";
import { LayersTab }   from "@/components/tabs/LayersTab";
import { ExportTab }   from "@/components/tabs/ExportTab";
import { ScaffoldTab } from "@/components/tabs/ScaffoldTab";
import { SimulateTab } from "@/components/tabs/SimulateTab";

const TITLES: Record<Tab, { title: string; sub: string }> = {
  file:      { title: "File",      sub: "Open and inspect files" },
  material:  { title: "Material",  sub: "Presets · fine-tune · save" },
  render:    { title: "Render",    sub: "Environment · shadows · display" },
  model:     { title: "Model",     sub: "Geometry · transform" },
  layers:    { title: "Layers",    sub: "Range and section filters" },
  export:    { title: "Export",    sub: "Triangle mesh · CAD B-Rep · G-code" },
  scaffold:  { title: "Scaffold",  sub: "Parametric U-shape lattice" },
  substrate: { title: "Substrate", sub: "Glass print plate" },
  simulate:  { title: "Simulate",  sub: "Animated print path replay" },
};

// ── Spring presets ──────────────────────────────────────────────────────────
const CONTENT_SPRING = {
  y:       { type: "spring" as const, stiffness: 360, damping: 26, mass: 0.65 },
  opacity: { duration: 0.14, ease: "easeOut" as const },
};

export function Inspector() {
  const tab  = useApp((s) => s.tab);
  const meta = TITLES[tab];

  return (
    <div className="w-[320px] h-full flex flex-col glass-panel">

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
              {meta.title}
            </h2>
            <p className="text-[11px] text-muted-foreground mt-[7px] leading-snug">
              {meta.sub}
            </p>
          </motion.div>
        </AnimatePresence>
      </div>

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

    </div>
  );
}

function TabContent({ tab }: { tab: Tab }) {
  switch (tab) {
    case "file":      return <FileTab />;
    case "material":  return <MaterialTab />;
    case "render":    return <LookTab />;
    case "model":     return <ModelTab />;
    case "layers":    return <LayersTab />;
    case "export":    return <ExportTab />;
    case "scaffold":  return <ScaffoldTab />;
    case "substrate": return <SubstrateTab />;
    case "simulate":  return <SimulateTab />;
  }
}
