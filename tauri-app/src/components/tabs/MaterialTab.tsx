/**
 * MaterialTab — visual material editor.
 *
 * Layout
 * ──────
 *   Built-in preset grid (2 rows × 4 cols of sphere balls)
 *   My presets row  (user-saved + "New" button)
 *   ─ divider ─
 *   Fine-tune section  (roughness, metallic, clearcoat, sheen, texture, color)
 *   Save / Delete  |  Apply to Model
 *
 * Interaction
 * ───────────
 * • Click a ball → immediately applies to model (updates Zustand `material`).
 * • Drag a ball to the 3D viewport → drops onto model or substrate
 *   (Viewport.tsx detects the drag via `data-material-drag` + onDrop).
 * • Fine-tune sliders adjust the live material in real time.
 * • "Save" persists the current material as a user preset.
 */

import { useRef, useState } from "react";
import { ImagePlus, Save, ChevronDown, ChevronUp } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { Button } from "@/components/ui/Button";
import { MaterialBall } from "@/components/ui/MaterialBall";
import { useApp } from "@/store";
import { sceneRef } from "@/lib/sceneRef";
import { cn } from "@/lib/utils";
import {
  DEFAULT_MATERIAL,
  type MaterialState,
  type MaterialPreset,
  type MaterialTexture,
} from "@/lib/types";

// ── Built-in presets ─────────────────────────────────────────────────────────

const BUILT_IN: MaterialPreset[] = [
  // ── Ceramics row ──────────────────────────────────────────────────────────
  { id: "clay",      name: "Clay",      isBuiltIn: true,
    material: { ...DEFAULT_MATERIAL, preset: "clay",      override_color: true, color: "#c87941",
      metallic: 0.0, roughness: 0.90, clearcoat: 0.0,  clearcoat_roughness: 0.30, sheen: 0.35, sheen_color: "#c8a060" } },
  { id: "porcelain", name: "Porcelain", isBuiltIn: true,
    material: { ...DEFAULT_MATERIAL, preset: "porcelain", override_color: true, color: "#e4d8cc",
      metallic: 0.0, roughness: 0.52, clearcoat: 0.65, clearcoat_roughness: 0.12, sheen: 0.0,  sheen_color: "#ffffff" } },
  { id: "glazed",    name: "Glazed",    isBuiltIn: true,
    material: { ...DEFAULT_MATERIAL, preset: "glazed",    override_color: true, color: "#4a8ec8",
      metallic: 0.0, roughness: 0.22, clearcoat: 0.92, clearcoat_roughness: 0.04, sheen: 0.0,  sheen_color: "#ffffff" } },
  { id: "matte",     name: "Matte",     isBuiltIn: true,
    material: { ...DEFAULT_MATERIAL, preset: "matte",     override_color: true, color: "#b85c40",
      metallic: 0.0, roughness: 0.88, clearcoat: 0.0,  clearcoat_roughness: 0.20, sheen: 0.0,  sheen_color: "#ffffff" } },
  // ── General row ───────────────────────────────────────────────────────────
  { id: "satin",  name: "Satin",  isBuiltIn: true,
    material: { ...DEFAULT_MATERIAL, preset: "satin",  override_color: true, color: "#c8a0c0",
      metallic: 0.0, roughness: 0.42, clearcoat: 0.30, clearcoat_roughness: 0.25, sheen: 0.0, sheen_color: "#ffffff" } },
  { id: "gloss",  name: "Gloss",  isBuiltIn: true,
    material: { ...DEFAULT_MATERIAL, preset: "gloss",  override_color: true, color: "#8c1f1f",
      metallic: 0.0, roughness: 0.06, clearcoat: 0.85, clearcoat_roughness: 0.05, sheen: 0.0, sheen_color: "#ffffff" } },
  { id: "metal",  name: "Metal",  isBuiltIn: true,
    material: { ...DEFAULT_MATERIAL, preset: "metal",  override_color: true, color: "#9eaabc",
      metallic: 1.0, roughness: 0.55, clearcoat: 0.0,  clearcoat_roughness: 0.20, sheen: 0.0, sheen_color: "#ffffff" } },
  { id: "polish", name: "Polish", isBuiltIn: true,
    material: { ...DEFAULT_MATERIAL, preset: "polish", override_color: true, color: "#c8a840",
      metallic: 1.0, roughness: 0.06, clearcoat: 0.0,  clearcoat_roughness: 0.20, sheen: 0.0, sheen_color: "#ffffff" } },
];

const TEXTURES: { key: MaterialTexture; label: string; tip: string }[] = [
  { key: "none",      label: "None",      tip: "No surface texture" },
  { key: "rough",     label: "Rough",     tip: "Multi-octave sine noise (unglazed clay)" },
  { key: "noise",     label: "Noise",     tip: "Fractal value noise — organic bumps" },
  { key: "cells",     label: "Cells",     tip: "Voronoi cells — cracked ceramic" },
  { key: "ripple",    label: "Ripple",    tip: "Diagonal wave (thrown-pottery marks)" },
  { key: "scratches", label: "Scratches", tip: "Fine parallel scratch lines" },
  { key: "brushed",   label: "Brushed",   tip: "Parallel ridges — lathe marks" },
  { key: "fabric",    label: "Fabric",    tip: "Woven textile impression" },
];

// ── Module-level drag state (read by Viewport.tsx onDrop) ────────────────────
// Using a plain JS variable avoids React re-renders during drag.
export let draggingMaterial: MaterialState | null = null;

// ── Component ─────────────────────────────────────────────────────────────────

export function MaterialTab() {
  const mat         = useApp((s) => s.material);
  const setMaterial = useApp((s) => s.setMaterial);
  const userPresets = useApp((s) => s.userPresets);
  const addPreset   = useApp((s) => s.addUserPreset);
  const delPreset   = useApp((s) => s.deleteUserPreset);

  const matTexInput = useRef<HTMLInputElement>(null);
  const [matTexName, setMatTexName] = useState<string | null>(null);
  const [showFine,  setShowFine]    = useState(true);
  const [saveName,  setSaveName]    = useState("");
  const [showSave,  setShowSave]    = useState(false);

  // All presets combined for finding selected
  const allPresets: MaterialPreset[] = [...BUILT_IN, ...userPresets];
  const activeId = allPresets.find((p) => p.material.preset === mat.preset && p.material.preset !== "custom")?.id
                 ?? (mat.preset === "custom" ? "custom" : null);

  // ── Apply a preset to the model ──────────────────────────────────────────
  function applyPreset(p: MaterialPreset) {
    setMaterial({ ...p.material });
  }

  // ── Drag handlers ────────────────────────────────────────────────────────
  function onDragStart(p: MaterialPreset) {
    draggingMaterial = { ...p.material };
  }
  function onDragEnd() {
    draggingMaterial = null;
  }

  // ── Texture file load ────────────────────────────────────────────────────
  async function loadMatTexture(file: File | undefined) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      try {
        await sceneRef.get()?.loadCustomTexture(reader.result as string);
        setMatTexName(file.name);
        setMaterial({ texture: "custom" });
      } catch (e) {
        console.error("Height map load failed:", e);
      }
    };
    reader.readAsDataURL(file);
    if (matTexInput.current) matTexInput.current.value = "";
  }

  // ── Save current material as user preset ────────────────────────────────
  function savePreset() {
    if (!saveName.trim()) return;
    addPreset(saveName.trim(), { ...mat, preset: "custom" });
    setSaveName("");
    setShowSave(false);
  }

  return (
    <>
      {/* ── Built-in presets ───────────────────────────────────────────── */}
      <Section title="Ceramics">
        <div className="grid grid-cols-4 gap-2">
          {BUILT_IN.slice(0, 4).map((p) => (
            <MaterialCard
              key={p.id}
              preset={p}
              active={activeId === p.id}
              onApply={() => applyPreset(p)}
              onDragStart={() => onDragStart(p)}
              onDragEnd={onDragEnd}
            />
          ))}
        </div>
      </Section>

      <Section title="General">
        <div className="grid grid-cols-4 gap-2">
          {BUILT_IN.slice(4).map((p) => (
            <MaterialCard
              key={p.id}
              preset={p}
              active={activeId === p.id}
              onApply={() => applyPreset(p)}
              onDragStart={() => onDragStart(p)}
              onDragEnd={onDragEnd}
            />
          ))}
        </div>
      </Section>

      {/* ── User presets ───────────────────────────────────────────────── */}
      {userPresets.length > 0 && (
        <Section title="My presets">
          <div className="flex flex-wrap gap-2">
            {userPresets.map((p) => (
              <div key={p.id} className="relative group">
                <MaterialCard
                  preset={p}
                  active={activeId === p.id}
                  onApply={() => applyPreset(p)}
                  onDragStart={() => onDragStart(p)}
                  onDragEnd={onDragEnd}
                />
                {/* Delete button on hover */}
                <button
                  type="button"
                  title="Delete preset"
                  onClick={() => delPreset(p.id)}
                  className={cn(
                    "absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full",
                    "bg-destructive text-destructive-foreground",
                    "flex items-center justify-center opacity-0 group-hover:opacity-100",
                    "transition-opacity text-[9px] leading-none",
                  )}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        </Section>
      )}

      {/* ── Fine-tune ──────────────────────────────────────────────────── */}
      <Section
        title={
          <button
            type="button"
            onClick={() => setShowFine((v) => !v)}
            className="flex items-center justify-between w-full text-left"
          >
            <span>Fine-tune</span>
            {showFine
              ? <ChevronUp className="w-3 h-3 text-muted-foreground" />
              : <ChevronDown className="w-3 h-3 text-muted-foreground" />}
          </button>
        }
      >
        <AnimatePresence initial={false}>
          {showFine && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit   ={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.18 }}
              className="overflow-hidden space-y-2.5"
            >

              {/* Color */}
              <div className="flex items-center gap-3">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={mat.override_color}
                    onChange={(e) => setMaterial({ override_color: e.target.checked, preset: "custom" })}
                    className="accent-primary w-3.5 h-3.5"
                  />
                  <span className="text-[12px]">Override color</span>
                </label>
                {mat.override_color && (
                  <input
                    type="color"
                    value={mat.color}
                    onChange={(e) => setMaterial({ color: e.target.value, preset: "custom" })}
                    className="w-8 h-8 rounded-lg border border-border bg-transparent cursor-pointer ml-auto"
                  />
                )}
              </div>

              <Slider label="Roughness"  value={mat.roughness}  min={0} max={1} step={0.01} digits={2} onChange={(v) => setMaterial({ roughness:  v, preset: "custom" })} />
              <Slider label="Metallic"   value={mat.metallic}   min={0} max={1} step={0.01} digits={2} onChange={(v) => setMaterial({ metallic:   v, preset: "custom" })} />
              <Slider label="Clearcoat"  value={mat.clearcoat}  min={0} max={1} step={0.01} digits={2} onChange={(v) => setMaterial({ clearcoat:  v, preset: "custom" })} />
              {mat.clearcoat > 0.01 && (
                <Slider label="CC roughness" value={mat.clearcoat_roughness} min={0} max={1} step={0.01} digits={2}
                  onChange={(v) => setMaterial({ clearcoat_roughness: v, preset: "custom" })} />
              )}
              <Slider label="Sheen" value={mat.sheen} min={0} max={1} step={0.01} digits={2} onChange={(v) => setMaterial({ sheen: v, preset: "custom" })} />
              {mat.sheen > 0.01 && (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-[11px] text-muted-foreground">Sheen color</span>
                  <input
                    type="color"
                    value={mat.sheen_color}
                    onChange={(e) => setMaterial({ sheen_color: e.target.value })}
                    className="w-8 h-8 rounded-lg border border-border bg-transparent cursor-pointer"
                  />
                </div>
              )}

              {/* Texture */}
              <p className="text-[11px] text-muted-foreground pt-0.5">Surface texture</p>
              <div className="grid grid-cols-4 gap-1.5">
                {TEXTURES.map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    title={t.tip}
                    onClick={() => setMaterial({ texture: t.key })}
                    className={cn(
                      "h-8 rounded-lg text-[10px] font-medium border transition-all",
                      mat.texture === t.key
                        ? "bg-primary text-primary-foreground border-primary"
                        : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
                    )}
                  >
                    {t.label}
                  </button>
                ))}
              </div>

              <input
                ref={matTexInput}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => loadMatTexture(e.target.files?.[0])}
              />
              <Button
                variant={mat.texture === "custom" ? "primary" : "outline"}
                size="md"
                full
                icon={<ImagePlus className="w-3.5 h-3.5" />}
                onClick={() => matTexInput.current?.click()}
              >
                Load height map
              </Button>
              {matTexName && (
                <p className="text-[11px] text-muted-foreground truncate">
                  Map: <span className="text-foreground/80 font-mono">{matTexName}</span>
                </p>
              )}

              {mat.texture !== "none" && (
                <>
                  <Slider label="Scale, mm" value={mat.texture_scale}    min={0.01} max={8}   step={0.01} digits={2} onChange={(v) => setMaterial({ texture_scale: v })} />
                  <Slider label="Strength"  value={mat.texture_strength} min={0}    max={3}   step={0.05} digits={2} onChange={(v) => setMaterial({ texture_strength: v })} />
                  <Slider label="Rotation"  value={mat.texture_rotation} min={0}    max={360} step={5}    digits={0} unit="°" onChange={(v) => setMaterial({ texture_rotation: v })} />
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] text-muted-foreground">Direction</span>
                    <div className="flex gap-1 ml-auto">
                      {([false, true] as const).map((inv) => (
                        <button
                          key={String(inv)}
                          type="button"
                          onClick={() => setMaterial({ texture_invert: inv })}
                          className={cn(
                            "px-2.5 h-7 rounded-md text-[11px] font-medium border transition-all",
                            mat.texture_invert === inv
                              ? "bg-primary text-primary-foreground border-primary"
                              : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
                          )}
                        >
                          {inv ? "Concave" : "Convex"}
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </Section>

      {/* ── Save as preset ─────────────────────────────────────────────── */}
      <Section title="Save preset">
        {showSave ? (
          <div className="flex gap-1.5">
            <input
              autoFocus
              type="text"
              placeholder="Preset name…"
              value={saveName}
              onChange={(e) => setSaveName(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter") savePreset(); if (e.key === "Escape") setShowSave(false); }}
              className={cn(
                "flex-1 h-8 rounded-lg border border-border bg-card/40 px-2.5",
                "text-[12px] text-foreground placeholder:text-muted-foreground/60",
                "focus:outline-none focus:ring-1 focus:ring-primary",
              )}
            />
            <Button variant="primary" size="sm" onClick={savePreset} icon={<Save className="w-3 h-3" />}>
              Save
            </Button>
            <Button variant="outline" size="sm" onClick={() => setShowSave(false)}>
              ✕
            </Button>
          </div>
        ) : (
          <Button
            variant="outline"
            size="md"
            full
            icon={<Save className="w-3.5 h-3.5" />}
            onClick={() => { setShowSave(true); setSaveName(""); }}
          >
            Save current as preset
          </Button>
        )}
      </Section>

      {/* ── Apply hint ─────────────────────────────────────────────────── */}
      <p className="text-[10px] text-muted-foreground/60 text-center pb-1 px-2">
        Click a ball to apply · Drag to viewport to drop on model or substrate
      </p>
    </>
  );
}

// ── Material card (ball + label + drag) ──────────────────────────────────────

interface CardProps {
  preset:      MaterialPreset;
  active:      boolean;
  onApply:     () => void;
  onDragStart: () => void;
  onDragEnd:   () => void;
}

function MaterialCard({ preset, active, onApply, onDragStart, onDragEnd }: CardProps) {
  return (
    <div
      draggable
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      className="flex flex-col items-center gap-1 cursor-pointer select-none"
      onClick={onApply}
    >
      <div
        className={cn(
          "rounded-full p-[3px] transition-all duration-150",
          active
            ? "ring-2 ring-primary ring-offset-1 ring-offset-background"
            : "ring-1 ring-transparent hover:ring-border/60",
        )}
      >
        <MaterialBall material={preset.material} size={52} />
      </div>
      <span
        className={cn(
          "text-[10px] font-medium leading-none text-center",
          active ? "text-primary" : "text-muted-foreground",
        )}
      >
        {preset.name}
      </span>
    </div>
  );
}
