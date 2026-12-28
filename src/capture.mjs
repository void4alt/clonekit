import { chromium } from 'playwright';
import { assertPublicUrl, isLiteralPrivateHost } from './ssrf.mjs';
import { VIEWPORTS, sleep, stripHash } from './util.mjs';

const WANTED_CT = [
  /^text\/css/i,
  /^font\//i,
  /^image\//i,
  /^application\/font/i,
  /^application\/x-font/i,
  /^application\/vnd\.ms-fontobject/i,
  /^text\/javascript/i,
  /^application\/javascript/i,
  /^application\/x-javascript/i,
  /^application\/json/i,
  /^text\/json/i,
  /^video\/webm/i,
  /^video\/mp4/i,
  /^audio\//i,
  /^application\/wasm/i,
  /^model\//i,
];

const WANTED_EXT_RE = /\.(?:woff2?|ttf|otf|eot|svg|webp|avif|png|jpe?g|gif|ico|wasm|glb|gltf|bin|drc|hdr|exr|ktx2|basis|dds|riv|lottie|glsl|vert|frag|obj|mtl|fbx|mp4|webm|mp3|ogg)(?:$|[?#])/i;

const HTML_CT = /^text\/html/i;
const MAX_CAPTURE_BYTES = 300 * 1024 * 1024;
const MAX_SINGLE_BODY = 40 * 1024 * 1024;
const MAX_MOCK_BYTES = 32 * 1024 * 1024;
const MAX_MOCKS = 600;
const MAX_HTML_DOCS = 40;
const MAX_FALLBACKS = 60;

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function cleanError(err) {
  const msg = String(err?.message || err || 'unknown error');
  return msg.replace(/\s+at\s+.*/s, '').trim();
}

export async function captureSite(url, {
  viewports = ['desktop', 'mobile'],
  log = () => {},
  onStage = () => {},
  headers = null,
  cookies = [],
  live = false,
} = {}) {
  log('validating URL');
  const validated = await assertPublicUrl(url);
  onStage('launching browser', 5);

  const browser = await chromium.launch({ headless: true });
  const result = {
    html: '',
    sourceHtml: '',
    finalUrl: validated,
    title: '',
    captured: new Map(),
    mocks: new Map(),
    htmlDocs: new Map(),
    fallbacks: [],
    shots: {},
    viewports,
    warnings: [],
    live,
  };

  try {
    const primary = VIEWPORTS[viewports[0]] || VIEWPORTS.desktop;
    const contextOptions = {
      viewport: { width: primary.width, height: primary.height },
      deviceScaleFactor: 1,
      userAgent: UA,
      locale: 'en-US',
      bypassCSP: true,
      ignoreHTTPSErrors: true,
      serviceWorkers: 'block',
      javaScriptEnabled: true,
    };
    if (headers && Object.keys(headers).length) contextOptions.extraHTTPHeaders = headers;
    if (Array.isArray(cookies) && cookies.length) {
      const targetUrl = new URL(validated);
      contextOptions.storageState = {
        cookies: cookies
          .filter((c) => c && typeof c.name === 'string' && c.name)
          .map((c) => ({
            name: c.name,
            value: String(c.value ?? ''),
            domain: c.domain || targetUrl.hostname,
            path: c.path || '/',
            httpOnly: Boolean(c.httpOnly),
            secure: c.secure !== false,
            sameSite: 'Lax',
          })),
        origins: [],
      };
    }
    const context = await browser.newContext(contextOptions);
    await context.addInitScript(() => {
      // Allow pausing rAF right before viewport screenshots so active WebGL loops don't starve the compositor.
      const origRaf = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = (cb) => {
        if (window.__clonePauseRaf) return -1;
        return origRaf(cb);
      };
    });

    const page = await context.newPage();
    context.on('page', async (p) => {
      if (p !== page) {
        await p.close().catch(() => {});
      }
    });

    await page.route('**/*', async (route) => {
      const reqUrl = route.request().url();
      if (!/^https?:/i.test(reqUrl)) return route.abort().catch(() => {});
      if (isLiteralPrivateHost(reqUrl)) return route.abort().catch(() => {});
      return route.continue().catch(() => {});
    });

    let capturedBytes = 0;
    let mockBytes = 0;
    let skippedLarge = 0;
    const pending = new Set();

    page.on('response', (res) => {
      const ct = (res.headers()['content-type'] || '').toLowerCase();
      const req = res.request();
      const type = req.resourceType();
      const resUrl = stripHash(res.url());

      if (live && res.ok() && (type === 'xhr' || type === 'fetch' || /json/i.test(ct))) {
        if (result.mocks.size < MAX_MOCKS && mockBytes < MAX_MOCK_BYTES) {
          const binary = Boolean(ct) && !/json|^text\/|javascript|xml|x-www-form-urlencoded|event-stream/i.test(ct);
          const limit = binary ? MAX_SINGLE_BODY : 2 * 1024 * 1024;
          const job = res
            .body()
            .then((body) => {
              if (!body || !body.length || body.length > limit) return;
              if (mockBytes + body.length > MAX_MOCK_BYTES) return;
              const u = new URL(resUrl);
              const key = `${req.method().toUpperCase()} ${u.pathname}${u.search}`;
              const entry = binary
                ? { status: res.status(), contentType: ct, buffer: body, url: resUrl, binary: true }
                : { status: res.status(), contentType: ct, text: body.toString('utf8'), url: resUrl };
              result.mocks.set(key, entry);
              result.mocks.set(`${u.pathname}${u.search}`, entry);
              result.mocks.set(`${req.method().toUpperCase()} ${u.origin}${u.pathname}${u.search}`, entry);
              mockBytes += body.length;
            })
            .catch(() => {})
            .finally(() => pending.delete(job));
          pending.add(job);
        }
      }

      if (live && HTML_CT.test(ct) && !req.isNavigationRequest() && result.htmlDocs.size < MAX_HTML_DOCS) {
        const job = res
          .body()
          .then((body) => {
            if (body && body.length <= MAX_SINGLE_BODY) result.htmlDocs.set(resUrl, body);
          })
          .catch(() => {})
          .finally(() => pending.delete(job));
        pending.add(job);
      }

      if ((!ct || !WANTED_CT.some((re) => re.test(ct))) && !WANTED_EXT_RE.test(resUrl)) return;
      if (result.captured.has(resUrl)) return;
      const job = res
        .body()
        .then((body) => {
          if (!body || !body.length) return;
          if (body.length > MAX_SINGLE_BODY || capturedBytes + body.length > MAX_CAPTURE_BYTES) {
            skippedLarge += 1;
            return;
          }
          capturedBytes += body.length;
          result.captured.set(resUrl, { body, contentType: ct });
        })
        .catch(() => {})
        .finally(() => pending.delete(job));
      pending.add(job);
    });

    page.on('dialog', (d) => d.dismiss().catch(() => {}));

    onStage('navigating', 10);
    let navResp = null;
    try {
      navResp = await page.goto(validated, { waitUntil: 'domcontentloaded', timeout: 40000 });
    } catch (err) {
      throw new Error(`navigation failed: ${cleanError(err)}`);
    }
    result.htmlDocs.delete(stripHash(page.url()));
    if (live && navResp && navResp.ok()) {
      try {
        const rawHtml = await navResp.text();
        if (rawHtml && /<html|<!doctype/i.test(rawHtml)) result.sourceHtml = rawHtml;
      } catch {
        // fall back to serialized DOM below
      }
    }

    onStage('settling network', 20);
    await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
    await Promise.race([page.evaluate(() => document.fonts.ready), sleep(5000)]).catch(() => {});

    let cdpClient = null;
    const captureViaCdp = async (clip, timeoutMs = 6000) => {
      if (!cdpClient) cdpClient = await context.newCDPSession(page);
      const params = { format: 'png' };
      if (clip) params.clip = { ...clip, scale: 1 };
      const res = await Promise.race([
        cdpClient.send('Page.captureScreenshot', params),
        sleep(timeoutMs).then(() => {
          throw new Error('CDP screenshot timeout');
        }),
      ]);
      return res?.data ? Buffer.from(res.data, 'base64') : null;
    };

    onStage('scrolling for lazy content', 30);
    await Promise.race([
      page
        .evaluate(async () => {
          const wait = (ms) => new Promise((r) => setTimeout(r, ms));
          window.scrollTo(0, 0);
          await wait(150);
          const step = Math.max(400, Math.floor(window.innerHeight * 0.85));
          for (let i = 0; i < 80; i++) {
            window.scrollTo(0, i * step);
            await wait(110);
            const h = Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight || 0);
            if (i * step + window.innerHeight >= h) break;
          }
          window.scrollTo(0, 0);
          await wait(350);
        })
        .catch(() => {}),
      sleep(8000),
    ]);

    onStage('collecting network assets', 38);
    await Promise.race([Promise.allSettled([...pending]), sleep(12000)]);
    if (skippedLarge) result.warnings.push(`${skippedLarge} oversized asset(s) skipped`);

    result.finalUrl = page.url();
    result.title = await page.title().catch(() => '');

    if (!live) {
      onStage('snapshotting embedded media', 45);
      const primaryVp = VIEWPORTS[viewports[0]] || VIEWPORTS.desktop;
      const tagged = await page
        .evaluate((max) => {
          const els = [...document.querySelectorAll('canvas, video, iframe')];
          const out = [];
          let n = 0;
          for (const el of els) {
            if (n >= max) break;
            const style = getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden') continue;
            const r = el.getBoundingClientRect();
            if (r.width < 4 || r.height < 4) continue;
            const id = `fb${n++}`;
            el.setAttribute('data-clone-fb', id);
            out.push({ id, tag: el.tagName.toLowerCase() });
          }
          return out;
        }, MAX_FALLBACKS)
        .catch(() => []);

      const fbDeadline = Date.now() + 15000;
      for (const item of tagged) {
        if (Date.now() > fbDeadline) break;
        try {
          const sel = `[data-clone-fb="${item.id}"]`;
          const handle = await page.$(sel);
          if (!handle) continue;
          await Promise.race([
            handle.evaluate((el) => el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' })).catch(() => {}),
            sleep(2500),
          ]);
          await sleep(140);
          const box = await Promise.race([handle.boundingBox(), sleep(2500).then(() => null)]);
          if (!box || box.width < 4 || box.height < 4) continue;
          const vx = Math.max(0, box.x);
          const vy = Math.max(0, box.y);
          const vw = Math.min(primaryVp.width, box.x + box.width) - vx;
          const vh = Math.min(primaryVp.height, box.y + box.height) - vy;
          if (vw < 4 || vh < 4) continue;
          const clip = { x: Math.round(vx), y: Math.round(vy), width: Math.round(vw), height: Math.round(vh) };
          const buffer = await page
            .screenshot({
              clip,
              fullPage: false,
              timeout: 4000,
              animations: 'disabled',
            })
            .catch(() => captureViaCdp(clip, 5000));
          if (!buffer || !buffer.length) continue;
          result.fallbacks.push({
            id: item.id,
            tag: item.tag,
            width: Math.round(box.width),
            height: Math.round(box.height),
            buffer,
          });
        } catch {
          // element could not be snapshotted; it will stay in the DOM as-is
        }
      }
    }

    onStage('capturing rendered DOM', 52);
    await page
      .evaluate(() => {
        // Materialize CSSOM-only <style> rules (e.g. styled-components, Emotion) and document.adoptedStyleSheets.
        for (const el of document.querySelectorAll('style')) {
          if (el.textContent && el.textContent.trim()) continue;
          try {
            const rules = el.sheet?.cssRules;
            if (rules && rules.length) el.textContent = [...rules].map((r) => r.cssText).join('\n');
          } catch {}
        }
        try {
          if (document.adoptedStyleSheets && document.adoptedStyleSheets.length) {
            const css = [...document.adoptedStyleSheets]
              .map((sheet) => [...sheet.cssRules].map((r) => r.cssText).join('\n'))
              .filter(Boolean)
              .join('\n');
            if (css) {
              const s = document.createElement('style');
              s.setAttribute('data-clone-cssom', '1');
              s.textContent = css;
              (document.head || document.documentElement).appendChild(s);
            }
          }
        } catch {}

        for (const el of document.querySelectorAll('*')) {
          const shadow = el.shadowRoot;
          if (!shadow) continue;
          try {
            const adopted = [...(shadow.adoptedStyleSheets || [])]
              .map((sheet) => [...sheet.cssRules].map((r) => r.cssText).join('\n'))
              .join('\n');
            const html = (adopted ? `<style>${adopted}</style>` : '') + shadow.innerHTML;
            const tpl = document.createElement('template');
            tpl.setAttribute('shadowrootmode', shadow.mode || 'open');
            tpl.innerHTML = html;
            el.appendChild(tpl);
          } catch {
            // shadow root cannot be serialized
          }
        }
      })
      .catch(() => {});
    result.html = await page.content();

    onStage('capturing viewport screenshots', 58);
    // Pause new rAF frames so heavy WebGL loops do not starve screenshot capture.
    await Promise.race([
      page.evaluate(() => {
        window.__clonePauseRaf = true;
      }).catch(() => {}),
      sleep(2000),
    ]);
    try {
      for (const vp of viewports) {
        const dims = VIEWPORTS[vp];
        if (!dims) continue;
        try {
          await page.setViewportSize(dims);
          await Promise.race([
            page.evaluate(() => window.scrollTo(0, 0)).catch(() => {}),
            sleep(2000),
          ]);
          await sleep(500);
          const needsFullPage = await Promise.race([
            page.evaluate(() => document.documentElement.scrollHeight > window.innerHeight + 2).catch(() => true),
            sleep(2000).then(() => true),
          ]);
          const shot = needsFullPage
            ? await page
                .screenshot({ fullPage: true, timeout: 6000, animations: 'disabled' })
                .catch(async () => {
                  await sleep(200);
                  return captureViaCdp(undefined, 8000);
                })
            : await captureViaCdp(undefined, 8000).catch(() =>
                page.screenshot({ fullPage: false, timeout: 6000, animations: 'disabled' })
              );
          if (shot && shot.length) result.shots[vp] = shot;
        } catch {
          // screenshot for this viewport unavailable
        }
      }
    } finally {
      if (cdpClient) await cdpClient.detach().catch(() => {});
    }

    await context.close().catch(() => {});
  } finally {
    await browser.close().catch(() => {});
  }

  return result;
}
