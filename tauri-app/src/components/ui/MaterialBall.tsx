/**
 * MaterialBall — Canvas 2D approximation of a PBR-lit sphere.
 *
 * Draws in 8 layered passes (clip → ambient → diffuse key light →
 * specular highlight → clearcoat lobe → metallic IBL reflection →
 * sheen rim → dark terminator) so the result visually conveys
 * roughness / metallic / clearcoat / sheen without a full GL context.
 */
import { useEffect, useRef } from "react";
import type { MaterialState } from "@/lib/types";

// ── Colour helpers ────────────────────────────────────────────────────────────

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.replace("#", ""), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function rgbToHex(r: number, g: number, b: number): string {
  return (
    "#" +
    [r, g, b]
      .map((v) =>
        Math.round(Math.max(0, Math.min(255, v)))
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")
  );
}
function mix(
  a: [number, number, number],
  b: [number, number, number],
  t: number,
): [number, number, number] {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}
function alpha(v: number) {
  return Math.round(Math.max(0, Math.min(255, v)))
    .toString(16)
    .padStart(2, "0");
}

// Default material colour when override is off — warm amber like construction clay.
const DEFAULT_COLOR = "#c8884a";

// ── Core draw function (exported so MaterialTab can call it for thumbnails) ──

export function drawBall(
  ctx: CanvasRenderingContext2D,
  mat: MaterialState,
  size: number,
) {
  const cx = size / 2;
  const cy = size / 2;
  const r  = size * 0.44;

  const white: [number, number, number] = [255, 255, 255];
  const black: [number, number, number] = [0, 0, 0];
  const baseHex = mat.override_color ? mat.color : DEFAULT_COLOR;
  const base    = hexToRgb(baseHex);

  ctx.save();
  // ── 0. Clip to sphere ────────────────────────────────────────────────────
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.clip();

  // ── 1. Ambient fill (darkened base) ─────────────────────────────────────
  ctx.fillStyle = rgbToHex(...mix(base, black, 0.38 + mat.roughness * 0.08));
  ctx.fillRect(0, 0, size, size);

  // ── 2. Diffuse key light (upper-left) ───────────────────────────────────
  const kx = cx - r * 0.3;
  const ky = cy - r * 0.42;
  const dR = r * (1.5 + mat.roughness * 0.4);
  const g2 = ctx.createRadialGradient(kx, ky, 0, kx, ky, dR);
  const diffPeak = rgbToHex(...mix(base, white, 0.18 + mat.metallic * 0.1));
  g2.addColorStop(0,   diffPeak + "ff");
  g2.addColorStop(0.5, baseHex  + "99");
  g2.addColorStop(1,   "rgba(0,0,0,0)");
  ctx.fillStyle = g2;
  ctx.fillRect(0, 0, size, size);

  // ── 3. Specular highlight ────────────────────────────────────────────────
  const specStrength = (1 - mat.roughness) * (0.55 + mat.metallic * 0.3 + mat.clearcoat * 0.25);
  if (specStrength > 0.04) {
    const sx  = cx - r * 0.3;
    const sy  = cy - r * 0.38;
    const sR  = r * (0.04 + (1 - mat.roughness) * 0.28);
    const g3  = ctx.createRadialGradient(sx, sy, 0, sx, sy, sR * (mat.metallic > 0.5 ? 1.8 : 1));
    const sCol = mat.metallic > 0.5
      ? rgbToHex(...mix(base, white, 0.65))
      : rgbToHex(...white);
    g3.addColorStop(0, sCol + alpha(specStrength * 240));
    g3.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = g3;
    ctx.fillRect(0, 0, size, size);
  }

  // ── 4. Clearcoat second lobe ─────────────────────────────────────────────
  if (mat.clearcoat > 0.08) {
    const ccR  = r * Math.max(0.06, 0.18 * (1 - mat.clearcoat_roughness * 0.65));
    const ccx  = cx - r * 0.20;
    const ccy  = cy - r * 0.30;
    const g4   = ctx.createRadialGradient(ccx, ccy, 0, ccx, ccy, ccR * 2.2);
    g4.addColorStop(0, `rgba(255,255,255,${(mat.clearcoat * 0.60).toFixed(2)})`);
    g4.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = g4;
    ctx.fillRect(0, 0, size, size);
  }

  // ── 5. Metallic IBL colored reflection (environment approximation) ───────
  if (mat.metallic > 0.25) {
    const envTint: [number, number, number] = [110, 155, 210];
    const refCol = rgbToHex(...mix(base, envTint, 0.40));
    const g5 = ctx.createRadialGradient(cx + r * 0.38, cy + r * 0.28, 0, cx, cy, r);
    g5.addColorStop(0, refCol + alpha(mat.metallic * 85));
    g5.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = g5;
    ctx.fillRect(0, 0, size, size);
  }

  // ── 6. Sheen retroreflective rim ────────────────────────────────────────
  if (mat.sheen > 0.08) {
    const sheenCol = hexToRgb(mat.sheen_color);
    const g6 = ctx.createRadialGradient(cx, cy, r * 0.52, cx, cy, r);
    g6.addColorStop(0,   "rgba(0,0,0,0)");
    g6.addColorStop(0.72, "rgba(0,0,0,0)");
    g6.addColorStop(1,   rgbToHex(...sheenCol) + alpha(mat.sheen * 175));
    ctx.fillStyle = g6;
    ctx.fillRect(0, 0, size, size);
  }

  // ── 7. Dark terminator / shadow falloff ──────────────────────────────────
  const g7 = ctx.createRadialGradient(cx, cy, r * 0.48, cx, cy, r);
  g7.addColorStop(0,    "rgba(0,0,0,0)");
  g7.addColorStop(0.68, "rgba(0,0,0,0)");
  g7.addColorStop(1,    `rgba(0,0,0,${(0.50 - mat.metallic * 0.10).toFixed(2)})`);
  ctx.fillStyle = g7;
  ctx.fillRect(0, 0, size, size);

  ctx.restore();
}

// ── React component ───────────────────────────────────────────────────────────

interface Props {
  material: MaterialState;
  size?:    number;
  className?: string;
}

export function MaterialBall({ material, size = 56, className }: Props) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, size, size);
    drawBall(ctx, material, size);
  }, [material, size]);

  return (
    <canvas
      ref={ref}
      width={size}
      height={size}
      className={className}
      style={{ borderRadius: "50%", display: "block", flexShrink: 0 }}
    />
  );
}
