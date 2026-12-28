import fs from 'node:fs/promises';
import { chromium } from 'playwright';
import { normalizeColor } from '../public/js/tools.js';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:4173';
const results = [];
const ok = (name, cond, extra = '') => {
  results.push({ name, pass: !!cond, extra });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
};

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({
  viewport: { width: 1280, height: 1400 },
  acceptDownloads: true,
});
const page = await context.newPage();
const consoleErrors = [];
page.on('console', (m) => {
  if (m.type() === 'error') consoleErrors.push(m.text());
});
page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));

try {
  await page.goto(BASE, { waitUntil: 'networkidle' });

  // 1. Title, health, history, theme tokens & yellow CTA contrast
  ok('UI title', (await page.title()).includes('CloneKit'));
  ok('health pill ok', (await page.textContent('#health')).includes('api'));
  ok('history renders', (await page.locator('#history').textContent()).length > 0);

  const lightTokens = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    const btn = getComputedStyle(document.getElementById('clone-btn'));
    return {
      theme: document.documentElement.getAttribute('data-theme'),
      bgPrimary: cs.getPropertyValue('--bg-primary').trim().toUpperCase(),
      yellow: cs.getPropertyValue('--yellow').trim().toUpperCase(),
      chocolate: cs.getPropertyValue('--chocolate').trim().toUpperCase(),
      ctaBg: btn.backgroundColor,
      ctaColor: btn.color,
    };
  });
  ok(
    'light theme tokens & yellow CTA contrast',
    lightTokens.theme === 'light' &&
      lightTokens.bgPrimary === '#F5E8BD' &&
      lightTokens.yellow === '#F4C542' &&
      lightTokens.chocolate === '#382416' &&
      lightTokens.ctaBg === 'rgb(244, 197, 66)' &&
      lightTokens.ctaColor === 'rgb(56, 36, 22)',
    JSON.stringify(lightTokens)
  );

  await page.click('#theme-toggle');
  const darkTokens = await page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    const btn = getComputedStyle(document.getElementById('clone-btn'));
    return {
      theme: document.documentElement.getAttribute('data-theme'),
      bgPrimary: cs.getPropertyValue('--bg-primary').trim().toUpperCase(),
      bgSecondary: cs.getPropertyValue('--bg-secondary').trim().toUpperCase(),
      text: cs.getPropertyValue('--text').trim().toUpperCase(),
      yellow: cs.getPropertyValue('--yellow').trim().toUpperCase(),
      ctaBg: btn.backgroundColor,
      ctaColor: btn.color,
      pressed: document.getElementById('theme-toggle')?.getAttribute('aria-pressed'),
    };
  });
  ok(
    'dark theme toggle, tokens & CTA contrast',
    darkTokens.theme === 'dark' &&
      darkTokens.bgPrimary === '#211910' &&
      darkTokens.bgSecondary === '#302419' &&
      darkTokens.text === '#F8EBCB' &&
      darkTokens.yellow === '#F4C542' &&
      darkTokens.ctaBg === 'rgb(244, 197, 66)' &&
      darkTokens.ctaColor === 'rgb(56, 36, 22)' &&
      darkTokens.pressed === 'true',
    JSON.stringify(darkTokens)
  );
  const lockTagDark = await page.evaluate(() => {
    const lt = getComputedStyle(document.querySelector('details.advanced .lock-tag'));
    return { bg: lt.backgroundColor, color: lt.color };
  });
  ok(
    'dark mode .lock-tag preserves light background & dark ink',
    lockTagDark.bg === 'rgb(255, 248, 231)' && lockTagDark.color === 'rgb(56, 36, 22)',
    JSON.stringify(lockTagDark)
  );
  ok(
    'normalizeColor rejects CSS injection payloads',
    normalizeColor('rgb(0; background-image: url(x))') === null
  );
  await page.click('#theme-toggle'); // restore light mode

  // 2. Custom pixel-art bee SVGs, honeycomb SVG, zero Unicode emojis in UI chrome
  const svgChecks = await page.evaluate(() => {
    const fav = document.querySelector('link[rel="icon"]')?.getAttribute('href') || '';
    const navBee = document.querySelectorAll('#brand-bee-slot svg.pixel-bee-svg rect').length;
    const heroBee = document.querySelectorAll('#hero-bee svg.pixel-bee-svg rect').length;
    const loaderBee = document.querySelectorAll('#progress-card .working-bee svg.pixel-bee-svg rect').length;
    const footComb = document.querySelectorAll('#foot-comb-slot svg.honeycomb-svg rect').length;
    const stripBg = getComputedStyle(document.querySelector('.foot-honeycomb-strip')).backgroundImage;
    const chromeText = [
      document.querySelector('header')?.innerText || '',
      document.querySelector('.hero')?.innerText || '',
      document.querySelector('footer')?.innerText || '',
    ].join('\n');
    return {
      favOk: fav.startsWith('data:image/svg+xml,') && decodeURIComponent(fav).includes('<svg'),
      navBee,
      heroBee,
      loaderBee,
      footComb,
      stripOk: stripBg.includes('data:image/svg+xml'),
      chromeText,
    };
  });
  ok(
    'pixel-art bee SVGs & honeycomb rendered',
    svgChecks.favOk &&
      svgChecks.navBee > 5 &&
      svgChecks.heroBee > 5 &&
      svgChecks.loaderBee > 5 &&
      svgChecks.footComb > 5 &&
      svgChecks.stripOk,
    `nav=${svgChecks.navBee} loader=${svgChecks.loaderBee} comb=${svgChecks.footComb}`
  );
  ok('zero Unicode emojis in UI chrome', !EMOJI_RE.test(svgChecks.chromeText));

  // 3. Navigation modals, footer modals, Paste/Clear, invalid URL & SSRF validation
  const modalCases = [
    { sel: '.topnav [data-modal="docs"]', title: 'Documentation' },
    { sel: '.topnav [data-modal="changelog"]', title: 'Changelog' },
    { sel: '.topnav [data-modal="examples"]', title: 'Public Examples' },
    { sel: '.foot-links [data-modal="privacy"]', title: 'Privacy' },
    { sel: '.foot-links [data-modal="terms"]', title: 'Terms of Use' },
  ];
  let allModalsOk = true;
  for (const mc of modalCases) {
    await page.click(mc.sel);
    await page.waitForSelector('#modal-backdrop:not(.hidden)', { timeout: 3000 });
    const title = (await page.textContent('#modal-title')).trim();
    const bodyLen = (await page.textContent('#modal-body')).trim().length;
    if (title !== mc.title || bodyLen < 20) allModalsOk = false;
    await page.click('#modal-close');
    await page.waitForSelector('#modal-backdrop', { state: 'hidden', timeout: 3000 });
  }
  ok('nav & footer modals open and close cleanly', allModalsOk);
  const ghHref = await page.getAttribute('.topbar-actions a.nav-github', 'href');
  ok('GitHub repo link points to void4alt/clonekit', ghHref === 'https://github.com/void4alt/clonekit', ghHref || '');

  const pasteVisible = await page.isVisible('#btn-paste');
  const clearVisible = await page.isVisible('#btn-clear');
  await page.fill('#url-input', 'https://clear-check.example');
  await page.click('#btn-clear');
  const clearedVal = await page.inputValue('#url-input');
  ok('Paste & Clear buttons functional', pasteVisible && clearVisible && clearedVal === '');

  await page.fill('#url-input', 'javascript:alert(1)');
  await page.click('#clone-btn');
  await page.waitForTimeout(200);
  const badSchemeErr = (await page.textContent('#form-error')).trim();
  ok('invalid URL scheme blocked in #form-error', badSchemeErr.length > 0, badSchemeErr);

  await page.fill('#url-input', 'http://169.254.169.254/latest');
  await page.click('#clone-btn');
  await page.waitForFunction(() => (document.getElementById('form-error')?.textContent || '').trim().length > 0, { timeout: 5000 });
  const ssrfErr = (await page.textContent('#form-error')).trim();
  ok('SSRF URL blocked in #form-error', /blocked|private|loopback/i.test(ssrfErr), ssrfErr);

  // 4. Live clone of https://example.com -> 5-step progress -> Freshly extracted -> Preview/VP/Compare/Shots/Details
  await page.click('details.advanced summary');
  await page.locator('.chip', { has: page.locator('input[value="tablet"]') }).click();
  await page.fill('#url-input', 'https://example.com');
  await page.click('#clone-btn');

  await page.waitForSelector('#progress-card:not(.hidden)', { timeout: 10000 });
  const stageCount = await page.locator('#stages li[data-step]').count();
  ok('5-step progress card appears', stageCount === 5, `${stageCount} steps`);

  await page.waitForSelector('#result:not(.hidden)', { timeout: 90000 });
  await page.waitForTimeout(1800);

  ok('fresh badge displays Freshly extracted.', (await page.textContent('#fresh-badge')).trim() === 'Freshly extracted.');
  ok('result title', (await page.textContent('#result-title')).includes('Example'));
  ok('download link', (await page.getAttribute('#btn-download', 'href')).includes('/download'));

  const frame = page.frames().find((f) => f.url().includes('/preview/'));
  ok('preview iframe loaded', !!frame, frame?.url() || 'no frame');
  if (frame) {
    const text = await frame.textContent('body').catch(() => '');
    ok('preview iframe has content', text.length > 80 && /domain|documentation/i.test(text), text.trim().replace(/\s+/g, ' ').slice(0, 60));
  }

  // Viewport switcher (Desktop / Tablet / Mobile)
  await page.click('#vp-seg button[data-vp="tablet"]');
  const tabletWidth = await page.evaluate(() => document.getElementById('frame-wrap')?.style.width);
  await page.click('#vp-seg button[data-vp="mobile"]');
  const mobileWidth = await page.evaluate(() => document.getElementById('frame-wrap')?.style.width);
  await page.click('#vp-seg button[data-vp="desktop"]');
  const desktopWidth = await page.evaluate(() => document.getElementById('frame-wrap')?.style.width);
  ok(
    'preview viewport switcher (Desktop/Tablet/Mobile)',
    tabletWidth === '768px' && mobileWidth === '390px' && desktopWidth === '100%',
    `${desktopWidth}/${tabletWidth}/${mobileWidth}`
  );

  // Compare mode
  await page.click('#btn-compare');
  await page.waitForSelector('#compare-shot:not(.hidden)', { timeout: 5000 });
  await page.waitForFunction(() => {
    const img = document.getElementById('compare-shot-img');
    return img && img.complete && img.naturalWidth > 0;
  }, { timeout: 10000 }).catch(() => {});
  const compareOk = await page.evaluate(() => {
    const wrap = document.getElementById('compare-wrap');
    const img = document.getElementById('compare-shot-img');
    return wrap?.classList.contains('split') && img?.complete && img?.naturalWidth > 0;
  });
  ok('compare mode displays original capture', compareOk);

  // Desktop overflow check in Split + Compare mode
  const desktopOverflowCompare = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  ok('desktop 1280px no horizontal overflow (split+compare)', desktopOverflowCompare);
  await page.click('#btn-compare'); // return compare to off for clean screenshot later

  // Screenshots tab
  await page.click('.workspace-tab[data-view="shots"]');
  await page.waitForFunction(() => {
    const img = document.querySelector('#shot-img');
    return img && img.complete && img.naturalWidth > 0;
  }, { timeout: 10000 }).catch(() => {});
  const shotOk = await page.evaluate(() => {
    const img = document.querySelector('#shot-img');
    return img.complete && img.naturalWidth > 0;
  });
  ok('shots tab image loads', shotOk);

  // Details & Warnings tab
  await page.click('.workspace-tab[data-view="details"]');
  const sizeText = await page.textContent('#d-size');
  ok('details tab populated', sizeText.length > 0 && sizeText !== '—', sizeText);

  // 5. Split-pane source viewer, file tree, syntax highlighting, copy, download, formatter, asset explorer & 6 inspectors
  await page.click('.workspace-tab[data-view="split"]');
  await page.waitForSelector('#pane-source .code-gutter .code-line-num', { timeout: 15000 });

  const sourceInfo = await page.evaluate(() => {
    const lines = document.querySelectorAll('#pane-source .code-gutter .code-line-num').length;
    const tokens = document.querySelectorAll('#pane-source .code-pre [class*="tok-"]').length;
    const treePaths = [...document.querySelectorAll('#pane-source .file-tree-item')].map((n) => n.dataset.path);
    return { lines, tokens, treePaths };
  });
  ok(
    'split-pane source viewer line numbers, syntax highlighting & file tree',
    sourceInfo.lines > 5 &&
      sourceInfo.tokens > 5 &&
      sourceInfo.treePaths.includes('index.html') &&
      sourceInfo.treePaths.includes('manifest.json') &&
      sourceInfo.treePaths.some((p) => p.endsWith('.css')),
    `lines=${sourceInfo.lines} tokens=${sourceInfo.tokens} files=${sourceInfo.treePaths.length}`
  );

  // Formatter / Minifier / Original
  const origLines = sourceInfo.lines;
  await page.click('#pane-source [data-format="minify"]');
  await page.waitForSelector('#pane-source .code-gutter .code-line-num');
  const minLines = await page.locator('#pane-source .code-gutter .code-line-num').count();
  await page.click('#pane-source [data-format="beautify"]');
  await page.waitForSelector('#pane-source .code-gutter .code-line-num');
  const beauLines = await page.locator('#pane-source .code-gutter .code-line-num').count();
  await page.click('#pane-source [data-format="original"]');
  await page.waitForSelector('#pane-source .code-gutter .code-line-num');
  ok(
    'code formatter & minifier (Minify/Beautify/Original)',
    minLines <= origLines && beauLines >= minLines,
    `orig=${origLines} min=${minLines} beautify=${beauLines}`
  );

  // Word-wrap toggle
  await page.click('#btn-code-wrap');
  await page.waitForFunction(() => {
    const btn = document.getElementById('btn-code-wrap');
    return btn?.classList.contains('active') && getComputedStyle(btn).backgroundColor === 'rgb(244, 197, 66)';
  }, { timeout: 2000 }).catch(() => {});
  const wrapActive = await page.evaluate(() => {
    const btn = document.getElementById('btn-code-wrap');
    return {
      hasActive: btn?.classList.contains('active'),
      bg: btn ? getComputedStyle(btn).backgroundColor : '',
    };
  });
  ok(
    '#btn-code-wrap active state has yellow background',
    wrapActive.hasActive && wrapActive.bg === 'rgb(244, 197, 66)',
    JSON.stringify(wrapActive)
  );
  await page.click('#btn-code-wrap');

  // Copy ("Honey collected!")
  await page.click('#btn-code-copy');
  await page.waitForFunction(
    () => (document.getElementById('btn-code-copy')?.textContent || '').includes('Honey collected!'),
    { timeout: 5000 }
  );
  ok('copy code triggers "Honey collected!" feedback', true);

  // Individual file download
  const [fileDl] = await Promise.all([
    page.waitForEvent('download', { timeout: 5000 }),
    page.click('#btn-code-download'),
  ]);
  ok('individual file download works', fileDl.suggestedFilename() === 'index.html', fileDl.suggestedFilename());

  // Asset Explorer
  await page.click('#pane-source .source-tab[data-quick="assets"]');
  await page.waitForSelector('#pane-source #asset-filter-bar', { timeout: 5000 });
  ok('asset explorer opens', (await page.locator('#pane-source #asset-filter-bar button').count()) >= 4);
  await page.click('#pane-source .source-tab[data-quick="html"]');
  await page.waitForSelector('#pane-source .code-gutter .code-line-num', { timeout: 5000 });

  // 6-tab client-side inspectors
  await page.click('.workspace-tab[data-view="inspectors"]');
  await page.waitForSelector('#pane-inspectors .inspector-tab', { timeout: 10000 });
  const inspTabs = await page.locator('#pane-inspectors .inspector-tab').count();
  const inspResults = [];
  for (const tabId of ['colors', 'fonts', 'images', 'links', 'metadata', 'structure']) {
    await page.click(`#pane-inspectors .inspector-tab[data-inspector="${tabId}"]`);
    const bodyLen = (await page.textContent('#inspector-body')).trim().length;
    inspResults.push(bodyLen > 10);
  }
  ok('6-tab client-side inspectors render', inspTabs === 6 && inspResults.every(Boolean), `${inspTabs} tabs`);

  // Capture desktop result screenshot in clean Split Pane
  await page.click('.workspace-tab[data-view="split"]');
  await fs.mkdir('.tmp', { recursive: true });
  await page.screenshot({ path: '.tmp/ui-result.png', fullPage: false });

  // 6. Mobile 375x812 responsiveness, mobile nav toggle, Compare mode overflow, and reduced-motion check
  await page.setViewportSize({ width: 375, height: 812 });
  await page.waitForTimeout(200);
  const mobileSplitOk = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  await page.click('#btn-compare');
  const mobileCompareOk = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  await page.click('#btn-compare');

  await page.click('#nav-toggle');
  await page.waitForSelector('#mobile-nav:not(.hidden)', { timeout: 3000 });
  const mobileNavOk = await page.evaluate(() => {
    const toggle = document.getElementById('nav-toggle');
    return toggle?.getAttribute('aria-expanded') === 'true' && document.documentElement.scrollWidth <= window.innerWidth;
  });
  await page.click('#nav-toggle');
  await page.waitForSelector('#mobile-nav', { state: 'hidden', timeout: 3000 });

  ok(
    'mobile 375px no overflow (split, compare & mobile nav)',
    mobileSplitOk && mobileCompareOk && mobileNavOk,
    `split=${mobileSplitOk} compare=${mobileCompareOk} nav=${mobileNavOk}`
  );

  // prefers-reduced-motion: reduce
  await page.setViewportSize({ width: 1280, height: 1400 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.click('#hero-bee');
  const reducedMotionOk = await page.evaluate(() => {
    const heroBee = document.getElementById('hero-bee');
    const workBee = document.querySelector('#progress-card .working-bee .pixel-bee-svg');
    const hCs = getComputedStyle(heroBee);
    const wCs = getComputedStyle(workBee);
    return hCs.animationName === 'none' && wCs.animationName === 'none';
  });
  ok('prefers-reduced-motion disables animations', reducedMotionOk);
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // Home reload & screenshot
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForTimeout(600);
  const homeOverflowOk = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  await page.screenshot({ path: '.tmp/ui-home.png', fullPage: false });
  ok('home loads after reload without overflow', (await page.locator('#clone-form').count()) === 1 && homeOverflowOk);

  const fatal = consoleErrors.filter((e) => !/favicon|net::ERR_ABORTED|status of 400/i.test(e));
  ok('no console errors', fatal.length === 0, fatal.slice(0, 3).join(' | '));
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);

