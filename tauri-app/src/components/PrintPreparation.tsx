import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import {
  X, Download, Loader2, Play, Pause, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight,
  CheckCircle2, AlertTriangle, Maximize2, Layers, Route, Timer, Droplet, Box, Home,
} from "lucide-react";
import { Button } from "./ui/Button";
import { NumberField } from "./ui/NumberField";
import { Section } from "./ui/Section";
import { Segmented } from "./ui/Segmented";
import { Switch } from "./ui/Toggle";
import { useApp } from "@/store";
import { printCopy } from "@/lib/printCopy";
import { inspectPrintProgram, summarizePrint, workPosition } from "@/lib/printPreview";
import type { PrintMove, Position } from "@/lib/printPreview";
import type { ParseResult, PrinterProfile, PShapeScaffoldParams, PrintStartMode } from "@/lib/types";
import { cn } from "@/lib/utils";

interface Props {
  params: PShapeScaffoldParams;
  parsed?: ParseResult;
  imported?: boolean;
  onClose: () => void;
}

/** Start of print: also used on the Settings tab. */
export function PrintStartSettings({ profile, onChange, disabled = false }: {
  profile: PrinterProfile; onChange: (patch: Partial<PrinterProfile>) => void; disabled?: boolean;
}) {
  const { i18n } = useTranslation(); const c = printCopy(i18n.language);
  const mode = profile.start_mode ?? (profile.home_before_print ? "home" : "controller_position");
  return <div className="space-y-3 min-w-0">
    <Segmented<PrintStartMode>
      value={mode} columns={1} disabled={disabled}
      options={[
        { value: "manual_gap", label: c.manual },
        { value: "controller_position", label: c.controller },
        { value: "home", label: c.home },
      ]}
      onChange={(value) => onChange({ start_mode: value, home_before_print: value === "home" })}
    />
    <p className="text-[11px] leading-relaxed text-muted-foreground">{mode === "manual_gap" ? c.manualHint : mode === "home" ? c.homeHint : c.controllerHint}</p>
    {mode === "manual_gap" && (
      <Segmented<"center" | "first_point">
        label={c.anchor} value={profile.manual_anchor ?? "center"} columns={2} disabled={disabled}
        options={[{ value: "center", label: c.center }, { value: "first_point", label: c.first }]}
        onChange={(v) => onChange({ manual_anchor: v })}
      />
    )}
  </div>;
}

type Field = keyof PShapeScaffoldParams;
interface FieldSpec { field: Field; label: string; unit: string; digits: number; min: number; max?: number }

const PLAY_RATES = [1, 10, 50] as const;

export function PrintPreparation({ params: initialParams, parsed, imported, onClose }: Props) {
  const { i18n } = useTranslation(); const c = printCopy(i18n.language);
  // Snapshot geometry when opening. Changes elsewhere cannot silently change the inspected job.
  const [input] = useState(() => parsed ? structuredClone(parsed) : undefined);
  const [params, setParams] = useState(() => structuredClone(initialParams));
  const [profile, setProfile] = useState<PrinterProfile>(() => {
    const p = structuredClone(useApp.getState().printerProfile);
    return { ...p, start_mode: p.start_mode ?? "manual_gap", manual_anchor: p.manual_anchor ?? "center" };
  });
  const [result, setResult] = useState<{ key: string; text: string } | null>(null);
  const [failure, setFailure] = useState<{ key: string; error: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState("");
  const [saveError, setSaveError] = useState("");
  const [cursor, setCursor] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [rate, setRate] = useState<(typeof PLAY_RATES)[number]>(10);
  const [plane, setPlane] = useState<"xy" | "xz">("xy");
  const [showBelow, setShowBelow] = useState(true);
  const [retry, setRetry] = useState(0);
  const payload = useMemo(() => ({ params, printerProfile: profile, parsed: input ?? null }), [params, profile, input]);
  const key = useMemo(() => JSON.stringify(payload), [payload]);
  const ready = result?.key === key ? result : null;
  const error = failure?.key === key ? failure.error : null;
  const inspected = useMemo(() => ready ? inspectPrintProgram(ready.text) : null, [ready]);
  const moves = inspected?.moves ?? [];
  const summary = useMemo(() => inspected ? summarizePrint(inspected.moves, profile) : null, [inspected, profile]);
  const current = moves[Math.min(cursor, moves.length - 1)];
  const firstPrinting = moves.findIndex(m => m.extrusion);
  const valid = !!ready && !!inspected && inspected.errors.length === 0;
  // The layer on show follows the cursor; before the first deposit, the first layer.
  const layers = summary?.layers ?? [];
  const layer = current && layers.includes(current.layer) ? current.layer : layers[0];

  useEffect(() => {
    let cancelled = false;
    setPlaying(false); setCursor(0); setSaved(""); setSaveError("");
    const timer = window.setTimeout(() => {
      invoke<string>("prepare_print_gcode", payload).then(text => {
        if (!cancelled) { setResult({ key, text }); setFailure(null); }
      }).catch(e => { if (!cancelled) setFailure({ key, error: String(e) }); });
    }, 180);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [payload, key, retry]);

  // Playback in print time × rate.
  const cursorRef = useRef(0); cursorRef.current = cursor;
  useEffect(() => {
    if (!playing || !inspected) return;
    let frame = 0, last = performance.now(), budget = 0;
    const tick = (now: number) => {
      budget += Math.min((now - last) / 1000, 0.1) * rate; last = now;
      let next = cursorRef.current;
      while (next < inspected.moves.length - 1) {
        const duration = Math.max(0.01, inspected.moves[next].duration);
        if (budget < duration) break;
        budget -= duration; next++;
      }
      cursorRef.current = next; setCursor(next);
      if (next >= inspected.moves.length - 1) { setPlaying(false); return; }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, inspected, rate]);

  async function saveFile() {
    if (!valid || !ready || saving) return;
    const contents = ready.text;
    setSaving(true); setSaveError(""); setPlaying(false);
    try {
      const path = await save({ defaultPath: `scaffold_${profile.start_mode}.gcode`, filters: [{ name: "G-code", extensions: ["gcode"] }] });
      if (!path) return;
      await invoke("save_text_file", { path, contents });
      // Read back and compare exact bytes-as-text, not just successful IPC.
      const actual = await invoke<string>("open_project", { path });
      if (actual !== contents) throw new Error("Saved G-code does not match the preview");
      useApp.getState().setPrinterProfile({ ...profile, home_before_print: profile.start_mode === "home" });
      setSaved(path);
    } catch (e) { setSaveError(String(e)); }
    finally { setSaving(false); }
  }

  // Print settings live here only. They are stored with the structure (so the
  // next export starts from them) and never change the model. Bead width and
  // layer spacing are the part's geometry: editable only for imported G-code,
  // which carries no scaffold parameters of its own.
  const groups: { title: string; fields: FieldSpec[] }[] = [
    { title: c.speeds, fields: [
      { field: "print_speed", label: c.printSpeed, unit: "mm/min", digits: 0, min: 1 },
      { field: "travel_speed", label: c.travelSpeed, unit: "mm/min", digits: 0, min: 1 },
      { field: "z_speed", label: c.zSpeed, unit: "mm/min", digits: 0, min: 1 },
      { field: "first_layer_speed", label: c.firstSpeed, unit: "×", digits: 2, min: 0.05, max: 1 },
    ] },
    { title: c.extrusion, fields: [
      { field: "feed_diameter", label: c.feedDiameter, unit: "mm", digits: 2, min: 0.01 },
      { field: "extrusion_multiplier", label: c.multiplier, unit: "×", digits: 2, min: 0.01 },
      ...(imported ? [
        { field: "filament_diameter", label: c.diameter, unit: "mm", digits: 3, min: 0.01 },
        { field: "layer_spacing", label: c.spacing, unit: "mm", digits: 3, min: 0.01 },
      ] as FieldSpec[] : []),
    ] },
    { title: c.skirtGroup, fields: [
      { field: "skirt_loops", label: c.skirtLoops, unit: "0–10", digits: 0, min: 0, max: 10 },
      { field: "skirt_gap", label: c.skirtGap, unit: "mm", digits: 2, min: 0 },
      { field: "skirt_speed", label: c.skirtSpeed, unit: "mm/min", digits: 0, min: 1 },
    ] },
  ];
  const setField = (field: Field, raw: number) => {
    const v = field === "skirt_loops" ? Math.max(0, Math.min(10, Math.round(raw))) : field === "skirt_gap" ? Math.max(0, raw) : raw;
    setParams(p => ({ ...p, [field]: v }));
    // Remember print settings on the structure; geometry fields stay local.
    if (!["filament_diameter", "layer_spacing"].includes(field)) useApp.getState().setScaffold({ [field]: v });
  };
  const jump = (n: number) => { setPlaying(false); setCursor(Math.max(0, Math.min(moves.length - 1, n))); };
  const jumpLayer = (l: number) => { const i = moves.findIndex(m => m.extrusion && m.layer === l); if (i >= 0) jump(i); };
  const layerIndex = layer === undefined ? -1 : layers.indexOf(layer);
  const bead = params.filament_diameter;
  const paste = summary ? summary.printLength * Math.PI * (bead / 2) ** 2 : 0;
  const elapsed = summary && current ? summary.elapsed[Math.min(cursor, moves.length - 1)] : 0;

  return <Dialog.Root open onOpenChange={open => { if (!open && !saving) onClose(); }}>
    <Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-[100] bg-black/45" />
      <Dialog.Content onOpenAutoFocus={(e) => e.preventDefault()} className="fixed inset-3 md:inset-6 z-[101] bg-background text-foreground rounded-2xl flex flex-col overflow-hidden max-w-[1560px] mx-auto focus:outline-none shadow-2xl">
        <header className="flex items-start justify-between gap-4 px-5 pt-4 pb-3 shrink-0 border-b border-border/50">
          <div className="min-w-0">
            <Dialog.Title className="text-lg font-semibold">{c.title}</Dialog.Title>
            <Dialog.Description className="text-xs text-muted-foreground mt-0.5">{c.subtitle}</Dialog.Description>
            {summary && <div className="mt-3 flex flex-wrap gap-2" data-doc="print-summary">
              <Stat icon={<Layers size={14} />} label={c.layersStat} value={String(summary.layers.length)} />
              <Stat icon={<Route size={14} />} label={c.pathStat} value={`${(summary.printLength / 1000).toFixed(2)} m`} sub={`${c.travelShort} ${(summary.travelLength / 1000).toFixed(2)} m`} />
              <Stat icon={<Timer size={14} />} label={c.timeStat} value={`≈ ${fmtTime(summary.time)}`} sub={c.timeNote} />
              <Stat icon={<Droplet size={14} />} label={c.pasteStat} value={`≈ ${paste.toFixed(0)} mm³`} sub={`⌀ ${bead.toFixed(2)} mm`} />
              <Stat icon={<Box size={14} />} label={c.footprintStat} value={`${span(summary, 0)} × ${span(summary, 1)} × ${span(summary, 2)} mm`} />
              <Stat icon={<Home size={14} />} label={c.mode} value={profile.start_mode === "manual_gap" ? c.manual : profile.start_mode === "home" ? c.home : c.controller} />
            </div>}
          </div>
          <Button variant="ghost" aria-label={c.close} disabled={saving} onClick={onClose}><X size={18} /></Button>
        </header>

        <div className="grid md:grid-cols-[320px_minmax(0,1fr)] lg:grid-cols-[330px_minmax(0,1fr)_380px] flex-1 min-h-0 overflow-y-auto md:overflow-hidden">
          {/* ── Settings ─────────────────────────────────────────────── */}
          <aside className="p-3 space-y-3 md:overflow-y-auto min-w-0 border-r border-border/40">
            <Section title={c.mode}>
              <PrintStartSettings profile={profile} disabled={saving} onChange={patch => setProfile(v => ({ ...v, ...patch }))} />
            </Section>
            <Section title={c.process}>
              {imported && <p className="text-[11px] text-amber-600 dark:text-amber-400 leading-relaxed">{c.regenerated}</p>}
              {groups.map(g => <div key={g.title} className="space-y-1.5">
                <div className="text-[11px] font-medium text-foreground/80">{g.title}</div>
                {g.fields.map(s => <label key={String(s.field)} className="grid grid-cols-[minmax(0,1fr)_78px_42px] items-center gap-2 text-xs">
                  <span className="leading-tight">{s.label}</span>
                  <NumberField aria-label={s.label} value={Number(params[s.field])} min={s.min} max={s.max} digits={s.digits}
                    disabled={saving} onChange={v => setField(s.field, v)}
                    className="w-full bg-muted/40 rounded-md px-2 py-1.5 text-right font-mono tabular-nums" />
                  <span className="text-[10px] text-muted-foreground">{s.unit}</span>
                </label>)}
              </div>)}
              <p className="text-[10.5px] text-muted-foreground leading-relaxed">{c.saved_settings} {c.skirtHint}</p>
            </Section>
            <Section title={c.endGroup}>
              <Switch label={c.motors} hint={c.motorsHint} checked={profile.disable_motors_after_print} disabled={saving}
                onChange={v => setProfile(p => ({ ...p, disable_motors_after_print: v }))} />
            </Section>
            <p className="px-1 text-[10.5px] text-muted-foreground leading-relaxed">{c.firmware}</p>
          </aside>

          {/* ── Path preview ─────────────────────────────────────────── */}
          <main className="min-w-0 min-h-[460px] flex flex-col p-3 gap-2.5 md:overflow-y-auto bg-muted/20">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Segmented<"xy" | "xz"> value={plane} onChange={setPlane}
                  options={[{ value: "xy", label: c.xy }, { value: "xz", label: c.xz }]} />
                {plane === "xy" && <Segmented<"below" | "only"> value={showBelow ? "below" : "only"} onChange={v => setShowBelow(v === "below")}
                  options={[{ value: "below", label: c.withBelow }, { value: "only", label: c.layerOnly }]} />}
              </div>
              <Legend c={c} />
            </div>
            {!ready && !error && <div className="flex-1 flex items-center justify-center gap-2 text-sm text-muted-foreground"><Loader2 className="animate-spin" size={18} />{c.generate}</div>}
            {error && <div role="alert" className="text-sm text-destructive p-4"><p>{c.error}</p><p className="break-words mt-2">{error}</p><Button onClick={() => setRetry(v => v + 1)} className="mt-3">{c.retry}</Button></div>}
            {inspected && summary && <>
              <div className="flex-1 min-h-[300px] flex gap-2">
                <PathView moves={moves} current={current} cursor={cursor} profile={profile} plane={plane}
                  layer={plane === "xy" ? layer : undefined} showBelow={showBelow} c={c} />
                {plane === "xy" && layers.length > 1 && <LayerRail layers={layers} index={layerIndex} onPick={l => jumpLayer(l)} c={c} />}
              </div>
              <div className="rounded-xl border border-border/50 bg-background/80 p-2.5 space-y-2">
                <div className="flex items-center gap-1.5">
                  <Button size="sm" variant="ghost" aria-label={c.firstMove} title={c.firstMove} onClick={() => jump(0)}><ChevronsLeft size={16} /></Button>
                  <Button size="sm" variant="ghost" aria-label={c.previous} onClick={() => jump(cursor - 1)} disabled={cursor === 0}><ChevronLeft size={16} /></Button>
                  <Button size="sm" variant="primary" aria-label={playing ? c.pause : c.play}
                    onClick={() => { if (cursor >= moves.length - 1) setCursor(0); setPlaying(v => !v); }}>{playing ? <Pause size={16} /> : <Play size={16} />}</Button>
                  <Button size="sm" variant="ghost" aria-label={c.next} onClick={() => jump(cursor + 1)} disabled={cursor >= moves.length - 1}><ChevronRight size={16} /></Button>
                  <Button size="sm" variant="ghost" aria-label={c.lastMove} title={c.lastMove} onClick={() => jump(moves.length - 1)}><ChevronsRight size={16} /></Button>
                  <input type="range" aria-label={c.movement} className="min-w-0 flex-1 accent-primary mx-1"
                    min={0} max={Math.max(0, moves.length - 1)} value={cursor} onChange={e => jump(Number(e.target.value))} />
                  <span className="text-[11px] font-mono tabular-nums text-muted-foreground whitespace-nowrap">{fmtTime(elapsed)} / {fmtTime(summary.time)}</span>
                  <Segmented<string> value={String(rate)} onChange={v => setRate(Number(v) as (typeof PLAY_RATES)[number])}
                    options={PLAY_RATES.map(r => ({ value: String(r), label: `${r}×` }))} className="ml-1" />
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <Button size="sm" variant="ghost" onClick={() => jump(0)}>{c.firstMove}</Button>
                  <Button size="sm" variant="ghost" onClick={() => jump(firstPrinting)}>{c.firstPrint}</Button>
                  <span className="ml-auto text-[11px] text-muted-foreground self-center">{c.movement} {cursor + 1} / {moves.length}</span>
                </div>
              </div>
              {inspected.errors.length > 0 && <p role="alert" className="text-destructive text-xs">{inspected.errors.slice(0, 5).join(" · ")}</p>}
            </>}
            <p className="text-[10.5px] text-muted-foreground leading-relaxed">{c.physical}</p>
          </main>

          {/* ── Exact file ───────────────────────────────────────────── */}
          <aside className="p-3 min-w-0 flex flex-col gap-2.5 md:col-span-2 lg:col-span-1 md:max-lg:hidden min-h-0 border-l border-border/40">
            {current && <MoveCard move={current} profile={profile} c={c} />}
            <div className="flex items-center justify-between">
              <span className="text-[10px] uppercase tracking-wider font-semibold text-muted-foreground">{c.source}</span>
              <span className="text-[10px] text-muted-foreground">{inspected ? `${inspected.lines.length} ${c.linesShort}` : ""}</span>
            </div>
            {inspected && <CodeView lines={inspected.lines} current={current?.line} onPick={n => { const i = moves.findIndex(m => m.line === n); if (i >= 0) jump(i); }} />}
          </aside>
        </div>

        <footer className="px-5 py-3 border-t border-border/50 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="flex flex-wrap items-center gap-2 text-xs min-w-0 flex-1">
            {inspected && <Check ok={inspected.errors.length === 0}
              text={inspected.errors.length === 0 ? c.checkOk.replace("{n}", String(moves.length)) : c.checkErr.replace("{n}", String(inspected.errors.length))} />}
            {ready && <Check ok text={c.envelopeOk} />}
            {ready && <Check ok={profile.start_mode !== "home"} warn text={profile.start_mode === "home" ? c.homes : c.noHome} />}
            <span className="text-muted-foreground">{c.inspected}</span>
            {saved && <p role="status" className="text-success break-all w-full">{c.saved}: {saved}</p>}
            {saveError && <p role="alert" className="text-destructive break-all w-full">{saveError}</p>}
          </div>
          <Button variant="primary" disabled={!valid || saving} onClick={saveFile} icon={saving ? <Loader2 className="animate-spin" size={15} /> : <Download size={15} />}>{c.save}</Button>
        </footer>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

type Copy = ReturnType<typeof printCopy>;

function span(s: { min: number[]; max: number[] }, i: number) {
  const v = s.max[i] - s.min[i];
  return Number.isFinite(v) ? v.toFixed(2) : "?";
}

function fmtTime(sec: number) {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}` : `${m}:${String(r).padStart(2, "0")}`;
}

function fmt(v: number | null) { return v === null ? "?" : v.toFixed(3); }

function Stat({ icon, label, value, sub }: { icon: ReactNode; label: string; value: string; sub?: string }) {
  return <div className="flex items-center gap-2 rounded-lg border border-border/50 bg-muted/30 px-2.5 py-1.5">
    <span className="text-muted-foreground">{icon}</span>
    <div className="leading-tight">
      <div className="text-[10px] uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="text-[13px] font-semibold tabular-nums">{value}{sub && <span className="ml-1.5 text-[10.5px] font-normal text-muted-foreground">{sub}</span>}</div>
    </div>
  </div>;
}

function Check({ ok, warn, text }: { ok: boolean; warn?: boolean; text: string }) {
  return <span className={cn("inline-flex items-center gap-1 rounded-md px-2 py-1",
    ok ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" : warn ? "bg-amber-500/10 text-amber-700 dark:text-amber-400" : "bg-destructive/10 text-destructive")}>
    {ok ? <CheckCircle2 size={13} /> : <AlertTriangle size={13} />}{text}
  </span>;
}

const COL = { print: "#0284c7", skirt: "#7c3aed", travel: "#d97706", below: "#94a3b8" };

function Legend({ c }: { c: Copy }) {
  const item = (colour: string, dash: boolean, label: string) => <span className="inline-flex items-center gap-1.5">
    <svg width="22" height="6"><line x1="1" y1="3" x2="21" y2="3" stroke={colour} strokeWidth="2.2" strokeDasharray={dash ? "3 2.5" : undefined} /></svg>{label}
  </span>;
  return <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
    {item(COL.print, false, c.print)}{item(COL.skirt, false, c.skirtGroup)}{item(COL.travel, true, c.travel)}{item(COL.below, false, c.layersBelow)}
  </div>;
}

function LayerRail({ layers, index, onPick, c }: { layers: number[]; index: number; onPick: (l: number) => void; c: Copy }) {
  return <div className="flex flex-col items-center gap-1 w-12 shrink-0 rounded-xl border border-border/50 bg-background/80 py-2" aria-label={c.layer}>
    <span className="text-[9px] uppercase tracking-wide text-muted-foreground">{c.layer}</span>
    <div className="flex-1 min-h-0 flex flex-col-reverse gap-0.5 overflow-y-auto px-1 w-full">
      {layers.map((l, i) => <button key={l} onClick={() => onPick(l)}
        className={cn("rounded text-[11px] font-mono tabular-nums py-0.5", i === index ? "bg-primary text-primary-foreground" : i < index ? "text-foreground/70 hover:bg-muted" : "text-muted-foreground/60 hover:bg-muted")}>{l}</button>)}
    </div>
  </div>;
}

function MoveCard({ move, profile, c }: { move: PrintMove; profile: PrinterProfile; c: Copy }) {
  const from = workPosition(move.from, profile), to = workPosition(move.to, profile);
  const kind = move.extrusion ? (move.feature === "skirt" ? c.skirtGroup : c.print) : c.travel;
  const colour = move.extrusion ? (move.feature === "skirt" ? COL.skirt : COL.print) : COL.travel;
  return <div className="rounded-xl border border-border/50 bg-muted/20 p-3 space-y-2 text-xs">
    <div className="flex items-center justify-between">
      <span className="inline-flex items-center gap-1.5 font-semibold"><span className="h-2.5 w-2.5 rounded-full" style={{ background: colour }} />{kind}</span>
      <span className="text-muted-foreground">{c.layer} {move.layer} · {c.line} {move.line + 1}</span>
    </div>
    <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 font-mono tabular-nums text-[11.5px]">
      <span className="text-muted-foreground font-sans">{c.fromLabel}</span><span>{from.map(fmt).join(", ")}</span>
      <span className="text-muted-foreground font-sans">{c.toLabel}</span><span>{to.map(fmt).join(", ")}</span>
      <span className="text-muted-foreground font-sans">{c.distance}</span><span>{move.length.toFixed(3)} mm</span>
      <span className="text-muted-foreground font-sans">{c.feedLabel}</span><span>F{move.feed.toFixed(0)} mm/min</span>
    </div>
    {move.from.some(v => v === null) && <div className="text-amber-600 dark:text-amber-400">{c.unknown}</div>}
  </div>;
}

/** G-code with its words told apart: command, axes, extrusion, feed, comment. */
function CodeLine({ text }: { text: string }) {
  const [code, ...rest] = text.split(";");
  const comment = rest.length ? ";" + rest.join(";") : "";
  const words = code.split(/(\s+)/);
  return <>
    {words.map((w, i) => {
      if (!w.trim()) return w;
      const k = w[0];
      const cls = i === 0 ? "text-foreground font-semibold" : k === "X" || k === "Y" || k === "Z" ? "text-sky-700 dark:text-sky-400"
        : k === "E" ? "text-emerald-700 dark:text-emerald-400" : k === "F" ? "text-amber-700 dark:text-amber-400" : "text-foreground";
      return <span key={i} className={cls}>{w}</span>;
    })}
    {comment && <span className="text-muted-foreground">{comment}</span>}
  </>;
}

function CodeView({ lines, current, onPick }: { lines: string[]; current?: number; onPick: (n: number) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const start = Math.max(0, (current ?? 0) - 10);
  const shown = lines.slice(start, start + 60);
  useEffect(() => {
    const el = box.current?.querySelector<HTMLElement>("[data-current]");
    el?.scrollIntoView({ block: "center" });
  }, [current]);
  return <div ref={box} className="flex-1 min-h-[200px] overflow-auto rounded-xl border border-border/50 bg-muted/10 py-1 font-mono text-[11.5px] leading-[1.55]">
    {shown.map((line, offset) => {
      const n = start + offset;
      const here = n === current;
      return <button key={n} data-current={here || undefined} onClick={() => onPick(n)}
        className={cn("flex w-full text-left whitespace-pre pr-3", here ? "bg-primary/12 shadow-[inset_3px_0_0_var(--color-primary,#f59e0b)]" : "hover:bg-muted/40")}>
        <span className="w-12 shrink-0 select-none pr-3 text-right text-muted-foreground/60">{n + 1}</span>
        <span><CodeLine text={line || " "} /></span>
      </button>;
    })}
  </div>;
}

/** The deposited path: current layer bright, lower layers faded, mm grid, zoom and pan. */
function PathView({ moves, current, cursor, profile, plane, layer, showBelow, c }: {
  moves: PrintMove[]; current?: PrintMove; cursor: number; profile: PrinterProfile; plane: "xy" | "xz";
  layer?: number; showBelow: boolean; c: Copy;
}) {
  const second = plane === "xy" ? 1 : 2;
  const geo = useMemo(() => {
    const placed = moves.map(m => ({ m, a: workPosition(m.from, profile), b: workPosition(m.to, profile) }));
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const { m, a, b } of placed) {
      if (!m.extrusion) continue;
      for (const p of [a, b]) {
        if (p[0] === null || p[second] === null) continue;
        minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]); minY = Math.min(minY, p[second]!); maxY = Math.max(maxY, p[second]!);
      }
    }
    if (!Number.isFinite(minX)) return null;
    const pad = Math.max(maxX - minX, maxY - minY) * 0.08 + 0.5;
    return { placed, minX: minX - pad, maxX: maxX + pad, minY: minY - pad, maxY: maxY + pad };
  }, [moves, profile, second]);
  const [view, setView] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  useEffect(() => setView(null), [geo, plane]);
  const drag = useRef<{ x: number; y: number; v: { x: number; y: number; w: number; h: number } } | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  if (!geo) return null;
  const full = { x: geo.minX, y: -geo.maxY, w: geo.maxX - geo.minX, h: geo.maxY - geo.minY };
  const v = view ?? full;
  const unit = v.w / 600; // ~1 screen px
  const P = (p: Position): [number, number] | null => p[0] === null || p[second] === null ? null : [p[0], -p[second]!];
  const seg = (a: Position, b: Position) => { const p = P(a), q = P(b); return p && q ? `M${p[0]} ${p[1]}L${q[0]} ${q[1]}` : ""; };
  let below = "", print = "", skirt = "", travel = "";
  for (const { m, a, b } of geo.placed) {
    if (plane === "xy" && layer !== undefined) {
      if (m.layer > layer) continue;
      if (m.layer < layer) { if (showBelow && m.extrusion) below += seg(a, b); continue; }
    }
    if (m.extrusion) { if (m.feature === "skirt") skirt += seg(a, b); else print += seg(a, b); }
    else if (plane === "xz" || m.layer === layer) travel += seg(a, b);
  }
  // Done part of the current layer, up to the cursor.
  let done = "";
  for (let i = 0; i <= cursor && i < geo.placed.length; i++) {
    const { m, a, b } = geo.placed[i];
    if (m.extrusion && (plane === "xz" || m.layer === layer)) done += seg(a, b);
  }
  const step = niceStep(v.w / 8);
  // Ticks clear of the edges, where a label would sit on the frame or the other ruler.
  const ticks = (lo: number, len: number) => {
    const out: number[] = [];
    for (let t = Math.ceil(lo / step) * step; t <= lo + len; t += step) if (t - lo > len * 0.04 && lo + len - t > len * 0.04) out.push(t);
    return out;
  };
  const ticksX = ticks(v.x, v.w), ticksY = ticks(v.y, v.h);
  const active = current ? { a: workPosition(current.from, profile), b: workPosition(current.to, profile) } : null;
  const tip = active ? P(active.b) : null;
  const start = moves[0] ? P(workPosition(moves[0].from, profile)) : null;
  const toSvg = (e: { clientX: number; clientY: number }) => {
    const r = svg.current!.getBoundingClientRect();
    return { x: v.x + ((e.clientX - r.left) / r.width) * v.w, y: v.y + ((e.clientY - r.top) / r.height) * v.h };
  };
  return <div className="relative flex-1 min-w-0 rounded-xl border border-border/50 bg-background overflow-hidden">
    <svg ref={svg} viewBox={`${v.x} ${v.y} ${v.w} ${v.h}`} preserveAspectRatio="xMidYMid meet" className="h-full w-full cursor-grab active:cursor-grabbing select-none"
      role="img" aria-label={`G-code ${plane.toUpperCase()}`}
      onWheel={e => { const p = toSvg(e); const k = e.deltaY > 0 ? 1.15 : 1 / 1.15;
        setView({ x: p.x - (p.x - v.x) * k, y: p.y - (p.y - v.y) * k, w: v.w * k, h: v.h * k }); }}
      onPointerDown={e => { (e.target as Element).setPointerCapture?.(e.pointerId); drag.current = { x: e.clientX, y: e.clientY, v }; }}
      onPointerMove={e => { const d = drag.current; if (!d) return; const r = svg.current!.getBoundingClientRect();
        const s = Math.max(d.v.w / r.width, d.v.h / r.height);
        setView({ ...d.v, x: d.v.x - (e.clientX - d.x) * s, y: d.v.y - (e.clientY - d.y) * s }); }}
      onPointerUp={() => { drag.current = null; }}>
      {ticksX.map(t => <line key={`gx${t}`} x1={t} x2={t} y1={v.y} y2={v.y + v.h} stroke="currentColor" strokeOpacity={0.07} strokeWidth={unit} />)}
      {ticksY.map(t => <line key={`gy${t}`} y1={t} y2={t} x1={v.x} x2={v.x + v.w} stroke="currentColor" strokeOpacity={0.07} strokeWidth={unit} />)}
      {below && <path d={below} fill="none" stroke={COL.below} strokeOpacity={0.35} strokeWidth={unit * 1.4} strokeLinecap="round" />}
      <path d={print} fill="none" stroke={COL.print} strokeOpacity={0.35} strokeWidth={unit * 2} strokeLinecap="round" strokeLinejoin="round" />
      {skirt && <path d={skirt} fill="none" stroke={COL.skirt} strokeOpacity={0.8} strokeWidth={unit * 2} strokeLinecap="round" />}
      <path d={done} fill="none" stroke={COL.print} strokeWidth={unit * 2.6} strokeLinecap="round" strokeLinejoin="round" />
      <path d={travel} fill="none" stroke={COL.travel} strokeOpacity={0.75} strokeWidth={unit * 1.3} strokeDasharray={`${unit * 5} ${unit * 4}`} />
      {start && <g stroke="#7c3aed" strokeWidth={unit * 1.6} fill="none"><circle cx={start[0]} cy={start[1]} r={unit * 8} /><path d={`M${start[0] - unit * 12} ${start[1]}h${unit * 24}M${start[0]} ${start[1] - unit * 12}v${unit * 24}`} /></g>}
      {active && <path d={seg(active.a, active.b)} fill="none" stroke={current?.extrusion ? COL.print : COL.travel} strokeWidth={unit * 4} strokeLinecap="round" />}
      {tip && <g><circle cx={tip[0]} cy={tip[1]} r={unit * 6} fill="#0f172a" /><circle cx={tip[0]} cy={tip[1]} r={unit * 2.4} fill="#fff" /></g>}
    </svg>
    {/* Rulers: tick values in mm along the bottom and left edges. */}
    <div className="pointer-events-none absolute inset-x-0 bottom-0 h-5 text-[10px] font-mono text-muted-foreground">
      {ticksX.map(t => <span key={t} className="absolute -translate-x-1/2" style={{ left: `${((t - v.x) / v.w) * 100}%` }}>{fmtTick(t)}</span>)}
    </div>
    <div className="pointer-events-none absolute left-1 inset-y-0 w-8 text-[10px] font-mono text-muted-foreground">
      {ticksY.map(t => <span key={t} className="absolute -translate-y-1/2" style={{ top: `${((t - v.y) / v.h) * 100}%` }}>{fmtTick(-t)}</span>)}
    </div>
    <div className="absolute right-2 top-2 flex items-center gap-1.5">
      <span className="rounded-md bg-background/90 px-1.5 py-0.5 text-[10px] text-muted-foreground border border-border/50">{plane === "xy" ? "X · Y" : "X · Z"}, mm</span>
      <Button size="sm" variant="ghost" aria-label={c.fit} title={c.fit} onClick={() => setView(null)}><Maximize2 size={14} /></Button>
    </div>
  </div>;
}

function niceStep(raw: number) {
  const p = 10 ** Math.floor(Math.log10(raw)); const f = raw / p;
  return (f < 1.5 ? 1 : f < 3.5 ? 2 : f < 7.5 ? 5 : 10) * p;
}
function fmtTick(t: number) { const r = Math.round(t * 100) / 100; return Math.abs(r) < 1e-9 ? "0" : String(r); }
