// Safe token-based HTML-escaped syntax highlighter, line renderer, and HTML/CSS/JSON formatters

const MAX_AUTO_CHARS = 400 * 1024; // 400 KB
const MAX_AUTO_LINES = 2500;
const MAX_SINGLE_LINE_AUTO = 20000;
const MAX_HIGHLIGHT_CHARS = 900 * 1024; // plain-escape above 900 KB even when "Load full file" is clicked

export function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (ch) => {
    if (ch === '&') return '&amp;';
    if (ch === '<') return '&lt;';
    if (ch === '>') return '&gt;';
    if (ch === '"') return '&quot;';
    return '&#39;';
  });
}

export function detectLang(pathOrLang) {
  const s = String(pathOrLang || '').toLowerCase();
  if (s === 'html' || s === 'htm' || s.endsWith('.html') || s.endsWith('.htm')) return 'html';
  if (s === 'svg' || s === 'xml' || s.endsWith('.svg') || s.endsWith('.xml')) return 'svg';
  if (s === 'css' || s.endsWith('.css')) return 'css';
  if (s === 'json' || s.endsWith('.json')) return 'json';
  if (s === 'js' || s === 'mjs' || s === 'javascript' || s.endsWith('.js') || s.endsWith('.mjs')) return 'js';
  return 'text';
}

function isIdentStart(ch) {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isIdentChar(ch) {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 95 ||
    c === 36 ||
    c === 45
  );
}

function isDigit(ch) {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function pushToken(tokens, type, value) {
  if (!value) return;
  const last = tokens[tokens.length - 1];
  if (last && last.type === type && type !== 'punc') {
    last.value += value;
  } else {
    tokens.push({ type, value });
  }
}

function tokenizeHtml(src) {
  const tokens = [];
  const len = src.length;
  let i = 0;

  while (i < len) {
    if (src[i] === '<') {
      // Comment <!-- ... -->
      if (src.startsWith('<!--', i)) {
        const end = src.indexOf('-->', i + 4);
        const stop = end === -1 ? len : end + 3;
        pushToken(tokens, 'comment', src.slice(i, stop));
        i = stop;
        continue;
      }
      // Doctype / PI
      if (src[i + 1] === '!' || src[i + 1] === '?') {
        const end = src.indexOf('>', i + 2);
        const stop = end === -1 ? len : end + 1;
        pushToken(tokens, 'kw', src.slice(i, stop));
        i = stop;
        continue;
      }
      // Opening or closing tag
      const isClose = src[i + 1] === '/';
      let j = i + (isClose ? 2 : 1);
      while (j < len && /[^\s/>]/.test(src[j])) j += 1;
      const tagName = src.slice(i + (isClose ? 2 : 1), j);
      if (!tagName || !/^[a-zA-Z0-9:-]+$/.test(tagName)) {
        pushToken(tokens, null, src[i]);
        i += 1;
        continue;
      }
      pushToken(tokens, 'punc', isClose ? '</' : '<');
      pushToken(tokens, 'tag', tagName);
      i = j;

      while (i < len) {
        // whitespace inside tag
        if (/\s/.test(src[i])) {
          let ws = i;
          while (ws < len && /\s/.test(src[ws])) ws += 1;
          pushToken(tokens, null, src.slice(i, ws));
          i = ws;
          continue;
        }
        if (src.startsWith('/>', i)) {
          pushToken(tokens, 'punc', '/>');
          i += 2;
          break;
        }
        if (src[i] === '>') {
          pushToken(tokens, 'punc', '>');
          i += 1;
          break;
        }
        // attribute name
        let aEnd = i;
        while (aEnd < len && /[^\s=/>]/.test(src[aEnd])) aEnd += 1;
        if (aEnd > i) {
          pushToken(tokens, 'attr', src.slice(i, aEnd));
          i = aEnd;
        } else {
          pushToken(tokens, null, src[i]);
          i += 1;
          continue;
        }
        // optional = and value
        let eq = i;
        while (eq < len && /\s/.test(src[eq])) eq += 1;
        if (src[eq] === '=') {
          if (eq > i) pushToken(tokens, null, src.slice(i, eq));
          pushToken(tokens, 'punc', '=');
          i = eq + 1;
          while (i < len && /\s/.test(src[i])) {
            pushToken(tokens, null, src[i]);
            i += 1;
          }
          if (src[i] === '"' || src[i] === "'") {
            const q = src[i];
            const close = src.indexOf(q, i + 1);
            const stop = close === -1 ? len : close + 1;
            pushToken(tokens, 'str', src.slice(i, stop));
            i = stop;
          } else {
            let vEnd = i;
            while (vEnd < len && /[^\s>]/.test(src[vEnd])) vEnd += 1;
            if (vEnd > i) {
              pushToken(tokens, 'str', src.slice(i, vEnd));
              i = vEnd;
            }
          }
        }
      }

      // Highlight inline <style> or <script> bodies if not closing tag
      const lowerTag = tagName.toLowerCase();
      if (!isClose && (lowerTag === 'style' || lowerTag === 'script')) {
        const closeNeedle = `</${lowerTag}`;
        const lowerRest = src.slice(i).toLowerCase();
        const closeRel = lowerRest.indexOf(closeNeedle);
        const bodyEnd = closeRel === -1 ? len : i + closeRel;
        if (bodyEnd > i) {
          const inner = src.slice(i, bodyEnd);
          const subTokens = lowerTag === 'style' ? tokenizeCss(inner) : tokenizeJs(inner);
          for (const t of subTokens) pushToken(tokens, t.type, t.value);
          i = bodyEnd;
        }
      }
    } else {
      const nextTag = src.indexOf('<', i);
      const stop = nextTag === -1 ? len : nextTag;
      pushToken(tokens, null, src.slice(i, stop));
      i = stop;
    }
  }
  return tokens;
}

function tokenizeCss(src) {
  const tokens = [];
  const len = src.length;
  let i = 0;
  let depth = 0;
  let expectValue = false;

  while (i < len) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? len : end + 2;
      pushToken(tokens, 'comment', src.slice(i, stop));
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < len) {
        if (src[j] === '\\') {
          j += 2;
          continue;
        }
        if (src[j] === ch) {
          j += 1;
          break;
        }
        j += 1;
      }
      pushToken(tokens, 'str', src.slice(i, j));
      i = j;
      continue;
    }
    if (ch === '{') {
      pushToken(tokens, 'punc', '{');
      depth += 1;
      expectValue = false;
      i += 1;
      continue;
    }
    if (ch === '}') {
      pushToken(tokens, 'punc', '}');
      depth = Math.max(0, depth - 1);
      expectValue = false;
      i += 1;
      continue;
    }
    if (ch === ';') {
      pushToken(tokens, 'punc', ';');
      expectValue = false;
      i += 1;
      continue;
    }
    if (ch === ':' && depth > 0 && !expectValue) {
      pushToken(tokens, 'punc', ':');
      expectValue = true;
      i += 1;
      continue;
    }
    if (ch === '@') {
      let j = i + 1;
      while (j < len && /[a-zA-Z0-9_-]/.test(src[j])) j += 1;
      pushToken(tokens, 'kw', src.slice(i, j));
      i = j;
      continue;
    }
    if (ch === '!' && src.slice(i, i + 10).toLowerCase() === '!important') {
      pushToken(tokens, 'kw', src.slice(i, i + 10));
      i += 10;
      continue;
    }
    if (expectValue && ch === '#') {
      let j = i + 1;
      while (j < len && /[0-9a-fA-F]/.test(src[j])) j += 1;
      pushToken(tokens, 'num', src.slice(i, j));
      i = j;
      continue;
    }
    if (expectValue && (isDigit(ch) || (ch === '-' && isDigit(src[i + 1] || '')) || (ch === '.' && isDigit(src[i + 1] || '')))) {
      let j = i + 1;
      while (j < len && /[0-9a-zA-Z.%]/.test(src[j])) j += 1;
      pushToken(tokens, 'num', src.slice(i, j));
      i = j;
      continue;
    }
    if (/\s/.test(ch)) {
      let j = i + 1;
      while (j < len && /\s/.test(src[j])) j += 1;
      pushToken(tokens, null, src.slice(i, j));
      i = j;
      continue;
    }

    if (depth === 0 || (!expectValue && /[a-zA-Z0-9_.*#[>-]/.test(ch))) {
      let j = i + 1;
      while (j < len && !/[\s{}:;"'/]/.test(src[j])) j += 1;
      const word = src.slice(i, j);
      if (depth > 0 && !expectValue) {
        // Peek ahead: if followed by ':' before '{' or ';', it's a CSS property
        let k = j;
        while (k < len && /\s/.test(src[k])) k += 1;
        if (src[k] === ':') pushToken(tokens, 'prop', word);
        else pushToken(tokens, 'sel', word);
      } else {
        pushToken(tokens, 'sel', word);
      }
      i = j;
      continue;
    }

    if (/[(),:]/.test(ch)) {
      pushToken(tokens, 'punc', ch);
      i += 1;
      continue;
    }

    let j = i + 1;
    while (j < len && !/[\s{};:()"'!/#0-9]/.test(src[j])) j += 1;
    pushToken(tokens, expectValue ? 'attr' : null, src.slice(i, j));
    i = j;
  }
  return tokens;
}

function tokenizeJson(src) {
  const tokens = [];
  const len = src.length;
  let i = 0;

  while (i < len) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      let j = i + 1;
      while (j < len && /\s/.test(src[j])) j += 1;
      pushToken(tokens, null, src.slice(i, j));
      i = j;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < len) {
        if (src[j] === '\\') {
          j += 2;
          continue;
        }
        if (src[j] === '"') {
          j += 1;
          break;
        }
        j += 1;
      }
      let k = j;
      while (k < len && /\s/.test(src[k])) k += 1;
      pushToken(tokens, src[k] === ':' ? 'prop' : 'str', src.slice(i, j));
      i = j;
      continue;
    }
    if (isDigit(ch) || (ch === '-' && isDigit(src[i + 1] || ''))) {
      let j = i + 1;
      while (j < len && /[0-9eE.+\-]/.test(src[j])) j += 1;
      pushToken(tokens, 'num', src.slice(i, j));
      i = j;
      continue;
    }
    if (ch === 't' && src.startsWith('true', i)) {
      pushToken(tokens, 'kw', 'true');
      i += 4;
      continue;
    }
    if (ch === 'f' && src.startsWith('false', i)) {
      pushToken(tokens, 'kw', 'false');
      i += 5;
      continue;
    }
    if (ch === 'n' && src.startsWith('null', i)) {
      pushToken(tokens, 'kw', 'null');
      i += 4;
      continue;
    }
    if ('{}[]:,'.includes(ch)) {
      pushToken(tokens, 'punc', ch);
      i += 1;
      continue;
    }
    pushToken(tokens, null, ch);
    i += 1;
  }
  return tokens;
}

const JS_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'default', 'delete', 'do', 'else', 'export', 'extends', 'false', 'finally', 'for',
  'from', 'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'null', 'of',
  'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof',
  'undefined', 'var', 'void', 'while', 'with', 'yield',
]);

function tokenizeJs(src) {
  const tokens = [];
  const len = src.length;
  let i = 0;

  while (i < len) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '/') {
      const end = src.indexOf('\n', i + 2);
      const stop = end === -1 ? len : end;
      pushToken(tokens, 'comment', src.slice(i, stop));
      i = stop;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      const stop = end === -1 ? len : end + 2;
      pushToken(tokens, 'comment', src.slice(i, stop));
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < len) {
        if (src[j] === '\\') {
          j += 2;
          continue;
        }
        if (src[j] === ch) {
          j += 1;
          break;
        }
        j += 1;
      }
      pushToken(tokens, 'str', src.slice(i, j));
      i = j;
      continue;
    }
    if (isDigit(ch)) {
      let j = i + 1;
      while (j < len && /[0-9a-fA-FxXoObBn._]/.test(src[j])) j += 1;
      pushToken(tokens, 'num', src.slice(i, j));
      i = j;
      continue;
    }
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < len && isIdentChar(src[j])) j += 1;
      const word = src.slice(i, j);
      if (JS_KEYWORDS.has(word)) pushToken(tokens, 'kw', word);
      else pushToken(tokens, null, word);
      i = j;
      continue;
    }
    if ('{}()[];:,.+-*/=<>!&|?~^%'.includes(ch)) {
      pushToken(tokens, 'punc', ch);
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < len && /\s/.test(src[j])) j += 1;
    pushToken(tokens, null, src.slice(i, j));
    i = j;
  }
  return tokens;
}

function tokenize(lang, text) {
  const mode = detectLang(lang);
  if (mode === 'html' || mode === 'svg') return tokenizeHtml(text);
  if (mode === 'css') return tokenizeCss(text);
  if (mode === 'json') return tokenizeJson(text);
  if (mode === 'js') return tokenizeJs(text);
  return [{ type: null, value: text }];
}

function tokenClassName(type) {
  if (type === 'comment') return 'tok-comment tok-comm';
  if (type === 'punc') return 'tok-punc tok-punct';
  return `tok-${type}`;
}

function renderTokenHtml(type, raw) {
  const safe = escapeHtml(raw);
  if (!type) return safe;
  return `<span class="${tokenClassName(type)}">${safe}</span>`;
}

export function highlightCode(lang, text) {
  const src = String(text ?? '');
  if (!src) return '';
  if (src.length > MAX_HIGHLIGHT_CHARS) {
    return escapeHtml(src);
  }
  const tokens = tokenize(lang, src);
  let html = '';
  for (const tok of tokens) {
    html += renderTokenHtml(tok.type, tok.value);
  }
  return html;
}

function tokensToHtmlLines(tokens) {
  const lines = [''];
  for (const tok of tokens) {
    const parts = tok.value.split(/\r?\n/);
    for (let p = 0; p < parts.length; p += 1) {
      if (p > 0) lines.push('');
      if (parts[p]) {
        lines[lines.length - 1] += renderTokenHtml(tok.type, parts[p]);
      }
    }
  }
  return lines;
}

export function renderCodeLines(containerEl, lang, text, options = {}) {
  if (!containerEl) return;
  const src = String(text ?? '');
  const full = Boolean(options.full);
  const startTime = performance.now();

  let displaySrc = src;
  let truncated = false;
  const totalBytes = src.length;
  const rawLines = src.split(/\r?\n/);
  const totalLines = rawLines.length;

  if (!full) {
    const hasHugeLine = rawLines.some((l) => l.length > MAX_SINGLE_LINE_AUTO);
    if (totalBytes > MAX_AUTO_CHARS || totalLines > MAX_AUTO_LINES || hasHugeLine) {
      truncated = true;
      if (totalLines > MAX_AUTO_LINES) {
        displaySrc = rawLines.slice(0, MAX_AUTO_LINES).join('\n');
      }
      if (displaySrc.length > MAX_AUTO_CHARS) {
        displaySrc = displaySrc.slice(0, MAX_AUTO_CHARS);
      }
    }
  }

  let htmlLines;
  if (displaySrc.length > MAX_HIGHLIGHT_CHARS) {
    htmlLines = displaySrc.split(/\r?\n/).map((line) => escapeHtml(line));
  } else {
    htmlLines = tokensToHtmlLines(tokenize(lang, displaySrc));
  }

  const gutterRows = htmlLines.map((_, idx) => `<span class="code-line-num line-no">${idx + 1}</span>`);
  const codeRows = htmlLines.map((lineHtml) => `<span class="code-line"><span class="line-code">${lineHtml || ' '}</span></span>`);

  containerEl.innerHTML = `<div class="code-gutter" aria-hidden="true">${gutterRows.join('')}</div><pre class="code-pre code-lines">${codeRows.join('\n')}</pre>`;

  // Remove any prior truncate banner attached to parent .source-main
  const parentMain = containerEl.parentElement?.classList.contains('source-main')
    ? containerEl.parentElement
    : null;
  if (parentMain) {
    parentMain.querySelectorAll('.code-truncate-bar').forEach((n) => n.remove());
  }

  if (truncated) {
    const kb = (totalBytes / 1024).toFixed(1);
    const bar = document.createElement('div');
    bar.className = 'source-note code-truncate-bar';
    bar.innerHTML = `<span>Previewing ${htmlLines.length.toLocaleString()} of ${totalLines.toLocaleString()} lines (${kb} KB) to keep the UI responsive.</span> <button type="button" class="btn ghost small code-load-full">Load full file</button>`;
    if (parentMain) {
      parentMain.insertBefore(bar, containerEl);
    } else {
      containerEl.appendChild(bar);
    }
    const btn = bar.querySelector('.code-load-full');
    if (btn) {
      btn.addEventListener('click', () => {
        renderCodeLines(containerEl, lang, src, { ...options, full: true });
      });
    }
  }

  return {
    renderedLines: htmlLines.length,
    totalLines,
    truncated,
    elapsedMs: Math.round(performance.now() - startTime),
  };
}

// --- Formatters & Minifiers (HTML, CSS, JSON) ---

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

function beautifyHtml(source) {
  const tokens = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    if (source[i] === '<') {
      if (source.startsWith('<!--', i)) {
        const end = source.indexOf('-->', i + 4);
        const stop = end === -1 ? len : end + 3;
        tokens.push({ kind: 'comment', raw: source.slice(i, stop) });
        i = stop;
        continue;
      }
      if (source[i + 1] === '!' || source[i + 1] === '?') {
        const end = source.indexOf('>', i + 2);
        const stop = end === -1 ? len : end + 1;
        tokens.push({ kind: 'doctype', raw: source.slice(i, stop) });
        i = stop;
        continue;
      }
      // Scan tag respecting quoted attributes
      let j = i + 1;
      let quote = null;
      while (j < len) {
        const c = source[j];
        if (quote) {
          if (c === quote) quote = null;
        } else if (c === '"' || c === "'") {
          quote = c;
        } else if (c === '>') {
          j += 1;
          break;
        }
        j += 1;
      }
      const rawTag = source.slice(i, j);
      const isClose = /^<\//.test(rawTag);
      const nameMatch = rawTag.match(/^<\/?\s*([a-zA-Z0-9:-]+)/);
      const tagName = nameMatch ? nameMatch[1].toLowerCase() : '';
      const selfClose = /\/>$/.test(rawTag) || VOID_TAGS.has(tagName);
      tokens.push({ kind: isClose ? 'close' : 'open', tagName, selfClose, raw: rawTag });
      i = j;

      if (!isClose && (tagName === 'script' || tagName === 'style' || tagName === 'pre' || tagName === 'textarea')) {
        const needle = `</${tagName}`;
        const idx = source.toLowerCase().indexOf(needle, i);
        const bodyEnd = idx === -1 ? len : idx;
        if (bodyEnd > i) {
          tokens.push({ kind: 'raw', tagName, raw: source.slice(i, bodyEnd) });
          i = bodyEnd;
        }
      }
    } else {
      const next = source.indexOf('<', i);
      const stop = next === -1 ? len : next;
      tokens.push({ kind: 'text', raw: source.slice(i, stop) });
      i = stop;
    }
  }

  const out = [];
  let indent = 0;
  const pad = (n) => '  '.repeat(Math.max(0, n));

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const t = tokens[idx];
    if (t.kind === 'text') {
      const collapsed = t.raw.replace(/\s+/g, ' ').trim();
      if (collapsed) out.push(pad(indent) + collapsed);
    } else if (t.kind === 'raw') {
      if (t.tagName === 'style') {
        const formattedCss = beautifyCss(t.raw);
        if (formattedCss.trim()) {
          for (const line of formattedCss.split('\n')) {
            out.push(pad(indent) + line);
          }
        }
      } else {
        const trimmed = t.raw.replace(/^\n+|\n+$/g, '');
        if (trimmed) out.push(trimmed);
      }
    } else if (t.kind === 'doctype' || t.kind === 'comment') {
      out.push(pad(indent) + t.raw.trim());
    } else if (t.kind === 'close') {
      indent = Math.max(0, indent - 1);
      out.push(pad(indent) + t.raw.trim());
    } else if (t.kind === 'open') {
      out.push(pad(indent) + t.raw.trim());
      if (!t.selfClose) indent += 1;
    }
  }

  return out.join('\n');
}

function minifyHtml(source) {
  let out = '';
  const len = source.length;
  let i = 0;

  while (i < len) {
    if (source[i] === '<') {
      if (source.startsWith('<!--', i)) {
        const end = source.indexOf('-->', i + 4);
        i = end === -1 ? len : end + 3;
        continue;
      }
      let j = i + 1;
      let quote = null;
      while (j < len) {
        const c = source[j];
        if (quote) {
          if (c === quote) quote = null;
        } else if (c === '"' || c === "'") {
          quote = c;
        } else if (c === '>') {
          j += 1;
          break;
        }
        j += 1;
      }
      const rawTag = source.slice(i, j).replace(/\s+/g, ' ');
      out += rawTag;
      i = j;

      const nameMatch = rawTag.match(/^<([a-zA-Z0-9:-]+)/);
      const tagName = nameMatch ? nameMatch[1].toLowerCase() : '';
      if (tagName === 'pre' || tagName === 'textarea' || tagName === 'script' || tagName === 'style') {
        const idx = source.toLowerCase().indexOf(`</${tagName}`, i);
        const bodyEnd = idx === -1 ? len : idx;
        if (bodyEnd > i) {
          const inner = source.slice(i, bodyEnd);
          out += tagName === 'style' ? minifyCss(inner) : inner;
          i = bodyEnd;
        }
      }
    } else {
      const next = source.indexOf('<', i);
      const stop = next === -1 ? len : next;
      const chunk = source.slice(i, stop).replace(/\s+/g, ' ');
      if (chunk !== ' ') out += chunk;
      i = stop;
    }
  }
  return out.trim();
}

function beautifyCss(source) {
  const tokens = tokenizeCss(source);
  let out = '';
  let indent = 0;
  const pad = () => '  '.repeat(Math.max(0, indent));
  let lineStart = true;
  let lastNonWs = '';

  const append = (s) => {
    if (!s) return;
    if (lineStart) {
      out += pad();
      lineStart = false;
    }
    out += s;
  };

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const t = tokens[idx];
    if (t.type === 'comment') {
      if (!lineStart) out += '\n';
      lineStart = true;
      append(t.value.trim());
      out += '\n';
      lineStart = true;
      lastNonWs = 'comment';
    } else if (t.value === '{') {
      out = out.replace(/[ \t]+$/, '') + ' {\n';
      indent += 1;
      lineStart = true;
      lastNonWs = '{';
    } else if (t.value === '}') {
      if (lastNonWs && lastNonWs !== '{' && lastNonWs !== '}' && lastNonWs !== ';' && lastNonWs !== 'comment') {
        out = out.replace(/[ \t]+$/, '') + ';';
      }
      out = out.replace(/[ \t\n]+$/, '') + '\n';
      indent = Math.max(0, indent - 1);
      lineStart = true;
      append('}\n');
      lineStart = true;
      lastNonWs = '}';
    } else if (t.value === ';') {
      out = out.replace(/[ \t]+$/, '') + ';\n';
      lineStart = true;
      lastNonWs = ';';
    } else if (t.value === ':' && !lineStart) {
      out = out.replace(/[ \t]+$/, '') + ': ';
      lastNonWs = ':';
    } else if (t.value === ',') {
      out = out.replace(/[ \t]+$/, '') + ', ';
      lastNonWs = ',';
    } else if (t.type === null && /^\s+$/.test(t.value)) {
      if (!lineStart && !out.endsWith(' ') && !out.endsWith('(')) {
        out += ' ';
      }
    } else {
      append(t.value);
      lastNonWs = t.value;
    }
  }

  return out.replace(/\n{3,}/g, '\n\n').trim();
}

function minifyCss(source) {
  const tokens = tokenizeCss(source);
  let out = '';
  for (let idx = 0; idx < tokens.length; idx += 1) {
    const t = tokens[idx];
    if (t.type === 'comment') continue;
    if (t.type === null && /^\s+$/.test(t.value)) {
      const prev = out[out.length - 1] || '';
      const next = tokens[idx + 1]?.value?.[0] || '';
      if (!prev || !next || '{}:;,>+~('.includes(prev) || '{}:;,>+~)'.includes(next)) {
        continue;
      }
      out += ' ';
      continue;
    }
    out += t.value;
  }
  return out.replace(/;}/g, '}').trim();
}

export function beautifyCode(lang, source) {
  const mode = detectLang(lang);
  const src = String(source ?? '');
  if (mode === 'json') {
    try {
      return JSON.stringify(JSON.parse(src), null, 2);
    } catch {
      return src;
    }
  }
  if (mode === 'css') return beautifyCss(src);
  if (mode === 'html' || mode === 'svg') return beautifyHtml(src);
  return src;
}

export function minifyCode(lang, source) {
  const mode = detectLang(lang);
  const src = String(source ?? '');
  if (mode === 'json') {
    try {
      return JSON.stringify(JSON.parse(src));
    } catch {
      return src;
    }
  }
  if (mode === 'css') return minifyCss(src);
  if (mode === 'html' || mode === 'svg') return minifyHtml(src);
  return src;
}
