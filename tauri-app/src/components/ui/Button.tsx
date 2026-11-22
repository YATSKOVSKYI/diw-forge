import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { cn } from "@/lib/utils";

type Variant = "primary" | "secondary" | "ghost" | "outline";
type Size    = "sm" | "md" | "lg";

interface Props extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?:    Size;
  icon?:    ReactNode;
  full?:    boolean;
}

const variantClass: Record<Variant, string> = {
  primary:   "bg-primary text-primary-foreground hover:bg-primary/90 active:bg-primary/80",
  secondary: "bg-secondary text-secondary-foreground hover:bg-secondary/80",
  outline:   "border border-border bg-card/40 hover:bg-accent/60",
  ghost:     "hover:bg-accent/60 text-foreground/80",
};

const sizeClass: Record<Size, string> = {
  sm: "h-7 px-2.5 text-[12px] rounded-md gap-1.5",
  md: "h-9 px-3.5 text-[13px] rounded-lg gap-2",
  lg: "h-10 px-4   text-[14px] rounded-lg gap-2 font-medium",
};

export const Button = forwardRef<HTMLButtonElement, Props>(function Button(
  { variant = "secondary", size = "md", icon, full, className, children, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      {...rest}
      className={cn(
        "inline-flex items-center justify-center font-medium select-none whitespace-nowrap min-w-0",
        "transition-colors disabled:opacity-50 disabled:pointer-events-none",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
        variantClass[variant],
        sizeClass[size],
        full && "w-full",
        className,
      )}
    >
      {icon}
      {children}
    </button>
  );
});
