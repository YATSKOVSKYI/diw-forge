# DIW Forge documentation

Trilingual user guide (English, Russian, Simplified Chinese) built with
[Starlight](https://starlight.astro.build). English is the source language.

```
npm install
npm run dev        # http://127.0.0.1:4321 — live preview
npm run build      # static site in dist/ (with offline search)
npm run shots      # re-capture every screenshot in en / ru / zh
```

## Layout

| Path | Contents |
|---|---|
| `src/content/docs/` | English pages (`.mdx`): `start/` tutorials, `tabs/` one page per app tab |
| `src/content/docs/ru/`, `src/content/docs/zh/` | Translations — same file names as English |
| `src/assets/shots/<lang>/` | Generated screenshots — never edit by hand |
| `scripts/shots.mjs` | Screenshot manifest: steps and numbered callouts per shot |
| `scripts/capture-screenshots.mjs` | Drives a test build of the app over CDP and saves the PNGs |
| `astro.config.mjs` | Site config and sidebar (labels in all three languages) |

## Screenshots

`npm run shots` starts `../target/debug/diw-forge.exe` with a private WebView2
profile and remote debugging on port 9334, so the installed DIW Forge is not
affected. Build that exe first, with the current front end embedded:

```
cd ../tauri-app && npm run build
cd .. && cargo build -p diw-forge --features custom-protocol
```

Each shot is captured in every language at 1440×900, 2× scale, light theme.
Callouts are drawn into the page from element positions, so they land on the
right control in every language. Targets are language-independent:

- `{ doc: 'inspector' }` — layout regions marked `data-doc="…"` in the app
- `{ tab: 'export' }` — activity-bar buttons (`data-doc-tab="…"`)
- `{ key: 'scaffold.generate' }` — the element showing that i18n string

`npm run shots -- build-tab export-step` re-captures only the listed shots;
`LANGS=ru npm run shots` only one language.

## Writing a page

1. Write the English page first: one action per step, one screenshot per step group.
2. Use the exact UI labels from `../tauri-app/src/i18n/locales/<lang>.json`, in bold.
3. Show screenshots with `<Shot src={img} alt="…" />` (`src/components/Shot.astro`); add `side` for a
   narrow panel shot that floats beside the text, and close the float with `<div class="clear"></div>`.
4. Refer to callouts as `<span class="n">1</span>`; the numbers match the screenshot.
5. Copy the page to `ru/` and `zh/`, translate it and switch the image imports to that language.
6. Pages under `tabs/` appear in the sidebar automatically (ordered by `sidebar.order`); other
   pages are added in `astro.config.mjs`.
