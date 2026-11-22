import { cn } from "@/lib/utils";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  /** Tooltip shown on hover. */
  hint?: string;
  disabled?: boolean;
}

interface Props<T extends string> {
  /** Caption above the control. Omit for a bare button row. */
  label?: string;
  /** Secondary line under the caption. */
  hint?: string;
  value: T;
  options: SegmentedOption<T>[];
  onChange: (v: T) => void;
  /** Buttons per row; defaults to one column per option. */
  columns?: number;
  disabled?: boolean;
  className?: string;
}

/**
 * Compact segmented control — one row of mutually exclusive choices.
 *
 * The dense inspector panels used this markup inline in half a dozen places;
 * it lives here so every option row looks and behaves the same.
 */
export function Segmented<T extends string>({
  label,
  hint,
  value,
  options,
  onChange,
  columns,
  disabled,
  className,
}: Props<T>) {
  const cols = columns ?? options.length;
  return (
    <div className={cn("space-y-1.5", disabled && "pointer-events-none opacity-50", className)}>
      {label && (
        <div className="space-y-0.5">
          <span className="text-[11px] leading-none text-muted-foreground">{label}</span>
          {hint && (
            <p className="text-[9px] leading-normal text-muted-foreground/70">{hint}</p>
          )}
        </div>
      )}
      <div
        className="grid gap-1 rounded-lg border border-border/40 bg-muted/10 p-0.5"
        style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
      >
        {options.map((opt) => {
          const active = opt.value === value;
          return (
            <button
              key={opt.value}
              type="button"
              title={opt.hint}
              disabled={opt.disabled}
              aria-pressed={active}
              onClick={() => onChange(opt.value)}
              className={cn(
                "min-w-0 rounded-md px-1.5 py-1 text-center text-[9px] font-semibold leading-snug transition-all focus:outline-none [overflow-wrap:anywhere]",
                opt.disabled && "cursor-not-allowed opacity-40",
                active
                  ? "bg-primary text-primary-foreground shadow-sm"
                  : "text-muted-foreground hover:bg-secondary/40 hover:text-foreground",
              )}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
