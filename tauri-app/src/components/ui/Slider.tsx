import * as RSlider from "@radix-ui/react-slider";
import { cn } from "@/lib/utils";

interface Props {
  label?:  string;
  unit?:   string;
  value:   number;
  min:     number;
  max:     number;
  step:    number;
  digits?: number;                       // decimals for value display
  onChange: (v: number) => void;
  disabled?: boolean;
  className?: string;
}

export function Slider({
  label, unit, value, min, max, step,
  digits = 2, onChange, disabled, className,
}: Props) {
  return (
    <div className={cn("space-y-1.5", className)}>
      {label && (
        <div className="flex items-baseline justify-between">
          <span className="text-[11px] text-muted-foreground">{label}</span>
          <span className="text-[11px] font-mono tabular-nums text-foreground/85">
            {value.toFixed(digits)}{unit ? ` ${unit}` : ""}
          </span>
        </div>
      )}
      <RSlider.Root
        value={[value]}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        onValueChange={(v) => onChange(v[0])}
        className={cn(
          "relative flex items-center select-none touch-none w-full h-5",
          disabled && "opacity-50 pointer-events-none",
        )}
      >
        <RSlider.Track className="bg-secondary/80 relative grow rounded-full h-[3px]">
          <RSlider.Range className="absolute bg-primary rounded-full h-full" />
        </RSlider.Track>
        <RSlider.Thumb
          className={cn(
            "block w-3.5 h-3.5 bg-background border-2 border-primary",
            "rounded-full shadow-sm",
            "hover:scale-110 transition-transform",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
          )}
        />
      </RSlider.Root>
    </div>
  );
}
