/**
 * MaterialTab — visual material editor.
 *
 * Interaction
 * ───────────
 * • Click a ball  → immediately applies preset to the 3D model.
 * • Drag a ball   → pointer-captured ghost follows cursor; release over
 *   the 3D viewport applies the material to "model" or "substrate"
 *   depending on what the ray hits.  Works in WebView2/Tauri (HTML5 drag
 *   API is unreliable inside Electron/WebView2 contexts — pointer events
 *   are used instead).
 * • Fine-tune     → real-time sliders for the live material.
 * • Save preset   → saves current material; supports overwrite if name
 *   matches an existing user preset.
 */

import { useEffect, useRef, useState, useCallback } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { ImagePlus, Save, ChevronDown, ChevronUp, RefreshCw } from "lucide-react";
import { motion, AnimatePresence } from "framer-motion";
import { Section } from "@/components/ui/Section";
import { Slider } from "@/components/ui/Slider";
import { Button } from "@/components/ui/Button";
import { MaterialBall } from "@/components/ui/MaterialBall";
import { NumberField } from "@/components/ui/NumberField";
import { useApp } from "@/store";
import { sceneRef } from "@/lib/sceneRef";
import { materialBallRenderer } from "@/lib/materialBallRenderer";
import { cn } from "@/lib/utils";
import {
  DEFAULT_MATERIAL,
  type MaterialState,
  type MaterialPreset,
  type MaterialTexture,
} from "@/lib/types";

// ── Built-in presets ─────────────────────────────────────────────────────────

const BUILT_IN: (MaterialPreset & { i18nKey: string })[] = [
  // ── Ceramics row ──────────────────────────────────────────────────────────
  { id: "clay",      name: "Clay",      isBuiltIn: true, i18nKey: "material.preset_clay",
    material: { ...DEFAULT_MATERIAL, preset: "clay",      override_color: true, color: "#c87941",
      metallic: 0.0, roughness: 0.90, clearcoat: 0.0,  clearcoat_roughness: 0.30, sheen: 0.35, sheen_color: "#c8a060" } },
  { id: "porcelain", name: "Porcelain", isBuiltIn: true, i18nKey: "material.preset_porcelain",
    material: { ...DEFAULT_MATERIAL, preset: "porcelain", override_color: true, color: "#e4d8cc",
      metallic: 0.0, roughness: 0.52, clearcoat: 0.65, clearcoat_roughness: 0.12, sheen: 0.0,  sheen_color: "#ffffff" } },
  { id: "glazed",    name: "Glazed",    isBuiltIn: true, i18nKey: "material.preset_glazed",
    material: { ...DEFAULT_MATERIAL, preset: "glazed",    override_color: true, color: "#4a8ec8",
      metallic: 0.0, roughness: 0.22, clearcoat: 0.92, clearcoat_roughness: 0.04, sheen: 0.0,  sheen_color: "#ffffff" } },
  { id: "matte",     name: "Matte",     isBuiltIn: true, i18nKey: "material.preset_matte",
    material: { ...DEFAULT_MATERIAL, preset: "matte",     override_color: true, color: "#b85c40",
      metallic: 0.0, roughness: 0.88, clearcoat: 0.0,  clearcoat_roughness: 0.20, sheen: 0.0,  sheen_color: "#ffffff" } },
  // ── General row ───────────────────────────────────────────────────────────
  { id: "satin",  name: "Satin",  isBuiltIn: true, i18nKey: "material.preset_satin",
    material: { ...DEFAULT_MATERIAL, preset: "satin",  override_color: true, color: "#c8a0c0",
      metallic: 0.0, roughness: 0.42, clearcoat: 0.30, clearcoat_roughness: 0.25, sheen: 0.0, sheen_color: "#ffffff" } },
  { id: "gloss",  name: "Gloss",  isBuiltIn: true, i18nKey: "material.preset_gloss",
    material: { ...DEFAULT_MATERIAL, preset: "gloss",  override_color: true, color: "#8c1f1f",
      metallic: 0.0, roughness: 0.06, clearcoat: 0.85, clearcoat_roughness: 0.05, sheen: 0.0, sheen_color: "#ffffff" } },
  { id: "metal",  name: "Metal",  isBuiltIn: true, i18nKey: "material.preset_metal",
    material: { ...DEFAULT_MATERIAL, preset: "metal",  override_color: true, color: "#9eaabc",
      metallic: 1.0, roughness: 0.55, clearcoat: 0.0,  clearcoat_roughness: 0.20, sheen: 0.0, sheen_color: "#ffffff" } },
  { id: "polish", name: "Polish", isBuiltIn: true, i18nKey: "material.preset_polish",
    material: { ...DEFAULT_MATERIAL, preset: "polish", override_color: true, color: "#c8a840",
      metallic: 1.0, roughness: 0.06, clearcoat: 0.0,  clearcoat_roughness: 0.20, sheen: 0.0, sheen_color: "#ffffff" } },
];

const TEXTURES: { key: MaterialTexture; labelKey: string; tipKey: string }[] = [
  { key: "none",      labelKey: "material.texture_none",      tipKey: "material.texture_tip_none" },
  { key: "rough",     labelKey: "material.texture_rough",     tipKey: "material.texture_tip_rough" },
  { key: "noise",     labelKey: "material.texture_noise",     tipKey: "material.texture_tip_noise" },
  { key: "cells",     labelKey: "material.texture_cells",     tipKey: "material.texture_tip_cells" },
  { key: "ripple",    labelKey: "material.texture_ripple",    tipKey: "material.texture_tip_ripple" },
  { key: "scratches", labelKey: "material.texture_scratches", tipKey: "material.texture_tip_scratches" },
  { key: "brushed",   labelKey: "material.texture_brushed",   tipKey: "material.texture_tip_brushed" },
  { key: "fabric",    labelKey: "material.texture_fabric",    tipKey: "material.texture_tip_fabric" },
];

// ── Module-level drag state (also read by Viewport.tsx if needed) ─────────────
export let draggingMaterial: MaterialState | null = null;
export function clearDraggingMaterial() { draggingMaterial = null; }

// ── Component ─────────────────────────────────────────────────────────────────

export function MaterialTab() {
  const { t } = useTranslation();
  const mat                  = useApp((s) => s.material);
  const setMaterial          = useApp((s) => s.setMaterial);
  const userPresets          = useApp((s) => s.userPresets);
  const addPreset            = useApp((s) => s.addUserPreset);
  const updatePreset         = useApp((s) => s.updateUserPreset);
  const delPreset            = useApp((s) => s.deleteUserPreset);
  const bumpCustomTexVersion = useApp((s) => s.bumpCustomTexVersion);

  const matTexInput = useRef<HTMLInputElement>(null);
  const [matTexName,         setMatTexName]        = useState<string | null>(null);
  const [showFine,           setShowFine]           = useState(true);
  const [saveName,           setSaveName]           = useState("");
  const [showSave,           setShowSave]           = useState(false);
  const [activeUserPresetId, setActiveUserPresetId] = useState<string | null>(null);

  useEffect(() => {
    setMatTexName(mat.texture === "custom" ? (mat.custom_texture_name ?? "custom height map") : null);
  }, [mat.texture, mat.custom_texture_name]);

  // Built-in active: match by preset name
  const activeBuiltInId = BUILT_IN.find(
    (p) => p.material.preset === mat.preset
  )?.id ?? null;

  const activeId = activeBuiltInId ?? (activeUserPresetId ?? null);

  // The last-clicked user preset (shown as "Update" target)
  const activeUserPreset = userPresets.find((p) => p.id === activeUserPresetId) ?? null;

  // ── Texture file load ────────────────────────────────────────────────────
  const loadMatTexture = useCallback(async (file: File | undefined) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      const dataUrl = reader.result as string;
      try {
        await sceneRef.get()?.loadCustomTexture(dataUrl);
        materialBallRenderer.setCustomTexture(dataUrl, bumpCustomTexVersion);
        setMatTexName(file.name);
        setMaterial({
          texture: "custom",
          custom_texture_data_url: dataUrl,
          custom_texture_name: file.name,
          preset: "custom",
        });
      } catch (e) {
        console.error("Height map load failed:", e);
      }
    };
    reader.readAsDataURL(file);
    if (matTexInput.current) matTexInput.current.value = "";
  }, [setMaterial, bumpCustomTexVersion]);

  // ── Save current material as user preset (supports overwrite) ────────────
  function savePreset() {
    if (!saveName.trim()) return;
    const trimmed = saveName.trim();
    const existing = userPresets.find(
      (p) => p.name.toLowerCase() === trimmed.toLowerCase()
    );
    if (existing) {
      // Overwrite existing preset with current material
      updatePreset(existing.id, { ...mat, preset: "custom" });
    } else {
      addPreset(trimmed, { ...mat, preset: "custom" });
    }
    setSaveName("");
    setShowSave(false);
  }

  // ── Update active user preset in place ───────────────────────────────────
  function updateActivePreset() {
    if (!activeUserPreset) return;
    updatePreset(activeUserPreset.id, { ...mat, preset: "custom" });
  }

  return (
    <>
      {/* ── Built-in presets ───────────────────────────────────────────── */}
      <Section title={t("material.ceramics")}>
        <div className="grid grid-cols-4 gap-2">
          {BUILT_IN.slice(0, 4).map((p) => (
            <MaterialCard key={p.id} preset={p} active={activeId === p.id}
              onActivate={() => setActiveUserPresetId(null)} />
          ))}
        </div>
      </Section>

      <Section title={t("material.general")}>
        <div className="grid grid-cols-4 gap-2">
          {BUILT_IN.slice(4).map((p) => (
            <MaterialCard key={p.id} preset={p} active={activeId === p.id}
              onActivate={() => setActiveUserPresetId(null)} />
          ))}
        </div>
      </Section>

      {/* ── User presets ───────────────────────────────────────────────── */}
      {userPresets.length > 0 && (
        <Section title={t("material.my_presets")}>
          <div className="flex flex-wrap gap-2">
            {userPresets.map((p) => (
              <div key={p.id} className="relative group">
                <MaterialCard preset={p} active={activeId === p.id}
                  onActivate={() => setActiveUserPresetId(p.id)} />
                {/* Delete button on hover */}
                <button
                  type="button"
                  title={t("material.delete_preset")}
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
            className="flex items-center justify-between w-full text-left text-[10px] uppercase tracking-wider font-semibold text-muted-foreground hover:text-foreground transition-colors"
          >
            <span>{t("material.fine_tune")}</span>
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
                  <span className="text-[12px]">{t("material.override_color")}</span>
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

              <Slider label={t("material.roughness")}  value={mat.roughness}  min={0} max={1} step={0.01} digits={2} onChange={(v) => setMaterial({ roughness:  v, preset: "custom" })} />
              <Slider label={t("material.metallic")}   value={mat.metallic}   min={0} max={1} step={0.01} digits={2} onChange={(v) => setMaterial({ metallic:   v, preset: "custom" })} />
              <Slider label={t("material.clearcoat")}  value={mat.clearcoat}  min={0} max={1} step={0.01} digits={2} onChange={(v) => setMaterial({ clearcoat:  v, preset: "custom" })} />
              {mat.clearcoat > 0.01 && (
                <Slider label={t("material.cc_roughness")} value={mat.clearcoat_roughness} min={0} max={1} step={0.01} digits={2}
                  onChange={(v) => setMaterial({ clearcoat_roughness: v, preset: "custom" })} />
              )}
              <Slider label={t("material.sheen")} value={mat.sheen} min={0} max={1} step={0.01} digits={2} onChange={(v) => setMaterial({ sheen: v, preset: "custom" })} />
              {mat.sheen > 0.01 && (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-[11px] text-muted-foreground">{t("material.sheen_color")}</span>
                  <input
                    type="color"
                    value={mat.sheen_color}
                    onChange={(e) => setMaterial({ sheen_color: e.target.value })}
                    className="w-8 h-8 rounded-lg border border-border bg-transparent cursor-pointer"
                  />
                </div>
              )}

              {/* Texture */}
              <p className="text-[11px] text-muted-foreground pt-0.5">{t("material.surface_texture")}</p>
              <div className="grid grid-cols-4 gap-1.5">
                {TEXTURES.map((tex) => (
                  <button
                    key={tex.key}
                    type="button"
                    title={t(tex.tipKey)}
                    onClick={() => setMaterial({ texture: tex.key, preset: "custom" })}
                    className={cn(
                      "h-8 rounded-lg text-[10px] font-medium border transition-all",
                      mat.texture === tex.key
                        ? "bg-primary text-primary-foreground border-primary"
                        : "bg-card/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-accent/40",
                    )}
                  >
                    {t(tex.labelKey)}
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
                {t("material.load_height_map")}
              </Button>
              {matTexName && (
                <p className="text-[11px] text-muted-foreground truncate">
                  {t("material.map_label")} <span className="text-foreground/80 font-mono">{matTexName}</span>
                </p>
              )}

              {mat.texture !== "none" && (
                <>
                  <Slider label={t("material.texture_scale")} value={mat.texture_scale}    min={0.01} max={8}   step={0.01} digits={2} onChange={(v) => setMaterial({ texture_scale: v })} />
                  <Slider label={t("material.texture_strength")}  value={mat.texture_strength} min={0}    max={3}   step={0.05} digits={2} onChange={(v) => setMaterial({ texture_strength: v })} />
                  <Slider label={t("material.texture_rotation")}  value={mat.texture_rotation} min={0}    max={360} step={5}    digits={0} unit="°" onChange={(v) => setMaterial({ texture_rotation: v })} />
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] text-muted-foreground">{t("material.texture_direction")}</span>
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
                          {inv ? t("material.concave") : t("material.convex")}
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

      {/* ── Physical properties (FEM) ──────────────────────────────────── */}
      <Section title={t("material.physical_properties")}>
        <div className="space-y-1">
          <label className="flex items-center justify-between gap-2">
            <span className="text-[12px] text-foreground min-w-0">{t("material.conductivity_label")}</span>
            <span className="flex items-center gap-1 shrink-0">
              <NumberField
                step={0.1}
                min={0}
                value={mat.conductivity ?? 1.0}
                onChange={(v) => setMaterial({ conductivity: v })}
                className="w-20 h-7 px-2 text-right text-[12px] rounded-md border border-border/50 bg-muted/10 focus:outline-none focus:ring-1 focus:ring-primary/40"
              />
              <span className="text-[10px] text-muted-foreground/70 whitespace-nowrap">{t("material.conductivity_unit")}</span>
            </span>
          </label>
          <p className="text-[10px] text-muted-foreground">{t("material.conductivity_hint")}</p>
        </div>
        <div className="space-y-1">
          <label className="flex items-center justify-between gap-2">
            <span className="text-[12px] text-foreground min-w-0">{t("material.density_label")}</span>
            <span className="flex items-center gap-1 shrink-0">
              <NumberField
                step={0.05}
                min={0.1}
                max={25}
                digits={3}
                value={mat.density ?? 1.8}
                onChange={(v) => setMaterial({ density: v })}
                className="w-20 h-7 px-2 text-right text-[12px] rounded-md border border-border/50 bg-muted/10 focus:outline-none focus:ring-1 focus:ring-primary/40"
              />
              <span className="text-[10px] text-muted-foreground/70 whitespace-nowrap">{t("common.g_cm3")}</span>
            </span>
          </label>
          <p className="text-[10px] text-muted-foreground">{t("material.density_hint")}</p>
        </div>
        <p className="text-[10px] text-muted-foreground/70 leading-normal">
          {t("material.conductivity_note")}
        </p>
      </Section>

      {/* ── Save / Update preset ───────────────────────────────────────── */}
      <Section title={t("material.save_preset")}>
        {/* Update button for active user preset */}
        {activeUserPreset && (
          <Button
            variant="outline"
            size="md"
            full
            icon={<RefreshCw className="w-3.5 h-3.5" />}
            onClick={updateActivePreset}
            className="mb-2"
          >
            {t("material.update_preset", { name: activeUserPreset.name })}
          </Button>
        )}
        {showSave ? (
          <div className="flex gap-1.5">
            <input
              autoFocus
              type="text"
              placeholder={t("material.preset_name_placeholder")}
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
              {t("material.save")}
            </Button>
            <Button variant="outline" size="sm" onClick={() => setShowSave(false)}>✕</Button>
          </div>
        ) : (
          <Button
            variant="outline"
            size="md"
            full
            icon={<Save className="w-3.5 h-3.5" />}
            onClick={() => { setShowSave(true); setSaveName(""); }}
          >
            {t("material.save_current")}
          </Button>
        )}
      </Section>

      {/* ── Hint ───────────────────────────────────────────────────────── */}
      <p className="text-[10px] text-muted-foreground/60 text-center pb-1 px-2">
        {t("material.hint")}
      </p>
    </>
  );
}

// ── Material card (ball + label + pointer-based drag) ─────────────────────────
//
// Uses pointer events instead of HTML5 drag API — more reliable inside
// WebView2/Tauri where dragstart/dragover/drop chains are flaky.
//
// • Short press (< 6 px movement) → click → apply immediately
// • Hold + move > 6 px → drag mode → ghost ball follows cursor
//   → release over 3D viewport → raycast → apply to model or substrate

interface CardProps {
  preset:     MaterialPreset & { i18nKey?: string };
  active:     boolean;
  onActivate?: () => void;
}

function MaterialCard({ preset, active, onActivate }: CardProps) {
  const { t } = useTranslation();
  const setMaterial  = useApp((s) => s.setMaterial);
  const setSubstrate = useApp((s) => s.setSubstrate);

  const divRef   = useRef<HTMLDivElement>(null);
  const startRef = useRef({ x: 0, y: 0 });
  const dragRef  = useRef(false);
  const [ghostXY, setGhostXY] = useState<{ x: number; y: number } | null>(null);

  function onPointerDown(e: React.PointerEvent) {
    // Capture pointer so we keep receiving move/up even when cursor leaves the element
    divRef.current?.setPointerCapture(e.pointerId);
    startRef.current = { x: e.clientX, y: e.clientY };
    dragRef.current = false;
  }

  function onPointerMove(e: React.PointerEvent) {
    if (!e.buttons) return;
    const d = Math.hypot(
      e.clientX - startRef.current.x,
      e.clientY - startRef.current.y,
    );
    if (d > 6) {
      if (!dragRef.current) {
        dragRef.current = true;
        draggingMaterial = { ...preset.material };
      }
      setGhostXY({ x: e.clientX, y: e.clientY });
    }
  }

  function onPointerUp(e: React.PointerEvent) {
    const wasDrag = dragRef.current;
    dragRef.current = false;
    clearDraggingMaterial();
    setGhostXY(null);

    if (wasDrag) {
      // Drop — raycast into Three.js scene at release position
      const target = sceneRef.get()?.pickObjectAt(e.clientX, e.clientY);
      if (target === "model") {
        setMaterial({ ...preset.material });
      } else if (target === "substrate") {
        setSubstrate({
          color: preset.material.override_color
            ? preset.material.color
            : "#ddeeff",
        });
      }
    } else {
      // Click — apply immediately
      setMaterial({ ...preset.material });
      onActivate?.();
    }
  }

  return (
    <>
      <div
        ref={divRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        className="flex flex-col items-center gap-1 select-none touch-none"
        style={{ cursor: ghostXY ? "grabbing" : "pointer" }}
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
          {preset.i18nKey ? t(preset.i18nKey) : preset.name}
        </span>
      </div>

      {/* Floating ghost ball that follows cursor during drag */}
      {ghostXY && createPortal(
        <div
          style={{
            position:      "fixed",
            left:          ghostXY.x - 28,
            top:           ghostXY.y - 28,
            pointerEvents: "none",
            zIndex:        9999,
            opacity:       0.88,
            filter:        "drop-shadow(0 6px 18px rgba(0,0,0,0.55))",
            transform:     "scale(1.08)",
          }}
        >
          <MaterialBall material={preset.material} size={56} />
        </div>,
        document.body,
      )}
    </>
  );
}
