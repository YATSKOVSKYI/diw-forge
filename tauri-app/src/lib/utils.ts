import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

/** Tailwind class merger — handles conflicting utilities sanely. */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** Format an integer as "1.2K" / "2.5M" / "987" for compact display. */
export function fmtCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000)     return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

/** Display form of a structure's `fileName`.  Generated geometry is tagged
 *  `Scaffold L×W mm` — that tag is an internal key (see store.ts), so only the
 *  word is localised here, never in the stored name. */
export function displayFileName(name: string, t: (k: string) => string): string {
  return name.startsWith("Scaffold ") ? `${t("structure.scaffold_word")} ${name.slice(9)}` : name;
}
