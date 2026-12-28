import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const port = 4199;
const base = `http://127.0.0.1:${port}`;
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'clonekit-smoke-'));

let pass = 0;
let fail = 0;
function ok(name, cond, extra = '') {
  if (cond) pass++;
  else fail++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
}

async function waitHealth() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return true;
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

function runCli(args) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, ['src/cli.mjs', ...args], { cwd: root });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ code, out }));
    p.on('error', reject);
  });
}

try {
  console.log('CLI check');
  const cli = await runCli(['https://example.com', '--out', path.join(tmp, 'cli'), '--viewports', 'desktop', '--quiet']);
  ok('CLI exit code', cli.code === 0, cli.out.trim().split('\n').pop());
  const cliHtml = await fs.readFile(path.join(tmp, 'cli', 'dist', 'index.html'), 'utf8');
  ok('CLI wrote index.html', cliHtml.includes('<!DOCTYPE html>'));
  const cliZip = await fs.stat(path.join(tmp, 'cli', 'bundle.zip'));
  ok('CLI wrote zip', cliZip.size > 200, `${cliZip.size} B`);

  console.log('\nServer check');
  const server = spawn(process.execPath, ['src/server.mjs'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), CLONE_DATA_DIR: path.join(tmp, 'data') },
    stdio: 'ignore',
  });
  try {
    ok('server healthy', await waitHealth());

    const ssrf = await fetch(`${base}/api/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://169.254.169.254/latest' }),
    });
    ok('SSRF blocked', ssrf.status === 400, (await ssrf.json()).error);

    const create = await fetch(`${base}/api/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://www.wikipedia.org', viewports: ['desktop', 'mobile'] }),
    });
    ok('job created', create.status === 201);
    const job = await create.json();

    let done = null;
    for (let i = 0; i < 90; i++) {
      const r = await fetch(`${base}/api/jobs/${job.id}`);
      done = await r.json();
      if (done.status === 'done' || done.status === 'error') break;
      await new Promise((r) => setTimeout(r, 500));
    }
    ok('job completed', done?.status === 'done', done?.error || `${done?.stats?.assets} assets`);

    if (done?.status === 'done') {
      const prev = await fetch(`${base}/api/jobs/${job.id}/preview/`);
      ok('preview 200', prev.status === 200);
      ok('static preview CSP blocks scripts', /script-src 'none'/.test(prev.headers.get('content-security-policy') || ''));
      const html = await prev.text();
      ok('preview has localized assets', html.includes('assets/img/'), `${done.stats.assets} assets`);
      ok('preview has no scripts', !/<script\b/i.test(html));

      const shot = await fetch(`${base}/api/jobs/${job.id}/shots/desktop.png`);
      ok('desktop shot served', shot.status === 200 && Number(shot.headers.get('content-length')) > 1000);

      const dl = await fetch(`${base}/api/jobs/${job.id}/download`);
      const zip = Buffer.from(await dl.arrayBuffer());
      ok('zip download served', dl.status === 200 && zip.length > 1000 && zip.subarray(0, 2).toString() === 'PK');

      const del = await fetch(`${base}/api/jobs/${job.id}`, { method: 'DELETE' });
      ok('job deletion', del.status === 200);
    }

    const liveCreate = await fetch(`${base}/api/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        url: 'https://threejs.org/examples/webgl_animation_keyframes.html',
        viewports: ['desktop'],
        mode: 'live',
      }),
    });
    ok('live job created', liveCreate.status === 201);
    const liveJob = await liveCreate.json();
    let liveDone = null;
    for (let i = 0; i < 240; i++) {
      const r = await fetch(`${base}/api/jobs/${liveJob.id}`);
      liveDone = await r.json();
      if (liveDone.status === 'done' || liveDone.status === 'error') break;
      await new Promise((r) => setTimeout(r, 500));
    }
    ok('live job completed', liveDone?.status === 'done', JSON.stringify(liveDone?.error || liveDone?.stats || liveDone || {}));
    if (liveDone?.status === 'done') {
      const preview = await fetch(`${base}/api/jobs/${liveJob.id}/preview/`);
      const html = await preview.text();
      ok('live preview CSP allows modules', /script-src 'self'/.test(preview.headers.get('content-security-policy') || ''));
      ok('live runtime injected', html.includes('assets/runtime.js'));
      ok('importmap localized', /"three":\s*"\.\/assets\/js\//.test(html));
      const { chromium } = await import('playwright');
      const browser = await chromium.launch({
        headless: true,
        args: ['--use-gl=swiftshader', '--enable-unsafe-swiftshader'],
      });
      try {
        const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
        const errors = [];
        page.on('console', (m) => {
          if (m.type() === 'error') errors.push(m.text());
        });
        page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
        await page.goto(`${base}/api/jobs/${liveJob.id}/preview/`, { waitUntil: 'networkidle', timeout: 30000 });
        await page.waitForTimeout(2500);
        ok('3D canvas rendered', (await page.locator('canvas[data-engine]').count()) >= 1);
        ok('no console errors in live clone', errors.length === 0, errors.slice(0, 2).join(' | '));
      } finally {
        await browser.close();
      }
      await fetch(`${base}/api/jobs/${liveJob.id}`, { method: 'DELETE' });
    }
  } finally {
    server.kill('SIGTERM');
  }
} catch (err) {
  console.error('ERROR', err);
  fail++;
} finally {
  await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
