const STORAGE_KEY = 'clonekit-api-base';

export function normalizeApiBase(raw) {
  const val = String(raw ?? '').trim();
  if (!val) return '';
  try {
    const u = new URL(val);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return (u.origin + u.pathname).replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function getApiBase() {
  try {
    const qp = new URLSearchParams(location.search).get('api');
    const normQp = qp ? normalizeApiBase(qp) : null;
    if (normQp) {
      localStorage.setItem(STORAGE_KEY, normQp);
      return normQp;
    }
    if (typeof window.CLONEKIT_API_BASE === 'string') {
      const normWin = normalizeApiBase(window.CLONEKIT_API_BASE);
      if (normWin) return normWin;
    }
    const saved = localStorage.getItem(STORAGE_KEY);
    return (saved && normalizeApiBase(saved)) || '';
  } catch {
    return '';
  }
}

export function setApiBase(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    try { localStorage.removeItem(STORAGE_KEY); } catch {}
    return '';
  }
  const norm = normalizeApiBase(trimmed);
  if (!norm) throw new Error('Backend API URL must start with http:// or https://');
  try { localStorage.setItem(STORAGE_KEY, norm); } catch {}
  return norm;
}

export function apiUrl(path) {
  const clean = path.startsWith('/') ? path : `/${path}`;
  const base = getApiBase();
  return base ? `${base}${clean}` : clean;
}
