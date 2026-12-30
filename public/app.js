import { HIVE_EMPTY_SVG, DOWNLOAD_SVG, CLEAR_SVG } from './js/assets-svg.js';
import { initThemeAndNav, showToast } from './js/theme-nav.js';
import { initInspector, loadWorkspaceBundle, clearWorkspaceBundle } from './js/inspector.js';
import { getApiBase, setApiBase, apiUrl } from './js/api.js';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const VP_WIDTHS = { desktop: null, tablet: 768, mobile: 390 };

const STEP_BY_STAGE = new Map([
  ['queued', 1],
  ['starting', 1],
  ['capturing site', 1],
  ['launching browser', 1],
  ['navigating', 1],
  ['settling network', 2],
  ['scrolling for lazy content', 2],
  ['collecting network assets', 3],
  ['capturing rendered DOM', 3],
  ['capturing viewport screenshots', 3],
  ['rewriting DOM and CSS', 4],
  ['rewriting stylesheets', 4],
  ['rewriting markup URLs', 4],
  ['writing live runtime + API mocks', 4],
  ['writing bundle files', 5],
  ['packaging zip', 5],
  ['done', 5],
]);

const state = {
  job: null,
  manifest: null,
  jobs: [],
  view: 'split',
  previewVp: 'desktop',
  shotVp: null,
  compare: false,
  es: null,
  pollTimer: null,
  busy: false,
  bundleLoadedJobId: null,
  bundleLoadingJobId: null,
};

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(2)} MB`;
}

function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  const diff = Date.now() - ts;
  if (diff < 60_000) return 'just now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url || 'site';
  }
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

function vpLabel(vp) {
  if (vp === 'desktop') return 'Desktop';
  if (vp === 'tablet') return 'Tablet';
  if (vp === 'mobile') return 'Mobile';
  return vp ? vp[0].toUpperCase() + vp.slice(1) : 'Desktop';
}

async function api(path, opts) {
  const res = await fetch(apiUrl(path), opts);
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
  return body;
}

async function checkHealth() {
  const el = $('#health');
  if (!el) return;
  try {
    const h = await api('/api/health');
    el.textContent = h.pending ? `api online · ${h.pending} queued` : 'api online';
    el.classList.remove('down');
    el.title = getApiBase() ? `Connected to ${getApiBase()}` : 'Local CloneKit server is online';
  } catch {
    const isRemoteStatic = location.hostname !== '127.0.0.1' && location.hostname !== 'localhost' && !getApiBase();
    el.textContent = isRemoteStatic ? 'connect backend' : 'api offline';
    el.classList.add('down');
    el.title = isRemoteStatic
      ? 'Set Backend API URL under Configuration & capture options'
      : 'Local CloneKit server is unreachable';
  }
}

function setFormError(msg) {
  const el = $('#form-error');
  if (el) el.textContent = msg || '';
}

function setBusy(busy) {
  state.busy = busy;
  const btn = $('#clone-btn');
  if (!btn) return;
  btn.disabled = busy;
  const span = btn.querySelector('span');
  if (span) span.textContent = busy ? 'CLONING…' : 'CLONE WEBSITE →';
}

function hideBootLoader() {
  const loader = $('#boot-loader');
  if (loader) loader.classList.add('hidden');
}

function resolveStepIndex(job) {
  const pct = Number(job?.progress ?? 0);
  const stage = String(job?.stage || '').trim();
  if (job?.status === 'done') return 5;
  if (pct >= 86) return 5;
  if (pct >= 60) return 4;
  if (pct >= 38) return 3;
  if (pct >= 20) return 2;
  if (stage === 'snapshotting embedded media') return pct >= 60 ? 4 : 3;
  if (STEP_BY_STAGE.has(stage)) return STEP_BY_STAGE.get(stage);
  return 1;
}

function renderProgress(job) {
  const card = $('#progress-card');
  if (!card) return;
  if (!job) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');

  const isError = job.status === 'error';
  const isDone = job.status === 'done';
  const pct = Math.max(0, Math.min(100, Math.round(job.progress || 0)));

  $('#progress-url').textContent = job.url || '';
  $('#progress-pct').textContent = `${pct}%`;
  $('#bar-fill').style.width = `${pct}%`;

  const eyebrow = $('#progress-eyebrow');
  if (eyebrow) {
    eyebrow.textContent = isError ? 'CLONE FAILED' : isDone ? 'CLONE COMPLETE' : 'EXTRACTING SITE';
  }

  const workingBee = card.querySelector('.working-bee');
  if (workingBee) {
    workingBee.classList.toggle('hidden', isError);
  }

  const stageEl = $('#progress-stage');
  const errPanel = $('#progress-error');
  const errText = $('#progress-error-text');

  if (isError) {
    stageEl.textContent = `failed at: ${job.stage || 'capture'}`;
    stageEl.classList.add('error');
    if (errText) errText.textContent = job.error || 'Clone failed due to an unexpected error.';
    if (errPanel) errPanel.classList.remove('hidden');
  } else {
    stageEl.textContent = job.stage || 'queued';
    stageEl.classList.remove('error');
    if (errPanel) errPanel.classList.add('hidden');
  }

  const activeStep = resolveStepIndex(job);
  const items = $$('#stages li');
  items.forEach((li, idx) => {
    const stepNum = Number(li.dataset.step || idx + 1);
    li.classList.remove('done', 'active', 'error');
    if (isDone) {
      li.classList.add('done');
    } else if (isError) {
      if (stepNum < activeStep) li.classList.add('done');
      else if (stepNum === activeStep) li.classList.add('error');
    } else if (stepNum < activeStep) {
      li.classList.add('done');
    } else if (stepNum === activeStep) {
      li.classList.add('active');
    }
  });
}

function getAvailableShots(job, manifest) {
  const rawShots = manifest?.files?.shots;
  if (Array.isArray(rawShots) && rawShots.length) {
    const parsed = rawShots
      .map((s) => String(s).replace(/^shots\//, '').replace(/\.png$/i, ''))
      .filter(Boolean);
    if (parsed.length) return parsed;
  }
  const vps = job?.viewports?.length ? job.viewports : ['desktop'];
  return vps.includes('desktop') ? vps : ['desktop', ...vps];
}

function setShotMissing(imgEl, vp, missing) {
  if (!imgEl || !imgEl.parentElement) return;
  let note = imgEl.parentElement.querySelector('.shot-empty');
  if (missing) {
    imgEl.onerror = null;
    if (!note) {
      note = document.createElement('div');
      note.className = 'shot-empty';
      imgEl.parentElement.appendChild(note);
    }
    note.textContent = `Original screenshot unavailable for ${vp}.`;
    note.classList.remove('hidden');
    imgEl.classList.add('hidden');
    imgEl.removeAttribute('src');
  } else {
    if (note) note.classList.add('hidden');
    imgEl.classList.remove('hidden');
  }
}

function updateShotImage(imgEl, vp, { allowFallback = false } = {}) {
  if (!imgEl || !state.job || !vp) return;
  const available = getAvailableShots(state.job, state.manifest);
  let targetVp = vp;
  if (!available.includes(targetVp)) {
    if (allowFallback && available.length) {
      targetVp = available.includes('desktop') ? 'desktop' : available[0];
    } else {
      setShotMissing(imgEl, vp, true);
      return;
    }
  }
  setShotMissing(imgEl, targetVp, false);
  imgEl.onerror = () => {
    if (allowFallback && targetVp !== 'desktop' && available.includes('desktop')) {
      updateShotImage(imgEl, 'desktop', { allowFallback: false });
      return;
    }
    setShotMissing(imgEl, targetVp, true);
  };
  imgEl.src = apiUrl(`/api/jobs/${state.job.id}/shots/${encodeURIComponent(targetVp)}.png?t=${state.job.finishedAt || Date.now()}`);
}

function applyPreviewVp() {
  const frameWrap = $('#frame-wrap');
  const frame = $('#preview-frame');
  if (!frameWrap || !frame) return;

  const w = VP_WIDTHS[state.previewVp];
  frameWrap.style.width = state.compare ? '100%' : (w ? `${w}px` : '100%');
  const shotH = state.previewVp === 'mobile' ? 844 : state.previewVp === 'tablet' ? 900 : 720;
  frame.style.height = `${shotH}px`;

  $$('#vp-seg button').forEach((b) => {
    const isActive = b.dataset.vp === state.previewVp;
    b.classList.toggle('active', isActive);
    b.setAttribute('aria-pressed', isActive ? 'true' : 'false');
  });

  if (state.compare && state.job && state.previewVp) {
    updateShotImage($('#compare-shot-img'), state.previewVp, { allowFallback: true });
  }
}

function applyShotVp() {
  if (!state.job || !state.shotVp) return;
  updateShotImage($('#shot-img'), state.shotVp, { allowFallback: false });
  $$('#shot-seg button').forEach((b) => {
    const isActive = b.dataset.vp === state.shotVp;
    b.classList.toggle('active', isActive);
    b.setAttribute('aria-pressed', isActive ? 'true' : 'false');
  });
}

function loadFrame(force = false) {
  if (!state.job) return;
  const iframe = $('#preview-frame');
  if (!iframe) return;
  const src = apiUrl(`/api/jobs/${state.job.id}/preview/?v=${state.job.finishedAt || 0}`);
  if (force || iframe.src !== new URL(src, location.href).href) {
    iframe.src = src;
  }
}

function renderDetails() {
  const job = state.job;
  const m = state.manifest || {};
  if (!job) return;
  const stats = m.stats || job.stats || {};

  $('#d-url').textContent = m.url || job.url || '—';
  $('#d-final').textContent = m.finalUrl || job.finalUrl || '—';
  $('#d-time').textContent = m.clonedAt ? new Date(m.clonedAt).toLocaleString() : '—';
  $('#d-assets').textContent = `${stats.assets ?? 0} files · ${stats.assetsHuman || fmtBytes(stats.assetsBytes)}`;
  $('#d-size').textContent = stats.zipHuman || (stats.zipBytes ? fmtBytes(stats.zipBytes) : (m.files?.zip === null ? 'Unavailable' : '—'));
  $('#d-mocks').textContent = String(stats.apiMocks ?? 0);
  $('#d-fb').textContent = String(stats.fallbacks ?? 0);

  const warnings = Array.isArray(m.warnings) ? m.warnings : [];
  const block = $('#warn-block');
  const list = $('#warn-list');
  if (warnings.length) {
    block.classList.remove('hidden');
    list.innerHTML = warnings.map((w) => `<li>${esc(w)}</li>`).join('');
  } else {
    block.classList.add('hidden');
    list.innerHTML = '';
  }
}

async function ensureBundleLoaded() {
  const job = state.job;
  if (!job || job.status !== 'done') return;
  if (state.bundleLoadedJobId === job.id || state.bundleLoadingJobId === job.id) return;

  state.bundleLoadingJobId = job.id;
  try {
    await loadWorkspaceBundle(job, state.manifest);
    if (state.job?.id === job.id) {
      state.bundleLoadedJobId = job.id;
    }
  } finally {
    if (state.bundleLoadingJobId === job.id) {
      state.bundleLoadingJobId = null;
    }
  }
}

function setWorkspaceView(view) {
  const validViews = new Set(['split', 'preview', 'source', 'shots', 'inspectors', 'details']);
  const next = validViews.has(view) ? view : 'split';
  state.view = next;

  const grid = $('#workspace-grid');
  if (grid) grid.setAttribute('data-view', next);

  $$('.workspace-tab').forEach((tab) => {
    const active = tab.dataset.view === next;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
  });

  if (next === 'shots') {
    applyShotVp();
  }
  if ((next === 'split' || next === 'source' || next === 'inspectors') && state.job?.status === 'done') {
    ensureBundleLoaded();
  }
}

function resetWorkspaceInspectorState() {
  state.bundleLoadedJobId = null;
  state.bundleLoadingJobId = null;
  clearWorkspaceBundle();
}

function renderResult(job, manifest, { fresh = false } = {}) {
  const card = $('#result');
  if (!card) return;
  if (!job || job.status !== 'done') {
    card.classList.add('hidden');
    return;
  }

  resetWorkspaceInspectorState();
  state.job = job;
  state.manifest = manifest || job.manifest || null;
  card.classList.remove('hidden');

  const m = state.manifest || {};
  const stats = m.stats || job.stats || {};

  const freshBadge = $('#fresh-badge');
  if (freshBadge) {
    freshBadge.textContent = fresh ? 'Freshly extracted.' : 'Saved extraction';
  }

  $('#result-title').textContent = m.title || job.title || hostOf(job.url);
  $('#result-url').textContent = job.finalUrl || job.url;

  const badges = [];
  badges.push(`<span class="badge"><b>${esc(job.mode === 'live' ? 'Live JS + 3D' : 'Static UI')}</b></span>`);
  if (stats.assets != null) badges.push(`<span class="badge"><b>${stats.assets}</b> assets</span>`);
  if (stats.assetsHuman || stats.assetsBytes != null) {
    badges.push(`<span class="badge"><b>${esc(stats.assetsHuman || fmtBytes(stats.assetsBytes))}</b></span>`);
  }
  if (stats.apiMocks) badges.push(`<span class="badge"><b>${stats.apiMocks}</b> API mocks</span>`);
  if (stats.fallbacks != null) badges.push(`<span class="badge"><b>${stats.fallbacks}</b> fallbacks</span>`);
  if ((m.warnings || []).length) badges.push(`<span class="badge"><b>${m.warnings.length}</b> warnings</span>`);
  if (m.elapsedMs) badges.push(`<span class="badge"><b>${(m.elapsedMs / 1000).toFixed(1)}s</b></span>`);
  $('#result-badges').innerHTML = badges.join('');

  const openBtn = $('#btn-open');
  if (openBtn) openBtn.href = apiUrl(`/api/jobs/${job.id}/preview/`);

  const dlBtn = $('#btn-download');
  if (dlBtn) {
    if (m.files?.zip === null) {
      dlBtn.classList.add('disabled');
      dlBtn.setAttribute('aria-disabled', 'true');
      dlBtn.removeAttribute('href');
      dlBtn.removeAttribute('download');
      dlBtn.title = 'bundle.zip is unavailable for this clone';
    } else {
      dlBtn.classList.remove('disabled');
      dlBtn.setAttribute('aria-disabled', 'false');
      dlBtn.href = apiUrl(`/api/jobs/${job.id}/download`);
      dlBtn.setAttribute('download', '');
      dlBtn.title = 'Download complete bundle.zip';
    }
  }

  $('#frame-address').textContent = job.finalUrl || job.url;
  $('#preview-note').textContent = job.mode === 'live'
    ? 'Live sandbox (local scripts + API mocks)'
    : 'Static CSP (script-src none · connect-src none)';

  const rawVps = job.viewports?.length ? [...job.viewports] : ['desktop', 'mobile'];
  if (!rawVps.includes('desktop')) rawVps.unshift('desktop');
  const shotVps = getAvailableShots(job, state.manifest);

  state.previewVp = rawVps.includes(state.previewVp) ? state.previewVp : rawVps[0];
  state.shotVp = shotVps.includes(state.shotVp) ? state.shotVp : shotVps[0];

  $('#vp-seg').innerHTML = rawVps
    .map((vp) => `<button type="button" data-vp="${esc(vp)}" class="${vp === state.previewVp ? 'active' : ''}" aria-pressed="${vp === state.previewVp ? 'true' : 'false'}">${esc(vpLabel(vp))}</button>`)
    .join('');

  $('#shot-seg').innerHTML = shotVps
    .map((vp) => `<button type="button" data-vp="${esc(vp)}" class="${vp === state.shotVp ? 'active' : ''}" aria-pressed="${vp === state.shotVp ? 'true' : 'false'}">${esc(vpLabel(vp))}</button>`)
    .join('');

  applyPreviewVp();
  applyShotVp();
  renderDetails();
  loadFrame(true);

  const autoInspect = $('#opt-auto-inspect')?.checked ?? true;
  if (autoInspect || state.view === 'split' || state.view === 'source' || state.view === 'inspectors') {
    ensureBundleLoaded();
  }
}

function renderHistory() {
  const wrap = $('#history');
  if (!wrap) return;
  if (!state.jobs.length) {
    wrap.innerHTML = `
      <div class="history-empty">
        ${HIVE_EMPTY_SVG}
        <div>No clones in the hive yet — paste a URL above to extract your first interface.</div>
      </div>`;
    return;
  }

  wrap.innerHTML = state.jobs
    .map((j) => {
      const active = state.job && state.job.id === j.id ? ' active' : '';
      const title = j.title || hostOf(j.url);
      const stats = j.stats || {};
      const inFlight = j.status === 'queued' || j.status === 'running';
      const meta =
        j.status === 'done'
          ? `${stats.assets ?? 0} assets · ${fmtTime(j.createdAt)}`
          : j.status === 'error'
          ? `failed · ${fmtTime(j.createdAt)}`
          : `${j.status} · ${Math.round(j.progress || 0)}%`;

      return `
        <div class="job-row${active}" data-id="${esc(j.id)}">
          <span class="job-status ${esc(j.status)}" title="${esc(j.status)}"></span>
          <div class="job-info">
            <div class="job-title">${esc(title)}</div>
            <div class="job-url">${esc(j.url)}</div>
          </div>
          <div class="job-meta">${esc(j.mode === 'live' ? 'live · ' : 'static · ')}${esc(meta)}</div>
          <div class="job-actions">
            <button type="button" class="btn ghost small" data-open="${esc(j.id)}" data-stop="1">Open</button>
            ${j.status === 'done' ? `<a class="icon-btn" href="${esc(apiUrl(`/api/jobs/${encodeURIComponent(j.id)}/download`))}" download title="Download bundle.zip" aria-label="Download bundle.zip" data-stop="1">${DOWNLOAD_SVG}</a>` : ''}
            <button type="button" class="icon-btn danger" data-del="${esc(j.id)}" data-stop="1" title="${inFlight ? 'Cannot delete while job is running' : 'Delete clone'}" aria-label="Delete clone" ${inFlight ? 'disabled' : ''}>${CLEAR_SVG}</button>
          </div>
        </div>`;
    })
    .join('');
}

async function refreshHistory() {
  try {
    const data = await api('/api/jobs');
    state.jobs = data.jobs || [];
    renderHistory();
  } catch {
    if (!state.jobs.length) renderHistory();
  }
}

function teardownSubscription() {
  if (state.es) {
    state.es.close();
    state.es = null;
  }
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function onJobUpdate(job) {
  if (!state.job || state.job.id !== job.id) return;
  state.job = { ...state.job, ...job };
  renderProgress(job);
  if (job.status === 'done') {
    teardownSubscription();
    showFinished(job.id);
  } else if (job.status === 'error') {
    teardownSubscription();
    setBusy(false);
    refreshHistory();
  }
}

async function showFinished(jobId) {
  try {
    const full = await api(`/api/jobs/${jobId}`);
    state.job = full;
    renderProgress(full);
    renderResult(full, full.manifest, { fresh: true });
    $('#progress-card').classList.add('hidden');
    setBusy(false);
    showToast('Freshly extracted.', 'success');
    refreshHistory();
    checkHealth();
    history.replaceState(null, '', `#job=${jobId}`);
    selectJobRow(jobId);
  } catch (err) {
    setFormError(err.message);
    setBusy(false);
  }
}

function startPolling(jobId) {
  if (state.pollTimer) return;
  state.pollTimer = setInterval(async () => {
    try {
      const job = await api(`/api/jobs/${jobId}`);
      onJobUpdate(job);
    } catch {
      // retry on next tick
    }
  }, 850);
}

function subscribe(jobId) {
  teardownSubscription();
  if (typeof EventSource !== 'function') {
    startPolling(jobId);
    return;
  }
  const es = new EventSource(apiUrl(`/api/jobs/${jobId}/events`));
  state.es = es;
  es.addEventListener('job', (ev) => {
    try {
      onJobUpdate(JSON.parse(ev.data));
    } catch {
      // ignore malformed chunk
    }
  });
  es.onerror = () => {
    es.close();
    state.es = null;
    if (state.job && state.job.id === jobId && state.job.status !== 'done' && state.job.status !== 'error') {
      startPolling(jobId);
    }
  };
}

function selectJobRow(id) {
  $$('.job-row').forEach((r) => r.classList.toggle('active', r.dataset.id === id));
}

async function loadJob(jobId, { quiet = false } = {}) {
  teardownSubscription();
  try {
    const full = await api(`/api/jobs/${jobId}`);
    state.job = full;
    history.replaceState(null, '', `#job=${jobId}`);
    selectJobRow(jobId);
    if (full.status === 'done') {
      $('#progress-card').classList.add('hidden');
      renderResult(full, full.manifest, { fresh: false });
      setBusy(false);
    } else if (full.status === 'error') {
      resetWorkspaceInspectorState();
      $('#result').classList.add('hidden');
      renderProgress(full);
      setBusy(false);
    } else {
      resetWorkspaceInspectorState();
      $('#result').classList.add('hidden');
      renderProgress(full);
      setBusy(true);
      subscribe(jobId);
    }
  } catch (err) {
    if (!quiet) setFormError(err.message);
  }
}

function validateAndNormalizeUrl(rawInput) {
  const raw = String(rawInput ?? '').trim();
  if (!raw) {
    throw new Error('Please enter a website URL (for example, https://example.com).');
  }
  if (/\s/.test(raw)) {
    throw new Error('URLs cannot contain spaces. Check the address and try again.');
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw);
  if (hasScheme && !/^https?:\/\//i.test(raw)) {
    throw new Error('Only http:// and https:// URLs are supported.');
  }
  const normalized = hasScheme ? raw : `https://${raw}`;
  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error('Please enter a valid http:// or https:// URL.');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    throw new Error('Please enter a valid http:// or https:// URL.');
  }
  return parsed.toString();
}

function collectAuth() {
  const raw = $('#auth-input')?.value.trim() || '';
  const cookies = [];
  if (raw) {
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx < 1) continue;
      cookies.push({ name: part.slice(0, idx).trim(), value: part.slice(idx + 1).trim() });
    }
  }

  const headersRaw = $('#headers-input')?.value.trim() || '';
  let headers = null;
  if (headersRaw) {
    let parsed;
    try {
      parsed = JSON.parse(headersRaw);
    } catch {
      throw new Error('Extra request headers must be valid JSON.');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Extra request headers must be a JSON object, e.g. {"authorization":"Bearer ..."}.');
    }
    headers = parsed;
  }
  return { cookies, headers };
}

async function submitClone(ev) {
  ev.preventDefault();
  setFormError('');

  let url;
  try {
    url = validateAndNormalizeUrl($('#url-input')?.value);
  } catch (err) {
    setFormError(err.message);
    $('#url-input')?.focus();
    return;
  }

  const viewports = $$('input[name="vp"]:checked').map((c) => c.value);
  if (!viewports.includes('desktop')) viewports.unshift('desktop');

  let auth;
  try {
    auth = collectAuth();
  } catch (err) {
    setFormError(err.message);
    return;
  }

  const mode = $('#mode-input')?.value === 'static' ? 'static' : 'live';

  setBusy(true);
  resetWorkspaceInspectorState();
  $('#result')?.classList.add('hidden');
  $('#progress-card')?.classList.add('hidden');

  try {
    const job = await api('/api/jobs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url, viewports, mode, ...auth }),
    });
    state.job = job;
    history.replaceState(null, '', `#job=${job.id}`);
    renderProgress(job);
    refreshHistory();
    subscribe(job.id);
  } catch (err) {
    setFormError(err.message);
    setBusy(false);
  }
}

async function handlePasteUrl() {
  setFormError('');
  const input = $('#url-input');
  if (!navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
    setFormError('Clipboard access is unavailable here. Paste the URL manually.');
    showToast('Clipboard access unavailable.', 'error');
    input?.focus();
    return;
  }
  try {
    const text = (await navigator.clipboard.readText()).trim();
    if (!text) {
      showToast('Clipboard is empty.', 'info');
      input?.focus();
      return;
    }
    if (input) {
      input.value = text;
      input.focus();
    }
    showToast('URL pasted from clipboard.', 'info');
  } catch {
    setFormError('Clipboard permission was denied. Paste the URL manually.');
    showToast('Clipboard permission denied.', 'error');
    input?.focus();
  }
}

function handleClearUrl() {
  setFormError('');
  const input = $('#url-input');
  if (input) {
    input.value = '';
    input.focus();
  }
}

function wire() {
  $('#clone-form')?.addEventListener('submit', submitClone);
  $('#url-input')?.addEventListener('input', () => setFormError(''));
  $('#btn-paste')?.addEventListener('click', handlePasteUrl);
  $('#btn-clear')?.addEventListener('click', handleClearUrl);

  $('#btn-retry-url')?.addEventListener('click', () => {
    $('#progress-card')?.classList.add('hidden');
    setFormError('');
    const input = $('#url-input');
    if (input) {
      input.focus();
      input.select();
    }
  });

  $$('.workspace-tab').forEach((tab) => {
    tab.addEventListener('click', () => setWorkspaceView(tab.dataset.view));
  });

  $('#opt-auto-inspect')?.addEventListener('change', (e) => {
    if (e.target.checked && state.job?.status === 'done') {
      ensureBundleLoaded();
    }
  });

  $('#vp-seg')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-vp]');
    if (!btn) return;
    state.previewVp = btn.dataset.vp;
    applyPreviewVp();
  });

  $('#shot-seg')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-vp]');
    if (!btn) return;
    state.shotVp = btn.dataset.vp;
    applyShotVp();
  });

  $('#btn-compare')?.addEventListener('click', () => {
    state.compare = !state.compare;
    $('#compare-wrap')?.classList.toggle('split', state.compare);
    $('#compare-shot')?.classList.toggle('hidden', !state.compare);
    $('#btn-compare')?.classList.toggle('active', state.compare);
    $('#btn-compare')?.setAttribute('aria-pressed', state.compare ? 'true' : 'false');
    applyPreviewVp();
  });

  $('#btn-reload')?.addEventListener('click', () => loadFrame(true));
  $('#refresh-history')?.addEventListener('click', refreshHistory);

  $('#history')?.addEventListener('click', async (e) => {
    const openBtn = e.target.closest('[data-open]');
    if (openBtn) {
      e.stopPropagation();
      loadJob(openBtn.dataset.open);
      return;
    }

    const del = e.target.closest('[data-del]');
    if (del) {
      e.stopPropagation();
      if (del.disabled) return;
      const id = del.dataset.del;
      try {
        await api(`/api/jobs/${id}`, { method: 'DELETE' });
        if (state.job && state.job.id === id) {
          teardownSubscription();
          state.job = null;
          state.manifest = null;
          resetWorkspaceInspectorState();
          $('#result')?.classList.add('hidden');
          $('#progress-card')?.classList.add('hidden');
          history.replaceState(null, '', location.pathname);
        }
        await refreshHistory();
        showToast('Clone removed from hive.', 'info');
      } catch (err) {
        setFormError(err.message);
      }
      return;
    }

    if (e.target.closest('[data-stop]')) return;
    const row = e.target.closest('.job-row');
    if (row) loadJob(row.dataset.id);
  });
}

async function boot() {
  initThemeAndNav();
  initInspector(
    { sourceEl: $('#pane-source'), inspectorsEl: $('#pane-inspectors') },
    { onCopy: () => showToast('Honey collected!', 'success') },
  );
  const apiInput = $('#api-base-input');
  if (apiInput) {
    apiInput.value = getApiBase();
    apiInput.addEventListener('change', async () => {
      try {
        const next = setApiBase(apiInput.value);
        apiInput.value = next;
        await Promise.all([checkHealth(), refreshHistory()]);
        showToast(next ? `Backend set to ${next}` : 'Using same-origin /api', 'info');
      } catch (err) {
        setFormError(err.message);
      }
    });
  }
  wire();

  try {
    await Promise.all([checkHealth(), refreshHistory()]);
  } finally {
    hideBootLoader();
  }

  const m = location.hash.match(/job=([a-f0-9-]+)/i);
  if (m) loadJob(m[1], { quiet: true });
  setInterval(checkHealth, 15000);
}

boot();
