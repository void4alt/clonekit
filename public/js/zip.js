// Zero-dependency browser ZIP reader & CloneKit bundle loader
import { apiUrl } from './api.js';

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const MAX_ZIP_BYTES = 50 * 1024 * 1024; // 50 MB OOM guard

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
const utf8Encoder = new TextEncoder();

let activeBundle = null;

const MIME_BY_EXT = {
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  json: 'application/json',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  bmp: 'image/bmp',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
  txt: 'text/plain',
  xml: 'application/xml',
  wasm: 'application/wasm',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
};

const TEXT_EXTS = new Set(['html', 'htm', 'css', 'js', 'mjs', 'json', 'svg', 'txt', 'xml', 'csv', 'map']);
const IMG_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'svg', 'ico', 'bmp']);
const FONT_EXTS = new Set(['woff', 'woff2', 'ttf', 'otf', 'eot']);

export function classifyEntry(relPath) {
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const slashIdx = clean.lastIndexOf('/');
  const name = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
  const dotIdx = name.lastIndexOf('.');
  const ext = dotIdx > 0 ? name.slice(dotIdx + 1).toLowerCase() : '';
  const mime = MIME_BY_EXT[ext] || 'application/octet-stream';

  let category = 'data';
  if (clean === 'manifest.json') category = 'meta';
  else if (clean.startsWith('assets/fallbacks/')) category = 'fallbacks';
  else if (clean.startsWith('assets/mocks/')) category = 'mocks';
  else if (clean.startsWith('assets/fonts/') || FONT_EXTS.has(ext)) category = 'fonts';
  else if (clean.startsWith('assets/img/') || IMG_EXTS.has(ext)) category = 'img';
  else if (clean.startsWith('assets/css/') || ext === 'css') category = 'css';
  else if (clean.startsWith('assets/js/') || clean === 'assets/runtime.js' || ext === 'js' || ext === 'mjs') category = 'js';
  else if (ext === 'html' || ext === 'htm') category = 'html';
  else if (ext === 'json') category = 'json';

  const isText = TEXT_EXTS.has(ext) || (category === 'mocks' && ext === 'txt');
  return { path: clean, name, ext, mime, category, isText };
}

export function readZipIndex(arrayBuffer) {
  if (!(arrayBuffer instanceof ArrayBuffer)) {
    throw new Error('readZipIndex requires an ArrayBuffer');
  }
  const byteLength = arrayBuffer.byteLength;
  if (byteLength < 22) {
    throw new Error('Invalid ZIP: file too small');
  }

  const view = new DataView(arrayBuffer);
  const bytes = new Uint8Array(arrayBuffer);

  // Scan backwards for End of Central Directory (max 64KB comment + 22 bytes)
  const minOffset = Math.max(0, byteLength - 22 - 0xffff);
  let eocdOffset = -1;
  for (let i = byteLength - 22; i >= minOffset; i -= 1) {
    if (view.getUint32(i, true) === EOCD_SIG) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen === byteLength) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP: EOCD signature not found');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (totalEntries === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new Error('Zip64 archives are not supported in browser reader');
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new Error('Invalid ZIP: Central Directory exceeds archive bounds');
  }

  const rawEntries = [];
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > eocdOffset) {
      throw new Error('Invalid ZIP: truncated Central Directory entry');
    }
    if (view.getUint32(pos, true) !== CD_SIG) {
      throw new Error('Invalid ZIP: bad Central Directory signature');
    }

    const compressionMethod = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const fileNameLength = view.getUint16(pos + 28, true);
    const extraFieldLength = view.getUint16(pos + 30, true);
    const fileCommentLength = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);

    const nameEnd = pos + 46 + fileNameLength;
    if (nameEnd > eocdOffset) {
      throw new Error('Invalid ZIP: filename extends past Central Directory');
    }
    const rawName = utf8Decoder.decode(bytes.subarray(pos + 46, nameEnd)).replace(/\\/g, '/');
    pos = nameEnd + extraFieldLength + fileCommentLength;

    if (!rawName || rawName.endsWith('/')) continue;

    const normalized = rawName.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
    if (!normalized) continue;

    rawEntries.push({
      rawName,
      path: normalized,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  // Strip common <zipRootName>/ prefix if every entry shares it
  let rootPrefix = '';
  if (rawEntries.length > 0 && rawEntries.every((e) => e.path.includes('/'))) {
    const candidate = rawEntries[0].path.slice(0, rawEntries[0].path.indexOf('/') + 1);
    if (candidate && rawEntries.every((e) => e.path.startsWith(candidate))) {
      rootPrefix = candidate;
      for (const entry of rawEntries) {
        entry.path = entry.path.slice(candidate.length);
      }
    }
  }

  return {
    buffer: arrayBuffer,
    bytes,
    view,
    entries: rawEntries.filter((e) => e.path.length > 0),
    rootPrefix,
  };
}

export async function extractZipEntry(zipCtx, entry) {
  if (!zipCtx || !zipCtx.view || !zipCtx.bytes) {
    throw new Error('ZIP archive has been disposed');
  }
  const off = entry.localHeaderOffset;
  if (off + 30 > zipCtx.bytes.length) {
    throw new Error(`Invalid ZIP local header offset for ${entry.path}`);
  }
  if (zipCtx.view.getUint32(off, true) !== LFH_SIG) {
    throw new Error(`Invalid ZIP local header signature for ${entry.path}`);
  }

  // Only read filename + extra lengths from Local File Header; sizes come from Central Directory
  const fileNameLength = zipCtx.view.getUint16(off + 26, true);
  const extraFieldLength = zipCtx.view.getUint16(off + 28, true);
  const dataStart = off + 30 + fileNameLength + extraFieldLength;
  const dataEnd = dataStart + entry.compressedSize;

  if (dataEnd > zipCtx.bytes.length) {
    throw new Error(`Truncated ZIP payload for ${entry.path}`);
  }

  const slice = zipCtx.bytes.subarray(dataStart, dataEnd);

  if (entry.compressionMethod === 0) {
    return new Uint8Array(slice);
  }
  if (entry.compressionMethod === 8) {
    if (entry.compressedSize === 0) return new Uint8Array(0);
    if (typeof DecompressionStream !== 'function') {
      throw new Error('Browser DecompressionStream API unavailable');
    }
    const ds = new DecompressionStream('deflate-raw');
    const stream = new Blob([slice]).stream().pipeThrough(ds);
    const inflated = await new Response(stream).arrayBuffer();
    return new Uint8Array(inflated);
  }

  throw new Error(`Unsupported ZIP compression method ${entry.compressionMethod} for ${entry.path}`);
}

export function disposeBundle(bundleCtx) {
  if (!bundleCtx) return;
  if (Array.isArray(bundleCtx.blobUrls)) {
    for (const url of bundleCtx.blobUrls) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }
    bundleCtx.blobUrls.length = 0;
  }
  if (Array.isArray(bundleCtx.entries)) {
    for (const entry of bundleCtx.entries) {
      entry._bytes = null;
      entry._text = null;
      entry._blobUrl = null;
      entry._bytesPromise = null;
    }
  }
  if (bundleCtx.zipCtx) {
    bundleCtx.zipCtx.buffer = null;
    bundleCtx.zipCtx.bytes = null;
    bundleCtx.zipCtx.view = null;
    bundleCtx.zipCtx.entries = [];
    bundleCtx.zipCtx = null;
  }
  if (activeBundle === bundleCtx) {
    activeBundle = null;
  }
}

function makeDescriptor({ path, size = 0, isVirtual = false, badge = null, previewUrl = null, loader, bundle }) {
  const meta = classifyEntry(path);
  const entry = {
    path: meta.path,
    name: meta.name,
    ext: meta.ext,
    category: meta.category,
    mime: meta.mime,
    size,
    isText: meta.isText,
    isVirtual,
    badge,
    previewUrl,
    _bytes: null,
    _text: null,
    _blobUrl: null,
    _bytesPromise: null,
    async getBytes() {
      if (entry._bytes) return entry._bytes;
      if (!entry._bytesPromise) {
        entry._bytesPromise = Promise.resolve()
          .then(() => loader())
          .then((bytes) => {
            entry._bytes = bytes;
            if (!entry.size && bytes) entry.size = bytes.byteLength;
            return bytes;
          })
          .catch((err) => {
            entry._bytesPromise = null;
            throw err;
          });
      }
      return entry._bytesPromise;
    },
    async getText() {
      if (entry._text !== null) return entry._text;
      const bytes = await entry.getBytes();
      entry._text = utf8Decoder.decode(bytes);
      return entry._text;
    },
    async getBlobUrl() {
      if (entry._blobUrl) return entry._blobUrl;
      const bytes = await entry.getBytes();
      const blob = new Blob([bytes], { type: entry.mime || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      entry._blobUrl = url;
      bundle.blobUrls.push(url);
      return url;
    },
  };
  return entry;
}

function normalizeRelAssetRef(rawRef, baseRel = 'index.html') {
  if (!rawRef) return null;
  const trimmed = String(rawRef).trim();
  if (
    !trimmed ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('blob:') ||
    trimmed.startsWith('javascript:') ||
    /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ||
    trimmed.startsWith('//')
  ) {
    return null;
  }
  try {
    const base = new URL(baseRel.replace(/^\/+/, ''), 'https://clone.local/');
    const resolved = new URL(trimmed, base);
    if (resolved.origin !== 'https://clone.local') return null;
    const rel = resolved.pathname.replace(/^\/+/, '');
    if (!rel || rel.startsWith('api/') || rel.startsWith('__')) return null;
    return rel;
  } catch {
    return null;
  }
}

function discoverRefsFromHtml(htmlText) {
  const refs = new Set();
  if (!htmlText) return refs;
  try {
    const doc = new DOMParser().parseFromString(htmlText, 'text/html');
    for (const el of doc.querySelectorAll('link[href], script[src], img[src], source[src], video[poster], video[src], audio[src]')) {
      const attr = el.hasAttribute('href') ? 'href' : el.hasAttribute('src') ? 'src' : 'poster';
      const rel = normalizeRelAssetRef(el.getAttribute(attr), 'index.html');
      if (rel) refs.add(rel);
    }
    for (const el of doc.querySelectorAll('[srcset]')) {
      const srcset = el.getAttribute('srcset') || '';
      for (const part of srcset.split(',')) {
        const candidate = part.trim().split(/\s+/)[0];
        const rel = normalizeRelAssetRef(candidate, 'index.html');
        if (rel) refs.add(rel);
      }
    }
    for (const el of doc.querySelectorAll('style')) {
      for (const rel of discoverRefsFromCss(el.textContent || '', 'index.html')) {
        refs.add(rel);
      }
    }
  } catch {
    // ignore parser errors
  }
  return refs;
}

function discoverRefsFromCss(cssText, cssRelPath) {
  const refs = new Set();
  if (!cssText) return refs;
  const re = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
  let m;
  while ((m = re.exec(cssText))) {
    const rel = normalizeRelAssetRef(m[2], cssRelPath);
    if (rel) refs.add(rel);
  }
  return refs;
}

function extractInlineStyleEntries(htmlText, bundle) {
  const out = [];
  if (!htmlText) return out;
  try {
    const doc = new DOMParser().parseFromString(htmlText, 'text/html');
    const styles = doc.querySelectorAll('style');
    let idx = 0;
    for (const styleEl of styles) {
      const css = (styleEl.textContent || '').trim();
      if (!css) continue;
      idx += 1;
      const bytes = utf8Encoder.encode(css);
      const entry = makeDescriptor({
        path: `virtual/inline-style-${idx}.css`,
        size: bytes.byteLength,
        isVirtual: true,
        badge: 'inline <style>',
        loader: async () => bytes,
        bundle,
      });
      entry._bytes = bytes;
      entry._text = css;
      out.push(entry);
    }
  } catch {
    // ignore
  }
  return out;
}

async function fetchPreviewBytes(jobId, relPath) {
  const encodedPath = relPath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const res = await fetch(apiUrl(`/api/jobs/${encodeURIComponent(jobId)}/preview/${encodedPath}`));
  if (!res.ok) throw new Error(`HTTP ${res.status} loading ${relPath}`);
  return new Uint8Array(await res.arrayBuffer());
}

async function buildPreviewFallbackBundle(job, manifest, bundle, reason) {
  bundle.mode = 'preview-fallback';
  bundle.fallbackReason = reason;

  const discovered = new Set(['index.html']);
  if (manifest?.files?.runtime) discovered.add(manifest.files.runtime);
  if (Array.isArray(manifest?.files?.mocks)) {
    for (const m of manifest.files.mocks) {
      if (m?.file) discovered.add(m.file);
    }
  }

  let htmlText = '';
  try {
    const htmlBytes = await fetchPreviewBytes(job.id, 'index.html');
    htmlText = utf8Decoder.decode(htmlBytes);
    const htmlEntry = makeDescriptor({
      path: 'index.html',
      size: htmlBytes.byteLength,
      previewUrl: apiUrl(`/api/jobs/${encodeURIComponent(job.id)}/preview/index.html`),
      loader: async () => htmlBytes,
      bundle,
    });
    htmlEntry._bytes = htmlBytes;
    htmlEntry._text = htmlText;
    bundle.entries.push(htmlEntry);

    for (const rel of discoverRefsFromHtml(htmlText)) {
      discovered.add(rel);
    }
  } catch {
    // index.html fetch failed; still expose manifest
  }

  // Try fetching live-mode asset-index.json if available to discover all localized assets
  if (job.mode === 'live') {
    try {
      const idxBytes = await fetchPreviewBytes(job.id, 'assets/asset-index.json');
      discovered.add('assets/asset-index.json');
      const parsed = JSON.parse(utf8Decoder.decode(idxBytes));
      if (parsed && typeof parsed === 'object') {
        for (const val of Object.values(parsed)) {
          if (typeof val === 'string' && val) discovered.add(val.replace(/^\/+/, ''));
        }
      }
    } catch {
      // optional file in static mode or if absent
    }
  }

  // Eagerly fetch discovered CSS files so we also discover font/img refs inside them
  const cssPaths = [...discovered].filter((p) => p.endsWith('.css'));
  for (const cssPath of cssPaths) {
    try {
      const cssBytes = await fetchPreviewBytes(job.id, cssPath);
      const cssText = utf8Decoder.decode(cssBytes);
      const cssEntry = makeDescriptor({
        path: cssPath,
        size: cssBytes.byteLength,
        previewUrl: apiUrl(`/api/jobs/${encodeURIComponent(job.id)}/preview/${cssPath}`),
        loader: async () => cssBytes,
        bundle,
      });
      cssEntry._bytes = cssBytes;
      cssEntry._text = cssText;
      bundle.entries.push(cssEntry);
      for (const ref of discoverRefsFromCss(cssText, cssPath)) {
        discovered.add(ref);
      }
    } catch {
      // keep lazy fallback if individual stylesheet fails
    }
  }

  const already = new Set(bundle.entries.map((e) => e.path));
  for (const relPath of [...discovered].sort()) {
    if (already.has(relPath)) continue;
    already.add(relPath);
    bundle.entries.push(
      makeDescriptor({
        path: relPath,
        size: 0,
        previewUrl: apiUrl(`/api/jobs/${encodeURIComponent(job.id)}/preview/${relPath}`),
        loader: () => fetchPreviewBytes(job.id, relPath),
        bundle,
      })
    );
  }

  return htmlText;
}

export async function loadJobBundle(job, manifest) {
  if (!job || !job.id) {
    throw new Error('Invalid job');
  }

  // Evict any previous job's ArrayBuffer & blob URLs to prevent OOM
  if (activeBundle) {
    disposeBundle(activeBundle);
  }

  const bundle = {
    jobId: job.id,
    mode: 'zip',
    fallbackReason: null,
    zipBytes: manifest?.stats?.zipBytes || 0,
    zipCtx: null,
    entries: [],
    blobUrls: [],
    getEntry(targetPath) {
      return bundle.entries.find((e) => e.path === targetPath) || null;
    },
    dispose() {
      disposeBundle(bundle);
    },
  };
  activeBundle = bundle;

  const zipMissing = manifest?.files?.zip === null;
  const zipTooLarge = (manifest?.stats?.zipBytes || 0) > MAX_ZIP_BYTES;

  let htmlText = '';
  let usedZip = false;

  if (!zipMissing && !zipTooLarge) {
    try {
      const res = await fetch(apiUrl(`/api/jobs/${encodeURIComponent(job.id)}/download`));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const ab = await res.arrayBuffer();
      if (activeBundle !== bundle) {
        // Superseded by a newer job selection while fetching
        disposeBundle(bundle);
        return bundle;
      }
      const zipCtx = readZipIndex(ab);
      bundle.zipCtx = zipCtx;
      bundle.zipBytes = ab.byteLength;

      for (const zEntry of zipCtx.entries) {
        bundle.entries.push(
          makeDescriptor({
            path: zEntry.path,
            size: zEntry.uncompressedSize || zEntry.compressedSize || 0,
            previewUrl: apiUrl(`/api/jobs/${encodeURIComponent(job.id)}/preview/${zEntry.path}`),
            loader: () => extractZipEntry(zipCtx, zEntry),
            bundle,
          })
        );
      }

      const htmlEntry = bundle.getEntry('index.html');
      if (htmlEntry) {
        htmlText = await htmlEntry.getText();
      }
      usedZip = true;
    } catch (err) {
      // Clear partial zip memory and fall back cleanly to /preview/
      if (bundle.zipCtx) {
        bundle.zipCtx.buffer = null;
        bundle.zipCtx.bytes = null;
        bundle.zipCtx.view = null;
        bundle.zipCtx = null;
      }
      bundle.entries = [];
      htmlText = await buildPreviewFallbackBundle(
        job,
        manifest,
        bundle,
        `ZIP reader fell back to on-demand preview files (${err.message}).`
      );
    }
  } else {
    const reason = zipMissing
      ? 'bundle.zip was not generated for this job; loading discovered files on demand from preview.'
      : `bundle.zip exceeds 50 MB (${manifest?.stats?.zipHuman || 'large bundle'}); skipped eager ZIP download to protect browser memory.`;
    htmlText = await buildPreviewFallbackBundle(job, manifest, bundle, reason);
  }

  if (usedZip && !htmlText) {
    const htmlEntry = bundle.getEntry('index.html');
    if (htmlEntry) {
      try {
        htmlText = await htmlEntry.getText();
      } catch {
        htmlText = '';
      }
    }
  }

  // Extract inline <style> blocks into virtual CSS entries so sites without external CSS still populate CSS view
  if (htmlText) {
    const inlineEntries = extractInlineStyleEntries(htmlText, bundle);
    for (const inlineEntry of inlineEntries) {
      bundle.entries.push(inlineEntry);
    }
  }

  // Append virtual manifest.json badged as job metadata
  const manifestObj = manifest || job;
  const manifestText = JSON.stringify(manifestObj, null, 2);
  const manifestBytes = utf8Encoder.encode(manifestText);
  const manifestEntry = makeDescriptor({
    path: 'manifest.json',
    size: manifestBytes.byteLength,
    isVirtual: true,
    badge: 'job metadata',
    loader: async () => manifestBytes,
    bundle,
  });
  manifestEntry._bytes = manifestBytes;
  manifestEntry._text = manifestText;
  bundle.entries.push(manifestEntry);

  return bundle;
}
