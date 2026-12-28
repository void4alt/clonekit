import fs from 'node:fs/promises';
import path from 'node:path';
import { matchMock } from './mock-map.mjs';

const MAX_FILES = 300;

export async function buildMockFixtures(distDir, mocks) {
  const dir = path.join(distDir, 'assets', 'mocks');
  const entries = [];
  const seen = new Set();
  for (const [key, entry] of mocks) {
    if (!entry || seen.has(entry.url)) continue;
    seen.add(entry.url);
    entries.push(entry);
    if (entries.length >= MAX_FILES) break;
  }
  if (!entries.length) return [];
  await fs.mkdir(dir, { recursive: true });
  const manifest = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const isBinary = Boolean(e.binary || e.buffer);
    const name = `${String(i).padStart(3, '0')}.${isBinary ? 'bin' : 'txt'}`;
    await fs.writeFile(
      path.join(dir, name),
      isBinary ? (e.buffer || Buffer.alloc(0)) : String(e.text ?? ''),
      isBinary ? undefined : 'utf8'
    );
    manifest.push({
      url: e.url,
      status: e.status,
      contentType: e.contentType,
      binary: isBinary,
      file: `assets/mocks/${name}`,
    });
  }
  await fs.writeFile(path.join(dir, 'index.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return manifest;
}

export function buildLiveRuntime({ origin, originHost, pageUrl = '', mocks, files = new Map(), assetMap = {} }) {
  const mockMap = {};
  for (const [key, entry] of mocks) {
    if (!entry) continue;
    if (entry.binary || entry.buffer) {
      const file = files.get(entry.url);
      if (!file) continue;
      mockMap[key] = {
        status: entry.status || 200,
        contentType: entry.contentType || 'application/octet-stream',
        file,
      };
      continue;
    }
    if (typeof entry.text !== 'string') continue;
    mockMap[key] = entry;
  }
  const origins = [origin, originHost].filter(Boolean);
  const pageDir = (() => {
    try {
      const p = new URL(pageUrl || origin).pathname;
      if (p.endsWith('/')) return p;
      const cut = p.lastIndexOf('/');
      return cut >= 0 ? p.slice(0, cut + 1) : '/';
    } catch {
      return '/';
    }
  })();
  const serialized = JSON.stringify(mockMap);
  const serializedAssets = JSON.stringify(assetMap);
  return `(() => {
  const ORIGINS = ${JSON.stringify(origins)};
  const PAGE_DIR = ${JSON.stringify(pageDir)};
  const MOCKS = ${serialized};
  const ASSET_MAP = ${serializedAssets};
  const ASSET_BASE = ${JSON.stringify(pageDir)};
  const REL_TO_ORIG = {};
  for (const [k, v] of Object.entries(ASSET_MAP)) {
    if (k.startsWith('/') && !REL_TO_ORIG[v]) REL_TO_ORIG[v] = k;
  }

  function isOrigin(url) {
    try {
      const u = new URL(url, location.href);
      return ORIGINS.includes(u.origin) || ORIGINS.includes(u.host);
    } catch {
      return false;
    }
  }

  function proxyUrl(url) {
    return location.origin + '/__api/' + encodeURIComponent(url);
  }

  function currentScriptDir() {
    try {
      const s = document.currentScript;
      if (s && s.src) return new URL(s.src, location.href).href.replace(/[^/]*$/, '');
    } catch {}
    for (let i = document.scripts.length - 1; i >= 0; i--) {
      const s = document.scripts[i];
      if (s.src && /assets\\/runtime\\.js/i.test(s.src)) return new URL(s.src, location.href).href.replace(/[^/]*$/, '');
    }
    return null;
  }

  const RUNTIME_ROOT = (() => {
    const d = currentScriptDir();
    if (d) return d.replace(/assets\\/$/, '');
    const m = location.href.match(/^(.*\\/api\\/jobs\\/[^/]+\\/preview\\/)/);
    if (m) return m[1];
    return location.href.replace(/[^/]*$/, '');
  })();

  function resolveLocalAsset(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    if (/^(data|blob|about|javascript):/i.test(rawUrl.trim())) return null;
    try {
      const u = new URL(rawUrl, location.href);
      const keys = [u.href, u.origin + u.pathname + u.search, u.pathname + u.search, u.pathname];
      const pm = u.pathname.match(/\\/preview\\/(.*)$/);
      const rawTail = pm ? pm[1].replace(/^\\/+/, '') : (u.origin === location.origin ? u.pathname.replace(/^\\/+/, '') : null);
      if (rawTail) {
        const sub = (PAGE_DIR.endsWith('/') ? PAGE_DIR : PAGE_DIR + '/') + rawTail;
        const tail = '/' + rawTail;
        keys.push(
          ORIGINS[0] + sub + u.search, ORIGINS[0] + sub, sub + u.search, sub,
          ORIGINS[0] + tail + u.search, ORIGINS[0] + tail, tail + u.search, tail
        );
      }
      for (const k of keys) {
        const rel = ASSET_MAP[k];
        if (rel) return new URL(rel, RUNTIME_ROOT).href;
      }
    } catch {}
    return null;
  }

  function candidateKeys(url) {
    const keys = [];
    try {
      const u = new URL(url, location.href);
      keys.push(u.href);
      keys.push(u.origin + u.pathname + u.search);
      let tail = null;
      const m = u.pathname.match(/\\/preview\\/(.*)$/);
      if (m) tail = m[1];
      else if (u.origin === location.origin) tail = u.pathname.replace(/^\\/+/, '');
      if (tail) {
        const path = (PAGE_DIR.endsWith('/') ? PAGE_DIR : PAGE_DIR + '/') + tail.replace(/^\\/+/, '');
        keys.push(ORIGINS[0] + path + u.search);
        keys.push(path + u.search);
      }
      if (u.origin === location.origin) {
        const file = u.pathname.split('/').pop();
        if (file) {
          for (const k of Object.keys(MOCKS)) {
            if (k.includes(' ')) continue;
            try {
              const ku = new URL(k, location.href);
              if (ku.pathname.split('/').pop() === file && (!u.search || ku.search === u.search)) {
                keys.push(k);
                keys.push(ku.href);
              }
            } catch {}
          }
        }
      }
      keys.push(u.pathname + u.search);
    } catch {
      keys.push(String(url));
    }
    return [...new Set(keys)];
  }

  function findMock(url, method) {
    const m = String(method || 'GET').toUpperCase();
    for (const k of candidateKeys(url)) {
      const hit = MOCKS[m + ' ' + k] || MOCKS[k] || null;
      if (hit) return hit;
    }
    try {
      const u = new URL(url, location.href);
      const pm = u.pathname.match(/\\/preview\\/(.*)$/);
      if (pm) {
        const parts = pm[1].split('/').filter(Boolean);
        for (let i = 0; i < parts.length; i++) {
          const tail = parts.slice(i).join('/');
          if (!tail) continue;
          for (const key of Object.keys(MOCKS)) {
            if (key.includes(' ')) continue;
            const clean = key.split('?')[0];
            if (clean === tail || clean.endsWith('/' + tail)) {
              const hit = MOCKS[m + ' ' + key] || MOCKS[key] || null;
              if (hit) return hit;
            }
          }
        }
      }
    } catch {}
    return null;
  }

  function withUrl(res, url) {
    if (url) {
      try { Object.defineProperty(res, 'url', { value: url, configurable: true }); } catch {}
    }
    return res;
  }

  function mockResponse(entry, requestUrl) {
    const headers = new Headers({
      'content-type': entry.contentType || 'application/json',
      'access-control-allow-origin': '*',
    });
    const init = { status: entry.status || 200, headers };
    return withUrl(new Response(entry.text, init), requestUrl);
  }

  window.__CLONE_RUNTIME__ = true;
  const nativeFetch = window.fetch.bind(window);
  function serveEntry(entry, abs) {
    if (!entry.file) return Promise.resolve(mockResponse(entry, abs));
    let local;
    try {
      local = new URL(entry.file, RUNTIME_ROOT).href;
    } catch {
      return Promise.resolve(mockResponse(entry, abs));
    }
    return nativeFetch(local)
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error('mock file missing'))))
      .then((buf) => withUrl(new Response(buf, {
        status: entry.status || 200,
        headers: {
          'content-type': entry.contentType || 'application/octet-stream',
          'access-control-allow-origin': '*',
        },
      }), abs))
      .catch(() => new Response(null, { status: 404 }));
  }

  window.fetch = function patchedFetch(input, init) {
    const req = input instanceof Request ? input : new Request(input, init);
    const abs = req.url;
    const localAsset = req.method === 'GET' ? resolveLocalAsset(abs) : null;
    if (localAsset) return nativeFetch(localAsset, { signal: req.signal }).then((r) => withUrl(r, abs));
    const mock = findMock(abs, req.method);
    if (mock) return serveEntry(mock, abs);
    const nextUrl = new URL(abs);
    if (nextUrl.origin === location.origin) return nativeFetch(req);
    const target = isOrigin(abs) ? proxyUrl(abs) : abs;
    return nativeFetch(target, {
      method: req.method,
      headers: req.headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body,
      credentials: 'omit',
      mode: 'cors',
    }).catch(() => mockResponse({ status: 502, contentType: 'text/plain', text: 'offline' }, abs));
  };

  const NativeXHR = window.XMLHttpRequest;
  if (navigator.serviceWorker) {
    const fakeReg = () => Promise.resolve({
      active: null,
      installing: null,
      waiting: null,
      scope: location.href,
      state: 'redundant',
      addEventListener() {},
      removeEventListener() {},
      unregister: () => Promise.resolve(true),
      update: () => Promise.resolve(),
    });
    navigator.serviceWorker.register = fakeReg;
    navigator.serviceWorker.getRegistration = fakeReg;
  }
  function PatchedXHR() {
    const xhr = new NativeXHR();
    let method = 'GET';
    let reqUrl = '';
    let useMock = null;
    const origOpen = xhr.open.bind(xhr);
    xhr.open = function (m, u, ...rest) {
      method = String(m || 'GET').toUpperCase();
      try {
        reqUrl = new URL(u, location.href).href;
      } catch {
        reqUrl = String(u);
      }
      useMock = null;
      const localAsset = method === 'GET' ? resolveLocalAsset(reqUrl) : null;
      if (localAsset) return origOpen(method, localAsset, ...rest);
      useMock = findMock(reqUrl, method);
      if (useMock) return origOpen(method, 'mock://clone', ...rest);
      if (!useMock && isOrigin(reqUrl) && new URL(reqUrl).origin !== location.origin) {
        return origOpen(method, proxyUrl(reqUrl), ...rest);
      }
      return origOpen(method, u, ...rest);
    };
    const origSend = xhr.send.bind(xhr);
    xhr.send = function (body) {
      if (useMock) {
        const entry = useMock;
        const finish = (payloadText, payloadBuf) => {
          const isBin = Boolean(payloadBuf);
          const resp = isBin
            ? (xhr.responseType === 'blob' ? new Blob([payloadBuf], { type: entry.contentType || 'application/octet-stream' }) : payloadBuf)
            : (xhr.responseType === 'json' ? (() => { try { return JSON.parse(payloadText); } catch { return null; } })() : payloadText);
          Object.defineProperty(xhr, 'status', { get: () => entry.status || 200, configurable: true });
          Object.defineProperty(xhr, 'statusText', { get: () => 'OK', configurable: true });
          if (!isBin) Object.defineProperty(xhr, 'responseText', { get: () => payloadText, configurable: true });
          Object.defineProperty(xhr, 'response', { get: () => resp, configurable: true });
          Object.defineProperty(xhr, 'responseURL', { get: () => reqUrl, configurable: true });
          Object.defineProperty(xhr, 'readyState', { get: () => 4, configurable: true });
          queueMicrotask(() => {
            xhr.dispatchEvent(new Event('readystatechange'));
            xhr.dispatchEvent(new ProgressEvent('load'));
            xhr.dispatchEvent(new ProgressEvent('loadend'));
          });
        };
        if (entry.file) {
          nativeFetch(new URL(entry.file, RUNTIME_ROOT).href)
            .then((r) => r.arrayBuffer())
            .then((buf) => finish('', buf))
            .catch(() => finish('', new ArrayBuffer(0)));
        } else {
          finish(entry.text ?? '', null);
        }
        return;
      }
      return origSend(body);
    };
    return xhr;
  }
  PatchedXHR.prototype = NativeXHR.prototype;
  window.XMLHttpRequest = PatchedXHR;

  const origCreateObjectURL = URL.createObjectURL.bind(URL);
  const workerPrelude = '(() => {\\n' +
    'const ROOT = ' + JSON.stringify(RUNTIME_ROOT) + ';\\n' +
    'const PDIR = ' + JSON.stringify(PAGE_DIR) + ';\\n' +
    'const ORIG = ' + JSON.stringify(ORIGINS[0] || '') + ';\\n' +
    'const AMAP = ' + JSON.stringify(ASSET_MAP) + ';\\n' +
    'function res(u) { try { const p = new URL(u, ROOT); const pm = p.pathname.match(/\\\\/preview\\\\/(.*)$/); const rt = pm ? pm[1].replace(/^\\\\/+/, "") : null; const ks = [p.href, p.pathname + p.search, p.pathname]; if (rt) { const s = (PDIR.endsWith("/") ? PDIR : PDIR + "/") + rt; ks.push(ORIG + s + p.search, ORIG + s, s + p.search, s, "/" + rt); } for (const k of ks) { if (AMAP[k]) return new URL(AMAP[k], ROOT).href; } } catch {} return null; }\\n' +
    'const nf = self.fetch.bind(self);\\n' +
    'self.fetch = (i, o) => { const u = typeof i === "string" ? i : i.url; const l = res(u); return l ? nf(l, o) : nf(i, o); };\\n' +
    'if (typeof self.importScripts === "function") { const ni = self.importScripts.bind(self); self.importScripts = (...a) => ni(...a.map(u => res(u) || u)); }\\n' +
    '})();\\n';
  URL.createObjectURL = function (obj) {
    if (obj instanceof Blob && /javascript/i.test(obj.type || '')) {
      return origCreateObjectURL(new Blob([workerPrelude, obj], { type: obj.type }));
    }
    return origCreateObjectURL(obj);
  };

  const OrigWorker = window.Worker;
  if (OrigWorker) {
    window.Worker = function PatchedWorker(scriptURL, opts) {
      const urlStr = String(scriptURL);
      const local = resolveLocalAsset(urlStr);
      return new OrigWorker(local || scriptURL, opts);
    };
    window.Worker.prototype = OrigWorker.prototype;
  }

  const origGetAttr = Element.prototype.getAttribute;
  Element.prototype.getAttribute = function (name) {
    const val = origGetAttr.call(this, name);
    if (this.tagName === 'SCRIPT' && String(name).toLowerCase() === 'src' && val) {
      const clean = val.replace(/^\\.\\//, '');
      if (REL_TO_ORIG[clean]) return REL_TO_ORIG[clean];
    }
    return val;
  };

  const origSetAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    const low = String(name).toLowerCase();
    if ((low === 'src' || low === 'href' || low === 'poster') && typeof value === 'string') {
      const local = resolveLocalAsset(value);
      if (local) return origSetAttr.call(this, name, local);
    }
    return origSetAttr.call(this, name, value);
  };

  for (const [Proto, prop] of [
    [HTMLImageElement.prototype, 'src'],
    [HTMLScriptElement.prototype, 'src'],
    [HTMLLinkElement.prototype, 'href'],
  ]) {
    const desc = Object.getOwnPropertyDescriptor(Proto, prop);
    if (desc && desc.set) {
      Object.defineProperty(Proto, prop, {
        configurable: true,
        enumerable: desc.enumerable,
        get() {
          const val = desc.get ? desc.get.call(this) : '';
          if (Proto === HTMLScriptElement.prototype && val) {
            const idx = val.indexOf('assets/');
            if (idx >= 0) {
              const rel = val.slice(idx).split('?')[0];
              if (REL_TO_ORIG[rel]) return (ORIGINS[0] || location.origin) + REL_TO_ORIG[rel];
            }
          }
          return val;
        },
        set(v) {
          const local = typeof v === 'string' ? resolveLocalAsset(v) : null;
          return desc.set.call(this, local || v);
        },
      });
    }
  }

  const OrigWebSocket = window.WebSocket;
  window.WebSocket = function (u, protocols) {
    try {
      const parsed = new URL(String(u), location.href);
      if (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') {
        if (ORIGINS.includes(parsed.host)) return new OrigWebSocket('ws://' + location.host + parsed.pathname + parsed.search, protocols);
      }
    } catch {}
    return new OrigWebSocket(u, protocols);
  };
  window.WebSocket.prototype = OrigWebSocket.prototype;
  Object.defineProperties(window.WebSocket, Object.getOwnPropertyDescriptors(OrigWebSocket));
})();
`;
}
