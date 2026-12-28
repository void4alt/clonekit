import {
  BEE_SVG,
  BEE_FAVICON_DATA_URL,
  HONEYCOMB_SVG,
  SUN_SVG,
  MOON_SVG,
  PASTE_SVG,
  CLEAR_SVG,
  CHECK_SVG,
  WARN_SVG,
  CODE_SVG,
  MENU_SVG,
} from './assets-svg.js';

const THEME_KEY = 'clonekit-theme';
let initialized = false;
let lastFocusedEl = null;
let buzzTimer = null;

const MODAL_CONTENT = {
  docs: {
    title: 'Documentation',
    html: `
      <div class="modal-section">
        <h3>Clone Modes</h3>
        <ul>
          <li><strong>Live JS + 3D</strong> (<code>mode: "live"</code>): Runs localized page scripts, WebGL/Canvas scenes, and recorded JSON/API mocks in a sandboxed iframe.</li>
          <li><strong>Static UI</strong> (<code>mode: "static"</code>): Strips runtime scripts and enforces <code>script-src 'none'</code> in preview for clean HTML/CSS/asset inspection.</li>
        </ul>
      </div>
      <div class="modal-section">
        <h3>Capture Pipeline &amp; Fidelity</h3>
        <p>CloneKit launches headless Chromium via Playwright, waits for network settle and lazy-scrolled assets, captures full-page viewport screenshots (<code>desktop.png</code> 1440×900, optional <code>tablet.png</code> 768×1024 and <code>mobile.png</code> 390×844), localizes stylesheets/fonts/images, and packages <code>bundle.zip</code>.</p>
        <p>Sites with heavy bot protection, authentication walls, or cross-origin canvas/video restrictions may emit honest fidelity warnings in <strong>Details &amp; Warnings</strong>.</p>
      </div>
      <div class="modal-section">
        <h3>Security, SSRF &amp; Preview CSP</h3>
        <ul>
          <li><strong>SSRF Guard</strong>: Blocks loopback, link-local, RFC1918 private IPs, and non-HTTP(S) schemes before any browser navigation.</li>
          <li><strong>Sandboxed Preview</strong>: Served with <code>X-Content-Type-Options: nosniff</code>, <code>Cache-Control: no-store</code>, and strict mode-specific CSP.</li>
          <li><strong>Allowed Custom Headers</strong>: <code>authorization</code>, <code>cookie</code>, <code>x-api-key</code>, <code>accept-language</code>, <code>referer</code>, <code>origin</code>, <code>x-csrf-token</code>, <code>x-requested-with</code>.</li>
        </ul>
      </div>
      <div class="modal-section">
        <h3>HTTP API Endpoints</h3>
        <pre class="modal-code">GET  /api/health
GET  /api/jobs
POST /api/jobs                 { url, viewports, mode, headers, cookies }
GET  /api/jobs/:id             Job + manifest.json
GET  /api/jobs/:id/events      Live SSE progress stream
GET  /api/jobs/:id/preview/    Sandboxed localized preview
GET  /api/jobs/:id/shots/:name Viewport PNG screenshot
GET  /api/jobs/:id/download    Complete bundle.zip</pre>
      </div>
    `,
  },
  changelog: {
    title: 'Changelog',
    html: `
      <div class="modal-section">
        <h3>v1.0.0 — Honeycomb Workbench</h3>
        <ul>
          <li>Warm retro honey-bee &amp; honeycomb developer-tool UI with light and dark theme support.</li>
          <li>Custom crisp pixel-art bee mascot, honeycomb motifs, and pixel hive empty state (zero emoji substitutes).</li>
          <li>5-step live SSE progress tracker mapped faithfully to backend capture stages.</li>
          <li>Split-pane workspace with live responsive preview, viewport comparison, and captured screenshots.</li>
          <li>Client-side <code>bundle.zip</code> reader, file tree, asset explorer, syntax-highlighted viewer with line numbers, and HTML/CSS/JSON formatter &amp; minifier.</li>
          <li>6 client-side inspectors: Color Palette, Fonts, Images &amp; Media, Links, Metadata/SEO, and DOM/CSS Structure.</li>
        </ul>
      </div>
      <div class="modal-section">
        <h3>Core Engine (Backend)</h3>
        <ul>
          <li>Playwright capture engine with automatic asset localization, CSS <code>@import</code> inlining, fallback snapshots, and API response mocking.</li>
          <li>Built-in SSRF protection and strict preview Content-Security-Policy headers.</li>
        </ul>
      </div>
    `,
  },
  examples: {
    title: 'Public Examples',
    html: `
      <div class="modal-section">
        <p>Pick a safe public URL to pre-fill the cloner input and test different capture profiles:</p>
        <div class="example-list">
          <div class="example-item">
            <div>
              <strong>Example Domain</strong>
              <div class="example-url">https://example.com</div>
              <div class="example-desc">Minimal HTML &amp; inline CSS — fast verification for static/live extraction and inspectors.</div>
            </div>
            <button type="button" class="btn primary small" data-example-url="https://example.com">Use URL</button>
          </div>
          <div class="example-item">
            <div>
              <strong>Wikipedia Portal</strong>
              <div class="example-url">https://www.wikipedia.org</div>
              <div class="example-desc">Multi-language layout, localized fonts, vector icons, and rich link/SEO metadata.</div>
            </div>
            <button type="button" class="btn primary small" data-example-url="https://www.wikipedia.org">Use URL</button>
          </div>
          <div class="example-item">
            <div>
              <strong>Three.js WebGL Keyframes</strong>
              <div class="example-url">https://threejs.org/examples/webgl_animation_keyframes.html</div>
              <div class="example-desc">Live JS + 3D WebGL scene with binary assets and animation loop.</div>
            </div>
            <button type="button" class="btn primary small" data-example-url="https://threejs.org/examples/webgl_animation_keyframes.html">Use URL</button>
          </div>
          <div class="example-item">
            <div>
              <strong>Hacker News</strong>
              <div class="example-url">https://news.ycombinator.com</div>
              <div class="example-desc">Classic compact table/DOM layout with dense external links and clean CSS tokens.</div>
            </div>
            <button type="button" class="btn primary small" data-example-url="https://news.ycombinator.com">Use URL</button>
          </div>
        </div>
      </div>
    `,
  },
  github: {
    title: 'Project & CLI Reference',
    html: `
      <div class="modal-section">
        <h3>GitHub Repository</h3>
        <p><a class="btn primary small" href="https://github.com/void4alt/clonekit" target="_blank" rel="noopener noreferrer">github.com/void4alt/clonekit ↗</a></p>
      </div>
      <div class="modal-section">
        <h3>Local Repository Layout</h3>
        <pre class="modal-code">site-cloner/
├── src/          Express server, Playwright capture, CSS/DOM localizer, zip
├── public/       Static HTML/CSS/ES module workbench UI
├── test/         Smoke &amp; Playwright UI verification suites
└── data/jobs/    Local cloned bundles, screenshots &amp; manifests</pre>
      </div>
      <div class="modal-section">
        <h3>CLI &amp; Server Commands</h3>
        <pre class="modal-code"># Clone and start the local web workbench (http://127.0.0.1:4173)
git clone https://github.com/void4alt/clonekit.git
cd clonekit && npm install && npx playwright install chromium
npm start

# Clone a site directly from the command line
npm run clone -- https://example.com --mode=live

# Run backend smoke &amp; UI verification suites
npm test
npm run test:ui</pre>
      </div>
    `,
  },
  privacy: {
    title: 'Privacy',
    html: `
      <div class="modal-section">
        <h3>Local-First Operation</h3>
        <p>CloneKit runs directly on your own machine. Target URLs, rendered DOM snapshots, captured screenshots, and generated <code>bundle.zip</code> archives are stored locally inside <code>data/jobs/</code> and are never uploaded to external telemetry or cloud services.</p>
      </div>
      <div class="modal-section">
        <h3>Optional Auth Credentials</h3>
        <p>Cookies and custom request headers entered under Configuration are held in memory only for the requested Playwright session and filtered against an explicit header allowlist. Theme preference is stored locally in <code>localStorage</code> under <code>clonekit-theme</code>.</p>
      </div>
    `,
  },
  terms: {
    title: 'Terms of Use',
    html: `
      <div class="modal-section">
        <h3>Responsible Capture</h3>
        <ul>
          <li>Use CloneKit only on websites you own, control, or have explicit permission to inspect and archive.</li>
          <li>Respect site terms of service, copyright, intellectual property, and rate limits.</li>
          <li>Do not use CloneKit to bypass paywalls, steal proprietary user data, or probe internal/private networks (blocked by built-in SSRF guards).</li>
        </ul>
      </div>
    `,
  },
};

export function getTheme() {
  const attr = document.documentElement.getAttribute('data-theme');
  return attr === 'dark' ? 'dark' : 'light';
}

export function setTheme(theme) {
  const next = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', next);
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    // ignore storage restrictions
  }
  const btn = document.getElementById('theme-toggle');
  if (btn) {
    btn.innerHTML = next === 'dark' ? SUN_SVG : MOON_SVG;
    btn.setAttribute('aria-pressed', next === 'dark' ? 'true' : 'false');
    btn.setAttribute('aria-label', next === 'dark' ? 'Switch to light mode' : 'Switch to dark mode');
    btn.title = next === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
  }
  const mBtn = document.getElementById('mobile-theme-toggle');
  if (mBtn) {
    mBtn.textContent = next === 'dark' ? 'Light mode' : 'Dark mode';
  }
  return next;
}

export function showToast(message, variant = 'info') {
  const container = document.getElementById('toast-container');
  if (!container || !message) return;

  while (container.children.length >= 4) {
    container.firstElementChild?.remove();
  }

  const toast = document.createElement('div');
  toast.className = `toast ${variant}`;
  const icon =
    variant === 'error'
      ? WARN_SVG
      : variant === 'honey' || variant === 'success'
      ? CHECK_SVG
      : HONEYCOMB_SVG;

  toast.innerHTML = `<span class="toast-icon" aria-hidden="true">${icon}</span><span class="toast-msg"></span>`;
  toast.querySelector('.toast-msg').textContent = String(message);
  container.appendChild(toast);

  setTimeout(() => {
    toast.classList.add('leaving');
    setTimeout(() => toast.remove(), 220);
  }, 3200);
}

export function openModal(key) {
  const spec = MODAL_CONTENT[key];
  const backdrop = document.getElementById('modal-backdrop');
  const titleEl = document.getElementById('modal-title');
  const bodyEl = document.getElementById('modal-body');
  const closeBtn = document.getElementById('modal-close');
  if (!spec || !backdrop || !titleEl || !bodyEl) return;

  lastFocusedEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  titleEl.textContent = spec.title;
  bodyEl.innerHTML = spec.html;
  backdrop.classList.remove('hidden');
  backdrop.setAttribute('aria-hidden', 'false');
  document.body.classList.add('modal-open');
  closeMobileNav();
  if (closeBtn) closeBtn.focus();
}

export function closeModal() {
  const backdrop = document.getElementById('modal-backdrop');
  if (!backdrop || backdrop.classList.contains('hidden')) return;
  backdrop.classList.add('hidden');
  backdrop.setAttribute('aria-hidden', 'true');
  document.body.classList.remove('modal-open');
  if (lastFocusedEl && typeof lastFocusedEl.focus === 'function') {
    lastFocusedEl.focus();
  }
  lastFocusedEl = null;
}

function setMobileNavOpen(open) {
  const drawer = document.getElementById('mobile-nav');
  const toggle = document.getElementById('nav-toggle');
  if (!drawer || !toggle) return;
  drawer.classList.toggle('hidden', !open);
  drawer.setAttribute('aria-hidden', open ? 'false' : 'true');
  toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function closeMobileNav() {
  setMobileNavOpen(false);
}

function scrollToWorkspaceAndFocus() {
  closeMobileNav();
  const input = document.getElementById('url-input');
  const workspace = document.getElementById('workspace');
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  if (workspace) {
    workspace.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
  }
  if (input) {
    input.focus({ preventScroll: true });
  }
}

function hydrateSvgSlots() {
  const favicon = document.querySelector('link[rel="icon"]');
  if (favicon) {
    favicon.setAttribute('href', BEE_FAVICON_DATA_URL);
  }

  const brandBee = document.getElementById('brand-bee-slot');
  if (brandBee) brandBee.innerHTML = BEE_SVG;

  const heroBee = document.querySelector('#hero-bee .hero-bee-sprite');
  if (heroBee) heroBee.innerHTML = BEE_SVG;

  document.querySelectorAll('.working-bee').forEach((slot) => {
    slot.innerHTML = BEE_SVG;
  });

  const pasteBtn = document.getElementById('btn-paste');
  if (pasteBtn) pasteBtn.innerHTML = `${PASTE_SVG}<span>Paste</span>`;

  const clearBtn = document.getElementById('btn-clear');
  if (clearBtn) clearBtn.innerHTML = `${CLEAR_SVG}<span>Clear</span>`;

  const navToggle = document.getElementById('nav-toggle');
  if (navToggle) navToggle.innerHTML = MENU_SVG;

  const footBee = document.getElementById('foot-bee-slot');
  if (footBee) footBee.innerHTML = BEE_SVG;

  const footComb = document.getElementById('foot-comb-slot');
  if (footComb) footComb.innerHTML = HONEYCOMB_SVG;

  const modalIcon = document.getElementById('modal-icon-slot');
  if (modalIcon) modalIcon.innerHTML = CODE_SVG;

  const modalClose = document.getElementById('modal-close');
  if (modalClose) modalClose.innerHTML = `${CLEAR_SVG}<span class="sr-only">Close</span>`;
}

export function initThemeAndNav() {
  if (initialized) return;
  initialized = true;

  hydrateSvgSlots();

  let savedTheme = 'light';
  try {
    const raw = localStorage.getItem(THEME_KEY);
    if (raw === 'dark' || raw === 'light') savedTheme = raw;
  } catch {
    savedTheme = getTheme();
  }
  setTheme(savedTheme);

  const toggleBtn = document.getElementById('theme-toggle');
  if (toggleBtn) {
    toggleBtn.addEventListener('click', () => {
      setTheme(getTheme() === 'dark' ? 'light' : 'dark');
    });
  }

  const mobileThemeBtn = document.getElementById('mobile-theme-toggle');
  if (mobileThemeBtn) {
    mobileThemeBtn.addEventListener('click', () => {
      setTheme(getTheme() === 'dark' ? 'light' : 'dark');
    });
  }

  const navToggle = document.getElementById('nav-toggle');
  if (navToggle) {
    navToggle.addEventListener('click', () => {
      const expanded = navToggle.getAttribute('aria-expanded') === 'true';
      setMobileNavOpen(!expanded);
    });
  }

  document.getElementById('btn-get-started')?.addEventListener('click', scrollToWorkspaceAndFocus);
  document.getElementById('mobile-get-started')?.addEventListener('click', scrollToWorkspaceAndFocus);

  document.querySelectorAll('[data-nav="product"]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.preventDefault();
      scrollToWorkspaceAndFocus();
    });
  });

  document.addEventListener('click', (e) => {
    const modalTrigger = e.target.closest('[data-modal]');
    if (modalTrigger) {
      e.preventDefault();
      openModal(modalTrigger.dataset.modal);
      return;
    }

    const exampleBtn = e.target.closest('[data-example-url]');
    if (exampleBtn) {
      const url = exampleBtn.dataset.exampleUrl;
      const input = document.getElementById('url-input');
      const err = document.getElementById('form-error');
      if (err) err.textContent = '';
      if (input && url) {
        input.value = url;
        closeModal();
        input.focus();
        showToast('Example URL loaded into cloner.', 'info');
      }
    }
  });

  document.getElementById('modal-close')?.addEventListener('click', closeModal);
  document.getElementById('modal-backdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal-backdrop') closeModal();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeModal();
      closeMobileNav();
    }
  });

  window.addEventListener('resize', () => {
    if (window.innerWidth > 860) closeMobileNav();
  });

  const heroBee = document.getElementById('hero-bee');
  if (heroBee) {
    heroBee.addEventListener('click', () => {
      heroBee.classList.remove('is-buzzing');
      void heroBee.offsetWidth;
      heroBee.classList.add('is-buzzing');
      clearTimeout(buzzTimer);
      buzzTimer = setTimeout(() => heroBee.classList.remove('is-buzzing'), 700);
    });
  }

  document.querySelectorAll('input[name="vp"][data-locked="true"]').forEach((cb) => {
    cb.addEventListener('click', (e) => {
      e.preventDefault();
      cb.checked = true;
      showToast('Desktop 1440px is required by the capture backend.', 'info');
    });
  });
}
