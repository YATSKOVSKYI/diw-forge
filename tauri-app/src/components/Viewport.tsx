import { motion } from "framer-motion";
import { FileText, Move3d } from "lucide-react";
import { useApp } from "@/store";
import { cn } from "@/lib/utils";

/**
 * Placeholder viewport — real Three.js scene lands in Phase 3.
 * For now shows an empty state CTA so the layout is verifiable.
 */
export function Viewport() {
  const fileName = useApp((s) => s.fileName);

  return (
    <div className="relative flex-1 h-full bg-background overflow-hidden">
      {/* Faint dotted grid backdrop just to make the viewport read as a 3D area */}
      <div
        className={cn(
          "absolute inset-0",
          "[background-image:radial-gradient(circle_at_1px_1px,hsl(var(--muted-foreground)/0.18)_1px,transparent_0)]",
          "[background-size:16px_16px]"
        )}
        aria-hidden
      />

      {!fileName && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
          className={cn(
            "absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2",
            "flex flex-col items-center gap-3",
            "px-8 py-6 rounded-2xl",
            "glass shadow-2xl shadow-black/20",
            "max-w-[420px] text-center"
          )}
        >
          <div className="w-12 h-12 rounded-xl bg-primary/15 flex items-center justify-center">
            <FileText className="w-6 h-6 text-primary" />
          </div>
          <h3 className="text-base font-semibold">Open a G-code file</h3>
          <p className="text-[12px] text-muted-foreground">
            or use the <span className="text-foreground/80 font-medium">Build</span>{" "}
            tab to generate a scaffold
          </p>
          <div className="flex items-center gap-1.5 mt-1 text-[11px] text-muted-foreground">
            <Move3d className="w-3.5 h-3.5" />
            <span>Left drag orbits  ·  Middle pans  ·  Scroll zooms</span>
          </div>
        </motion.div>
      )}

      {fileName && (
        <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 text-muted-foreground text-sm">
          [ 3D viewport — Three.js renderer comes in Phase 3 ]
        </div>
      )}
    </div>
  );
}
