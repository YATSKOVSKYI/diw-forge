import { useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { X, Download, Loader2, Play, Pause, ChevronLeft, ChevronRight } from "lucide-react";
import { Button } from "./ui/Button";
import { NumberField } from "./ui/NumberField";
import { useApp } from "@/store";
import { printCopy } from "@/lib/printCopy";
import { inspectPrintProgram, workPosition } from "@/lib/printPreview";
import type { PrintMove, Position } from "@/lib/printPreview";
import type { ParseResult, PrinterProfile, PShapeScaffoldParams, PrintStartMode } from "@/lib/types";
import { cn } from "@/lib/utils";

interface Props {
  params: PShapeScaffoldParams;
  parsed?: ParseResult;
  imported?: boolean;
  onClose: () => void;
}

export function PrintStartSettings({ profile, onChange, disabled = false }: {
  profile: PrinterProfile; onChange: (patch: Partial<PrinterProfile>) => void; disabled?: boolean;
}) {
  const { i18n } = useTranslation(); const c = printCopy(i18n.language);
  const mode = profile.start_mode ?? (profile.home_before_print ? "home" : "controller_position");
  return <fieldset disabled={disabled} className="space-y-3 min-w-0">
    <legend className="text-[12px] font-semibold mb-2">{c.mode}</legend>
    <div className="space-y-1" role="radiogroup" aria-label={c.mode}>
      {([ ["manual_gap", c.manual], ["controller_position", c.controller], ["home", c.home] ] as [PrintStartMode,string][]).map(([value,label]) =>
        <label key={value} className={cn("flex items-center gap-2 rounded-lg p-2.5 text-xs cursor-pointer", mode === value ? "bg-primary/10 text-primary" : "bg-muted/30")}>
          <input type="radio" name="print-start" checked={mode === value} onChange={() => onChange({ start_mode: value, home_before_print: value === "home" })} />{label}
        </label>)}
    </div>
    <p className="text-xs leading-relaxed text-muted-foreground">{mode === "manual_gap" ? c.manualHint : mode === "home" ? c.homeHint : c.controllerHint}</p>
    {mode === "manual_gap" && <>
      <label className="block text-xs space-y-1.5"><span>{c.anchor}</span>
        <select className="w-full bg-background rounded-lg p-2 border border-border" value={profile.manual_anchor ?? "center"}
          onChange={e => onChange({ manual_anchor: e.target.value as PrinterProfile["manual_anchor"] })}>
          <option value="center">{c.center}</option><option value="first_point">{c.first}</option>
        </select>
      </label>
      {(profile.manual_anchor ?? "center") === "center" && <p className="text-xs leading-relaxed text-muted-foreground">{c.centerHint}</p>}
    </>}
  </fieldset>;
}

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
  const [plane, setPlane] = useState<"xy" | "xz">("xy");
  const [firstOnly, setFirstOnly] = useState(true);
  const [showText, setShowText] = useState(false);
  const [retry, setRetry] = useState(0);
  const payload = useMemo(() => ({ params, printerProfile: profile, parsed: input ?? null }), [params, profile, input]);
  const key = useMemo(() => JSON.stringify(payload), [payload]);
  const ready = result?.key === key ? result : null;
  const error = failure?.key === key ? failure.error : null;
  const inspected = useMemo(() => ready ? inspectPrintProgram(ready.text) : null, [ready]);
  const moves = inspected?.moves ?? [];
  const current = moves[Math.min(cursor, moves.length - 1)];
  const firstPrinting = moves.findIndex(m => m.extrusion);
  const firstLayer = moves[firstPrinting]?.layer;
  const valid = !!ready && !!inspected && inspected.errors.length === 0;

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

  const cursorRef = useRef(0); cursorRef.current = cursor;
  useEffect(() => {
    if (!playing || !inspected) return;
    let frame = 0, last = performance.now(), budget = 0;
    const tick = (now: number) => {
      budget += Math.min((now-last)/1000, 0.1) * 10; last = now;
      let next = cursorRef.current;
      while (next < inspected.moves.length - 1) {
        const m = inspected.moves[next];
        const length = Math.sqrt(m.to.reduce<number>((sum, v, i) => sum + (v !== null && m.from[i] !== null ? (v-m.from[i]!)**2 : 0), 0));
        const duration = Math.max(0.01, length / (m.feed / 60));
        if (budget < duration) break;
        budget -= duration; next++;
      }
      cursorRef.current = next; setCursor(next);
      if (next >= inspected.moves.length - 1) { setPlaying(false); return; }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, inspected]);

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
  const processFields: [keyof PShapeScaffoldParams, string, string][] = [
    ["print_speed",c.printSpeed,"mm/min"], ["travel_speed",c.travelSpeed,"mm/min"], ["z_speed",c.zSpeed,"mm/min"],
    ["skirt_speed",c.skirtSpeed,"mm/min"], ["first_layer_speed",c.firstSpeed,"×"],
    ["feed_diameter",c.feedDiameter,"mm"], ["extrusion_multiplier",c.multiplier,"×"],
    ["skirt_loops",c.skirtLoops,"0–10"], ["skirt_gap",c.skirtGap,"mm"],
    ...(imported ? [["filament_diameter",c.diameter,"mm"], ["layer_spacing",c.spacing,"mm"]] as [keyof PShapeScaffoldParams, string, string][] : []),
  ];
  const setField = (field: keyof PShapeScaffoldParams, raw: number) => {
    const v = field === "skirt_loops" ? Math.max(0, Math.min(10, Math.round(raw))) : field === "skirt_gap" ? Math.max(0, raw) : raw;
    setParams(p => ({ ...p, [field]: v }));
    // Remember print settings on the structure; geometry fields stay local.
    if (!["filament_diameter", "layer_spacing"].includes(field)) useApp.getState().setScaffold({ [field]: v });
  };
  const jump = (n: number) => { setPlaying(false); setCursor(Math.max(0, Math.min(moves.length-1,n))); };
  return <Dialog.Root open onOpenChange={open => { if (!open && !saving) onClose(); }}>
    <Dialog.Portal><Dialog.Overlay className="fixed inset-0 z-[100] bg-black/45" />
      <Dialog.Content onOpenAutoFocus={(e) => e.preventDefault()} className="fixed inset-3 md:inset-6 z-[101] bg-background text-foreground rounded-2xl flex flex-col overflow-hidden max-w-[1500px] mx-auto focus:outline-none">
        <header className="flex items-center justify-between px-5 py-4 shrink-0 border-b border-border/50">
          <div><Dialog.Title className="text-lg font-semibold">{c.title}</Dialog.Title><Dialog.Description className="text-xs text-muted-foreground mt-1">{c.subtitle}</Dialog.Description></div>
          <Button variant="ghost" aria-label={c.close} disabled={saving} onClick={onClose}><X size={18} /></Button>
        </header>
        <div className="grid md:grid-cols-[260px_minmax(0,1fr)] lg:grid-cols-[280px_minmax(0,1fr)_300px] flex-1 min-h-0 overflow-y-auto md:overflow-hidden">
          <aside className="p-4 space-y-5 md:overflow-y-auto min-w-0">
            <PrintStartSettings profile={profile} disabled={saving} onChange={patch => setProfile(v => ({ ...v,...patch }))} />
            <fieldset disabled={saving} className="space-y-2">
              <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={profile.disable_motors_after_print}
                onChange={e => setProfile(v => ({ ...v, disable_motors_after_print: e.target.checked }))} />{c.motors}</label>
              <p className="text-xs text-muted-foreground leading-relaxed">{c.motorsHint}</p>
            </fieldset>
            <details open className="text-xs"><summary className="cursor-pointer font-semibold">{c.process}</summary>
              {imported && <p className="my-3 text-amber-600 dark:text-amber-400 leading-relaxed">{c.regenerated}</p>}
              <p className="mt-2 text-[11px] text-muted-foreground leading-relaxed">{c.saved_settings}</p>
              <fieldset disabled={saving} className="space-y-2 mt-3">{processFields.map(([field,label,unit]) => <label key={field} className="grid grid-cols-[1fr_85px] items-center gap-2">
                <span>{label}<span className="block text-[10px] text-muted-foreground">{unit}</span></span>
                <NumberField aria-label={label} value={Number(params[field])}
                  min={field === "skirt_loops" || field === "skirt_gap" ? 0 : 0.001}
                  max={field === "first_layer_speed" ? 1 : field === "skirt_loops" ? 10 : undefined}
                  digits={field === "skirt_loops" ? 0 : 3}
                  onChange={v => setField(field, v)} className="w-full bg-muted/40 rounded-md p-2 text-right" />
              </label>)}</fieldset>
              <p className="mt-2 text-[11px] text-muted-foreground leading-relaxed">{c.skirtHint}</p>
            </details>
            <p className="text-[11px] text-muted-foreground leading-relaxed">{c.firmware}</p>
          </aside>
          <main className="min-w-0 min-h-[440px] flex flex-col p-4 gap-3 md:overflow-y-auto bg-muted/15">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-medium">{profile.start_mode === "manual_gap" ? `${c.noHome} · ${c.gap}` : profile.name}</div>
              <select aria-label={c.steps} value={plane} onChange={e => setPlane(e.target.value as "xy"|"xz")} className="bg-background text-xs rounded-md p-2"><option value="xy">{c.xy}</option><option value="xz">{c.xz}</option></select>
            </div>
            {!ready && !error && <div className="flex-1 flex items-center justify-center gap-2"><Loader2 className="animate-spin" size={18} />{c.generate}</div>}
            {error && <div role="alert" className="text-sm text-destructive p-4"><p>{c.error}</p><p className="break-words mt-2">{error}</p><Button onClick={() => setRetry(v => v+1)} className="mt-3">{c.retry}</Button></div>}
            {inspected && <>
              <MotionPlot moves={moves} current={current} profile={profile} plane={plane} layer={firstOnly ? firstLayer : undefined} />
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-muted-foreground"><span className="text-sky-500">━ {c.print}</span><span className="text-amber-500">┄ {c.travel}</span></div>
              <div className="flex flex-wrap gap-1.5">
                <Button size="sm" onClick={() => jump(0)}>{c.firstMove}</Button><Button size="sm" onClick={() => jump(firstPrinting)}>{c.firstPrint}</Button>
                <Button size="sm" variant={firstOnly ? "primary":"ghost"} onClick={() => setFirstOnly(v => !v)}>{firstOnly ? c.firstLayer : c.all}</Button>
              </div>
              <div className="flex items-center gap-2">
                <Button size="sm" aria-label={c.previous} onClick={() => jump(cursor-1)} disabled={cursor === 0}><ChevronLeft size={16}/></Button>
                <Button size="sm" aria-label={playing ? c.pause : c.play} onClick={() => { setFirstOnly(false); if (cursor >= moves.length-1) setCursor(0); setPlaying(v => !v); }}>{playing ? <Pause size={16}/> : <Play size={16}/>}</Button>
                <input type="range" aria-label={c.movement} className="min-w-0 flex-1 accent-sky-500" min={0} max={Math.max(0,moves.length-1)} value={cursor} onChange={e => jump(Number(e.target.value))}/>
                <Button size="sm" aria-label={c.next} onClick={() => jump(cursor+1)} disabled={cursor >= moves.length-1}><ChevronRight size={16}/></Button>
              </div>
              {current && <div className="text-xs font-mono space-y-1">
                <div>{c.movement} {cursor+1}/{moves.length} · {c.layer} {current.layer} · F{current.feed}</div>
                <div>{workPosition(current.from,profile).map(fmt).join(", ")} → {workPosition(current.to,profile).map(fmt).join(", ")} mm</div>
                {current.from.some(v => v === null) && <div className="text-amber-500">{c.unknown}</div>}
              </div>}
              {inspected.errors.length > 0 && <p role="alert" className="text-destructive text-xs">{inspected.errors.slice(0,5).join(" · ")}</p>}
              <details className="hidden md:max-lg:block text-xs"><summary className="cursor-pointer">{c.source}</summary>
                <textarea aria-label={c.source} readOnly value={ready?.text ?? ""} className="w-full h-44 bg-background p-2 mt-2 font-mono text-[10px] whitespace-pre" />
              </details>
            </>}
            <p className="text-[11px] text-muted-foreground leading-relaxed mt-auto">{c.physical}</p>
          </main>
          <aside className="p-4 min-w-0 flex flex-col gap-3 md:col-span-2 lg:col-span-1 md:max-lg:hidden min-h-0">
            <div className="flex justify-between items-center"><span className="text-xs font-semibold">{c.source}</span><Button size="sm" variant="ghost" onClick={() => setShowText(v => !v)}>{showText ? c.steps : "G-code"}</Button></div>
            {inspected && (showText ? <textarea aria-label={c.source} value={ready?.text ?? ""} readOnly spellCheck={false} className="flex-1 min-h-[200px] w-full resize-none bg-muted/20 rounded-lg p-2 text-[10px] font-mono whitespace-pre overflow-auto" />
              : <div className="flex-1 overflow-y-auto text-[10px] font-mono space-y-0.5">
                {inspected.lines.slice(Math.max(0,(current?.line ?? 0)-8),(current?.line ?? 0)+16).map((line,offset) => {
                  const n = Math.max(0,(current?.line ?? 0)-8)+offset;
                  return <button key={n} className={cn("w-full text-left rounded px-2 py-1.5 [overflow-wrap:anywhere]", n === current?.line ? "bg-primary/10 text-primary" : "hover:bg-muted/40")}
                    onClick={() => { const index = moves.findIndex(m => m.line === n); if (index >= 0) jump(index); }}>
                    <span className="text-muted-foreground mr-2">{n+1}</span>{line || " "}
                  </button>;
                })}
              </div>)}
          </aside>
        </div>
        <footer className="px-5 py-3 border-t border-border/50 flex flex-wrap items-center justify-between gap-3 shrink-0">
          <div className="text-xs min-w-0 flex-1"><p className="text-muted-foreground">{c.inspected}</p>{saved && <p role="status" className="text-success break-all">{c.saved}: {saved}</p>}{saveError && <p role="alert" className="text-destructive break-all">{saveError}</p>}</div>
          <Button variant="primary" disabled={!valid || saving} onClick={saveFile} icon={saving ? <Loader2 className="animate-spin" size={15}/> : <Download size={15}/>}>{c.save}</Button>
        </footer>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}

function fmt(v: number | null) { return v === null ? "?" : v.toFixed(3); }

function MotionPlot({ moves, current, profile, plane, layer }: { moves: PrintMove[]; current?: PrintMove; profile: PrinterProfile; plane: "xy"|"xz"; layer?: number }) {
  const second = plane === "xy" ? 1 : 2;
  const geometry = useMemo(() => {
    const paths = moves.filter(m => layer === undefined || m.layer === layer).map(m => ({ ...m, from: workPosition(m.from,profile), to: workPosition(m.to,profile) }));
    const points = paths.flatMap(m => [m.from,m.to]).filter(p => p[0] !== null && p[second] !== null);
    if (!points.length) return null;
    let minX=Infinity,maxX=-Infinity,minY=Infinity,maxY=-Infinity;
    for (const p of points) { minX=Math.min(minX,p[0]!); maxX=Math.max(maxX,p[0]!); minY=Math.min(minY,p[second]!); maxY=Math.max(maxY,p[second]!); }
    const scale = 260 / Math.max(maxX-minX,maxY-minY,1);
    const project = (p: Position) => p[0] === null || p[second] === null ? null : [160+(p[0]-(minX+maxX)/2)*scale,160-(p[second]!-(minY+maxY)/2)*scale];
    const d = (m: {from:Position;to:Position}) => { const a=project(m.from),b=project(m.to); return a&&b ? `M${a[0]},${a[1]}L${b[0]},${b[1]}` : ""; };
    return { project, d, print: paths.filter(m=>m.extrusion).map(d).join(""), travel: paths.filter(m=>!m.extrusion).map(d).join(""), minX,maxX,minY,maxY };
  }, [moves,profile,second,layer]);
  if (!geometry) return null;
  const active = current ? { from:workPosition(current.from,profile),to:workPosition(current.to,profile) } : null;
  const tip = active ? geometry.project(active.to) : null;
  const start = moves[0] ? geometry.project(workPosition(moves[0].from,profile)) : null;
  return <svg viewBox="0 0 320 320" role="img" aria-label={`G-code ${plane.toUpperCase()}`} className="w-full flex-1 min-h-[200px] max-h-[440px] rounded-xl bg-background">
    <path d="M20 300H300M20 300V20" fill="none" stroke="currentColor" opacity="0.15" />
    <path d={geometry.print} fill="none" stroke="#0ea5e9" strokeWidth="0.8" opacity="0.4" />
    <path d={geometry.travel} fill="none" stroke="#f59e0b" strokeWidth="1" strokeDasharray="3 3" opacity="0.6" />
    {start && <g stroke="#8b5cf6" strokeWidth="1.5"><path d={`M${start[0]-5} ${start[1]}h10M${start[0]} ${start[1]-5}v10`}/><circle cx={start[0]} cy={start[1]} r={7} fill="none"/></g>}
    {active && <path d={geometry.d(active)} fill="none" stroke={current?.extrusion ? "#0ea5e9":"#f59e0b"} strokeWidth="2.5"/>}
    {tip && <circle cx={tip[0]} cy={tip[1]} r="3" fill="currentColor"/>}
    <text x="22" y="314" fontSize="8" fill="currentColor">X {geometry.minX.toFixed(2)} … {geometry.maxX.toFixed(2)} mm</text>
    <text x="22" y="14" fontSize="8" fill="currentColor">{second === 1 ? "Y":"Z"} {geometry.minY.toFixed(2)} … {geometry.maxY.toFixed(2)} mm</text>
  </svg>;
}
