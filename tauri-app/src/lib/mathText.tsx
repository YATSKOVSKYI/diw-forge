// Subscripts in running text: `σ_eff`, `P_c/P`, `x_{ab}`.
//
// Labels and table rows name quantities the way a paper does; this turns the
// underscore notation used in the locale files into real subscripts, both for
// React (`MathText`) and for the DOM callouts in the viewport (`appendMath`).

import { Fragment } from "react";

const SUBSCRIPT = /_(\{[^}]*\}|[\p{L}\p{N}]+)/gu;

export interface MathPart {
  text: string;
  sub: boolean;
}

export function splitMath(text: string): MathPart[] {
  const out: MathPart[] = [];
  let last = 0;
  for (const m of text.matchAll(SUBSCRIPT)) {
    const at = m.index ?? 0;
    if (at > last) out.push({ text: text.slice(last, at), sub: false });
    const body = m[1].startsWith("{") ? m[1].slice(1, -1) : m[1];
    out.push({ text: body, sub: true });
    last = at + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last), sub: false });
  return out;
}

export function MathText({ children, className }: { children: string; className?: string }) {
  return (
    <span className={className}>
      {splitMath(children).map((p, i) =>
        p.sub ? <sub key={i}>{p.text}</sub> : <Fragment key={i}>{p.text}</Fragment>,
      )}
    </span>
  );
}

/** Append `text` to `el`, subscripts as `<sub>` elements. */
export function appendMath(el: HTMLElement, text: string) {
  for (const p of splitMath(text)) {
    if (p.sub) {
      const s = document.createElement("sub");
      s.textContent = p.text;
      el.appendChild(s);
    } else {
      el.appendChild(document.createTextNode(p.text));
    }
  }
}
