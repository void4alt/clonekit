// Client-side Source Viewer, File Tree, Asset Explorer & 6-Tab Inspectors

import { loadJobBundle, disposeBundle } from './zip.js';
import { escapeHtml, detectLang, renderCodeLines, beautifyCode, minifyCode } from './highlight.js';
import { analyzeClone } from './tools.js';

const state = {
  sourceEl: null,
  inspectorsEl: null,
  onCopy: null,
  onToast: null,
  bundle: null,
  job: null,
  manifest: null,
  analysis: null,
  activePath: 'index.html',
  activeFormat: 'original', // 'original' | 'beautify' | 'minify'
  wordWrap: false,
  treeFilter: 'all', // 'all' | 'html' | 'css' | 'js' | 'img' | 'fonts'
  treeSearch: '',
  treeCollapsed: false,
  collapsedGroups: new Set(),
  viewMode: 'code', // 'code' | 'assets'
  assetFilter: 'all',
  inspectorTab: 'colors', // 'colors' | 'fonts' | 'images' | 'links' | 'metadata' | 'structure'
  loadGeneration: 0,
  loadedFonts: [],
};

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(2)} MB`;
}

async function copyTextToClipboard(text) {
  const val = String(text ?? '');
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(val);
      return true;
    }
  } catch {
    // fall through to textarea fallback
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = val;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function emitCopyFeedback(text, labelEl = null) {
  copyTextToClipboard(text).then(() => {
    if (state.onCopy) state.onCopy(text);
    if (state.onToast) state.onToast('Honey collected!');
    if (labelEl) {
      const prev = labelEl.textContent;
      labelEl.textContent = 'Honey collected!';
      labelEl.classList.add('copied');
      setTimeout(() => {
        if (labelEl.isConnected) {
          labelEl.textContent = prev;
          labelEl.classList.remove('copied');
        }
      }, 1400);
    }
  });
}

function triggerBlobDownload(bytesOrText, filename, mime = 'application/octet-stream') {
  const blob = new Blob([bytesOrText], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || 'download';
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 150);
}

function clearLoadedFonts() {
  for (const ff of state.loadedFonts) {
    try {
      document.fonts.delete(ff);
    } catch {
      // ignore
    }
  }
  state.loadedFonts = [];
}

async function ensureFontLoaded(entry, idx) {
  if (!entry || typeof FontFace !== 'function') return null;
  const familyName = `ck-font-${idx}-${entry.name.replace(/[^a-z0-9]/gi, '').slice(0, 16) || 'face'}`;
  const existing = state.loadedFonts.find((f) => f.family === familyName);
  if (existing) return familyName;
  try {
    const url = await entry.getBlobUrl();
    const face = new FontFace(familyName, `url("${url}")`);
    const loaded = await face.load();
    document.fonts.add(loaded);
    state.loadedFonts.push(loaded);
    return familyName;
  } catch {
    return null;
  }
}

function matchesTreeFilter(entry, filter) {
  if (filter === 'all') return true;
  if (filter === 'html') return entry.category === 'html' || entry.category === 'json' || entry.category === 'meta';
  if (filter === 'css') return entry.category === 'css';
  if (filter === 'js') return entry.category === 'js' || entry.category === 'mocks';
  if (filter === 'img') return entry.category === 'img' || entry.category === 'fallbacks';
  if (filter === 'fonts') return entry.category === 'fonts';
  return true;
}

function groupLabelForEntry(entry) {
  if (entry.category === 'meta') return 'Job Metadata';
  if (entry.path === 'index.html' || entry.isVirtual) return 'Root & Inline Styles';
  if (entry.category === 'css') return 'Stylesheets';
  if (entry.category === 'img' || entry.category === 'fallbacks') return 'Images & Fallbacks';
  if (entry.category === 'fonts') return 'Fonts';
  if (entry.category === 'js' || entry.category === 'mocks') return 'Scripts & API Mocks';
  return 'Data & Other';
}

function isFormattableLang(lang) {
  return lang === 'html' || lang === 'css' || lang === 'json' || lang === 'svg';
}

function getPreferredCssEntry() {
  if (!state.bundle) return null;
  return (
    state.bundle.entries.find((e) => e.category === 'css' && !e.isVirtual) ||
    state.bundle.entries.find((e) => e.category === 'css') ||
    null
  );
}

function renderSourceLoading() {
  if (!state.sourceEl) return;
  state.sourceEl.innerHTML = `
    <div class="inspector-panel">
      <div class="inspector-empty">Extracting clone bundle… Reading ZIP directory and preparing source &amp; assets.</div>
    </div>`;
}

function renderInspectorsLoading() {
  if (!state.inspectorsEl) return;
  state.inspectorsEl.innerHTML = `
    <div class="inspector-panel">
      <div class="inspector-empty">Analyzing DOM &amp; stylesheets… Inspecting colors, fonts, media, links, SEO, and CSS structure.</div>
    </div>`;
}

function renderSourceEmpty() {
  if (!state.sourceEl) return;
  state.sourceEl.innerHTML = `
    <div class="inspector-panel">
      <div class="inspector-empty">No clone loaded — clone a website or select a completed job to inspect its source &amp; files.</div>
    </div>`;
}

function renderInspectorsEmpty() {
  if (!state.inspectorsEl) return;
  state.inspectorsEl.innerHTML = `
    <div class="inspector-panel">
      <div class="inspector-empty">No analysis available — client-side color, font, image, link, SEO, and structure inspectors appear once a clone completes.</div>
    </div>`;
}

function renderSourceShell() {
  const el = state.sourceEl;
  if (!el) return;
  if (!state.bundle) {
    renderSourceEmpty();
    return;
  }

  const entries = state.bundle.entries;
  const cssEntries = entries.filter((e) => e.category === 'css');
  const activeEntry = state.bundle.getEntry(state.activePath) || entries[0] || null;
  if (activeEntry) state.activePath = activeEntry.path;

  const isCssQuickActive =
    state.viewMode === 'code' && activeEntry && activeEntry.category === 'css';
  const isHtmlQuickActive = state.viewMode === 'code' && state.activePath === 'index.html';
  const isManifestQuickActive = state.viewMode === 'code' && state.activePath === 'manifest.json';
  const isAssetsQuickActive = state.viewMode === 'assets';

  const noticeHtml = state.bundle.fallbackReason
    ? `<div class="source-note" role="status">${escapeHtml(state.bundle.fallbackReason)}</div>`
    : '';

  const q = state.treeSearch.trim().toLowerCase();
  const filteredEntries = entries.filter((entry) => {
    if (!matchesTreeFilter(entry, state.treeFilter)) return false;
    if (q && !entry.path.toLowerCase().includes(q)) return false;
    return true;
  });

  const groupOrder = [
    'Root & Inline Styles',
    'Stylesheets',
    'Scripts & API Mocks',
    'Images & Fallbacks',
    'Fonts',
    'Data & Other',
    'Job Metadata',
  ];
  const groups = new Map(groupOrder.map((g) => [g, []]));
  for (const entry of filteredEntries) {
    const g = groupLabelForEntry(entry);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(entry);
  }

  const treeGroupsHtml = [...groups.entries()]
    .filter(([, list]) => list.length > 0)
    .map(([groupName, list]) => {
      const isClosed = state.collapsedGroups.has(groupName) && !q;
      const itemsHtml = isClosed
        ? ''
        : list
            .map((entry) => {
              const isActive = state.viewMode === 'code' && entry.path === state.activePath;
              const badgeHtml = entry.badge
                ? `<span class="file-tree-badge">${escapeHtml(entry.badge)}</span>`
                : '';
              const sizeStr = entry.size ? fmtBytes(entry.size) : 'lazy';
              return `
                <button type="button" class="file-tree-item${isActive ? ' active' : ''}" data-path="${escapeHtml(entry.path)}" title="${escapeHtml(entry.path)}">
                  <span class="file-tree-name">${escapeHtml(entry.path)}</span>
                  ${badgeHtml}
                  <span class="file-tree-size">${escapeHtml(sizeStr)}</span>
                </button>`;
            })
            .join('');
      return `
        <div class="file-tree-group">
          <button type="button" class="file-tree-folder-btn" data-folder="${escapeHtml(groupName)}" aria-expanded="${isClosed ? 'false' : 'true'}">
            <span>${escapeHtml(groupName)}</span>
            <span>${isClosed ? '+' : '-'} (${list.length})</span>
          </button>
          ${itemsHtml}
        </div>`;
    })
    .join('');

  const filterButtons = [
    { id: 'all', label: 'All' },
    { id: 'html', label: 'HTML/JSON' },
    { id: 'css', label: 'CSS' },
    { id: 'js', label: 'JS/Mocks' },
    { id: 'img', label: 'Images' },
    { id: 'fonts', label: 'Fonts' },
  ];

  const filtersHtml = filterButtons
    .map(
      (f) =>
        `<button type="button" class="file-tree-filter${state.treeFilter === f.id ? ' active' : ''}" data-filter="${f.id}">${f.label}</button>`
    )
    .join('');

  const lang = activeEntry ? detectLang(activeEntry.path) : 'text';
  const canFormat = activeEntry && activeEntry.isText && isFormattableLang(lang);

  const cssSwitcherHtml =
    cssEntries.length > 1 && isCssQuickActive
      ? `<select class="mode-select code-css-select" aria-label="Select stylesheet">
          ${cssEntries
            .map(
              (c) =>
                `<option value="${escapeHtml(c.path)}"${c.path === state.activePath ? ' selected' : ''}>${escapeHtml(c.path)}</option>`
            )
            .join('')}
        </select>`
      : '';

  const toolbarHtml =
    state.viewMode === 'code' && activeEntry
      ? `
      <div class="source-toolbar">
        <div class="source-actions">
          <span class="source-path">${escapeHtml(activeEntry.path)}</span>
          ${activeEntry.badge ? `<span class="file-tree-badge">${escapeHtml(activeEntry.badge)}</span>` : ''}
          <span class="file-tree-size" id="code-active-size">${activeEntry.size ? fmtBytes(activeEntry.size) : ''}</span>
          ${cssSwitcherHtml}
        </div>
        <div class="source-actions">
          ${
            canFormat
              ? `
            <div class="seg" role="group" aria-label="Code formatting">
              <button type="button" data-format="original" class="${state.activeFormat === 'original' ? 'active' : ''}">Original</button>
              <button type="button" data-format="beautify" class="${state.activeFormat === 'beautify' ? 'active' : ''}">Beautify</button>
              <button type="button" data-format="minify" class="${state.activeFormat === 'minify' ? 'active' : ''}">Minify</button>
            </div>`
              : ''
          }
          ${
            activeEntry.isText
              ? `
            <button type="button" class="btn ghost small${state.wordWrap ? ' active' : ''}" id="btn-code-wrap" aria-pressed="${state.wordWrap ? 'true' : 'false'}">Wrap</button>
            <button type="button" class="btn ghost small" id="btn-code-copy">Copy</button>`
              : ''
          }
          <button type="button" class="btn primary small" id="btn-code-download">Download File</button>
        </div>
      </div>`
      : `
      <div class="source-toolbar">
        <span class="source-path">Asset Explorer (${entries.filter((e) => e.path !== 'index.html' && e.path !== 'manifest.json' && !e.isVirtual).length} assets)</span>
        <div class="source-actions" id="asset-filter-bar"></div>
      </div>`;

  el.innerHTML = `
    <div class="source-shell">
      <div class="source-tabs" role="tablist" aria-label="Source views">
        <button type="button" class="source-tab${isHtmlQuickActive ? ' active' : ''}" data-quick="html">index.html</button>
        <button type="button" class="source-tab${isCssQuickActive ? ' active' : ''}" data-quick="css"${cssEntries.length ? '' : ' disabled'}>Extracted CSS (${cssEntries.length})</button>
        <button type="button" class="source-tab${isManifestQuickActive ? ' active' : ''}" data-quick="manifest">manifest.json</button>
        <button type="button" class="source-tab${isAssetsQuickActive ? ' active' : ''}" data-quick="assets">Asset Explorer</button>
        <button type="button" class="btn ghost small" id="btn-tree-toggle" aria-expanded="${state.treeCollapsed ? 'false' : 'true'}">
          ${state.treeCollapsed ? 'Show Files' : 'Hide Files'} (${entries.length})
        </button>
      </div>
      <div class="source-layout"${state.treeCollapsed ? ' style="grid-template-columns: minmax(0, 1fr);"' : ''}>
        <aside class="file-tree${state.treeCollapsed ? ' hidden' : ''}" aria-label="Bundle file tree">
          <div class="file-tree-head">
            <input type="search" class="file-tree-search" id="file-tree-search" placeholder="Filter files…" value="${escapeHtml(state.treeSearch)}" aria-label="Filter bundle files">
            <div class="file-tree-filters">${filtersHtml}</div>
          </div>
          <div class="file-tree-list">
            ${treeGroupsHtml || '<div class="inspector-empty">No matching files.</div>'}
          </div>
        </aside>
        <div class="source-main">
          ${noticeHtml}
          ${toolbarHtml}
          <div class="${state.viewMode === 'assets' ? 'asset-explorer-mount' : 'code-viewer'}${state.wordWrap ? ' wrap' : ''}" id="code-viewport"></div>
        </div>
      </div>
    </div>`;

  wireSourceEvents(el);
  if (state.viewMode === 'assets') {
    renderAssetExplorer();
  } else if (activeEntry) {
    renderActiveEntry(activeEntry);
  }
}

function wireSourceEvents(el) {
  el.querySelectorAll('.source-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      const q = btn.dataset.quick;
      if (q === 'assets') {
        state.viewMode = 'assets';
        renderSourceShell();
        return;
      }
      state.viewMode = 'code';
      state.activeFormat = 'original';
      if (q === 'html') {
        state.activePath = 'index.html';
      } else if (q === 'manifest') {
        state.activePath = 'manifest.json';
      } else if (q === 'css') {
        const css = getPreferredCssEntry();
        if (css) state.activePath = css.path;
      }
      renderSourceShell();
    });
  });

  const toggleBtn = el.querySelector('#btn-tree-toggle');
  if (toggleBtn) {
    toggleBtn.addEventListener('click', () => {
      state.treeCollapsed = !state.treeCollapsed;
      renderSourceShell();
    });
  }

  el.querySelectorAll('.file-tree-folder-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const folder = btn.dataset.folder;
      if (state.collapsedGroups.has(folder)) state.collapsedGroups.delete(folder);
      else state.collapsedGroups.add(folder);
      renderSourceShell();
    });
  });

  const searchEl = el.querySelector('#file-tree-search');
  if (searchEl) {
    searchEl.addEventListener('input', (ev) => {
      state.treeSearch = ev.target.value;
      const caret = ev.target.selectionStart;
      renderSourceShell();
      const nextSearch = state.sourceEl?.querySelector('#file-tree-search');
      if (nextSearch) {
        nextSearch.focus();
        if (typeof caret === 'number') nextSearch.setSelectionRange(caret, caret);
      }
    });
  }

  el.querySelectorAll('.file-tree-filter').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.treeFilter = btn.dataset.filter;
      renderSourceShell();
    });
  });

  el.querySelectorAll('.file-tree-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.viewMode = 'code';
      state.activePath = btn.dataset.path;
      state.activeFormat = 'original';
      renderSourceShell();
    });
  });

  const cssSelect = el.querySelector('.code-css-select');
  if (cssSelect) {
    cssSelect.addEventListener('change', (ev) => {
      state.activePath = ev.target.value;
      state.activeFormat = 'original';
      renderSourceShell();
    });
  }

  el.querySelectorAll('[data-format]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeFormat = btn.dataset.format;
      renderSourceShell();
    });
  });

  const wrapBtn = el.querySelector('#btn-code-wrap');
  if (wrapBtn) {
    wrapBtn.addEventListener('click', () => {
      state.wordWrap = !state.wordWrap;
      wrapBtn.classList.toggle('active', state.wordWrap);
      wrapBtn.setAttribute('aria-pressed', state.wordWrap ? 'true' : 'false');
      const vp = el.querySelector('#code-viewport');
      if (vp) vp.classList.toggle('wrap', state.wordWrap);
    });
  }

  const copyBtn = el.querySelector('#btn-code-copy');
  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      const entry = state.bundle?.getEntry(state.activePath);
      if (!entry) return;
      try {
        const text = await getFormattedTextForEntry(entry);
        emitCopyFeedback(text, copyBtn);
      } catch {
        state.onToast?.('Could not copy file.', 'error');
      }
    });
  }

  const dlBtn = el.querySelector('#btn-code-download');
  if (dlBtn) {
    dlBtn.addEventListener('click', async () => {
      const entry = state.bundle?.getEntry(state.activePath);
      if (!entry) return;
      try {
        if (entry.isText && state.activeFormat !== 'original') {
          const text = await getFormattedTextForEntry(entry);
          triggerBlobDownload(text, entry.name, entry.mime || 'text/plain');
        } else {
          const bytes = await entry.getBytes();
          triggerBlobDownload(bytes, entry.name, entry.mime || 'application/octet-stream');
        }
      } catch {
        state.onToast?.('Could not download file.', 'error');
      }
    });
  }
}

async function getFormattedTextForEntry(entry) {
  const raw = await entry.getText();
  const lang = detectLang(entry.path);
  if (state.activeFormat === 'beautify' && isFormattableLang(lang)) {
    return beautifyCode(lang, raw);
  }
  if (state.activeFormat === 'minify' && isFormattableLang(lang)) {
    return minifyCode(lang, raw);
  }
  return raw;
}

async function renderActiveEntry(entry) {
  const viewport = state.sourceEl?.querySelector('#code-viewport');
  if (!viewport) return;
  const gen = state.loadGeneration;
  const targetPath = entry.path;
  viewport.innerHTML = '<div class="inspector-empty">Loading entry…</div>';

  try {
    if (entry.category === 'img' || entry.category === 'fallbacks') {
      let imgSrc = entry.previewUrl || '';
      try {
        imgSrc = await entry.getBlobUrl();
      } catch {
        if (!imgSrc) throw new Error('Unable to load image bytes');
      }
      if (gen !== state.loadGeneration || state.activePath !== targetPath || state.viewMode !== 'code') return;
      const sizeEl = state.sourceEl?.querySelector('#code-active-size');
      if (sizeEl && entry.size) sizeEl.textContent = fmtBytes(entry.size);

      // Strictly render cloned images & SVGs inside <img src="blob:...">, never raw <svg>
      viewport.innerHTML = `
        <div class="inspector-panel" style="width:100%; border:0; border-radius:0;">
          <div class="asset-thumb" style="height:260px; margin-bottom:12px;">
            <img src="${escapeHtml(imgSrc)}" alt="${escapeHtml(entry.name)}">
          </div>
          <div class="inspector-summary" style="margin-bottom:0;">
            <div class="inspector-card"><span>Path</span><strong>${escapeHtml(entry.path)}</strong></div>
            <div class="inspector-card"><span>MIME Type</span><strong>${escapeHtml(entry.mime)}</strong></div>
            <div class="inspector-card"><span>Size</span><strong>${escapeHtml(fmtBytes(entry.size))}</strong></div>
          </div>
        </div>`;
      return;
    }

    if (entry.category === 'fonts') {
      const family = await ensureFontLoaded(entry, 999);
      if (gen !== state.loadGeneration || state.activePath !== targetPath || state.viewMode !== 'code') return;
      const sizeEl = state.sourceEl?.querySelector('#code-active-size');
      if (sizeEl && entry.size) sizeEl.textContent = fmtBytes(entry.size);

      viewport.innerHTML = `
        <div class="inspector-panel" style="width:100%; border:0; border-radius:0;">
          <div class="font-card" style="margin-bottom:12px;">
            <div class="asset-font-specimen" ${family ? `style="font-family: '${escapeHtml(family)}', sans-serif;"` : ''}>
              Aa Bb Cc 123 — The quick brown bee collects sweet honey.
            </div>
          </div>
          <div class="inspector-summary" style="margin-bottom:0;">
            <div class="inspector-card"><span>Path</span><strong>${escapeHtml(entry.path)}</strong></div>
            <div class="inspector-card"><span>MIME Type</span><strong>${escapeHtml(entry.mime)}</strong></div>
            <div class="inspector-card"><span>Size</span><strong>${escapeHtml(fmtBytes(entry.size))}</strong></div>
          </div>
        </div>`;
      return;
    }

    if (entry.isText) {
      const text = await getFormattedTextForEntry(entry);
      if (gen !== state.loadGeneration || state.activePath !== targetPath || state.viewMode !== 'code') return;
      const sizeEl = state.sourceEl?.querySelector('#code-active-size');
      if (sizeEl) sizeEl.textContent = fmtBytes(entry.size || text.length);
      renderCodeLines(viewport, detectLang(entry.path), text);
      return;
    }

    const bytes = await entry.getBytes();
    if (gen !== state.loadGeneration || state.activePath !== targetPath || state.viewMode !== 'code') return;
    viewport.innerHTML = `
      <div class="inspector-panel" style="width:100%; border:0; border-radius:0;">
        <div class="inspector-empty">Binary Asset: ${escapeHtml(entry.path)} (${escapeHtml(entry.mime)}, ${escapeHtml(fmtBytes(bytes.byteLength))})</div>
      </div>`;
  } catch (err) {
    if (gen !== state.loadGeneration) return;
    viewport.innerHTML = `<div class="inspector-empty" style="width:100%;">Failed to read ${escapeHtml(entry.path)}: ${escapeHtml(err.message)}</div>`;
  }
}

async function renderAssetExplorer() {
  const viewport = state.sourceEl?.querySelector('#code-viewport');
  const filterBarMount = state.sourceEl?.querySelector('#asset-filter-bar');
  if (!viewport || !state.bundle) return;
  const gen = state.loadGeneration;

  const assetEntries = state.bundle.entries.filter(
    (e) => e.path !== 'index.html' && e.path !== 'manifest.json' && !e.isVirtual
  );

  const filterCats = [
    { id: 'all', label: 'All' },
    { id: 'img', label: 'Images & SVGs' },
    { id: 'fonts', label: 'Fonts' },
    { id: 'css', label: 'CSS' },
    { id: 'js', label: 'JS & Mocks' },
  ];

  const filterBarHtml = filterCats
    .map(
      (f) =>
        `<button type="button" class="file-tree-filter${state.assetFilter === f.id ? ' active' : ''}" data-asset-filter="${f.id}">${f.label}</button>`
    )
    .join('');

  if (filterBarMount) {
    filterBarMount.innerHTML = filterBarHtml;
    wireAssetFilterButtons(filterBarMount);
  }

  const visible = assetEntries.filter((e) => {
    if (state.assetFilter === 'all') return true;
    if (state.assetFilter === 'img') return e.category === 'img' || e.category === 'fallbacks';
    if (state.assetFilter === 'fonts') return e.category === 'fonts';
    if (state.assetFilter === 'css') return e.category === 'css';
    if (state.assetFilter === 'js') return e.category === 'js' || e.category === 'mocks';
    return true;
  });

  if (!visible.length) {
    viewport.innerHTML = `<div class="inspector-panel" style="border:0;border-radius:0;"><div class="inspector-empty">No assets found in this category.</div></div>`;
    return;
  }

  const cardsHtml = visible
    .map((entry, idx) => {
      let previewHtml = `<div class="asset-thumb"><span class="badge">${escapeHtml((entry.ext || entry.category).toUpperCase())}</span></div>`;
      if (entry.category === 'img' || entry.category === 'fallbacks') {
        previewHtml = `<div class="asset-thumb"><img data-asset-img="${escapeHtml(entry.path)}" alt="${escapeHtml(entry.name)}" loading="lazy"></div>`;
      } else if (entry.category === 'fonts') {
        previewHtml = `<div class="asset-thumb"><div class="asset-font-specimen" data-asset-font="${escapeHtml(entry.path)}" data-font-idx="${idx}">Aa Bb 123</div></div>`;
      }
      return `
        <div class="asset-card" data-asset-path="${escapeHtml(entry.path)}">
          ${previewHtml}
          <div class="asset-name" title="${escapeHtml(entry.path)}">${escapeHtml(entry.name)}</div>
          <div class="asset-info">${escapeHtml(entry.category)} · ${escapeHtml(entry.size ? fmtBytes(entry.size) : 'lazy')}</div>
          <div class="asset-actions">
            <button type="button" class="btn ghost small" data-asset-inspect="${escapeHtml(entry.path)}">Inspect</button>
            <button type="button" class="btn ghost small" data-asset-dl="${escapeHtml(entry.path)}">Save</button>
          </div>
        </div>`;
    })
    .join('');

  viewport.innerHTML = `<div class="asset-grid">${cardsHtml}</div>`;

  // Hydrate image thumbnails via blob: URLs (strictly <img>, never inline <svg>)
  viewport.querySelectorAll('img[data-asset-img]').forEach(async (imgEl) => {
    const path = imgEl.dataset.assetImg;
    const entry = state.bundle?.getEntry(path);
    if (!entry) return;
    try {
      const url = await entry.getBlobUrl();
      if (gen !== state.loadGeneration || !imgEl.isConnected) return;
      imgEl.src = url;
    } catch {
      if (entry.previewUrl && imgEl.isConnected) imgEl.src = entry.previewUrl;
    }
  });

  // Hydrate font specimens safely via FontFace + blob: URL
  viewport.querySelectorAll('[data-asset-font]').forEach(async (el) => {
    const path = el.dataset.assetFont;
    const idx = Number(el.dataset.fontIdx || 0);
    const entry = state.bundle?.getEntry(path);
    if (!entry) return;
    const family = await ensureFontLoaded(entry, idx);
    if (gen !== state.loadGeneration || !el.isConnected || !family) return;
    el.style.fontFamily = `'${family}', sans-serif`;
  });

  viewport.querySelectorAll('[data-asset-inspect]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.viewMode = 'code';
      state.activePath = btn.dataset.assetInspect;
      state.activeFormat = 'original';
      renderSourceShell();
    });
  });

  viewport.querySelectorAll('[data-asset-dl]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const entry = state.bundle?.getEntry(btn.dataset.assetDl);
      if (!entry) return;
      try {
        const bytes = await entry.getBytes();
        triggerBlobDownload(bytes, entry.name, entry.mime || 'application/octet-stream');
      } catch {
        state.onToast?.('Could not download file.', 'error');
      }
    });
  });
}

function wireAssetFilterButtons(container) {
  container.querySelectorAll('[data-asset-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.assetFilter = btn.dataset.assetFilter;
      renderAssetExplorer();
    });
  });
}

// --- 6-Tab Inspector Panel (#pane-inspectors) ---

function renderInspectors() {
  const el = state.inspectorsEl;
  if (!el) return;
  if (!state.analysis) {
    renderInspectorsEmpty();
    return;
  }

  const tabs = [
    { id: 'colors', label: `Colors (${state.analysis.colors.length})` },
    { id: 'fonts', label: `Fonts (${state.analysis.fonts.families.length})` },
    { id: 'images', label: `Images (${state.analysis.images.totalImgs + state.analysis.images.svgCount})` },
    { id: 'links', label: `Links (${state.analysis.links.total})` },
    { id: 'metadata', label: 'Metadata & SEO' },
    { id: 'structure', label: 'Structure' },
  ];

  const tabsHtml = tabs
    .map(
      (t) =>
        `<button type="button" class="inspector-tab${state.inspectorTab === t.id ? ' active' : ''}" data-inspector="${t.id}" role="tab" aria-selected="${state.inspectorTab === t.id ? 'true' : 'false'}">${escapeHtml(t.label)}</button>`
    )
    .join('');

  el.innerHTML = `
    <div class="inspector-shell">
      <div class="inspector-tabs" role="tablist" aria-label="Client-side clone inspectors">
        ${tabsHtml}
      </div>
      <div class="inspector-panel" id="inspector-body">
        ${renderInspectorTabBody()}
      </div>
    </div>`;

  el.querySelectorAll('.inspector-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.inspectorTab = btn.dataset.inspector;
      renderInspectors();
    });
  });

  wireInspectorBodyEvents(el);
}

function renderInspectorTabBody() {
  const a = state.analysis;
  const tab = state.inspectorTab;

  if (tab === 'colors') {
    if (!a.colors.length) {
      return '<div class="inspector-empty">No explicit color literals found in CSS or inline styles.</div>';
    }
    const topColor = a.colors[0];
    const cssVarColors = a.colors.filter((c) => c.varNames.length > 0).length;
    const swatches = a.colors
      .map((c) => {
        const varLabel = c.varNames.length ? `<div class="swatch-count">${escapeHtml(c.varNames[0])}</div>` : '';
        return `
          <button type="button" class="swatch-card" data-copy-color="${escapeHtml(c.hex)}" title="Click to copy ${escapeHtml(c.hex)}">
            <div class="swatch-color" style="background:${escapeHtml(c.cssValue || c.hex)}"></div>
            <div class="swatch-meta">
              <div class="swatch-hex">${escapeHtml(c.hex)}</div>
              <div class="swatch-count">${c.count} uses</div>
              ${varLabel}
            </div>
          </button>`;
      })
      .join('');
    return `
      <div class="inspector-summary">
        <div class="inspector-card"><span>Unique Colors</span><strong>${a.colors.length}</strong></div>
        <div class="inspector-card"><span>Top Color</span><strong>${escapeHtml(topColor.hex)}</strong></div>
        <div class="inspector-card"><span>CSS --var Colors</span><strong>${cssVarColors}</strong></div>
      </div>
      <div class="swatch-grid">${swatches}</div>`;
  }

  if (tab === 'fonts') {
    const famCards = a.fonts.families.length
      ? a.fonts.families
          .map(
            (f) => `
          <div class="font-card">
            <div class="font-specimen" style="font-family:${escapeHtml(f.name)}, sans-serif;">${escapeHtml(f.name)}</div>
            <div class="asset-info">${f.isFontFace ? '@font-face' : 'font-family'} · ${f.count} declarations</div>
          </div>`
          )
          .join('')
      : '<div class="inspector-empty">No explicit font-family declarations found.</div>';

    const faceRows = a.fonts.fontFaces.length
      ? `
        <div class="inspector-table-wrap">
          <table class="inspector-table">
            <thead><tr><th>@font-face Family</th><th>Weight</th><th>Style</th></tr></thead>
            <tbody>
              ${a.fonts.fontFaces
                .map((ff) => `<tr><td>${escapeHtml(ff.family)}</td><td>${escapeHtml(ff.weight)}</td><td>${escapeHtml(ff.style)}</td></tr>`)
                .join('')}
            </tbody>
          </table>
        </div>`
      : '';

    const assetRows = a.fonts.assets.length
      ? `
        <div class="inspector-table-wrap">
          <table class="inspector-table">
            <thead><tr><th>Localized Font Asset</th><th>Format</th><th>Size</th></tr></thead>
            <tbody>
              ${a.fonts.assets
                .map((f) => `<tr><td>${escapeHtml(f.path)}</td><td>${escapeHtml(f.ext.toUpperCase())}</td><td>${escapeHtml(fmtBytes(f.size))}</td></tr>`)
                .join('')}
            </tbody>
          </table>
        </div>`
      : '';

    return `
      <div class="inspector-summary">
        <div class="inspector-card"><span>Font Families</span><strong>${a.fonts.families.length}</strong></div>
        <div class="inspector-card"><span>@font-face Rules</span><strong>${a.fonts.fontFaces.length}</strong></div>
        <div class="inspector-card"><span>Localized Files</span><strong>${a.fonts.assets.length}</strong></div>
      </div>
      <div class="inspector-list">
        <div class="font-list">${famCards}</div>
        ${faceRows}
        ${assetRows}
      </div>`;
  }

  if (tab === 'images') {
    const im = a.images;
    const rows = im.items.length
      ? im.items
          .slice(0, 120)
          .map(
            (item) => `
          <tr>
            <td><span class="badge">${escapeHtml(item.kind)}</span></td>
            <td>${escapeHtml(item.src || '(no src)')}</td>
            <td>${item.hasAlt && item.alt ? escapeHtml(item.alt) : '<span class="file-tree-badge">missing alt</span>'}</td>
            <td>${item.width || item.height ? `${escapeHtml(item.width || '?')}×${escapeHtml(item.height || '?')}` : '—'}</td>
          </tr>`
          )
          .join('')
      : '<tr><td colspan="4">No &lt;img&gt; or &lt;video&gt; elements found.</td></tr>';

    return `
      <div class="inspector-summary">
        <div class="inspector-card"><span>&lt;img&gt; Tags</span><strong>${im.totalImgs}</strong></div>
        <div class="inspector-card"><span>&lt;svg&gt; Tags</span><strong>${im.svgCount}</strong></div>
        <div class="inspector-card"><span>&lt;picture&gt;</span><strong>${im.pictureCount}</strong></div>
        <div class="inspector-card"><span>&lt;video&gt;</span><strong>${im.videoCount}</strong></div>
        <div class="inspector-card"><span>Fallbacks</span><strong>${im.fallbackCount}</strong></div>
        <div class="inspector-card"><span>Missing alt</span><strong>${im.missingAltCount}</strong></div>
      </div>
      <div class="inspector-table-wrap">
        <table class="inspector-table">
          <thead><tr><th>Kind</th><th>Source</th><th>Alt</th><th>Dimensions</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  }

  if (tab === 'links') {
    const lk = a.links;
    const rows = lk.items.length
      ? lk.items
          .slice(0, 150)
          .map(
            (item) => `
          <tr>
            <td><span class="badge">${escapeHtml(item.kind)}</span></td>
            <td>${escapeHtml(item.text)}</td>
            <td>${escapeHtml(item.href)}</td>
            <td>${item.missingNoopener ? '<span class="file-tree-badge">missing rel=noopener</span>' : 'ok'}</td>
          </tr>`
          )
          .join('')
      : '<tr><td colspan="4">No &lt;a&gt; links found.</td></tr>';

    return `
      <div class="inspector-summary">
        <div class="inspector-card"><span>Total Links</span><strong>${lk.total}</strong></div>
        <div class="inspector-card"><span>Internal</span><strong>${lk.counts.internal}</strong></div>
        <div class="inspector-card"><span>External</span><strong>${lk.counts.external}</strong></div>
        <div class="inspector-card"><span>Anchors (#)</span><strong>${lk.counts.anchor}</strong></div>
        <div class="inspector-card"><span>Mailto / Tel</span><strong>${lk.counts.mailtoTel}</strong></div>
        <div class="inspector-card"><span>No noopener</span><strong>${lk.counts.missingNoopener}</strong></div>
      </div>
      <div class="inspector-table-wrap">
        <table class="inspector-table">
          <thead><tr><th>Type</th><th>Text</th><th>Href</th><th>Target Rel</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
  }

  if (tab === 'metadata') {
    const m = a.metadata;
    const socialRows = [
      ...m.ogTags.map((t) => `<tr><td>${escapeHtml(t.key)}</td><td>${escapeHtml(t.value)}</td></tr>`),
      ...m.twitterTags.map((t) => `<tr><td>${escapeHtml(t.key)}</td><td>${escapeHtml(t.value)}</td></tr>`),
    ].join('');

    const headingsHtml = m.headings.length
      ? m.headings
          .slice(0, 80)
          .map(
            (h) =>
              `<div class="font-card" style="margin-left:${(h.level - 1) * 14}px"><span class="badge">H${h.level}</span> ${escapeHtml(h.text || '(empty)')}</div>`
          )
          .join('')
      : '<div class="inspector-empty">No headings found.</div>';

    return `
      <div class="inspector-summary">
        <div class="inspector-card"><span>Title</span><strong>${escapeHtml(m.title || '—')}</strong></div>
        <div class="inspector-card"><span>Description</span><strong>${escapeHtml(m.description || '—')}</strong></div>
        <div class="inspector-card"><span>Canonical</span><strong>${escapeHtml(m.canonical || '—')}</strong></div>
        <div class="inspector-card"><span>Charset / Lang</span><strong>${escapeHtml(m.charset || '—')} · ${escapeHtml(m.lang || '—')}</strong></div>
        <div class="inspector-card"><span>Viewport</span><strong>${escapeHtml(m.viewport || '—')}</strong></div>
      </div>
      <div class="inspector-list">
        ${
          socialRows
            ? `<div class="inspector-table-wrap"><table class="inspector-table"><thead><tr><th>OpenGraph / Twitter Tag</th><th>Content</th></tr></thead><tbody>${socialRows}</tbody></table></div>`
            : '<div class="inspector-empty">No OpenGraph or Twitter card meta tags found.</div>'
        }
        <div class="heading-outline">${headingsHtml}</div>
      </div>`;
  }

  // structure
  const s = a.structure;
  const tagRows = s.topTags.length
    ? s.topTags
        .map(
          (t) => `<tr><td>&lt;${escapeHtml(t.tag)}&gt;</td><td>${t.count}</td></tr>`
        )
        .join('')
    : '<tr><td colspan="2">No DOM elements found.</td></tr>';

  const mediaRows = s.mediaQueries.length
    ? s.mediaQueries
        .slice(0, 30)
        .map((mq) => `<tr><td>@media ${escapeHtml(mq.query)}</td><td>${mq.count}</td></tr>`)
        .join('')
    : '<tr><td colspan="2">No @media queries found.</td></tr>';

  const varRows = s.customProperties.length
    ? s.customProperties
        .slice(0, 40)
        .map((v) => `<tr><td>${escapeHtml(v.name)}</td><td>${escapeHtml(v.value)}</td><td>${v.count}</td></tr>`)
        .join('')
    : '<tr><td colspan="3">No CSS custom properties found.</td></tr>';

  return `
    <div class="inspector-summary">
      <div class="inspector-card"><span>DOM Elements</span><strong>${s.totalElements}</strong></div>
      <div class="inspector-card"><span>Max Depth</span><strong>${s.maxDepth}</strong></div>
      <div class="inspector-card"><span>Stylesheets</span><strong>${s.cssFileCount}</strong></div>
      <div class="inspector-card"><span>CSS Selectors</span><strong>${s.selectorCount}</strong></div>
      <div class="inspector-card"><span>@media Rules</span><strong>${s.mediaQueries.length}</strong></div>
      <div class="inspector-card"><span>CSS --vars</span><strong>${s.customProperties.length}</strong></div>
    </div>
    <div class="inspector-list">
      <div class="inspector-table-wrap">
        <table class="inspector-table">
          <thead><tr><th>Top DOM Tag</th><th>Count</th></tr></thead>
          <tbody>${tagRows}</tbody>
        </table>
      </div>
      <div class="inspector-table-wrap">
        <table class="inspector-table">
          <thead><tr><th>@media Query</th><th>Matches</th></tr></thead>
          <tbody>${mediaRows}</tbody>
        </table>
      </div>
      <div class="inspector-table-wrap">
        <table class="inspector-table">
          <thead><tr><th>CSS Custom Property</th><th>Value</th><th>Uses</th></tr></thead>
          <tbody>${varRows}</tbody>
        </table>
      </div>
    </div>`;
}

function wireInspectorBodyEvents(el) {
  el.querySelectorAll('[data-copy-color]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const hex = btn.dataset.copyColor;
      const hexSpan = btn.querySelector('.swatch-hex');
      emitCopyFeedback(hex, hexSpan);
    });
  });
}

// --- Public Contract Exported to M1 & M3 ---

export function initInspector({ sourceEl = null, inspectorsEl = null } = {}, { onCopy = null, onToast = null } = {}) {
  state.sourceEl = sourceEl;
  state.inspectorsEl = inspectorsEl;
  state.onCopy = typeof onCopy === 'function' ? onCopy : null;
  state.onToast = typeof onToast === 'function' ? onToast : null;
  renderSourceEmpty();
  renderInspectorsEmpty();
}

export async function loadWorkspaceBundle(job, manifest) {
  state.loadGeneration += 1;
  const gen = state.loadGeneration;

  clearLoadedFonts();
  if (state.bundle) {
    disposeBundle(state.bundle);
    state.bundle = null;
  }
  state.job = job || null;
  state.manifest = manifest || job?.manifest || null;
  state.analysis = null;
  state.activePath = 'index.html';
  state.activeFormat = 'original';
  state.viewMode = 'code';

  renderSourceLoading();
  renderInspectorsLoading();

  try {
    const bundle = await loadJobBundle(job, state.manifest);
    if (gen !== state.loadGeneration) {
      disposeBundle(bundle);
      return;
    }
    state.bundle = bundle;

    // Gather HTML and all CSS texts (external + virtual inline <style>) for static analysis
    let htmlText = '';
    const htmlEntry = bundle.getEntry('index.html');
    if (htmlEntry) {
      try {
        htmlText = await htmlEntry.getText();
      } catch {
        htmlText = '';
      }
    }

    const cssEntries = bundle.entries.filter((e) => e.category === 'css');
    const cssFiles = [];
    for (const cssEntry of cssEntries) {
      try {
        const text = await cssEntry.getText();
        cssFiles.push({ path: cssEntry.path, text });
      } catch {
        // skip unreadable stylesheet
      }
    }

    if (gen !== state.loadGeneration) {
      disposeBundle(bundle);
      return;
    }

    state.analysis = analyzeClone({
      html: htmlText,
      cssFiles,
      manifest: state.manifest,
      entries: bundle.entries,
    });

    if (!bundle.getEntry(state.activePath) && bundle.entries.length) {
      state.activePath = bundle.entries[0].path;
    }

    renderSourceShell();
    renderInspectors();
  } catch (err) {
    if (gen !== state.loadGeneration) return;
    if (state.sourceEl) {
      state.sourceEl.innerHTML = `<div class="inspector-panel"><div class="inspector-empty">Failed to load bundle: ${escapeHtml(err.message)}</div></div>`;
    }
    if (state.inspectorsEl) {
      state.inspectorsEl.innerHTML = `<div class="inspector-panel"><div class="inspector-empty">Inspector unavailable: ${escapeHtml(err.message)}</div></div>`;
    }
  }
}

export function clearWorkspaceBundle() {
  state.loadGeneration += 1;
  clearLoadedFonts();
  if (state.bundle) {
    disposeBundle(state.bundle);
    state.bundle = null;
  }
  state.job = null;
  state.manifest = null;
  state.analysis = null;
  state.activePath = 'index.html';
  state.activeFormat = 'original';
  state.viewMode = 'code';
  state.treeSearch = '';
  state.treeFilter = 'all';
  state.collapsedGroups.clear();

  renderSourceEmpty();
  renderInspectorsEmpty();
}
