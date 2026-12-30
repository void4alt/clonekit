import express from 'express';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb, insertJob, getJob, listJobs, deleteJobRow, resetStale } from './db.mjs';
import { createRunner } from './runner.mjs';
import { assertPublicUrl } from './ssrf.mjs';
import { normalizeViewportList, contentTypeForFile, sha1 } from './util.mjs';

const ALLOWED_HEADERS = new Set([
  'authorization', 'cookie', 'x-api-key', 'accept-language', 'referer', 'origin', 'x-csrf-token', 'x-requested-with',
]);

function sanitizeHeaders(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    const key = String(k).trim();
    if (ALLOWED_HEADERS.has(key.toLowerCase()) && typeof v === 'string' && v.length < 4096) out[key] = v;
  }
  return Object.keys(out).length ? out : null;
}

function sanitizeCookies(input) {
  if (!Array.isArray(input)) {
    if (typeof input === 'string' && input.trim()) {
      const out = [];
      for (const part of input.split(';')) {
        const idx = part.indexOf('=');
        if (idx < 1) continue;
        const name = part.slice(0, idx).trim();
        const value = part.slice(idx + 1).trim();
        if (name && name.length < 256 && value.length < 4096) out.push({ name, value });
      }
      return out;
    }
    return [];
  }
  return input
    .filter((c) => c && typeof c.name === 'string' && c.name && c.name.length < 256)
    .map((c) => ({
      name: c.name,
      value: String(c.value ?? '').slice(0, 4096),
      domain: typeof c.domain === 'string' ? c.domain.slice(0, 256) : undefined,
      path: typeof c.path === 'string' ? c.path.slice(0, 512) : undefined,
      httpOnly: Boolean(c.httpOnly),
      secure: c.secure !== false,
    }))
    .slice(0, 100);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const publicDir = path.join(rootDir, 'public');
const dataDir = process.env.CLONE_DATA_DIR || path.join(rootDir, 'data');
const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || '127.0.0.1';

const CORS_ORIGIN = process.env.CORS_ORIGIN || '';
const FRAME_ANCESTORS = [
  "'self'",
  'https://*.vercel.app',
  ...(CORS_ORIGIN ? CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean) : []),
].join(' ');

const PREVIEW_CSP_STATIC = [
  "default-src 'self' data: blob:",
  "script-src 'none'",
  "style-src 'self' 'unsafe-inline' data: http: https:",
  "img-src 'self' data: blob: http: https:",
  "font-src 'self' data: http: https:",
  "media-src 'self' data: blob: http: https:",
  "frame-src 'self' data: blob:",
  "object-src 'none'",
  "connect-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
  `frame-ancestors ${FRAME_ANCESTORS}`,
].join('; ');

const PREVIEW_CSP = [
  "default-src 'self' data: blob:",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline' data: http: https:",
  "img-src 'self' data: blob: http: https:",
  "font-src 'self' data: http: https:",
  "media-src 'self' data: blob: http: https:",
  "frame-src 'self' data: blob:",
  "object-src 'none'",
  "connect-src 'self' data: blob: https: http:",
  "worker-src 'self' blob:",
  "base-uri 'self'",
  "form-action 'none'",
  `frame-ancestors ${FRAME_ANCESTORS}`,
].join('; ');

const db = openDb(path.join(dataDir, 'jobs.db'));
resetStale(db);
const runner = createRunner({ db, dataDir, log: (...a) => console.log(...a) });

function publicJob(job, { withManifest = false } = {}) {
  if (!job) return null;
  const out = {
    id: job.id,
    url: job.url,
    viewports: job.viewports || [],
    status: job.status,
    stage: job.stage,
    progress: job.progress,
    error: job.error || null,
    title: job.title || null,
    finalUrl: job.final_url || null,
    stats: job.stats || null,
    mode: job.mode || 'static',
    createdAt: job.created_at,
    updatedAt: job.updated_at,
    finishedAt: job.finished_at || null,
  };
  if (withManifest) {
    out.manifest = job.manifest || null;
    if (!out.manifest && job.status === 'done') {
      try {
        const raw = fs.readFileSync(path.join(dataDir, 'jobs', job.id, 'manifest.json'), 'utf8');
        out.manifest = JSON.parse(raw);
      } catch {
        out.manifest = null;
      }
    }
  }
  return out;
}

function jobDir(id) {
  return path.join(dataDir, 'jobs', id);
}

const app = express();
app.disable('x-powered-by');
app.use('/api', (req, res, next) => {
  const origin = req.get('origin');
  const allowed = CORS_ORIGIN
    ? CORS_ORIGIN.split(',').map((s) => s.trim()).includes(origin)
    : origin && /^https:\/\/[a-z0-9-]+\.vercel\.app$|^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(origin);
  if (allowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});
app.use('/__api', express.raw({ type: '*/*', limit: '8mb' }));
app.use(express.json({ limit: '100kb' }));

app.get('/api/health', (req, res) => {
  res.json({ ok: true, pending: runner.pending });
});

app.get('/api/jobs', (req, res) => {
  const jobs = listJobs(db, 60).map((j) => publicJob(j));
  res.json({ jobs });
});

app.post('/api/jobs', async (req, res) => {
  let raw = String(req.body?.url || '').trim();
  if (!raw) return res.status(400).json({ error: 'url is required' });
  if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
    raw = u.toString();
  } catch {
    return res.status(400).json({ error: 'not a valid URL' });
  }
  try {
    await assertPublicUrl(raw);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  const viewports = normalizeViewportList(req.body?.viewports);
  const mode = req.body?.mode === 'live' ? 'live' : 'static';
  const headers = sanitizeHeaders(req.body?.headers);
  const cookies = sanitizeCookies(req.body?.cookies);
  const id = crypto.randomUUID();
  insertJob(db, { id, url: raw, viewports, mode, headers, cookies });
  runner.enqueue(id);
  res.status(201).json(publicJob(getJob(db, id)));
});

app.get('/api/jobs/:id', (req, res) => {
  const job = getJob(db, req.params.id);
  if (!job) return res.status(404).json({ error: 'job not found' });
  res.json(publicJob(job, { withManifest: true }));
});

app.get('/api/jobs/:id/events', (req, res) => {
  const jobId = req.params.id;
  const initial = getJob(db, jobId);
  if (!initial) return res.status(404).end();

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  let last = '';
  const push = (job) => {
    const payload = JSON.stringify(publicJob(job));
    if (payload !== last) {
      last = payload;
      res.write(`event: job\ndata: ${payload}\n\n`);
    }
  };

  push(initial);
  if (initial.status === 'done' || initial.status === 'error') {
    res.end();
    return;
  }

  const timer = setInterval(() => {
    const cur = getJob(db, jobId);
    if (!cur) {
      clearInterval(timer);
      res.end();
      return;
    }
    push(cur);
    if (cur.status === 'done' || cur.status === 'error') {
      clearInterval(timer);
      setTimeout(() => res.end(), 150);
    }
  }, 300);

  req.on('close', () => clearInterval(timer));
});

const moduleCache = new Map();
const MAX_MODULE_CACHE = 600;
const MAX_MODULE_BYTES = 5 * 1024 * 1024;

app.all('/__api/*', async (req, res) => {
  const raw = String(req.params[0] || '');
  let target;
  try {
    target = decodeURIComponent(raw);
    const u = new URL(target);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
    await assertPublicUrl(target);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  try {
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (['host', 'content-length', 'connection', 'origin', 'referer', 'cookie', 'authorization', 'x-api-key'].includes(k.toLowerCase())) continue;
      headers[k] = v;
    }
    headers['access-control-allow-origin'] = '*';
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    let r;
    try {
      const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await req.rawBody;
      r = await fetch(target, { method: req.method, headers, body, signal: controller.signal, redirect: 'follow' });
    } finally {
      clearTimeout(timer);
    }
    const ct = r.headers.get('content-type') || 'application/json';
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 8 * 1024 * 1024) return res.status(413).json({ error: 'upstream too large' });
    res.status(r.status);
    res.setHeader('Content-Type', ct);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(buf);
  } catch (err) {
    return res.status(502).json({ error: err.message });
  }
});

app.get('/__module/*', async (req, res) => {
  const raw = String(req.params[0] || '');
  let target;
  try {
    target = decodeURIComponent(raw);
    const u = new URL(target);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad protocol');
    await assertPublicUrl(target);
  } catch (err) {
    return res.status(400).type('text/javascript').send(`// blocked: ${err.message}`);
  }
  if (!target) return res.status(400).type('text/javascript').send('// missing target');
  const cached = moduleCache.get(target);
  if (cached) {
    res.setHeader('Content-Type', cached.contentType);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('Content-Security-Policy', PREVIEW_CSP);
    return res.send(cached.text);
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    let r;
    try {
      r = await fetch(target, { signal: controller.signal, redirect: 'follow' });
    } finally {
      clearTimeout(timer);
    }
    if (!r.ok) return res.status(502).type('text/javascript').send(`// upstream ${r.status}`);
    const ct = (r.headers.get('content-type') || 'text/javascript').split(';')[0];
    const len = Number(r.headers.get('content-length') || 0);
    if (len > MAX_MODULE_BYTES) return res.status(413).type('text/javascript').send('// module too large');
    const text = await r.text();
    if (text.length > MAX_MODULE_BYTES) return res.status(413).type('text/javascript').send('// module too large');
    const clean = text
      .replace(/\/\/[#@]\s*sourceMappingURL=[^\n]*/g, '')
      .replace(/\/\*[#@]\s*sourceMappingURL=[^*]*\*\//g, '')
      .replace(/(\bfrom\s*|\bimport\s*\()(['"])([^'"]+)\2/g, (whole, pre, q, spec) => {
        if (!spec.startsWith('.') && !spec.startsWith('/')) return whole;
        try {
          const abs = new URL(spec, target);
          return `${pre}${q}/__module/${sha1(abs.toString()).slice(0, 10)}/${encodeURIComponent(abs.toString())}${q}`;
        } catch {
          return whole;
        }
      });
    const entry = { contentType: ct, text: clean };
    if (moduleCache.size >= MAX_MODULE_CACHE) moduleCache.delete(moduleCache.keys().next().value);
    moduleCache.set(target, entry);
    res.setHeader('Content-Type', ct);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.setHeader('Content-Security-Policy', PREVIEW_CSP);
    return res.send(clean);
  } catch (err) {
    return res.status(502).type('text/javascript').send(`// fetch failed: ${err.message}`);
  }
});

app.get('/api/jobs/:id/preview/*', (req, res) => {
  const job = getJob(db, req.params.id);
  if (!job) return res.status(404).type('text/plain').send('job not found');
  if (job.status !== 'done') return res.status(409).type('text/plain').send('job not ready');

  let rel = String(req.params[0] || '');
  try {
    rel = decodeURIComponent(rel);
  } catch {
    return res.status(400).type('text/plain').send('bad path');
  }
  if (!rel || rel.endsWith('/')) rel += 'index.html';
  const distDir = path.resolve(jobDir(job.id), 'dist');
  const filePath = path.resolve(distDir, rel);
  if (filePath !== distDir && !filePath.startsWith(distDir + path.sep)) {
    return res.status(400).type('text/plain').send('bad path');
  }
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    const mapped = resolveFromAssetIndex(job, '/' + rel, req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '', rel);
    if (mapped) {
      res.locals.job = job;
      return sendPreview(res, mapped);
    }
    return res.status(404).type('text/plain').send('not found');
  }
  if (stat.isDirectory()) {
    const idx = path.join(filePath, 'index.html');
    if (fs.existsSync(idx)) return sendPreview(res, idx);
    return res.status(404).type('text/plain').send('not found');
  }
  res.locals.job = job;
  return sendPreview(res, filePath);
});

app.get('/api/jobs/:id/preview', (req, res) => {
  res.redirect(302, `/api/jobs/${encodeURIComponent(req.params.id)}/preview/`);
});

function sendPreview(res, filePath) {
  let ct = contentTypeForFile(filePath);
  if (/^(text\/|image\/svg)/.test(ct)) ct += '; charset=utf-8';
  res.setHeader('Content-Type', ct);
  res.setHeader('Content-Security-Policy', res.locals.job?.mode === 'live' ? PREVIEW_CSP : PREVIEW_CSP_STATIC);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  if (res.locals.job?.id && filePath.endsWith('index.html')) {
    res.setHeader('Set-Cookie', `clone_job=${encodeURIComponent(res.locals.job.id)}; Path=/; SameSite=Lax`);
  }
  res.sendFile(filePath);
}

app.get('/api/jobs/:id/shots/:name', (req, res) => {
  const job = getJob(db, req.params.id);
  if (!job) return res.status(404).end();
  const name = String(req.params.name || '');
  if (!/^[a-z0-9_-]+\.png$/i.test(name)) return res.status(400).end();
  const filePath = path.join(jobDir(job.id), 'shots', name);
  if (!fs.existsSync(filePath)) return res.status(404).end();
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(filePath);
});

app.get('/api/jobs/:id/download', (req, res) => {
  const job = getJob(db, req.params.id);
  if (!job) return res.status(404).json({ error: 'job not found' });
  if (job.status !== 'done') return res.status(409).json({ error: 'job not ready' });
  const zipPath = path.join(jobDir(job.id), 'bundle.zip');
  if (!fs.existsSync(zipPath)) return res.status(404).json({ error: 'bundle missing' });
  const hostName = (() => {
    try {
      return new URL(job.url).hostname.replace(/[^a-z0-9.-]/gi, '_');
    } catch {
      return 'site';
    }
  })();
  res.download(zipPath, `clone-${hostName}-${job.id.slice(0, 6)}.zip`);
});

app.delete('/api/jobs/:id', async (req, res) => {
  const job = getJob(db, req.params.id);
  if (!job) return res.status(404).json({ error: 'job not found' });
  if (job.status === 'queued' || job.status === 'running') {
    return res.status(409).json({ error: 'job is still active' });
  }
  deleteJobRow(db, job.id);
  await fsp.rm(jobDir(job.id), { recursive: true, force: true }).catch(() => {});
  res.json({ ok: true });
});

app.use(express.static(publicDir, { index: 'index.html' }));

const assetIndexCache = new Map();
function getAssetIndex(jobId) {
  if (assetIndexCache.has(jobId)) return assetIndexCache.get(jobId);
  try {
    const raw = fs.readFileSync(path.join(jobDir(jobId), 'dist', 'assets', 'asset-index.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (assetIndexCache.size > 50) assetIndexCache.delete(assetIndexCache.keys().next().value);
    assetIndexCache.set(jobId, parsed);
    return parsed;
  } catch {
    return null;
  }
}

function resolveFromAssetIndex(job, reqPath, query = '', rawTail = '') {
  const idx = getAssetIndex(job.id);
  if (!idx) return null;
  const distDir = path.resolve(jobDir(job.id), 'dist');
  const keys = [reqPath + query, reqPath];
  const tail = (rawTail || reqPath).replace(/^\/+/, '');
  try {
    const base = new URL(job.final_url || job.url);
    const p = base.pathname || '/';
    const pageDir = p.endsWith('/') ? p : p.slice(0, p.lastIndexOf('/') + 1);
    const sub = pageDir + tail;
    keys.push(base.origin + sub + query, base.origin + sub, sub + query, sub);
    keys.push(base.origin + '/' + tail + query, base.origin + '/' + tail);
  } catch {}
  for (const k of keys) {
    const rel = idx[k];
    if (!rel) continue;
    const target = path.resolve(distDir, rel);
    if (target.startsWith(distDir + path.sep) && fs.existsSync(target) && fs.statSync(target).isFile()) {
      return target;
    }
  }
  return null;
}

app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  const ref = req.get('referer') || '';
  const m = ref.match(/\/api\/jobs\/([0-9a-f-]+)\/preview\//i);
  const cm = (req.get('cookie') || '').match(/(?:^|;\s*)clone_job=([0-9a-f-]+)/i);
  const jobId = (m && m[1]) || (cm && cm[1]);
  if (!jobId) return next();
  const job = getJob(db, jobId);
  if (!job || job.status !== 'done') return next();
  const distDir = path.resolve(jobDir(job.id), 'dist');
  let rel = '';
  try {
    rel = decodeURIComponent(req.path).replace(/^\/+/, '');
  } catch {
    return next();
  }
  const direct = path.resolve(distDir, rel);
  if ((direct === distDir || direct.startsWith(distDir + path.sep)) && fs.existsSync(direct) && fs.statSync(direct).isFile()) {
    res.locals.job = job;
    return sendPreview(res, direct);
  }
  const query = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
  const target = resolveFromAssetIndex(job, req.path, query, rel);
  if (target) {
    res.locals.job = job;
    return sendPreview(res, target);
  }
  return next();
});

app.use((req, res) => {
  res.status(404).json({ error: 'not found' });
});

app.listen(port, host, () => {
  console.log(`CloneKit running at http://${host}:${port}`);
  console.log(`Data dir: ${dataDir}`);
});
