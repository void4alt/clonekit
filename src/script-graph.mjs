import { safeFetch } from './ssrf.mjs';

const MAX_MODULES = 1500;
const IMPORT_RE = /(\b(?:from|import)\s*\(?\s*)(['"`])((?:(?!\$\{)[^'"`\n])+)\2/g;
const META_URL_RE = /(\bnew\s+URL\s*\(\s*)(['"`])((?:(?!\$\{)[^'"`\n])+)\2(\s*,\s*import\.meta\.url\s*\))/g;

function toRelSpec(fromFileRel, targetRel) {
  const p = relativePosix(fromFileRel, targetRel);
  return p.startsWith('.') ? p : './' + p;
}

function relativePosix(fromFileRel, targetRel) {
  const fromParts = fromFileRel.split('/').slice(0, -1);
  const toParts = targetRel.split('/');
  let i = 0;
  while (i < fromParts.length && i < toParts.length - 1 && fromParts[i] === toParts[i]) i++;
  const up = fromParts.length - i;
  const down = toParts.slice(i);
  return (up ? '../'.repeat(up) : './') + down.join('/');
}

export async function rewriteScriptGraph({ html, baseUrl, store, log = () => {} }) {
  const { parseHTML } = await import('linkedom');
  const { document } = parseHTML(html);
  const fromRel = 'index.html';
  const origin = new URL(baseUrl).origin;
  const urlToRel = new Map();
  const relToUrl = new Map();
  const queued = new Set();

  function resolveSpec(spec, moduleUrl, importMap) {
    if (!spec) return null;
    if (spec.startsWith('data:') || spec.startsWith('blob:') || spec.startsWith('node:')) return null;
    if (spec.startsWith('.') || spec.startsWith('/')) {
      try {
        const u = new URL(spec, moduleUrl || baseUrl);
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
        u.hash = '';
        return u.toString();
      } catch {
        return null;
      }
    }
    if (/^https?:/i.test(spec)) {
      try {
        const u = new URL(spec);
        u.hash = '';
        return u.toString();
      } catch {
        return null;
      }
    }
    const imports = importMap?.imports || {};
    if (typeof imports[spec] === 'string') {
      try {
        const u = new URL(imports[spec], baseUrl);
        u.hash = '';
        return u.toString();
      } catch {
        return null;
      }
    }
    let best = null;
    for (const k of Object.keys(imports)) {
      if (k.endsWith('/') && spec.startsWith(k) && (!best || k.length > best.length)) best = k;
    }
    if (best) {
      try {
        const u = new URL(String(imports[best]) + spec.slice(best.length), baseUrl);
        u.hash = '';
        return u.toString();
      } catch {
        return null;
      }
    }
    return null;
  }

  async function localizeUrl(abs) {
    if (!abs) return null;
    if (urlToRel.has(abs)) return urlToRel.get(abs);
    if (urlToRel.size >= MAX_MODULES) return null;
    const hit = store.captured.get(abs);
    let loc = null;
    if (hit && hit.body && hit.body.length) {
      loc = await store.localize(abs, { allowFallback: false, allowCaptured: true });
    }
    if (!loc || !loc.relPath) {
      loc = await store.localize(abs, { allowFallback: false, allowCaptured: false });
    }
    if (!loc || !loc.relPath) return null;
    urlToRel.set(abs, loc.relPath);
    relToUrl.set(loc.relPath, abs);
    return loc.relPath;
  }

  const importMapEl = document.querySelector('script[type="importmap"]');
  let importMap = { imports: {}, scopes: {} };
  if (importMapEl) {
    try {
      const parsed = JSON.parse(importMapEl.textContent || '{}');
      if (parsed && typeof parsed === 'object') Object.assign(importMap, parsed);
    } catch {}
  }
  importMap.imports = importMap.imports || {};
  importMap.scopes = importMap.scopes || {};

  const seeds = new Set();

  for (const key of [...store.captured.keys()]) {
    if (/javascript/i.test(store.captured.get(key)?.contentType || '')) seeds.add(key);
  }

  for (const el of [...document.querySelectorAll('script[src], link[rel="modulepreload"]')]) {
    const raw = el.getAttribute('src') || el.getAttribute('href');
    if (!raw) continue;
    let abs;
    try {
      abs = new URL(raw, baseUrl);
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') continue;
      abs.hash = '';
    } catch {
      continue;
    }
    const key = abs.toString();
    seeds.add(key);
    const rel = await localizeUrl(key);
    if (rel) el.setAttribute(el.hasAttribute('src') ? 'src' : 'href', toRelSpec(fromRel, rel));
  }

  const mapEl = importMapEl || (() => {
    const el = document.createElement('script');
    el.setAttribute('type', 'importmap');
    document.querySelector('head')?.prepend(el);
    return el;
  })();

  const proxyFor = (url) => `/__module/${encodeURIComponent(url)}`;
  const nextImports = {};
  for (const [spec, target] of Object.entries(importMap.imports)) {
    const isDir = typeof target === 'string' && target.endsWith('/');
    if (isDir) {
      try {
        nextImports[spec] = proxyFor(new URL(target, baseUrl).toString()) + '/';
      } catch {
        nextImports[spec] = target;
      }
      continue;
    }
    let abs;
    try {
      abs = new URL(target, baseUrl);
      abs.hash = '';
    } catch {
      nextImports[spec] = target;
      continue;
    }
    const rel = await localizeUrl(abs.toString());
    nextImports[spec] = rel ? toRelSpec(fromRel, rel) : target;
  }
  const nextScopes = {};
  for (const [scopeKey, entries] of Object.entries(importMap.scopes)) {
    const out = {};
    for (const [spec, target] of Object.entries(entries || {})) {
      let abs;
      try {
        abs = new URL(target, baseUrl);
        abs.hash = '';
      } catch {
        out[spec] = target;
        continue;
      }
      const rel = await localizeUrl(abs.toString());
      out[spec] = rel ? toRelSpec(fromRel, rel) : target;
    }
    nextScopes[scopeKey] = out;
  }
  mapEl.setAttribute('data-clone-importmap', '1');
  mapEl.textContent = JSON.stringify({ imports: nextImports, scopes: nextScopes }, null, 2);

  for (const el of [...document.querySelectorAll('script[type="module"]')]) {
    if (el.hasAttribute('src') || el.hasAttribute('data-clone-importmap') || el === mapEl) continue;
    const source = el.textContent || '';
    if (!source.trim()) continue;
    const specs = new Set();
    for (const m of source.matchAll(IMPORT_RE)) specs.add(m[3]);
    for (const spec of specs) {
      const abs = resolveSpec(spec, baseUrl, importMap);
      if (abs) {
        seeds.add(abs);
        await localizeUrl(abs);
      }
    }
    let changed = false;
    const rewritten = source.replace(IMPORT_RE, (whole, pre, q, spec) => {
      const abs = resolveSpec(spec, baseUrl, importMap);
      if (!abs) return whole;
      const rel = urlToRel.get(abs);
      if (!rel) return whole;
      changed = true;
      return `${pre}${q}${toRelSpec(fromRel, rel)}${q}`;
    });
    if (changed) el.textContent = rewritten;
  }

  const queue = [...seeds];
  for (const seed of seeds) await localizeUrl(seed);
  for (let qi = 0; qi < queue.length && queue.length < MAX_MODULES; qi++) {
    const abs = queue[qi];
    const rel = urlToRel.get(abs);
    if (!rel || !/\.m?js$/i.test(rel)) continue;
    const text = await store.getText(abs);
    if (!text) continue;
    let changed = false;
    const specs = new Set();
    for (const m of text.text.matchAll(IMPORT_RE)) {
      const spec = m[3];
      const targetAbs = resolveSpec(spec, abs, importMap);
      if (targetAbs) specs.add(targetAbs);
    }
    for (const targetAbs of specs) {
      if (queue.includes(targetAbs)) continue;
      if (queue.length >= MAX_MODULES) break;
      const sameOrigin = new URL(targetAbs).origin === new URL(abs).origin;
      const pathname = new URL(targetAbs).pathname;
      if (!sameOrigin && !/\.m?js$/i.test(pathname)) continue;
      if (sameOrigin && !/\.m?js$/i.test(pathname)) continue;
      queue.push(targetAbs);
      queued.add(targetAbs);
      await localizeUrl(targetAbs);
    }
  }

  let rewrittenCount = 0;
  for (const [abs, rel] of urlToRel) {
    if (!/\.m?js$/i.test(rel)) continue;
    const text = await store.getText(abs);
    if (!text) continue;
    const source = text.text.replace(/\/\/[#@]\s*sourceMappingURL=[^\n]*/g, '');
    let changed = false;
    let rewritten = source.replace(IMPORT_RE, (whole, pre, q, spec) => {
      const targetAbs = resolveSpec(spec, abs, importMap);
      if (!targetAbs) return whole;
      const localRel = urlToRel.get(targetAbs);
      if (!localRel) return whole;
      changed = true;
      return `${pre}${q}${toRelSpec(rel, localRel)}${q}`;
    });
    rewritten = rewritten.replace(META_URL_RE, (whole, pre, q, spec, tail) => {
      const targetAbs = resolveSpec(spec, abs, importMap);
      if (!targetAbs) return whole;
      const localRel = store.urlToRel.get(targetAbs) || urlToRel.get(targetAbs);
      if (!localRel) return whole;
      changed = true;
      return `${pre}${q}${toRelSpec(rel, localRel)}${q}${tail}`;
    });
    if (changed) {
      await store.writeFileSafe(rel, Buffer.from(rewritten, 'utf8'));
      rewrittenCount += 1;
    }
  }

  const scope = importMap.scopes;
  const bootstrap = document.createElement('script');
  bootstrap.setAttribute('type', 'module');
  bootstrap.textContent = `
const IMPORT_MAP = ${JSON.stringify(nextImports)};
function port(path) { try { return new URL(path, location.href).href; } catch { return path; } }
function mapSpecifier(spec) {
  for (const [k, v] of Object.entries(IMPORT_MAP)) {
    if (k === spec && !k.endsWith('/')) return v;
  }
  let best = null;
  for (const k of Object.keys(IMPORT_MAP)) {
    if (k.endsWith('/') && spec.startsWith(k) && (!best || k.length > best.length)) best = k;
  }
  if (best) {
    const v = IMPORT_MAP[best];
    if (v.startsWith('/__module/')) return v.replace(/\\/$/, '') + '/' + spec.slice(best.length);
    return port(v.replace(/\\/$/, '') + '/' + spec.slice(best.length));
  }
  return null;
}
async function scan() {
  for (const el of document.querySelectorAll('script[type="module"]')) {
    if (el.dataset.cloneScanned === '1') continue;
    el.dataset.cloneScanned = '1';
    const src = el.textContent || '';
    if (!src.trim()) continue;
    let changed = false;
    const next = src.replace(/(\\b(?:from|import)\\s*\\(?\\s*)(['"\\x60])((?:(?!\\$\\{)[^'"\\x60\\n])+)\\2/g, (whole, pre, q, spec) => {
      if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('data:') || spec.startsWith('blob:')) return whole;
      const mapped = mapSpecifier(spec);
      if (mapped) { changed = true; return pre + q + mapped + q; }
      return whole;
    });
    if (changed) el.textContent = next;
  }
}
scan();
setTimeout(scan, 500);
setTimeout(scan, 1800);
`.trim();
  document.querySelector('head')?.appendChild(bootstrap);

  log(`rewrote script graph (${urlToRel.size} local scripts, ${rewrittenCount} import-rewritten)`);
  return document.toString();
}
