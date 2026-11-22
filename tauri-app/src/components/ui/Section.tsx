import { type ReactNode } from "react";
import { cn } from "@/lib/utils";

interface SectionProps {
  title?: ReactNode;           // string or custom JSX (e.g. collapsible toggle button)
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
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 -mb-1">
          {title && (
            typeof title === "string"
              ? <h3 className="text-[10px] uppercase tracking-wider font-semibold text-muted-foreground">{title}</h3>
              : <div className="flex-1 min-w-0 text-[10px] uppercase tracking-wider font-semibold text-muted-foreground">{title}</div>
          )}
          {action}
        </div>
      )}
      {children}
    </div>
  );
}
