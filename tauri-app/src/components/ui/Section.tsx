import { type ReactNode } from "react";
import { cn } from "@/lib/utils";

interface SectionProps {
  title?: string;
  action?: ReactNode;          // optional right-aligned slot (e.g. "Reset" link)
  className?: string;
  children: ReactNode;
}

/**
 * Card-style container for a logical group of inspector controls.
 * Glass surface + tight padding + uppercase muted title.
 */
export function Section({ title, action, className, children }: SectionProps) {
  return (
    <div
      className={cn(
        "rounded-xl border border-border/50 bg-card/40 backdrop-blur-md",
        "p-3.5 space-y-3",
        className,
      )}
    >
      {(title || action) && (
        <div className="flex items-center justify-between -mb-1">
          {title && (
            <h3 className="text-[10px] uppercase tracking-wider font-semibold text-muted-foreground">
              {title}
            </h3>
          )}
          {action}
        </div>
      )}
      {children}
    </div>
  );
}
