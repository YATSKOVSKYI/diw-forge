import { useId } from "react";

/**
 * DIW Forge mark: top view of a two-layer DIW woodpile — two continuous
 * U-meanders crossing at 90°. The upper layer is cut out of the lower one with
 * a mask, so the mark sits on any background. Bolder strokes than the large
 * logo (docs/brand/logo.py) so it stays legible at 16 px.
 */
const TOP = "M106,156 L406,156 A50,50 0 0 1 406,256 L106,256 A50,50 0 0 0 106,356 L406,356";
const BOTTOM = "M156,106 L156,406 A50,50 0 0 0 256,406 L256,106 A50,50 0 0 1 356,106 L356,406";

export function BrandMark({ className }: { className?: string }) {
  const id = useId().replace(/:/g, "");
  return (
    <svg viewBox="36 36 440 440" className={className} aria-hidden="true">
      <defs>
        <mask id={`${id}-cut`} maskUnits="userSpaceOnUse" x="0" y="0" width="512" height="512">
          <rect width="512" height="512" fill="#fff" />
          <path d={TOP} stroke="#000" strokeWidth={76} fill="none" strokeLinecap="round" strokeLinejoin="round" />
        </mask>
        <linearGradient id={`${id}-top`} gradientUnits="userSpaceOnUse" x1="96" y1="96" x2="416" y2="416">
          <stop offset="0" stopColor="#FFD040" />
          <stop offset=".55" stopColor="#F6B400" />
          <stop offset="1" stopColor="#F08C00" />
        </linearGradient>
        <linearGradient id={`${id}-bot`} gradientUnits="userSpaceOnUse" x1="96" y1="96" x2="416" y2="416">
          <stop offset="0" stopColor="#B07C00" />
          <stop offset="1" stopColor="#7A4A00" />
        </linearGradient>
      </defs>
      <path d={BOTTOM} stroke={`url(#${id}-bot)`} strokeWidth={48} fill="none" strokeLinecap="round" strokeLinejoin="round" mask={`url(#${id}-cut)`} />
      <path d={TOP} stroke={`url(#${id}-top)`} strokeWidth={48} fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
