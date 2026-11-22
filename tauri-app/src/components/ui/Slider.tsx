import { useTranslation } from "react-i18next";
import { useState, useCallback, useRef } from "react";
import { motion, AnimatePresence } from "framer-motion";
import * as RSlider from "@radix-ui/react-slider";
import { ChevronUp, ChevronDown, Lock, Unlock } from "lucide-react";
import { cn } from "@/lib/utils";
import { NumberField, formatNumeric } from "./NumberField";

interface Props {
  label?:   React.ReactNode;
  unit?:    string;
  value:    number;
  min:      number;
  max:      number;
  step:     number;
  digits?:  number;
  onChange: (v: number) => void;
  disabled?: boolean;
  className?: string;
  locked?: boolean;
  onLockToggle?: (locked: boolean) => void;
}

// ── Helpers ────────────────────────────────────────────────────────────────────

/** Round v to the nearest multiple of s, then clamp to [min, max].
 *  `parseFloat(…toFixed(10))` eliminates the floating-point drift that would
 *  otherwise accumulate (0.1 + 0.2 ≠ 0.3000000…4). */
function snapClamp(v: number, s: number, lo: number, hi: number): number {
  const r = Math.round(v / s) * s;
  return Math.max(lo, Math.min(hi, parseFloat(r.toFixed(10))));
}

/** Derive the step-size chips shown below the slider.
 *  Always includes the slider's own step, then adds standard decade magnitudes
 *  that fall between [baseStep, range/2].  Caps at 5 chips. */
function makeSteps(baseStep: number, min: number, max: number): number[] {
  const range = max - min;
  const set   = new Set<number>();
  // The slider's native step is always a valid chip.
  set.add(baseStep);
  // Standard decade candidates within the useful range.
  for (const s of [0.001, 0.01, 0.1, 1, 10, 100]) {
    if (s >= baseStep - 1e-10 && s <= range / 2 + 1e-10) set.add(s);
  }
  return Array.from(set).sort((a, b) => a - b).slice(0, 5);
}

/** Format a step value compactly: 0.01 → ".01", 1 → "1", 10 → "10" */
function fmtStep(s: number): string {
  if (s < 1) return s.toString().replace("0.", ".");
  return s.toFixed(0);
}

// ── Spring presets ─────────────────────────────────────────────────────────────

const SPRING_BTN  = { type: "spring", stiffness: 600, damping: 22 } as const;
const SPRING_ROLL = { type: "spring", stiffness: 480, damping: 30, mass: 0.7 } as const;
const SPRING_CHIP = { type: "spring", stiffness: 500, damping: 25 } as const;

// ── Component ──────────────────────────────────────────────────────────────────

export function Slider({
  label, unit, value, min, max, step,
  digits = 2, onChange, disabled, className,
  locked, onLockToggle,
}: Props) {
  const { t } = useTranslation();
  const steps = makeSteps(step, min, max);
  // Default active step = the slider's native step (always in `steps`).
  const [active, setActive] = useState(step);
  const [dir,    setDir   ] = useState<1 | -1>(1);
  const [key,    setKey   ] = useState(0);
  // The readout doubles as a text field — while it has focus the digit-roll
  // animation steps aside so the caret and selection stay visible.
  const [editing, setEditing] = useState(false);
  // ref so the scroll handler can always see the latest value / active step
  const stateRef = useRef({ value, active, disabled });
  stateRef.current = { value, active, disabled };

  /** Commit a button-driven change: triggers the roll animation. */
  const fire = useCallback((next: number, d: 1 | -1) => {
    if (disabled) return;
    setDir(d);
    setKey(k => k + 1);
    onChange(next);
  }, [disabled, onChange]);

  const inc = useCallback(() => {
    const { value: v, active: s, disabled: dis } = stateRef.current;
    if (dis) return;
    const next = snapClamp(v + s, s, min, max);
    if (next !== v) fire(next, 1);
  }, [fire, min, max]);

  const dec = useCallback(() => {
    const { value: v, active: s, disabled: dis } = stateRef.current;
    if (dis) return;
    const next = snapClamp(v - s, s, min, max);
    if (next !== v) fire(next, -1);
  }, [fire, min, max]);

  /** Mouse-wheel on the value display — increments/decrements by active step.
   *  Ignored while the readout is being typed into, so a scroll doesn't wipe
   *  the number under the caret. */
  const onWheel = useCallback((e: React.WheelEvent) => {
    if (editing) return;
    e.preventDefault();
    if (e.deltaY < 0) inc(); else dec();
  }, [inc, dec, editing]);

  /** Typed / pasted value — clamped to the rail, but not snapped to `step`:
   *  entering 0.35 on a 0.1-step slider is a legitimate CAD input. */
  const onType = useCallback((v: number) => {
    onChange(Math.max(min, Math.min(max, v)));
  }, [onChange, min, max]);

  return (
    <div className={cn("space-y-1", className)}>
      {label && (
        <div className="flex items-center justify-between gap-2">
          {/* Label */}
          <div className="flex items-center gap-1.5 min-w-0 flex-1 select-none">
            {onLockToggle && (
              <button
                type="button"
                onClick={() => onLockToggle(!locked)}
                className={cn(
                  "p-0.5 rounded transition-colors focus:outline-none focus-visible:ring-1 focus-visible:ring-primary/50",
                  locked 
                    ? "text-primary hover:text-primary/80" 
                    : "text-muted-foreground/35 hover:text-muted-foreground/75"
                )}
                title={locked ? t("slider.locked_tip") : t("slider.unlocked_tip")}
              >
                {locked ? (
                  <Lock className="w-3.5 h-3.5" />
                ) : (
                  <Unlock className="w-3.5 h-3.5" />
                )}
              </button>
            )}
            <span className="text-[11px] text-muted-foreground leading-tight min-w-0">
              {label}
            </span>
          </div>

          {/* ── Stepper pill ──────────────────────────────────────────────── */}
          <div className={cn(
            "flex shrink-0 items-center gap-0.5 rounded-lg border border-border/40",
            "bg-muted/15 px-1 py-0.5",
            disabled && "opacity-50 pointer-events-none",
          )}>
            {/* ▼ decrement */}
            <motion.button
              type="button"
              onClick={dec}
              whileTap={{ scale: 0.72, y: 1 }}
              whileHover={{ scale: 1.2 }}
              transition={SPRING_BTN}
              className="w-4 h-4 flex items-center justify-center rounded
                         text-muted-foreground/60 hover:text-foreground
                         focus-visible:outline-none"
            >
              <ChevronDown className="w-3 h-3" />
            </motion.button>

            {/* Animated digit roll — doubles as an editable field: click it and
                type or paste a value, Enter/blur commits, Escape reverts. */}
            <div
              className="relative overflow-hidden h-4 w-[5rem] flex items-center justify-center"
              onWheel={onWheel}
            >
              {!editing && (
                <AnimatePresence mode="popLayout" initial={false}>
                  <motion.span
                    key={key}
                    initial={{
                      y: dir > 0 ? 11 : -11,
                      opacity: 0,
                      filter: "blur(1.5px)",
                    }}
                    animate={{ y: 0, opacity: 1, filter: "blur(0px)" }}
                    exit={{
                      y: dir > 0 ? -11 : 11,
                      opacity: 0,
                      filter: "blur(1.5px)",
                    }}
                    transition={SPRING_ROLL}
                    className="absolute text-[11px] font-mono tabular-nums text-foreground/85
                               whitespace-nowrap select-none pointer-events-none"
                  >
                    {/* Same formatter as the field underneath — `toFixed(digits)`
                        here would show 14.3 for a stored 14.25. */}
                    {formatNumeric(value, digits)}{unit ? ` ${unit}` : ""}
                  </motion.span>
                </AnimatePresence>
              )}

              <NumberField
                value={value}
                onChange={onType}
                min={min}
                max={max}
                step={active}
                digits={digits}
                disabled={disabled}
                onEditingChange={setEditing}
                title={`${min} … ${max}${unit ? ` ${unit}` : ""}`}
                className={cn(
                  "absolute inset-0 w-full h-full text-center text-[11px] rounded",
                  editing
                    ? "text-foreground bg-background/70 ring-1 ring-primary/40 cursor-text"
                    : "text-transparent caret-transparent cursor-ns-resize",
                )}
              />
            </div>

            {/* ▲ increment */}
            <motion.button
              type="button"
              onClick={inc}
              whileTap={{ scale: 0.72, y: -1 }}
              whileHover={{ scale: 1.2 }}
              transition={SPRING_BTN}
              className="w-4 h-4 flex items-center justify-center rounded
                         text-muted-foreground/60 hover:text-foreground
                         focus-visible:outline-none"
            >
              <ChevronUp className="w-3 h-3" />
            </motion.button>
          </div>
        </div>
      )}

      {/* ── Slider rail ────────────────────────────────────────────────────── */}
      <RSlider.Root
        value={[value]}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        onValueChange={(v) => onChange(v[0])}
        className={cn(
          "relative flex items-center select-none touch-none w-full h-4",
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

      {/* ── Step-size chips ─────────────────────────────────────────────────── */}
      {steps.length > 1 && !disabled && (
        <div className="flex items-center gap-0.5 justify-end -mt-0.5">
          <span className="text-[9px] text-muted-foreground/35 mr-0.5 select-none">{t("slider.step")}</span>
          {steps.map(s => {
            const isActive = Math.abs(s - active) < 1e-10;
            return (
              <motion.button
                key={s}
                type="button"
                onClick={() => setActive(s)}
                whileTap={{ scale: 0.84 }}
                transition={SPRING_CHIP}
                className={cn(
                  "relative px-1.5 h-[14px] rounded text-[9px] font-mono transition-colors",
                  "focus-visible:outline-none",
                  isActive
                    ? "text-primary font-semibold"
                    : "text-muted-foreground/40 hover:text-muted-foreground/70",
                )}
              >
                {isActive && (
                  <motion.span
                    layoutId="step-chip-bg"
                    className="absolute inset-0 rounded bg-primary/12 border border-primary/25"
                    transition={{ type: "spring", stiffness: 420, damping: 28 }}
                  />
                )}
                <span className="relative">{fmtStep(s)}</span>
              </motion.button>
            );
          })}
        </div>
      )}
    </div>
  );
}
