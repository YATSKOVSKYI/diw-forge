// Captures every documentation screenshot in every UI language.
//
//   npm run shots                 # all shots, en + ru + zh
//   npm run shots -- build-tab    # only the listed shot ids
//   LANGS=en npm run shots        # only some languages
//
// How it works: a debug build of DIW Forge (with the front end embedded,
// `cargo build -p diw-forge --features custom-protocol`) is started with a
// private WebView2 profile and the remote-debugging port open. The script
// drives it over the Chrome DevTools Protocol: switches language and theme,
// follows the steps of each shot, draws numbered callouts into the page and
// saves a 2× PNG to src/assets/shots/<lang>/<id>.png.
//
// The installed DIW Forge is never touched: only the exe under ../target is
// started, and only the process this script started is stopped.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { shots, VIEWPORT, SETUP } from './shots.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const EXE = process.env.DIW_EXE ?? path.join(repo, 'target/debug/diw-forge.exe');
const PORT = Number(process.env.CDP_PORT ?? 9334);
const OUT = path.resolve(here, '../src/assets/shots');
const LOCALES = path.join(repo, 'tauri-app/src/i18n/locales');
const LANGS = (process.env.LANGS ?? 'en,ru,zh').split(',');
const only = process.argv.slice(2);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Launch the test build ────────────────────────────────────────────────────
async function cdpTargets() {
  try { return await (await fetch(`http://127.0.0.1:${PORT}/json`)).json(); } catch { return null; }
}

let child = null;
if (!(await cdpTargets())) {
  if (!fs.existsSync(EXE)) throw new Error(`Test build not found: ${EXE}`);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'diw-forge-docs-'));
  child = spawn(EXE, [], {
    env: {
      ...process.env,
      WEBVIEW2_USER_DATA_FOLDER: profile,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${PORT}`,
    },
    stdio: 'ignore',
  });
  for (let i = 0; i < 60 && !(await cdpTargets())?.some((t) => t.type === 'page'); i++) await sleep(500);
}
let page = null;
for (let i = 0; i < 60; i++) {
  // the main window, not the splash screen that is shown while it loads
  page = (await cdpTargets())?.find((t) => t.type === 'page' && /^https?:/.test(t.url) && !/splash\.html/.test(t.url));
  if (page) break;
  await sleep(500);
}
if (!page) throw new Error('DIW Forge did not open a debuggable page');

// ── CDP session ──────────────────────────────────────────────────────────────
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
let seq = 0;
const pending = new Map();
ws.onmessage = (m) => {
  const d = JSON.parse(m.data);
  if (d.id && pending.has(d.id)) { pending.get(d.id)(d); pending.delete(d.id); }
};
const send = (method, params = {}) => new Promise((r) => {
  const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params }));
});
async function evaluate(fn, ...args) {
  const expression = `(${fn})(...${JSON.stringify(args)})`;
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 600));
  return r.result?.result?.value;
}
async function waitFor(fn, args = [], timeout = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (await evaluate(fn, ...args)) return true;
    await sleep(250);
  }
  return false;
}

await send('Emulation.setDeviceMetricsOverride', {
  width: VIEWPORT.width, height: VIEWPORT.height, deviceScaleFactor: VIEWPORT.scale, mobile: false,
});

// ── In-page helpers (serialised into the page) ───────────────────────────────
// Resolves a target spec to a DOMRect-like {x,y,w,h}, or null.
const resolveInPage = (spec, strings) => {
  const visible = (el) => {
    const r = el.getBoundingClientRect(); const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  let el = null;
  if (spec.doc) el = document.querySelector(`[data-doc="${spec.doc}"]`);
  else if (spec.tab) el = document.querySelector(`[data-doc-tab="${spec.tab}"]`);
  else if (spec.css) el = [...document.querySelectorAll(spec.css)].find(visible) ?? null;
  else if (spec.key) {
    const s = strings[spec.key];
    if (s == null) throw new Error(`missing i18n key ${spec.key}`);
    const want = s.split('{{')[0].trim().toLowerCase();
    const scope = spec.within ? document.querySelector(`[data-doc="${spec.within}"]`) : document.body;
    const cands = [...scope.querySelectorAll('*')].filter((e) => {
      if (!visible(e)) return false;
      const txt = (e.textContent ?? '').trim().toLowerCase();
      if (spec.title && getComputedStyle(e).textTransform !== 'uppercase') return false;
      return spec.exact || !s.includes('{{') ? txt === want : txt.startsWith(want);
    });
    // The deepest match is the text itself; the shallowest is its button/row.
    // Innermost matches are the text itself; for `exact`, prefer the button.
    const leaves = cands.filter((e) => !cands.some((o) => o !== e && e.contains(o)));
    el = spec.exact ? (cands.find((e) => e.tagName === 'BUTTON') ?? leaves[spec.nth ?? 0]) : leaves[spec.nth ?? 0];
    for (let i = 0; el && i < (spec.up ?? 0); i++) el = el.parentElement;
  }
  // section: widen to the inspector card (Section component) holding the target.
  if (el && spec.section) el = el.closest('div.rounded-xl.border') ?? el;
  window.__docEl = el;
  if (!el) return null;
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, w: r.width, h: r.height };
};

const clickInPage = (spec, strings, resolveSrc) => {
  const resolve = eval(`(${resolveSrc})`);
  if (!resolve(spec, strings)) return false;
  const el = window.__docEl;
  el.scrollIntoView({ block: 'nearest' });
  (el.closest('button') ?? el.querySelector('button') ?? el).click();
  return true;
};

const drawCallouts = (items) => {
  document.getElementById('__doc-callouts')?.remove();
  const root = document.createElement('div');
  root.id = '__doc-callouts';
  Object.assign(root.style, { position: 'fixed', inset: '0', pointerEvents: 'none', zIndex: '2147483647' });
  const W = innerWidth, H = innerHeight, R = 13;
  for (const { n, rect, box, badge, offset } of items) {
    if (!rect) continue;
    const pad = 3;
    if (box !== false) {
      const b = document.createElement('div');
      const x = Math.max(2, rect.x - pad), y = Math.max(2, rect.y - pad);
      const w = Math.min(W - 2, rect.x + rect.w + pad) - x, h = Math.min(H - 2, rect.y + rect.h + pad) - y;
      Object.assign(b.style, {
        position: 'absolute', left: `${x}px`, top: `${y}px`, width: `${w}px`, height: `${h}px`,
        border: '2px solid #e11d48', borderRadius: '9px', boxShadow: '0 0 0 3px rgb(225 29 72 / .15)',
      });
      root.appendChild(b);
    }
    const pos = badge ?? 'tr';
    let cx = pos.includes('l') ? rect.x : pos.includes('r') ? rect.x + rect.w : rect.x + rect.w / 2;
    let cy = pos.includes('t') ? rect.y : pos.includes('b') ? rect.y + rect.h : rect.y + rect.h / 2;
    if (offset) { cx += offset[0]; cy += offset[1]; }
    cx = Math.min(W - R - 4, Math.max(R + 4, cx));
    cy = Math.min(H - R - 4, Math.max(R + 4, cy));
    const d = document.createElement('div');
    d.textContent = String(n);
    Object.assign(d.style, {
      position: 'absolute', left: `${cx - R}px`, top: `${cy - R}px`, width: `${2 * R}px`, height: `${2 * R}px`,
      borderRadius: '50%', background: '#e11d48', color: '#fff', display: 'grid', placeItems: 'center',
      font: '700 14px/1 Inter, "Segoe UI", system-ui, sans-serif', border: '2px solid #fff',
      boxShadow: '0 2px 6px rgb(0 0 0 / .25)',
    });
    root.appendChild(d);
  }
  document.body.appendChild(root);
};

// ── Steps ────────────────────────────────────────────────────────────────────
const resolveSrc = resolveInPage.toString();
const resolve = (spec, strings) => evaluate(resolveInPage, spec, strings);
const click = (spec, strings) => evaluate(clickInPage, spec, strings, resolveSrc);

async function runStep(step, strings) {
  if (step.tab) {
    await click({ tab: step.tab }, strings);
    await sleep(900);
  } else if (step.click) {
    if (!(await click(step.click, strings))) throw new Error(`cannot click ${JSON.stringify(step.click)}`);
    await sleep(step.wait ?? 600);
  } else if (step.generate) {
    // Already generated in this language run? The status bar says so.
    const done = (s) => document.body.textContent.includes(s);
    const marker = strings['scaffold.generated_status'].split('·')[0].trim();
    if (await evaluate(done, marker)) return;
    await click({ tab: 'scaffold' }, strings);
    await sleep(600);
    if (!(await click({ key: 'scaffold.generate', exact: true }, strings))) throw new Error('no Generate button');
    if (!(await waitFor(done, [marker], 60000))) throw new Error('generation did not finish');
    await sleep(1500); // let the viewport frame the model
  } else if (step.scrollInspector != null) {
    await evaluate((top) => {
      const sc = document.querySelector('[data-doc="inspector"] .overflow-y-auto');
      if (sc) sc.scrollTop = top;
    }, step.scrollInspector);
    await sleep(300);
  } else if (step.scrollTo) {
    // Bring a target to the top of the inspector's scroll area.
    await resolve(step.scrollTo, strings);
    await evaluate((offset) => {
      const el = window.__docEl;
      const sc = el?.closest('.overflow-y-auto');
      if (!el || !sc) return;
      sc.scrollTop += el.getBoundingClientRect().top - sc.getBoundingClientRect().top - offset;
    }, step.offset ?? 8);
    await sleep(350);
  } else if (step.waitGone) {
    // Wait until a busy message (i18n key) has disappeared from the page.
    const msg = strings[step.waitGone].replace(/[….]+$/, '');
    await sleep(500);
    await waitFor((m) => !document.body.textContent.includes(m), [msg], step.timeout ?? 120000);
    await sleep(step.wait ?? 800);
  } else if (step.press) {
    for (const type of ['keyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', { type, key: step.press, code: step.press, windowsVirtualKeyCode: step.press === 'Escape' ? 27 : 0 });
    }
    await sleep(step.wait ?? 500);
  } else if (step.sleep) {
    await sleep(step.sleep);
  } else if (step.eval) {
    await evaluate(step.eval, ...(step.args ?? []));
    await sleep(step.wait ?? 300);
  } else if (step.project) {
    // Open a project from scripts/projects and generate every structure in it,
    // ending on the first (needs a build made with VITE_DOCS_AUTOMATION=1).
    const project = JSON.parse(fs.readFileSync(path.join(here, 'projects', step.project), 'utf8'));
    await evaluate(async (p) => {
      const A = window.__diwDocs.useApp; const S = () => A.getState();
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      S().loadProject(p);
      S().setRender({ show_fps: false });
      S().setTab('scaffold');
      await sleep(800);
      const ids = S().structures.map((s) => s.id);
      for (const id of [...ids.slice(1), ids[0]]) {
        S().selectStructure(id);
        await sleep(1200);
        document.querySelector('[data-doc="inspector-footer"] button')?.click();
        const t0 = Date.now();
        while (Date.now() - t0 < 120000) {
          await sleep(500);
          if (S().parsed?.segments?.length && !/Building|Строит|构建/.test(document.body.innerText)) break;
        }
        await sleep(1500);
      }
      A.setState({ projectDirty: false });
    }, project);
    await sleep(step.wait ?? 1500);
  } else if (step.structure != null) {
    // Make structure N of the project active and wait for its model.
    await evaluate(async (i) => {
      const A = window.__diwDocs.useApp; const S = () => A.getState();
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const id = S().structures[i]?.id;
      if (!id || S().activeId === id) return;
      S().selectStructure(id);
      await sleep(800);
      const t0 = Date.now();
      while (Date.now() - t0 < 60000 && /Building|Строит|构建/.test(document.body.innerText)) await sleep(300);
      await sleep(1200);
    }, step.structure);
  } else if (step.frame) {
    // Isometric view, framed by the top-bar Fit button (it centres the model
    // in the part of the viewport the inspector does not cover).
    await evaluate(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'ISO')?.click();
      await sleep(1500);
      [...document.querySelectorAll('[data-doc="topbar"] button')].pop()?.click();
      await sleep(1800);
    });
  } else if (step.setNumber) {
    // Type a value into the number field next to a label, then commit it.
    await resolve(step.setNumber.target, strings);
    await evaluate((v) => {
      let row = window.__docEl, input = null;
      for (let k = 0; k < 6 && row && !input; k++) { row = row.parentElement; input = row?.querySelector('input:not([type=range]):not([type=checkbox])'); }
      if (!input) throw new Error('no number field');
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      input.focus(); set.call(input, String(v)); input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); input.blur();
    }, step.setNumber.value);
    await sleep(step.wait ?? 400);
  }
}

async function capture(shot, lang, strings) {
  for (const step of shot.steps ?? []) await runStep(step, strings);
  // Wait until the viewport has finished meshing the model.
  const busy = [strings['common.building_mesh'], strings['common.building_brep']].filter(Boolean);
  const idle = (ms) => !ms.some((m) => document.body.textContent.includes(m));
  if (!(await evaluate(idle, busy))) { await waitFor(idle, [busy], 90000); await sleep(1000); }
  // Hide hover/focus artefacts left by synthetic clicks.
  await evaluate(() => { document.activeElement?.blur?.(); });
  const items = [];
  for (const c of shot.callouts ?? []) {
    const rect = await resolve(c.target, strings);
    if (!rect) console.warn(`  ! ${shot.id}/${lang}: callout ${c.n} target not found`, c.target);
    items.push({ ...c, rect });
  }
  await evaluate(drawCallouts, items);
  await sleep(150);

  let clip;
  if (shot.clip) {
    const rects = [await resolve(shot.clip.target, strings)];
    if (shot.clip.withLeft) rects.push(await resolve(shot.clip.withLeft, strings));
    const ok = rects.filter(Boolean);
    // fitCallouts: keep the width of the region but crop its height to the
    // called-out controls, so tall panels do not leave empty page space.
    const cs = items.map((i) => i.rect).filter(Boolean);
    if (shot.clip.fitCallouts && cs.length) {
      const top = Math.min(...cs.map((r) => r.y)) - (shot.clip.fitCallouts.above ?? 40);
      const bottom = Math.max(...cs.map((r) => r.y + r.h)) + (shot.clip.fitCallouts.below ?? 24);
      for (const r of ok) { const y1 = Math.min(r.y + r.h, bottom); r.y = Math.max(r.y, top); r.h = y1 - r.y; }
    }
    const [pt, pr, pb, pl] = shot.clip.pad ?? [8, 8, 8, 8];
    const x0 = Math.max(0, Math.min(...ok.map((r) => r.x)) - pl);
    const y0 = Math.max(0, Math.min(...ok.map((r) => r.y)) - pt);
    const x1 = Math.min(VIEWPORT.width, Math.max(...ok.map((r) => r.x + r.w)) + pr);
    const y1 = Math.min(VIEWPORT.height, Math.max(...ok.map((r) => r.y + r.h)) + pb);
    clip = { x: x0, y: y0, width: x1 - x0, height: y1 - y0, scale: 1 };
  }
  if (clip && !(clip.width > 0 && clip.height > 0)) throw new Error(`${shot.id}: empty clip ${JSON.stringify(clip)}`);
  const r = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, ...(clip && { clip }) });
  await evaluate(() => document.getElementById('__doc-callouts')?.remove());
  const file = path.join(OUT, lang, `${shot.id}.png`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!r.result?.data) throw new Error(`${shot.id}: ${JSON.stringify(r.error ?? r)}`);
  fs.writeFileSync(file, Buffer.from(r.result.data, 'base64'));
  console.log(`  ✓ ${lang}/${shot.id}.png`);
  for (const step of shot.after ?? []) await runStep(step, strings);
}

// ── Main ─────────────────────────────────────────────────────────────────────
try {
  for (const lang of LANGS) {
    const strings = JSON.parse(fs.readFileSync(path.join(LOCALES, `${lang}.json`), 'utf8'));
    console.log(`[${lang}]`);
    await evaluate((l) => {
      localStorage.setItem('diw-forge:language', l);
      localStorage.setItem('gcode-studio:theme', 'light');
      location.reload();
    }, lang);
    await sleep(1500);
    // A fresh build on a new WebView2 profile can take a while to start.
    if (!(await waitFor(() => !!document.querySelector('[data-doc="activitybar"] button'), [], 120000))) {
      throw new Error('the app UI did not appear within 2 minutes');
    }
    await sleep(800);
    // Every shot works on the same project: the as-printed lattices of the paper.
    for (const step of SETUP ?? []) await runStep(step, strings);
    for (const shot of shots) {
      if (only.length && !only.includes(shot.id)) continue;
      if (shot.langs && !shot.langs.includes(lang)) continue;
      await capture(shot, lang, strings);
    }
  }
} finally {
  ws.close();
  if (child && !process.env.KEEP) child.kill();
}
process.exit(0);
