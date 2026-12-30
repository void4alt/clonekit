# CloneKit — Turn websites into code

A local-first website cloner and developer workbench built with Node.js, Express, Playwright, PostCSS, and `linkedom`.

Paste a URL, render it in headless Chromium, localize stylesheets, images, fonts, 3D assets (`.glb`, `.gltf`, `.ktx2`, `.wasm`), and scripts/API mocks, then inspect the live preview, captured screenshots, syntax-highlighted source files, and client-side inspectors — or export the standalone `bundle.zip`.

## Features

- **Two capture modes**:
  - **Live JS + 3D** *(default)*: Preserves scripts, rewrites ES module graphs (including import maps, backtick dynamic imports, and `new URL(..., import.meta.url)`), localizes 3D/animation assets and `blob:` Web Workers, and records API responses into `assets/mocks/`.
  - **Static UI**: Captures the rendered DOM (including CSSOM-only `<style>` rules and `adoptedStyleSheets`), localizes assets, snapshots visible `<canvas>`/`<video>`/`<iframe>` elements into PNG fallbacks, and serves previews under `script-src 'none'`.
- **Developer workbench UI**:
  - Warm retro honey-bee / pixel-art theme with Light & Dark modes (`#F5E8BD` / `#211910`) and `prefers-reduced-motion` support.
  - 5-step live SSE cloning progress (`Connecting` → `Analyzing` → `Extracting` → `Rebuilding` → `Preparing source code`).
  - Responsive **Preview** (Desktop / Tablet / Mobile) + side-by-side **Compare** view against captured screenshots.
  - Split-pane **Source Viewer** with line numbers, syntax highlighting, HTML/CSS/JSON beautifier & minifier, file tree, Asset Explorer, individual file download, and `bundle.zip` export.
  - **6 client-side inspectors**: Colors, Fonts, Images, Links, Metadata & SEO, and Structure.

## Requirements & Install

Requires Node.js 22+ (uses built-in `node:sqlite`).

```bash
git clone https://github.com/void4alt/clonekit.git
cd clonekit
npm install
npx playwright install chromium
```

> Playwright is pinned to `1.55.0` for broad macOS/Linux/Windows compatibility.

## Run the Web Workbench

```bash
npm start
# http://127.0.0.1:4173
```

Optional environment variables: `PORT` (default `4173`), `HOST` (default `127.0.0.1`), `CLONE_DATA_DIR` (default `./data`), `CORS_ORIGIN` (optional comma-separated allowed frontend origins).

## Deploy (Vercel UI + Docker Backend)

Playwright Chromium + `node:sqlite` + SSE require a persistent Node container for the backend, while the lightweight workbench UI (`public/`) deploys cleanly to Vercel:

1. **Deploy the backend** using the included [Dockerfile](Dockerfile) on Railway, Render, or Fly.io (`PORT=4173`, `HOST=0.0.0.0`).
2. **Deploy the UI to Vercel** (configured via [vercel.json](vercel.json) with `outputDirectory: "public"`).
3. Open **Configuration & capture options → Backend API URL** in the Vercel UI (or pass `?api=https://your-backend.example.com`) to connect it to your backend.

## CLI Usage

```bash
npm run clone -- https://example.com
npm run clone -- https://example.com --mode live --out ./my-clone --viewports desktop,tablet,mobile
```

Writes `dist/index.html`, `dist/assets/**`, `shots/<viewport>.png`, `manifest.json`, and `bundle.zip`.

## Tests

```bash
npm test              # CLI + static & live 3D server + SSRF smoke test (test/smoke.mjs)
node test/exactness.mjs # CSS base URL, <base href>, backtick import, & runtime checks
npm start & npm run test:ui  # Playwright E2E UI & responsiveness suite (test/ui-check.mjs)
```

## Architecture

```text
src/
  server.mjs        Express API, SSE progress, sandboxed preview, /__api & /__module proxies
  db.mjs            SQLite job table (node:sqlite, WAL mode)
  runner.mjs        Sequential in-process job queue
  pipeline.mjs      Capture → localize → sanitize → script graph → runtime → bundle.zip
  capture.mjs       Playwright navigation, CSSOM serialization, lazy-load scroll, network capture, shots
  assets.mjs        Hashed asset store, dedupe, size caps, safeFetch fallback
  css.mjs           PostCSS url() rewrite relative to stylesheet URL, @import inlining
  sanitize.mjs      linkedom DOM cleanup, <base href> resolution, media fallback swap
  script-graph.mjs  ES module & import-map graph localization and rewriting
  live-runtime.mjs  Client fetch/XHR/Worker/URL.createObjectURL/currentScript shims + asset index
  mock-map.mjs      API mock helpers
  ssrf.mjs          DNS + IP literal blocklist and redirect validation
  util.mjs          URL helpers, MIME/extension mapping, viewport definitions
  cli.mjs           Standalone CLI runner
public/             No-build frontend (index.html, styles.css, app.js, js/*.js)
test/               smoke.mjs, exactness.mjs, ui-check.mjs
```

## Security & Secret Hygiene

- **No server-side API keys**: CloneKit requires no external AI or cloud API keys.
- **SSRF protections**: Rejects non-HTTP(S), localhost, private/link-local/metadata IP ranges, and DNS resolutions to private addresses.
- **Credential isolation**: Optional auth cookies/headers entered in the UI are used only for that capture session, omitted from `/api/jobs` responses, and stripped from `/__api/*` proxy forwards.
- **Local data excluded from Git**: `data/` (`jobs.db` and cloned job bundles), `.tmp/`, and `.env*` are listed in `.gitignore` so captured sessions and local files are never published.
