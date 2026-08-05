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

/** Clamp into [min, max].  `quantize` is the number of decimals the *stored*
 *  value may keep — pass it only where the value must be whole (or coarser
 *  than what the user may type).  Display precision lives in `digits` and must
 *  never round here: a 1-decimal readout still has to keep a typed 14.25. */
export function clampRound(
  v: number,
  min?: number,
  max?: number,
  quantize?: number,
): number {
  // 10 decimals: strips float drift (0.1 + 0.2) without touching real input.
  let r = parseFloat(v.toFixed(quantize ?? 10));
  if (min !== undefined && r < min) r = min;
  if (max !== undefined && r > max) r = max;
  return r;
}

/** The value exactly as stored, minus float noise — what editing starts from,
 *  so focusing a field can never truncate what it holds. */
export function formatExact(v: number): string {
  return Number.isFinite(v) ? String(parseFloat(v.toFixed(10))) : "";
}

/** Text shown when a field is idle.  Pads to `digits` so a column of readouts
 *  stays aligned — but when the value carries more precision than that (a
 *  typed 14.25 in a 1-decimal field), the extra digits win over the padding:
 *  showing 14.3 for a stored 14.25 would be a lie.  Capped at two extra
 *  decimals so a measured 19.9999999 still reads as 20.0, not as noise. */
export function formatNumeric(v: number, digits?: number): string {
  if (!Number.isFinite(v)) return "";
  if (digits === undefined) return formatExact(v);
  const padded = v.toFixed(digits);
  // Below half a unit of the last extra decimal the difference is invisible.
  if (Math.abs(parseFloat(padded) - v) < 0.5 * Math.pow(10, -(digits + 2))) {
    return padded;
  }
  return String(parseFloat(v.toFixed(digits + 2)));
}

// ── Component ──────────────────────────────────────────────────────────────────

export interface NumberFieldProps {
  value: number;
  onChange: (v: number) => void;
  min?: number;
  max?: number;
  /** Arrow-key increment. Defaults to 1. */
  step?: number;
  /** Display precision — padding only, never rounds what gets stored. */
  digits?: number;
  /** Decimals the stored value is allowed to keep.  Only for fields that must
   *  be coarser than free input (0 = whole numbers). Unset = keep what's typed. */
  quantize?: number;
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
      value, onChange, min, max, step = 1, digits, quantize, disabled,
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
        const next = clampRound(parsed, min, max, quantize);
        if (next !== value) onChange(next);
      }
      putDraft(null);
    };

    const bump = (dir: 1 | -1) => {
      const base = draftRef.current !== null
        ? parseNumeric(draftRef.current) ?? value
        : value;
      const next = clampRound(base + dir * step, min, max, quantize);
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
            if (p !== null) onChange(clampRound(p, min, max, quantize));
          }
        }}
        onFocus={(e) => {
          // Seed from the exact value, not the padded readout — otherwise
          // clicking in and straight back out would round what's stored.
          putDraft(formatExact(value));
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
