// Scientific notation helpers — render italic symbols with subscripts the way
// the source paper labels scaffold geometry (L, W, H, d, hₚ, h_ℓ, …).

import { type ReactNode } from "react";

/** An italic variable with an optional subscript, e.g. <Sym base="h" sub="p" />. */
export function Sym({ base, sub }: { base: string; sub?: ReactNode }) {
  return (
    <span className="font-serif italic">
      {base}
      {sub !== undefined && (
        <sub className="text-[0.7em] align-sub">{sub}</sub>
      )}
    </span>
  );
}

/** Canonical symbols used across the UI (single source of truth). */
export const SYM = {
  L:  <Sym base="L" />,
  W:  <Sym base="W" />,
  H:  <Sym base="H" />,
  d:  <Sym base="d" />,
  N:  <Sym base="N" />,
  hp: <Sym base="h" sub="p" />,
  hl: <Sym base="h" sub="ℓ" />,
  Rp: <Sym base="R" sub="p" />,
  // Honeycomb cell — the same letters the figure marks it with.
  l:      <Sym base="ℓ" />,
  alpha:  <Sym base="α" />,
  thetac: <Sym base="θ" sub="c" />,
  h:      <Sym base="h" />,
} as const;

/** Plain-text counterparts (for clipboard / CSV — no markup). */
export const SYM_PLAIN = {
  L: "L",
  W: "W",
  H: "H",
  d: "d",
  N: "N",
  hp: "h_p",
  hl: "h_l",
  Rp: "R_p",
  l: "l",
  alpha: "alpha",
  thetac: "theta_c",
  h: "h",
} as const;

/**
 * A slider/field label: scientific symbol + a muted plain-language description,
 * so every renamed parameter stays self-explanatory ("подписано").
 */
export function SciLabel({ sym, desc }: { sym: ReactNode; desc: string }) {
  return (
    <span className="inline-flex items-baseline gap-1.5">
      <span className="text-[12px] text-foreground/90">{sym}</span>
      <span className="text-[10px] text-muted-foreground/70">{desc}</span>
    </span>
  );
}
