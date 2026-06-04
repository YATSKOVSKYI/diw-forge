import { motion, AnimatePresence } from "framer-motion";
import {
  FileText, Palette, SunMedium, Boxes, Layers3, Upload,
  Wrench, GlassWater, PlayCircle, Sun, Moon, Cpu, Table2, Images,
} from "lucide-react";
import { type Tab } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useApp } from "@/store";

interface TabDef {
  key:   Tab;
  label: string;
  Icon:  typeof FileText;
  tip:   string;
}

const TABS: TabDef[] = [
  { key: "file",      label: "File",      Icon: FileText,    tip: "Open file · stats" },
  { key: "project",   label: "Project",   Icon: Table2,      tip: "All structures · parameter tables · copy" },
  { key: "material",  label: "Material",  Icon: Palette,     tip: "Material editor · presets" },
  { key: "render",    label: "Render",    Icon: SunMedium,   tip: "Environment · shadows · tube mesh · display" },
  { key: "model",     label: "Model",     Icon: Boxes,       tip: "Orient and place the loaded model" },
  { key: "layers",    label: "Layers",    Icon: Layers3,     tip: "Range · section filters" },
  { key: "export",    label: "Export",    Icon: Upload,      tip: "STL · OBJ · STEP · B-Rep" },
  { key: "scaffold",  label: "Build",     Icon: Wrench,      tip: "Scaffold generator" },
  { key: "figures",   label: "Figures",   Icon: Images,      tip: "Publication figures · dimensioned views · vector SVG export" },
  { key: "substrate", label: "Substrate", Icon: GlassWater,  tip: "Glass print plate" },
  { key: "simulate",  label: "Simulate",  Icon: PlayCircle,  tip: "DIW print simulation" },
  { key: "fem",       label: "FEM",       Icon: Cpu,         tip: "FEM simulation preparation" },
];

export function ActivityBar() {
  const active      = useApp((s) => s.tab);
  const setTab      = useApp((s) => s.setTab);
  const theme       = useApp((s) => s.theme);
  const toggleTheme = useApp((s) => s.toggleTheme);

  return (
    <div className="w-[60px] h-full flex flex-col items-stretch py-1.5 gap-0.5 glass-panel">
      {TABS.map((t) => (
        <ActivityItem
          key={t.key}
          tab={t}
          active={active === t.key}
          onClick={() => setTab(t.key)}
        />
      ))}

      <div className="flex-1" />

      {/* Theme toggle */}
      <button
        type="button"
        onClick={toggleTheme}
        title={theme === "dark" ? "Light theme" : "Dark theme"}
        className={cn(
          "relative h-11 mx-1 flex flex-col items-center justify-center gap-0.5",
          "text-muted-foreground hover:text-foreground",
          "rounded-lg hover:bg-accent/40 transition-colors",
        )}
      >
        <AnimatePresence mode="wait" initial={false}>
          <motion.span
            key={theme}
            initial={{ rotate: -90, opacity: 0 }}
            animate={{ rotate: 0,   opacity: 1 }}
            exit   ={{ rotate: 90,  opacity: 0 }}
            transition={{ duration: 0.18 }}
            className="block"
          >
            {theme === "dark"
              ? <Sun  className="w-[16px] h-[16px]" />
              : <Moon className="w-[16px] h-[16px]" />}
          </motion.span>
        </AnimatePresence>
        <span className="text-[8px] font-medium tracking-wide">
          {theme === "dark" ? "Light" : "Dark"}
        </span>
      </button>
    </div>
  );
}

interface ItemProps { tab: TabDef; active: boolean; onClick: () => void; }

function ActivityItem({ tab, active, onClick }: ItemProps) {
  const { Icon, label, tip } = tab;
  return (
    <button
      type="button"
      onClick={onClick}
      title={tip}
      className={cn(
        "relative h-[52px] mx-1 flex flex-col items-center justify-center gap-0.5",
        "rounded-lg group transition-colors",
        active
          ? "text-primary bg-primary/8"
          : "text-muted-foreground hover:text-foreground hover:bg-accent/40",
      )}
    >
      {/* Left-rail accent indicator */}
      {active && (
        <motion.span
          layoutId="active-rail"
          className="absolute left-0 top-2 bottom-2 w-[3px] rounded-r-full bg-primary"
          transition={{ type: "spring", stiffness: 380, damping: 32 }}
        />
      )}
      <Icon className="w-[17px] h-[17px]" strokeWidth={1.75} />
      <span className="text-[8px] font-medium tracking-wide leading-none">
        {label}
      </span>
    </button>
  );
}
