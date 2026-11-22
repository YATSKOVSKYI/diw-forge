import * as RSwitch from "@radix-ui/react-switch";
import * as RCheckbox from "@radix-ui/react-checkbox";
import { Check } from "lucide-react";
import { cn } from "@/lib/utils";

interface SwitchProps {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}

/** Larger toggle for prominent on/off — used in Display panel. */
export function Switch({ label, hint, checked, onChange, disabled }: SwitchProps) {
  return (
    <label className={cn(
      "flex items-start gap-3 cursor-pointer select-none",
      disabled && "opacity-50 pointer-events-none",
    )}>
      <RSwitch.Root
        checked={checked}
        onCheckedChange={onChange}
        disabled={disabled}
        className={cn(
          "shrink-0 mt-0.5 w-8 h-[18px] rounded-full relative transition-colors",
          "bg-secondary data-[state=checked]:bg-primary",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
        )}
      >
        <RSwitch.Thumb className={cn(
          "block w-3.5 h-3.5 bg-background rounded-full shadow-sm",
          "transition-transform translate-x-[2px]",
          "data-[state=checked]:translate-x-[16px]",
        )} />
      </RSwitch.Root>
      <div className="flex-1 min-w-0 mt-px">
        <div className="text-[12px] leading-snug text-foreground">{label}</div>
        {hint && <div className="text-[11px] leading-snug text-muted-foreground mt-0.5">{hint}</div>}
      </div>
    </label>
  );
}

interface CheckboxProps {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}

/** Compact checkbox — used in dense lists like filters. */
export function Checkbox({ label, checked, onChange }: CheckboxProps) {
  return (
    <label className="flex items-center gap-2 cursor-pointer select-none group">
      <RCheckbox.Root
        checked={checked}
        onCheckedChange={(v) => onChange(v === true)}
        className={cn(
          "w-4 h-4 rounded border border-border bg-card/60",
          "data-[state=checked]:bg-primary data-[state=checked]:border-primary",
          "flex items-center justify-center transition-colors",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
        )}
      >
        <RCheckbox.Indicator>
          <Check className="w-3 h-3 text-primary-foreground" strokeWidth={3} />
        </RCheckbox.Indicator>
      </RCheckbox.Root>
      <span className="text-[12px] text-foreground group-hover:text-foreground/90">{label}</span>
    </label>
  );
}
