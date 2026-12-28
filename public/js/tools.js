// Client-side static analysis tools for CloneKit (DOMParser + CSS inspection)

function clampByte(n) {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function toHex2(n) {
  return clampByte(n).toString(16).padStart(2, '0');
}

function expandShortHex(hex) {
  const clean = hex.toLowerCase();
  if (clean.length === 4) {
    return `#${clean[1]}${clean[1]}${clean[2]}${clean[2]}${clean[3]}${clean[3]}`;
  }
  if (clean.length === 5) {
    return `#${clean[1]}${clean[1]}${clean[2]}${clean[2]}${clean[3]}${clean[3]}${clean[4]}${clean[4]}`;
  }
  return clean;
}

function hslToRgb(h, s, l) {
  const hh = ((h % 360) + 360) % 360;
  const ss = Math.max(0, Math.min(1, s / 100));
  const ll = Math.max(0, Math.min(1, l / 100));
  const c = (1 - Math.abs(2 * ll - 1)) * ss;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = ll - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hh < 60) {
    r = c; g = x; b = 0;
  } else if (hh < 120) {
    r = x; g = c; b = 0;
  } else if (hh < 180) {
    r = 0; g = c; b = x;
  } else if (hh < 240) {
    r = 0; g = x; b = c;
  } else if (hh < 300) {
    r = x; g = 0; b = c;
  } else {
    r = c; g = 0; b = x;
  }
  return [
    Math.round((r + m) * 255),
    Math.round((g + m) * 255),
    Math.round((b + m) * 255),
  ];
}

const NUM_OR_PCT_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)%?$/;
const HUE_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:deg|rad|grad|turn)?$/i;

function parseHueDegrees(token) {
  if (!HUE_RE.test(token)) return NaN;
  const num = parseFloat(token);
  if (!Number.isFinite(num)) return NaN;
  const lower = token.toLowerCase();
  if (lower.endsWith('rad')) return (num * 180) / Math.PI;
  if (lower.endsWith('grad')) return num * 0.9;
  if (lower.endsWith('turn')) return num * 360;
  return num;
}

export function normalizeColor(raw) {
  const val = String(raw || '').trim();
  if (!val || /[;{}:\\"'<>]/.test(val)) return null;

  if (val.startsWith('#')) {
    const expanded = expandShortHex(val);
    if (!/^#[0-9a-f]{6}([0-9a-f]{2})?$/.test(expanded)) return null;
    return {
      key: expanded.slice(0, 7),
      hex: expanded.slice(0, 7).toUpperCase(),
      cssValue: expanded,
    };
  }

  const rgbMatch = val.match(/^rgba?\(\s*([0-9.%+\-\s,/]+)\s*\)$/i);
  if (rgbMatch) {
    const parts = rgbMatch[1].replace(/\//g, ' ').split(/[\s,]+/).filter(Boolean);
    if (parts.length !== 3 && parts.length !== 4) return null;
    if (!parts.every((p) => NUM_OR_PCT_RE.test(p))) return null;
    const parseChan = (p) => (p.endsWith('%') ? (parseFloat(p) / 100) * 255 : parseFloat(p));
    const r = parseChan(parts[0]);
    const g = parseChan(parts[1]);
    const b = parseChan(parts[2]);
    const alpha = parts.length === 4 ? (parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3])) : null;
    if (![r, g, b].every((n) => Number.isFinite(n))) return null;
    if (alpha !== null && !Number.isFinite(alpha)) return null;
    const hex = `#${toHex2(r)}${toHex2(g)}${toHex2(b)}`;
    const cssValue = alpha !== null
      ? `rgba(${clampByte(r)}, ${clampByte(g)}, ${clampByte(b)}, ${Math.max(0, Math.min(1, alpha))})`
      : `rgb(${clampByte(r)}, ${clampByte(g)}, ${clampByte(b)})`;
    return {
      key: hex,
      hex: hex.toUpperCase(),
      cssValue,
    };
  }

  const hslMatch = val.match(/^hsla?\(\s*([0-9.%+\-\s,/a-zA-Z]+)\s*\)$/i);
  if (hslMatch) {
    const parts = hslMatch[1].replace(/\//g, ' ').split(/[\s,]+/).filter(Boolean);
    if (parts.length !== 3 && parts.length !== 4) return null;
    const h = parseHueDegrees(parts[0]);
    if (!NUM_OR_PCT_RE.test(parts[1]) || !NUM_OR_PCT_RE.test(parts[2])) return null;
    const s = parseFloat(parts[1]);
    const l = parseFloat(parts[2]);
    if (parts.length === 4 && (!NUM_OR_PCT_RE.test(parts[3]) || !Number.isFinite(parseFloat(parts[3])))) {
      return null;
    }
    if (![h, s, l].every((n) => Number.isFinite(n))) return null;
    const [r, g, b] = hslToRgb(h, s, l);
    const hex = `#${toHex2(r)}${toHex2(g)}${toHex2(b)}`;
    const alpha = parts.length === 4 ? (parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3])) : null;
    const cssValue = alpha !== null
      ? `rgba(${clampByte(r)}, ${clampByte(g)}, ${clampByte(b)}, ${Math.max(0, Math.min(1, alpha))})`
      : hex;
    return {
      key: hex,
      hex: hex.toUpperCase(),
      cssValue,
    };
  }

  return null;
}

function stripCssComments(css) {
  return String(css || '').replace(/\/\*[\s\S]*?\*\//g, '');
}

function extractColorsFromText(cssText, sourceLabel, colorMap) {
  const clean = stripCssComments(cssText);

  const record = (rawColor, varName = null) => {
    const norm = normalizeColor(rawColor);
    if (!norm) return;
    let item = colorMap.get(norm.key);
    if (!item) {
      item = {
        key: norm.key,
        hex: norm.hex,
        value: norm.cssValue,
        count: 0,
        varNames: [],
        sources: [],
      };
      colorMap.set(norm.key, item);
    }
    item.count += 1;
    if (varName && !item.varNames.includes(varName)) {
      item.varNames.push(varName);
    }
    if (sourceLabel && !item.sources.includes(sourceLabel) && item.sources.length < 5) {
      item.sources.push(sourceLabel);
    }
  };

  // Capture CSS custom properties defining colors first
  const varColorRe = /(--[a-zA-Z0-9_-]+)\s*:\s*([^;{}]+)(?:;|(?=\})|$)/g;
  let vm;
  while ((vm = varColorRe.exec(clean))) {
    const varName = vm[1];
    const rhs = vm[2];
    const innerRe = /(#[0-9a-fA-F]{3,8}\b|rgba?\([^)]+\)|hsla?\([^)]+\))/gi;
    let im;
    while ((im = innerRe.exec(rhs))) {
      record(im[1], varName);
    }
  }

  // Capture all color literals across rules (skipping --var lines already recorded? No, record all then avoid double-counting var declarations)
  const withoutVarDecls = clean.replace(/--[a-zA-Z0-9_-]+\s*:\s*[^;{}]+/g, '');
  // Ignore URL fragments like url(#gradient) by removing url(...) before hex matching
  const withoutUrls = withoutVarDecls.replace(/url\(\s*(['"]?)[^'")]+?\1\s*\)/gi, '');
  const colorRe = /(#[0-9a-fA-F]{3,8}\b|rgba?\([^)]+\)|hsla?\([^)]+\))/gi;
  let m;
  while ((m = colorRe.exec(withoutUrls))) {
    record(m[1], null);
  }
}

function parseFontFacesAndFamilies(cssText, fontFaces, familyCounts) {
  const clean = stripCssComments(cssText);

  // @font-face blocks
  const ffRe = /@font-face\s*\{([^}]*)\}/gi;
  let m;
  while ((m = ffRe.exec(clean))) {
    const body = m[1];
    const famMatch = body.match(/font-family\s*:\s*([^;]+)/i);
    const weightMatch = body.match(/font-weight\s*:\s*([^;]+)/i);
    const styleMatch = body.match(/font-style\s*:\s*([^;]+)/i);
    const srcMatch = body.match(/src\s*:\s*([^;]+)/i);
    const family = famMatch ? famMatch[1].replace(/['"]/g, '').trim() : '(unnamed)';
    fontFaces.push({
      family,
      weight: weightMatch ? weightMatch[1].trim() : 'normal',
      style: styleMatch ? styleMatch[1].trim() : 'normal',
      src: srcMatch ? srcMatch[1].trim().slice(0, 140) : '',
    });
  }

  // font-family declarations (excluding inside @font-face if possible, or counting all cleanly)
  const withoutFF = clean.replace(/@font-face\s*\{[^}]*\}/gi, '');
  const declRe = /font-family\s*:\s*([^;{}]+)/gi;
  while ((m = declRe.exec(withoutFF))) {
    const rawList = m[1].split(',');
    for (const part of rawList) {
      const cleanedName = part.replace(/!important/gi, '').replace(/['"]/g, '').trim();
      if (!cleanedName || cleanedName.startsWith('var(')) continue;
      familyCounts.set(cleanedName, (familyCounts.get(cleanedName) || 0) + 1);
    }
  }
}

function analyzeCssStructure(cssText, mediaCounts, customPropsMap) {
  const clean = stripCssComments(cssText);

  // Count CSS custom property declarations (--foo: bar)
  const propRe = /(--[a-zA-Z0-9_-]+)\s*:\s*([^;{}]+)/g;
  let m;
  while ((m = propRe.exec(clean))) {
    const name = m[1];
    const val = m[2].trim().slice(0, 120);
    const prev = customPropsMap.get(name);
    if (prev) {
      prev.count += 1;
    } else {
      customPropsMap.set(name, { name, value: val, count: 1 });
    }
  }

  // @media queries
  const mediaRe = /@media\s*([^{]+)\{/gi;
  while ((m = mediaRe.exec(clean))) {
    const q = m[1].replace(/\s+/g, ' ').trim();
    if (q) mediaCounts.set(q, (mediaCounts.get(q) || 0) + 1);
  }

  // Approximate selector count (split comma-separated selectors on non-@ rule blocks)
  let selectorCount = 0;
  let depth = 0;
  let buf = '';
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === '{') {
      const header = buf.trim();
      if (header && !header.startsWith('@')) {
        selectorCount += header.split(',').filter((s) => s.trim()).length;
      }
      buf = '';
      depth += 1;
    } else if (ch === '}') {
      buf = '';
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 || buf.startsWith('@media') || buf.startsWith('@supports')) {
      buf += ch;
    } else if (ch === ';') {
      buf = '';
    }
  }
  return selectorCount;
}

export function analyzeClone({ html = '', cssFiles = [], manifest = null, entries = [] } = {}) {
  const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');

  const hasVirtualInlineStyles = cssFiles.some((f) => String(f.path || '').startsWith('virtual/inline-style-'));
  const allCssSources = cssFiles.map((f) => ({ path: f.path || 'stylesheet.css', text: String(f.text || '') }));

  if (!hasVirtualInlineStyles) {
    let idx = 0;
    for (const styleEl of doc.querySelectorAll('style')) {
      const text = styleEl.textContent || '';
      if (text.trim()) {
        idx += 1;
        allCssSources.push({ path: `inline-<style>-${idx}`, text });
      }
    }
  }

  // 1. Colors
  const colorMap = new Map();
  for (const src of allCssSources) {
    extractColorsFromText(src.text, src.path, colorMap);
  }
  for (const el of doc.querySelectorAll('[style]')) {
    const inlineStyle = el.getAttribute('style') || '';
    if (inlineStyle.trim()) {
      extractColorsFromText(inlineStyle, '[style] attr', colorMap);
    }
  }
  const colors = [...colorMap.values()].sort((a, b) => b.count - a.count || a.hex.localeCompare(b.hex));

  // 2. Fonts
  const fontFaces = [];
  const familyCounts = new Map();
  for (const src of allCssSources) {
    parseFontFacesAndFamilies(src.text, fontFaces, familyCounts);
  }
  for (const el of doc.querySelectorAll('[style*="font-family"]')) {
    parseFontFacesAndFamilies(el.getAttribute('style') || '', fontFaces, familyCounts);
  }
  const ffSet = new Set(fontFaces.map((f) => f.family.toLowerCase()));
  const families = [...familyCounts.entries()]
    .map(([name, count]) => ({
      name,
      count,
      isFontFace: ffSet.has(name.toLowerCase()),
    }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const fontAssets = entries
    .filter((e) => e.category === 'fonts')
    .map((e) => ({ path: e.path, name: e.name, ext: e.ext, size: e.size || 0 }));

  // 3. Images & Media
  const imgEls = [...doc.querySelectorAll('img')];
  const svgEls = [...doc.querySelectorAll('svg')];
  const pictureEls = [...doc.querySelectorAll('picture')];
  const videoEls = [...doc.querySelectorAll('video')];
  const fallbackEls = [...doc.querySelectorAll('[data-cloned-from]')];

  let missingAltCount = 0;
  const imageItems = [];
  for (const img of imgEls) {
    const src = img.getAttribute('src') || img.getAttribute('data-src') || '';
    const alt = img.getAttribute('alt');
    const hasAlt = alt !== null;
    if (!hasAlt || !alt.trim()) missingAltCount += 1;
    imageItems.push({
      kind: img.hasAttribute('data-cloned-from') ? 'fallback' : 'img',
      src,
      alt: alt ?? '',
      hasAlt,
      width: img.getAttribute('width') || '',
      height: img.getAttribute('height') || '',
      clonedFrom: img.getAttribute('data-cloned-from') || '',
    });
  }
  for (const vid of videoEls) {
    imageItems.push({
      kind: 'video',
      src: vid.getAttribute('src') || vid.getAttribute('poster') || '',
      alt: '',
      hasAlt: true,
      width: vid.getAttribute('width') || '',
      height: vid.getAttribute('height') || '',
      clonedFrom: vid.getAttribute('data-cloned-from') || '',
    });
  }

  const images = {
    totalImgs: imgEls.length,
    missingAltCount,
    svgCount: svgEls.length,
    pictureCount: pictureEls.length,
    videoCount: videoEls.length,
    fallbackCount: fallbackEls.length,
    items: imageItems,
  };

  // 4. Links & Navigation
  let baseUrl = null;
  try {
    const rawBase = manifest?.finalUrl || manifest?.url;
    if (rawBase) baseUrl = new URL(rawBase);
  } catch {
    baseUrl = null;
  }

  const linkCounts = { internal: 0, external: 0, anchor: 0, mailtoTel: 0, other: 0, missingNoopener: 0 };
  const linkItems = [];
  for (const a of doc.querySelectorAll('a')) {
    const href = (a.getAttribute('href') || '').trim();
    const text = (a.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 100);
    const target = (a.getAttribute('target') || '').trim().toLowerCase();
    const rel = (a.getAttribute('rel') || '').trim().toLowerCase();
    const relTokens = rel.split(/\s+/).filter(Boolean);
    const missingNoopener = target === '_blank' && !relTokens.includes('noopener') && !relTokens.includes('noreferrer');
    if (missingNoopener) linkCounts.missingNoopener += 1;

    let kind = 'other';
    if (!href || href.startsWith('#')) {
      kind = 'anchor';
      linkCounts.anchor += 1;
    } else if (/^(mailto:|tel:)/i.test(href)) {
      kind = 'mailtoTel';
      linkCounts.mailtoTel += 1;
    } else if (/^https?:\/\//i.test(href)) {
      try {
        const u = new URL(href);
        if (baseUrl && u.origin === baseUrl.origin) {
          kind = 'internal';
          linkCounts.internal += 1;
        } else {
          kind = 'external';
          linkCounts.external += 1;
        }
      } catch {
        kind = 'other';
        linkCounts.other += 1;
      }
    } else if (!/^[a-z][a-z0-9+.-]*:/i.test(href)) {
      kind = 'internal';
      linkCounts.internal += 1;
    } else {
      linkCounts.other += 1;
    }

    linkItems.push({
      href: href || '(empty)',
      text: text || '(no text)',
      kind,
      target,
      missingNoopener,
    });
  }

  const links = {
    total: linkItems.length,
    counts: linkCounts,
    items: linkItems,
  };

  // 5. Metadata & SEO
  const getMeta = (sel, attr = 'content') => doc.querySelector(sel)?.getAttribute(attr)?.trim() || '';
  const charsetEl = doc.querySelector('meta[charset]');
  const charset = charsetEl
    ? (charsetEl.getAttribute('charset') || '').trim()
    : getMeta('meta[http-equiv="Content-Type" i]');

  const ogTags = [];
  const twitterTags = [];
  for (const meta of doc.querySelectorAll('meta')) {
    const prop = (meta.getAttribute('property') || '').trim();
    const name = (meta.getAttribute('name') || '').trim();
    const content = (meta.getAttribute('content') || '').trim();
    if (prop.toLowerCase().startsWith('og:')) {
      ogTags.push({ key: prop, value: content });
    } else if (name.toLowerCase().startsWith('twitter:') || prop.toLowerCase().startsWith('twitter:')) {
      twitterTags.push({ key: name || prop, value: content });
    }
  }

  const headings = [...doc.querySelectorAll('h1, h2, h3, h4, h5, h6')].map((h) => ({
    level: Number(h.tagName.slice(1)),
    text: (h.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 140),
  }));

  const metadata = {
    title: (doc.title || '').trim(),
    description: getMeta('meta[name="description" i]'),
    canonical: getMeta('link[rel="canonical" i]', 'href'),
    charset,
    viewport: getMeta('meta[name="viewport" i]'),
    lang: (doc.documentElement?.getAttribute('lang') || '').trim(),
    ogTags,
    twitterTags,
    headings,
  };

  // 6. DOM & CSS Structure (iterative traversal to avoid recursion limits)
  let totalElements = 0;
  let maxDepth = 0;
  const tagCounts = new Map();
  if (doc.documentElement) {
    const stack = [{ node: doc.documentElement, depth: 1 }];
    while (stack.length) {
      const { node, depth } = stack.pop();
      totalElements += 1;
      if (depth > maxDepth) maxDepth = depth;
      const tag = node.tagName.toLowerCase();
      tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
      const children = node.children;
      for (let i = children.length - 1; i >= 0; i -= 1) {
        stack.push({ node: children[i], depth: depth + 1 });
      }
    }
  }

  const topTags = [...tagCounts.entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 14);

  const mediaCounts = new Map();
  const customPropsMap = new Map();
  let selectorCount = 0;
  for (const src of allCssSources) {
    selectorCount += analyzeCssStructure(src.text, mediaCounts, customPropsMap);
  }

  const mediaQueries = [...mediaCounts.entries()]
    .map(([query, count]) => ({ query, count }))
    .sort((a, b) => b.count - a.count);

  const customProperties = [...customPropsMap.values()]
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const structure = {
    totalElements,
    maxDepth,
    topTags,
    cssFileCount: allCssSources.length,
    selectorCount,
    mediaQueries,
    customProperties,
  };

  return {
    colors,
    fonts: { families, fontFaces, assets: fontAssets },
    images,
    links,
    metadata,
    structure,
  };
}
