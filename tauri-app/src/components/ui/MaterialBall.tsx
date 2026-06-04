/**
 * MaterialBall — true PBR sphere preview.
 *
 * Uses the singleton materialBallRenderer (Three.js offscreen WebGL) so
 * every ball is a physically-accurate render that exactly matches the
 * main viewport material.
 *
 * Render is triggered in a rAF to avoid blocking React's commit phase.
 * While the first frame is pending a muted-circle placeholder is shown.
 */

import { useEffect, useRef, useState } from "react";
import type { MaterialState } from "@/lib/types";
import { materialBallRenderer } from "@/lib/materialBallRenderer";

interface Props {
  material:         MaterialState;
  size?:            number;
  className?:       string;
  /** Increment to force a re-render, e.g. after a custom texture loads. */
  customTexVersion?: number;
}

export function MaterialBall({ material, size = 56, className, customTexVersion }: Props) {
  const [dataUrl, setDataUrl] = useState<string>("");
  const rafRef = useRef<number>(0);

  useEffect(() => {
    let cancelled = false;
    cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      if (material.texture === "custom" && material.custom_texture_data_url) {
        materialBallRenderer.setCustomTexture(material.custom_texture_data_url, () => {
          if (!cancelled) setDataUrl(materialBallRenderer.render(material));
        });
        return;
      }
      if (!cancelled) setDataUrl(materialBallRenderer.render(material));
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(rafRef.current);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    material.override_color,
    material.color,
    material.preset,
    material.metallic,
    material.roughness,
    material.clearcoat,
    material.clearcoat_roughness,
    material.sheen,
    material.sheen_color,
    material.texture,
    material.texture_scale,
    material.texture_strength,
    material.texture_invert,
    material.texture_rotation,
    material.custom_texture_data_url,
    customTexVersion,
  ]);

  if (!dataUrl) {
    return (
      <div
        className={className}
        style={{
          width:        size,
          height:       size,
          borderRadius: "50%",
          flexShrink:   0,
          background:   "hsl(var(--muted))",
          display:      "block",
        }}
      />
    );
  }

  return (
    <img
      src={dataUrl}
      width={size}
      height={size}
      className={className}
      draggable={false}
      alt=""
      style={{
        borderRadius: "50%",
        display:      "block",
        flexShrink:   0,
        // Prevent browser scaling artefacts on the already-AA'd render
        imageRendering: "auto",
      }}
    />
  );
}
