import { forwardRef, useImperativeHandle, useRef, useState } from "react";
import { cn } from "@/lib/utils";

// ── Parsing helpers ────────────────────────────────────────────────────────────
//
// Everything numeric in the app funnels through these so that *typing* and
// *pasting* behave the same everywhere: a field is a plain text box while the
// user edits it (`<input type="number">` silently drops pastes that don't match
// the locale, and a controlled numeric value fights half-typed input like "-",
// "0." or "1e"), and the string is only turned into a number on commit.

/** Characters a partially-typed number may legally contain. */
const ILLEGAL = /[^0-9eE+\-.,]/g;

/** Strip anything that can't appear in a number and normalise the decimal
 *  separator, so a pasted "1,25" or "3.5 mm" still lands as a number. */
export function sanitizeNumeric(raw: string): string {
  return raw.replace(ILLEGAL, "").replace(/,/g, ".");
}

/** parseFloat that tolerates the transient states of a half-typed number
 *  ("", "-", "1.", "1e") by returning null instead of NaN. */
export function parseNumeric(text: string): number | null {
  const t = sanitizeNumeric(text).trim();
  if (!t) return null;
  const v = Number.parseFloat(t);
  return Number.isFinite(v) ? v : null;
}

/** Round to `digits` decimals (when given) and clamp into [min, max]. */
export function clampRound(
  v: number,
  min?: number,
  max?: number,
  digits?: number,
): number {
  let r = v;
  if (digits !== undefined) r = parseFloat(r.toFixed(digits));
  if (min !== undefined && r < min) r = min;
  if (max !== undefined && r > max) r = max;
  return r;
}

/** Text shown when the field is idle. `digits` undefined → full precision,
 *  which keeps scientific notation (1e-7) readable. */
export function formatNumeric(v: number, digits?: number): string {
  if (!Number.isFinite(v)) return "";
  return digits === undefined ? String(v) : v.toFixed(digits);
}

// ── Component ──────────────────────────────────────────────────────────────────

export interface NumberFieldProps {
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  /** Arrow-key increment. Defaults to 1. */
  step?: number;
  /** Display precision; also the rounding applied on commit. */
  digits?: number;
  disabled?: boolean;
  className?: string;
  placeholder?: string;
  /** Fire onChange on every keystroke that parses, instead of on Enter/blur.
   *  Off by default so heavy rebuilds don't run on "1" while typing "150". */
  live?: boolean;
  /** Select the whole value on focus so typing replaces it. */
  selectOnFocus?: boolean;
  /** Notified when the field gains / loses focus — lets a host swap its chrome. */
  onEditingChange?: (editing: boolean) => void;
  title?: string;
  "aria-label"?: string;
  id?: string;
}

/** A numeric text field that accepts typing *and* pasting, keeps half-typed
 *  input intact, commits on Enter/blur and reverts on Escape. */
export const NumberField = forwardRef<HTMLInputElement, NumberFieldProps>(
  function NumberField(
    {
      value, onChange, min, max, step = 1, digits, disabled,
      className, placeholder, live = false, selectOnFocus = true,
      onEditingChange, title, id, "aria-label": ariaLabel,
    },
    ref,
  ) {
    // `null` = not being edited → mirror the incoming value.  Mirrored into a
    // ref because Enter/Escape blur the field synchronously, and the blur
    // handler would otherwise still see the pre-keystroke draft.
    const [draft, setDraft] = useState<string | null>(null);
    const draftRef = useRef<string | null>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    useImperativeHandle(ref, () => inputRef.current as HTMLInputElement, []);

    const putDraft = (t: string | null) => {
      draftRef.current = t;
      setDraft(t);
    };

    const commit = () => {
      const text = draftRef.current;
      const parsed = text === null ? null : parseNumeric(text);
      // Unparseable or empty → drop the draft and fall back to the live value.
      if (parsed !== null) {
        const next = clampRound(parsed, min, max, digits);
        if (next !== value) onChange(next);
      }
      putDraft(null);
    };

    const bump = (dir: 1 | -1) => {
      const base = draftRef.current !== null
        ? parseNumeric(draftRef.current) ?? value
        : value;
      const next = clampRound(base + dir * step, min, max, digits);
      putDraft(null);
      if (next !== value) onChange(next);
    };

    return (
      <input
        ref={inputRef}
        id={id}
        title={title}
        aria-label={ariaLabel}
        type="text"
        inputMode="decimal"
        autoComplete="off"
        spellCheck={false}
        disabled={disabled}
        placeholder={placeholder}
        value={draft ?? formatNumeric(value, digits)}
        onChange={(e) => {
          const t = sanitizeNumeric(e.target.value);
          putDraft(t);
          if (live) {
            const p = parseNumeric(t);
            if (p !== null) onChange(clampRound(p, min, max, digits));
          }
        }}
        onFocus={(e) => {
          putDraft(formatNumeric(value, digits));
          onEditingChange?.(true);
          if (selectOnFocus) {
            // Deferred: a click that focuses the field would otherwise place
            // the caret *after* we selected, dropping the selection.
            const el = e.currentTarget;
            setTimeout(() => el.select(), 0);
          }
        }}
        onBlur={() => {
          commit();
          onEditingChange?.(false);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
            inputRef.current?.blur();
          } else if (e.key === "Escape") {
            e.preventDefault();
            putDraft(null);
            inputRef.current?.blur();
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            bump(1);
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            bump(-1);
          }
        }}
        className={cn(
          "font-mono tabular-nums bg-transparent outline-none",
          disabled && "opacity-50 pointer-events-none",
          className,
        )}
      />
    );
  },
);
