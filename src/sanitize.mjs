import { parseHTML } from 'linkedom';
import { rewriteCss, rewriteInlineStyle } from './css.mjs';
import { resolveUrl, isDataUri, sha1 } from './util.mjs';

const KEEP_RELS = new Set(['stylesheet', 'icon', 'shortcut', 'apple-touch-icon', 'mask-icon']);
const LOCALIZE_LINK_RELS = new Set([
  'icon', 'shortcut', 'apple-touch-icon', 'mask-icon', 'manifest', 'preload', 'prefetch', 'fluid-icon',
]);

function parseSrcset(s) {
  const out = [];
  let i = 0;
  const n = s.length;
  while (i < n) {
    while (i < n && /[\s,]/.test(s[i])) i++;
    if (i >= n) break;
    const start = i;
    while (i < n && !/\s/.test(s[i])) i++;
    let url = s.slice(start, i);
    let trailingComma = false;
    while (url.endsWith(',')) {
      url = url.slice(0, -1);
      trailingComma = true;
    }
    let desc = '';
    if (!trailingComma) {
      while (i < n && /\s/.test(s[i])) i++;
      const ds = i;
      let paren = 0;
      while (i < n && (paren > 0 || s[i] !== ',')) {
        if (s[i] === '(') paren++;
        else if (s[i] === ')') paren--;
        i++;
      }
      desc = s.slice(ds, i).trim();
      if (s[i] === ',') i++;
    }
    if (url) out.push({ url, desc });
  }
  return out;
}

async function localizeValue(raw, baseUrl, store, fromRel = 'index.html', opts = {}) {
  const abs = resolveUrl(raw, baseUrl);
  if (!abs) return null;
  let frag = '';
  try {
    frag = new URL(raw, baseUrl).hash || '';
  } catch {
    frag = '';
  }
  const loc = await store.localize(abs, opts);
  if (!loc) return null;
  if (loc.relPath) return store.relative(loc.relPath, fromRel) + frag;
  if (loc.external) return loc.external + frag;
  return null;
}

async function rewriteSrcsetValue(value, baseUrl, store, opts = {}) {
  const cands = parseSrcset(value || '');
  if (!cands.length) return value;
  const parts = [];
  for (const c of cands) {
    if (isDataUri(c.url)) {
      parts.push(c.url + (c.desc ? ' ' + c.desc : ''));
      continue;
    }
    const next = await localizeValue(c.url, baseUrl, store, 'index.html', opts);
    parts.push((next || c.url) + (c.desc ? ' ' + c.desc : ''));
  }
  return parts.join(', ');
}

export async function sanitizeHtml({ html, baseUrl, store, fallbacks = [], log = () => {}, live = false }) {
  const { document } = parseHTML(html);
  const fbById = new Map(fallbacks.map((f) => [f.id, f]));
  const opts = live ? { allowFallback: false, allowCaptured: true } : {};

  const baseHref = document.querySelector('base[href]')?.getAttribute('href') || '';
  const effBase = (baseHref && resolveUrl(baseHref, baseUrl)) || baseUrl;

  if (!live) {
    for (const el of [...document.querySelectorAll('script, noscript, object, embed, base')]) el.remove();
  } else {
    for (const el of [...document.querySelectorAll('noscript, base')]) el.remove();
  }

  for (const el of [...document.querySelectorAll('meta[http-equiv]')]) {
    const v = (el.getAttribute('http-equiv') || '').toLowerCase();
    if (v === 'content-security-policy' || v === 'refresh') el.remove();
  }

  for (const el of [...document.querySelectorAll('link[rel]')]) {
    const rels = (el.getAttribute('rel') || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (!rels.length) { el.remove(); continue; }
    if (live && rels.includes('serviceworker')) { el.remove(); continue; }
    if (!live && !rels.some((r) => KEEP_RELS.has(r))) el.remove();
  }

  for (const el of [...document.querySelectorAll('*')]) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on')) el.removeAttribute(attr.name);
      else if (name === 'integrity' || name === 'crossorigin' || name === 'nonce' || name === 'ping' || name === 'srcdoc') {
        el.removeAttribute(attr.name);
      }
    }
  }

  log('localizing media fallbacks');

  log('rewriting stylesheets');
  for (const el of [...document.querySelectorAll('link[href]')]) {
    const rels = (el.getAttribute('rel') || '').toLowerCase().split(/\s+/);
    if (!rels.includes('stylesheet')) continue;
    const raw = el.getAttribute('href');
    const abs = resolveUrl(raw, effBase);
    if (!abs) {
      el.remove();
      continue;
    }
    const got = await store.getText(abs);
    if (!got) {
      el.setAttribute('href', abs);
      store.warn(`stylesheet not captured, kept external: ${abs.slice(0, 120)}`);
      continue;
    }
    const cssName = `${sha1(abs).slice(0, 12)}.css`;
    const fromRel = `assets/css/${cssName}`;
    const rewritten = await rewriteCss(got.text, store, fromRel, abs);
    const outRel = await store.writeCss(cssName, rewritten);
    el.setAttribute('href', store.relative(outRel, 'index.html'));
  }

  for (const el of [...document.querySelectorAll('style')]) {
    const css = el.textContent || '';
    if (/url\s*\(|@import/i.test(css)) {
      const rewritten = await rewriteCss(css, store, 'index.html', effBase);
      el.textContent = rewritten;
    }
  }

  log('rewriting URLs in markup');
  const attrPairs = [
    ['img[src]', 'src'],
    ['source[src]', 'src'],
    ['input[type="image"][src]', 'src'],
    ['video[poster]', 'poster'],
    ['video[src]', 'src'],
    ['audio[src]', 'src'],
    ['track[src]', 'src'],
    ['link[href]', 'href'],
  ];
  if (live) {
    attrPairs.push(['iframe[src]', 'src']);
  }
  for (const [sel, attr] of attrPairs) {
    for (const el of [...document.querySelectorAll(sel)]) {
      if (attr === 'href') {
        const rels = (el.getAttribute('rel') || '').toLowerCase().split(/\s+/);
        if (rels.includes('stylesheet') || rels.includes('modulepreload')) continue;
        if (!rels.some((r) => LOCALIZE_LINK_RELS.has(r))) continue;
      }
      const raw = el.getAttribute(attr);
      if (!raw) continue;
      const next = await localizeValue(raw, effBase, store, 'index.html', opts);
      if (next) el.setAttribute(attr, next);
    }
  }

  for (const el of [...document.querySelectorAll('img[srcset], source[srcset]')]) {
    const raw = el.getAttribute('srcset');
    if (!raw) continue;
    el.setAttribute('srcset', await rewriteSrcsetValue(raw, effBase, store, opts));
  }

  for (const el of [...document.querySelectorAll('image, use')]) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name !== 'href' && name !== 'xlink:href') continue;
      const raw = attr.value;
      if (!raw || raw.startsWith('#')) continue;
      const next = await localizeValue(raw, effBase, store, 'index.html', opts);
      if (next) el.setAttribute(attr.name, next);
    }
  }

  for (const el of [...document.querySelectorAll('[style]')]) {
    const raw = el.getAttribute('style');
    if (!raw || !/url\s*\(/i.test(raw)) continue;
    el.setAttribute('style', await rewriteInlineStyle(raw, store, 'index.html', effBase));
  }

  for (const el of [...document.querySelectorAll('[data-clone-fb]')]) {
    const id = el.getAttribute('data-clone-fb');
    el.removeAttribute('data-clone-fb');
    const fb = fbById.get(id);
    if (!fb) continue;
    const relPath = await store.writeFallback(id, fb.buffer);
    const img = document.createElement('img');
    img.setAttribute('src', store.relative(relPath, 'index.html'));
    img.setAttribute('alt', fb.tag ? `[${fb.tag} snapshot]` : 'snapshot');
    img.setAttribute('width', String(fb.width));
    img.setAttribute('height', String(fb.height));
    for (const a of ['class', 'style', 'id']) {
      const v = el.getAttribute(a);
      if (v) img.setAttribute(a, v);
    }
    img.setAttribute('data-cloned-from', fb.tag || 'media');
    el.replaceWith(img);
  }

  let out = document.toString();
  if (!/^<!doctype/i.test(out.trimStart())) out = '<!DOCTYPE html>\n' + out;
  const title = document.querySelector('title')?.textContent || '';
  return { html: out, title };
}
