import fs from 'node:fs/promises';
import path from 'node:path';
import { safeFetch, assertPublicUrl } from './ssrf.mjs';
import { resolveUrl, sha1, pickExt, classifyExt, relPosixPath } from './util.mjs';

const MAX_TOTAL_BYTES = 300 * 1024 * 1024;
const MAX_ASSETS = 5000;
const MAX_SINGLE_BYTES = 40 * 1024 * 1024;
const CAPTURED_LIMIT = 300 * 1024 * 1024;
const CAPTURED_SINGLE = 40 * 1024 * 1024;

export class AssetStore {
  constructor({ distDir, baseUrl, captured, log }) {
    this.distDir = distDir;
    this.baseUrl = baseUrl;
    this.captured = captured instanceof Map ? captured : new Map();
    this.log = log || (() => {});
    this.urlToRel = new Map();
    this.pendingByUrl = new Map();
    this.writePromises = new Map();
    this.textCache = new Map();
    this.stats = { count: 0, bytes: 0, css: 0, img: 0, fonts: 0, js: 0, data: 0, fallbacks: 0 };
    this.warnings = [];
    this.capReached = false;
    this.localCapturedBytes = 0;
  }

  warn(msg) {
    if (!this.warnings.includes(msg)) {
      this.warnings.push(msg);
      this.log(`warn: ${msg}`);
    }
  }

  async writeFileSafe(relPath, buffer) {
    const abs = path.join(this.distDir, relPath);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, buffer);
  }

  async writeOnce(relPath, buffer) {
    if (this.writePromises.has(relPath)) return this.writePromises.get(relPath);
    const p = this.writeFileSafe(relPath, buffer).catch((err) => {
      this.writePromises.delete(relPath);
      throw err;
    });
    this.writePromises.set(relPath, p);
    return p;
  }

  async getBytes(url) {
    const hit = this.captured.get(url);
    if (hit && hit.body && hit.body.length) {
      return { buffer: hit.body, contentType: hit.contentType || '', captured: true };
    }
    try {
      await assertPublicUrl(url);
    } catch {
      return null;
    }
    try {
      const res = await safeFetch(url, { maxBytes: MAX_SINGLE_BYTES });
      return { buffer: res.buffer, contentType: res.contentType || '', captured: false };
    } catch (err) {
      this.warn(`asset fetch failed (${err.message}): ${url.slice(0, 140)}`);
      return null;
    }
  }

  async localize(rawUrl, { allowFallback = true, allowCaptured = true, baseUrl = this.baseUrl } = {}) {
    const abs = resolveUrl(rawUrl, baseUrl);
    if (!abs) return null;
    if (this.urlToRel.has(abs)) return { relPath: this.urlToRel.get(abs) };
    const pendingKey = `${allowFallback ? '1' : '0'}:${allowCaptured ? '1' : '0'}:${abs}`;
    if (this.pendingByUrl.has(pendingKey)) return this.pendingByUrl.get(pendingKey);

    const p = this._localize(abs, { allowFallback, allowCaptured }).finally(() =>
      this.pendingByUrl.delete(pendingKey)
    );
    this.pendingByUrl.set(pendingKey, p);
    return p;
  }

  async _localize(abs, { allowFallback, allowCaptured }) {
    if (this.stats.count >= MAX_ASSETS || this.stats.bytes >= MAX_TOTAL_BYTES) {
      if (!this.capReached) {
        this.capReached = true;
        this.warn('asset cap reached; remaining resources keep external URLs');
      }
      return { external: abs };
    }
    const got = await this.getBytes(abs);
    if (!got) return allowFallback ? { external: abs } : null;
    if (got.captured && !allowCaptured) return null;
    const bytes = got.buffer.length;
    if (got.captured && (this.localCapturedBytes + bytes > CAPTURED_LIMIT || bytes > CAPTURED_SINGLE)) {
      return null;
    }

    const ext = pickExt({ contentType: got.contentType, url: abs });
    const category = classifyExt(ext);
    if (category === 'js') {
      const text = got.buffer.toString('utf8')
        .replace(/\/\/[#@]\s*sourceMappingURL=[^\n]*/g, '')
        .replace(/\/\*[#@]\s*sourceMappingURL=[^*]*\*\//g, '');
      got.buffer = Buffer.from(text, 'utf8');
    }
    const name = `${sha1(abs).slice(0, 12)}.${ext}`;
    const relPath = `assets/${category}/${name}`;
    if (this.stats.count >= MAX_ASSETS || this.stats.bytes + bytes > MAX_TOTAL_BYTES) {
      this.capReached = true;
      return allowFallback ? { external: abs } : null;
    }
    await this.writeOnce(relPath, got.buffer);
    this.stats.count += 1;
    this.stats.bytes += bytes;
    this.stats[category] = (this.stats[category] || 0) + 1;
    if (got.captured) this.localCapturedBytes += bytes;
    this.urlToRel.set(abs, relPath);
    return { relPath };
  }

  async getText(rawUrl, { baseUrl = this.baseUrl } = {}) {
    const abs = resolveUrl(rawUrl, baseUrl);
    if (!abs) return null;
    if (this.textCache.has(abs)) return this.textCache.get(abs);
    const got = await this.getBytes(abs);
    if (!got) {
      this.textCache.set(abs, null);
      return null;
    }
    const text = got.buffer.toString('utf8');
    const out = { text, url: abs };
    this.textCache.set(abs, out);
    return out;
  }

  async writeCss(cssName, text) {
    const safeName = cssName.replace(/[^a-z0-9._-]/gi, '_');
    const relPath = `assets/css/${safeName}`;
    const buf = Buffer.from(text, 'utf8');
    if (!this.writePromises.has(relPath)) {
      this.stats.css += 1;
      this.stats.count += 1;
      this.stats.bytes += buf.length;
    }
    await this.writeOnce(relPath, buf);
    return relPath;
  }

  async writeFallback(id, buffer) {
    const relPath = `assets/fallbacks/${id}.png`;
    await this.writeOnce(relPath, buffer);
    this.stats.fallbacks += 1;
    this.stats.count += 1;
    this.stats.bytes += buffer.length;
    return relPath;
  }

  relative(targetRel, fromRel) {
    return relPosixPath(fromRel, targetRel);
  }
}
