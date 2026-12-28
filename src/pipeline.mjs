import fs from 'node:fs/promises';
import path from 'node:path';
import { createWriteStream } from 'node:fs';
import archiver from 'archiver';
import { captureSite } from './capture.mjs';
import { sanitizeHtml } from './sanitize.mjs';
import { AssetStore } from './assets.mjs';
import { normalizeViewportList, humanBytes } from './util.mjs';
import { buildLiveRuntime, buildMockFixtures } from './live-runtime.mjs';
import { rewriteScriptGraph } from './script-graph.mjs';

async function remapScriptDirRefs(distDir, mockFiles) {
  const dirToMock = new Map();
  for (const m of mockFiles) {
    try {
      const u = new URL(m.url);
      const name = u.pathname.split('/').pop();
      if (name && !dirToMock.has(name)) dirToMock.set(name, m.file);
    } catch {}
  }
  if (!dirToMock.size) return;
  const jsDir = path.join(distDir, 'assets', 'js');
  let files = [];
  try {
    files = (await fs.readdir(jsDir)).filter((f) => /\.m?js$/i.test(f));
  } catch {
    return;
  }
  for (const file of files) {
    const rel = `assets/js/${file}`;
    const full = path.join(distDir, rel);
    const src = await fs.readFile(full, 'utf8');
    const next = src.replace(
      /(getScriptDirectory\(\)\s*\+\s*)(['"])([^'"?]+)(\?[^'"]*)?\2/g,
      (whole, pre, q, name, suffix = '') => {
        const mapped = dirToMock.get(name);
        if (!mapped) return whole;
        const base = path.posix.relative(path.posix.dirname(rel), mapped);
        return `${pre}${q}${base}${suffix}${q}`;
      }
    );
    if (next !== src) await fs.writeFile(full, next, 'utf8');
  }
}

export function zipDir(srcDir, outFile, rootName = false) {
  return new Promise((resolve, reject) => {
    const output = createWriteStream(outFile);
    const archive = archiver('zip', { zlib: { level: 9 } });
    output.on('close', () => resolve(archive.pointer()));
    output.on('error', reject);
    archive.on('error', reject);
    archive.pipe(output);
    archive.directory(srcDir, rootName);
    archive.finalize();
  });
}

export async function cloneSite({
  url,
  outDir,
  viewports = ['desktop', 'mobile'],
  log = () => {},
  onStage = () => {},
  skipZip = false,
  headers = null,
  cookies = [],
  mode = 'static',
  zipRootName = false,
}) {
  const started = Date.now();
  const vps = normalizeViewportList(viewports);
  const live = mode === 'live';
  const distDir = path.join(outDir, 'dist');
  const shotsDir = path.join(outDir, 'shots');
  await fs.mkdir(distDir, { recursive: true });
  await fs.mkdir(shotsDir, { recursive: true });

  onStage('capturing site', 3);
  const cap = await captureSite(url, { viewports: vps, log, onStage, headers, cookies, live });

  const store = new AssetStore({
    distDir,
    baseUrl: cap.finalUrl,
    captured: cap.captured,
    log: (msg) => {
      log(msg);
      if (/localizing/i.test(msg)) onStage('snapshotting embedded media', 64);
      else if (/stylesheets/i.test(msg)) onStage('rewriting stylesheets', 72);
      else if (/URLs in markup/i.test(msg)) onStage('rewriting markup URLs', 80);
    },
  });

  onStage('rewriting DOM and CSS', 60);
  const cleaned = await sanitizeHtml({
    html: live && cap.sourceHtml ? cap.sourceHtml : cap.html,
    baseUrl: cap.finalUrl,
    store,
    fallbacks: cap.fallbacks,
    log: store.log,
    live,
  });

  let html = cleaned.html;
  let runtimeRel = null;
  let mockFiles = [];
  if (live) {
    onStage('writing live runtime + API mocks', 84);
    // Localize captured assets first so script-graph can resolve new URL(..., import.meta.url) targets too.
    for (const absUrl of cap.captured.keys()) {
      await store.localize(absUrl, { allowFallback: false, allowCaptured: true });
    }
    html = await rewriteScriptGraph({ html, baseUrl: cap.finalUrl, store, log });
    const assetMap = {};
    for (const [absUrl, relPath] of store.urlToRel) {
      assetMap[absUrl] = relPath;
      try {
        const u = new URL(absUrl);
        if (!assetMap[u.pathname + u.search]) assetMap[u.pathname + u.search] = relPath;
        if (!assetMap[u.pathname]) assetMap[u.pathname] = relPath;
      } catch {}
    }
    await store.writeOnce('assets/asset-index.json', Buffer.from(JSON.stringify(assetMap), 'utf8'));
    runtimeRel = 'assets/runtime.js';
    mockFiles = await buildMockFixtures(distDir, cap.mocks);
    await remapScriptDirRefs(distDir, mockFiles);
    const mockFileMap = new Map(mockFiles.map((m) => [m.url, m.file]));
    const runtime = buildLiveRuntime({
      origin: new URL(cap.finalUrl).origin,
      originHost: new URL(cap.finalUrl).host,
      pageUrl: cap.finalUrl,
      mocks: cap.mocks,
      files: mockFileMap,
      assetMap,
    });
    await store.writeOnce(runtimeRel, Buffer.from(runtime, 'utf8'));
    store.stats.js = (store.stats.js || 0) + 1;
    store.stats.count += 1;
    store.stats.bytes += Buffer.byteLength(runtime, 'utf8');
    // Inject runtime at the start of <head> so fetch/XHR/Worker/DOM patches run before page scripts.
    if (/<head(\s[^>]*)?>/i.test(html)) {
      html = html.replace(/<head(\s[^>]*)?>/i, (m) => `${m}<script src="${runtimeRel}"></script>`);
    } else {
      html = `<script src="${runtimeRel}"></script>` + html;
    }
  }

  onStage('writing bundle files', 86);
  await fs.writeFile(path.join(distDir, 'index.html'), html, 'utf8');

  for (const [vp, buffer] of Object.entries(cap.shots)) {
    await fs.writeFile(path.join(shotsDir, `${vp}.png`), buffer);
  }

  const manifest = {
    url,
    finalUrl: cap.finalUrl,
    title: cleaned.title || cap.title || '',
    clonedAt: new Date().toISOString(),
    elapsedMs: Date.now() - started,
    viewports: vps,
    mode,
    stats: {
      assets: store.stats.count,
      assetsBytes: store.stats.bytes,
      assetsHuman: humanBytes(store.stats.bytes),
      css: store.stats.css,
      images: store.stats.img,
      fonts: store.stats.fonts,
      scripts: store.stats.js || 0,
      dataFiles: store.stats.data || 0,
      fallbacks: store.stats.fallbacks,
      apiMocks: cap.mocks.size,
      capturedFromNetwork: cap.captured.size,
    },
    warnings: [...new Set([...cap.warnings, ...store.warnings])],
    files: {
      preview: 'dist/index.html',
      zip: skipZip ? null : 'bundle.zip',
      shots: Object.keys(cap.shots).map((vp) => `shots/${vp}.png`),
      runtime: runtimeRel,
      mocks: mockFiles,
    },
  };

  if (!skipZip) {
    onStage('packaging zip', 92);
    try {
      manifest.stats.zipBytes = await zipDir(distDir, path.join(outDir, 'bundle.zip'), zipRootName);
      manifest.stats.zipHuman = humanBytes(manifest.stats.zipBytes);
    } catch (err) {
      manifest.warnings.push(`zip failed: ${err.message}`);
      manifest.files.zip = null;
    }
  }

  manifest.elapsedMs = Date.now() - started;
  await fs.writeFile(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  onStage('done', 100);
  return manifest;
}
