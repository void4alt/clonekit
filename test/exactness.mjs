import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { AssetStore } from '../src/assets.mjs';
import { rewriteCss } from '../src/css.mjs';
import { sanitizeHtml } from '../src/sanitize.mjs';
import { rewriteScriptGraph } from '../src/script-graph.mjs';
import { buildLiveRuntime } from '../src/live-runtime.mjs';
import { pickExt, classifyExt, contentTypeForFile } from '../src/util.mjs';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'clonekit-exact-'));

try {
  // 1. 3D & animation extension/MIME handling
  assert.equal(pickExt({ contentType: 'model/gltf-binary', url: 'https://x.test/a' }), 'glb');
  assert.equal(pickExt({ contentType: 'application/octet-stream', url: 'https://x.test/draco_decoder.wasm' }), 'wasm');
  assert.equal(classifyExt('glb'), 'data');
  assert.equal(classifyExt('riv'), 'data');
  assert.equal(contentTypeForFile('model.glb'), 'model/gltf-binary');
  assert.equal(contentTypeForFile('decoder.wasm'), 'application/wasm');

  // 2. Stylesheet relative URL & @import resolution against CSS base URL (not HTML base URL)
  const captured = new Map([
    ['https://example.com/static/css/main.css', {
      body: Buffer.from('@import "./sub.css"; @font-face { src: url("../fonts/test.woff2"); }', 'utf8'),
      contentType: 'text/css',
    }],
    ['https://example.com/static/css/sub.css', {
      body: Buffer.from('.hero { background: url("../img/bg.png"); }', 'utf8'),
      contentType: 'text/css',
    }],
    ['https://example.com/static/fonts/test.woff2', { body: Buffer.from('WOFF2'), contentType: 'font/woff2' }],
    ['https://example.com/static/img/bg.png', { body: Buffer.from('PNG'), contentType: 'image/png' }],
    ['https://cdn.example.com/sub/hero.png', { body: Buffer.from('HERO'), contentType: 'image/png' }],
  ]);

  const store = new AssetStore({
    distDir: tmp,
    baseUrl: 'https://example.com/page.html',
    captured,
  });

  const cssOut = await rewriteCss(
    captured.get('https://example.com/static/css/main.css').body.toString('utf8'),
    store,
    'assets/css/main.css',
    'https://example.com/static/css/main.css'
  );
  assert.match(cssOut, /\.\.\/fonts\/[0-9a-f]+\.woff2/);
  assert.match(cssOut, /\.\.\/img\/[0-9a-f]+\.png/);

  // 3. <base href> respected before stripping <base>, canonical not localized, script[src] untouched in live mode
  const cleaned = await sanitizeHtml({
    html: '<!doctype html><html><head><base href="https://cdn.example.com/sub/"><link rel="canonical" href="https://example.com/"><script type="module" src="/app.js"></script></head><body><img src="hero.png"></body></html>',
    baseUrl: 'https://example.com/',
    store,
    live: true,
  });
  assert.ok(!cleaned.html.includes('<base'), '<base> should be removed');
  assert.ok(cleaned.html.includes('href="https://example.com/"'), 'canonical should stay untouched');
  assert.ok(cleaned.html.includes('src="/app.js"'), 'script[src] should be left for script-graph in live mode');
  assert.match(cleaned.html, /assets\/img\/[0-9a-f]+\.png/, 'relative img should resolve via <base href>');

  // 4. script-graph rewrites script[src] and new URL(..., import.meta.url)
  const sgCaptured = new Map([
    ['https://example.com/assets/app.js', {
      body: Buffer.from('const m = new URL("./model.glb", import.meta.url); const p = () => import(`./chunk.mjs`); export { m, p };', 'utf8'),
      contentType: 'text/javascript',
    }],
    ['https://example.com/assets/chunk.mjs', {
      body: Buffer.from('export const ok = true;', 'utf8'),
      contentType: 'text/javascript',
    }],
    ['https://example.com/assets/model.glb', {
      body: Buffer.from('glTF'),
      contentType: 'model/gltf-binary',
    }],
  ]);
  const sgStore = new AssetStore({ distDir: tmp, baseUrl: 'https://example.com/', captured: sgCaptured });
  for (const u of sgCaptured.keys()) await sgStore.localize(u, { allowFallback: false, allowCaptured: true });
  const sgHtml = await rewriteScriptGraph({
    html: '<!doctype html><html><head></head><body><script type="module" src="/assets/app.js"></script></body></html>',
    baseUrl: 'https://example.com/',
    store: sgStore,
  });
  assert.match(sgHtml, /src="\.\/assets\/js\/[0-9a-f]+\.js"/);
  const appRel = sgStore.urlToRel.get('https://example.com/assets/app.js');
  const chunkRel = sgStore.urlToRel.get('https://example.com/assets/chunk.mjs');
  const appOut = await fs.readFile(path.join(tmp, appRel), 'utf8');
  assert.match(appOut, /new URL\("\.\.\/data\/[0-9a-f]+\.glb", import\.meta\.url\)/);
  assert.ok(appOut.includes(path.posix.basename(chunkRel)), 'backtick dynamic import should be rewritten');

  // 5. Live runtime syntax + asset map embedding + PAGE_DIR subdirectory resolution
  const runtimeSrc = buildLiveRuntime({
    origin: 'https://example.com',
    originHost: 'example.com',
    pageUrl: 'https://example.com/preview/sub-app/',
    mocks: new Map(),
    assetMap: {
      '/models/scene.glb': 'assets/data/abc123.glb',
      'https://example.com/preview/sub-app/assets/hero.webp': 'assets/img/hero999.webp',
    },
  });
  new vm.Script(runtimeSrc);
  assert.ok(runtimeSrc.includes('assets/data/abc123.glb'));
  assert.ok(runtimeSrc.includes('PatchedWorker'));
  assert.ok(runtimeSrc.includes('"/preview/sub-app/"'));

  console.log('PASS  all exactness checks');
} finally {
  await fs.rm(tmp, { recursive: true, force: true });
}
