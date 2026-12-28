import postcss from 'postcss';
import valueParser from 'postcss-value-parser';
import { resolveUrl } from './util.mjs';
import { AssetStore } from './assets.mjs';

const MAX_IMPORT_DEPTH = 4;

function isSkippable(raw) {
  if (!raw) return true;
  const t = raw.trim();
  if (!t || t.startsWith('#')) return true;
  return /^(data|blob|about|javascript|mailto|tel):/i.test(t);
}

async function resolveAssetUrl(store, raw) {
  const localized = await store.localize(raw);
  if (!localized) return null;
  if (localized.external) return localized.external;
  return null;
}

async function rewriteValueUsingStore(value, store, fromRel, cssBaseUrl = store.baseUrl) {
  const parsed = valueParser(value);
  const urlNodes = [];
  parsed.walk((node) => {
    if (node.type === 'function' && node.value.toLowerCase() === 'url') {
      urlNodes.push(node);
    }
  });
  if (!urlNodes.length) return { value, changed: false };
  let changed = false;
  for (const node of urlNodes) {
    const inner = node.nodes.find((n) => n.type === 'string' || n.type === 'word');
    if (!inner) continue;
    const raw = inner.value;
    if (isSkippable(raw)) continue;
    const localized = await store.localize(raw, { baseUrl: cssBaseUrl });
    if (!localized) continue;
    const replacement = localized.relPath
      ? store.relative(localized.relPath, fromRel)
      : localized.external;
    if (replacement && replacement !== raw) {
      inner.type = 'string';
      inner.quote = '"';
      inner.value = replacement;
      changed = true;
    }
  }
  return { value: parsed.toString(), changed };
}

async function resolveImportUrl(store, params, cssBaseUrl = store.baseUrl) {
  const parsed = valueParser(params);
  let raw = null;
  parsed.walk((node) => {
    if (raw) return;
    if (node.type === 'function' && node.value.toLowerCase() === 'url') {
      const inner = node.nodes.find((n) => n.type === 'string' || n.type === 'word');
      if (inner) raw = inner.value;
    } else if (node.type === 'string') {
      raw = node.value;
    }
  });
  if (!raw || isSkippable(raw)) return null;
  const abs = resolveUrl(raw, cssBaseUrl);
  return abs;
}

async function processCssText(text, store, fromRel, cssBaseUrl, depth, visited) {
  let root;
  try {
    root = postcss.parse(text, { from: undefined });
  } catch {
    return fallbackRegexRewrite(text, store, fromRel, cssBaseUrl);
  }

  const jobs = [];
  root.walkDecls((decl) => {
    const val = decl.value;
    if (!val || !/url\s*\(/i.test(val)) return;
    jobs.push(
      rewriteValueUsingStore(val, store, fromRel, cssBaseUrl).then((res) => {
        if (res.changed) decl.value = res.value;
      })
    );
  });
  await Promise.all(jobs);

  if (depth < MAX_IMPORT_DEPTH) {
    const importNodes = [];
    root.walkAtRules('import', (rule) => importNodes.push(rule));
    for (const rule of importNodes) {
      const abs = await resolveImportUrl(store, rule.params, cssBaseUrl);
      if (!abs || visited.has(abs)) {
        rule.remove();
        continue;
      }
      const got = await store.getText(abs);
      if (!got) {
        rule.remove();
        continue;
      }
      visited.add(abs);
      const inner = await processCssText(got.text, store, fromRel, abs, depth + 1, visited);
      try {
        const innerRoot = postcss.parse(inner, { from: undefined });
        rule.replaceWith(...innerRoot.nodes);
      } catch {
        rule.remove();
      }
    }
  } else {
    root.walkAtRules('import', (rule) => rule.remove());
  }

  return root.toString();
}

async function fallbackRegexRewrite(text, store, fromRel, cssBaseUrl = store.baseUrl) {
  const re = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
  const matches = [...text.matchAll(re)];
  if (!matches.length) return text;
  const replacements = new Map();
  for (const m of matches) {
    const raw = m[2];
    if (isSkippable(raw)) continue;
    const localized = await store.localize(raw, { baseUrl: cssBaseUrl });
    if (!localized) continue;
    const next = localized.relPath ? store.relative(localized.relPath, fromRel) : localized.external;
    if (next && next !== raw) replacements.set(raw, next);
  }
  if (!replacements.size) return text;
  return text.replace(re, (whole, q, raw) => (replacements.has(raw) ? `url("${replacements.get(raw)}")` : whole));
}

export async function rewriteCss(text, store, fromRel, cssBaseUrl = store.baseUrl) {
  const visited = new Set();
  return processCssText(text, store, fromRel, cssBaseUrl, 0, visited);
}

export async function rewriteInlineStyle(styleText, store, fromRel, cssBaseUrl = store.baseUrl) {
  if (!styleText || !/url\s*\(/i.test(styleText)) return styleText;
  try {
    const root = postcss.parse(`x{${styleText}}`, { from: undefined });
    const jobs = [];
    root.walkDecls((decl) => {
      if (!/url\s*\(/i.test(decl.value)) return;
      jobs.push(
        rewriteValueUsingStore(decl.value, store, fromRel, cssBaseUrl).then((res) => {
          if (res.changed) decl.value = res.value;
        })
      );
    });
    await Promise.all(jobs);
    const rule = root.first;
    if (!rule || rule.type !== 'rule') return styleText;
    return rule.nodes.map((n) => n.toString()).join('; ');
  } catch {
    return fallbackRegexRewrite(styleText, store, fromRel, cssBaseUrl);
  }
}

export { AssetStore };
