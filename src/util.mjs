import crypto from 'node:crypto';
import path from 'node:path';

export function sha1(input) {
  return crypto.createHash('sha1').update(input).digest('hex');
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function stripHash(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.toString();
  } catch {
    return url;
  }
}

export function resolveUrl(raw, base) {
  if (!raw || typeof raw !== 'string') return null;
  const t = raw.trim();
  if (!t) return null;
  if (/^(data|blob|about|javascript|mailto|tel|sms|geo|magnet):/i.test(t)) return null;
  if (t.startsWith('#')) return null;
  try {
    const u = new URL(t, base);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    u.hash = '';
    return u.toString();
  } catch {
    return null;
  }
}

export function isDataUri(raw) {
  return typeof raw === 'string' && /^data:/i.test(raw.trim());
}

const MIME_EXT = [
  [/^image\/jpeg/i, 'jpg'],
  [/^image\/png/i, 'png'],
  [/^image\/webp/i, 'webp'],
  [/^image\/gif/i, 'gif'],
  [/^image\/svg\+xml/i, 'svg'],
  [/^image\/avif/i, 'avif'],
  [/^image\/apng/i, 'apng'],
  [/^image\/bmp/i, 'bmp'],
  [/^image\/x-icon/i, 'ico'],
  [/^image\/vnd\.microsoft\.icon/i, 'ico'],
  [/^image\/tiff/i, 'tiff'],
  [/^font\/woff2/i, 'woff2'],
  [/^font\/woff/i, 'woff'],
  [/^font\/ttf/i, 'ttf'],
  [/^font\/otf/i, 'otf'],
  [/^application\/font-woff2/i, 'woff2'],
  [/^application\/font-woff/i, 'woff'],
  [/^application\/x-font-woff/i, 'woff'],
  [/^application\/x-font-ttf/i, 'ttf'],
  [/^application\/x-font-otf/i, 'otf'],
  [/^font\/sfnt/i, 'ttf'],
  [/^application\/vnd\.ms-fontobject/i, 'eot'],
  [/^text\/css/i, 'css'],
  [/^text\/javascript/i, 'js'],
  [/^application\/javascript/i, 'js'],
  [/^application\/x-javascript/i, 'js'],
  [/^text\/ecmascript/i, 'js'],
  [/^application\/json/i, 'json'],
  [/^text\/json/i, 'json'],
  [/^video\/webm/i, 'webm'],
  [/^video\/mp4/i, 'mp4'],
  [/^audio\/mpeg/i, 'mp3'],
  [/^audio\/ogg/i, 'ogg'],
  [/^application\/wasm/i, 'wasm'],
  [/^model\/gltf-binary/i, 'glb'],
  [/^model\/gltf\+json/i, 'gltf'],
];

const EXT_MIME = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  apng: 'image/apng',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  tiff: 'image/tiff',
  tif: 'image/tiff',
  woff2: 'font/woff2',
  woff: 'font/woff',
  ttf: 'font/ttf',
  otf: 'font/otf',
  eot: 'application/vnd.ms-fontobject',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  json: 'application/json',
  html: 'text/html',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  wasm: 'application/wasm',
  glb: 'model/gltf-binary',
  gltf: 'model/gltf+json',
  bin: 'application/octet-stream',
  riv: 'application/octet-stream',
  lottie: 'application/json',
  zip: 'application/zip',
};

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'svg', 'avif', 'apng', 'bmp', 'ico', 'tiff', 'tif']);
const FONT_EXT = new Set(['woff2', 'woff', 'ttf', 'otf', 'eot']);
const SCRIPT_EXT = new Set(['js', 'mjs']);
const DATA_EXT = new Set([
  'json', 'webm', 'mp4', 'mp3', 'ogg', 'wasm', 'glb', 'gltf', 'bin', 'drc',
  'hdr', 'exr', 'ktx2', 'basis', 'dds', 'riv', 'lottie', 'glsl', 'vert', 'frag', 'obj', 'mtl', 'fbx',
]);

export function extFromContentType(contentType) {
  if (!contentType) return null;
  const mime = String(contentType).split(';')[0].trim().toLowerCase();
  for (const [re, ext] of MIME_EXT) {
    if (re.test(mime)) return ext;
  }
  return null;
}

export function extFromUrl(url) {
  try {
    const u = new URL(url);
    const last = u.pathname.split('/').pop() || '';
    const m = last.match(/\.([a-z0-9]{1,6})$/i);
    if (!m) return null;
    return m[1].toLowerCase();
  } catch {
    return null;
  }
}

export function classifyExt(ext) {
  if (!ext) return 'img';
  if (ext === 'css') return 'css';
  if (FONT_EXT.has(ext)) return 'fonts';
  if (SCRIPT_EXT.has(ext)) return 'js';
  if (DATA_EXT.has(ext)) return 'data';
  if (IMAGE_EXT.has(ext)) return 'img';
  return 'img';
}

export function pickExt({ contentType, url, category }) {
  let ext = extFromContentType(contentType);
  if (!ext) ext = extFromUrl(url);
  if (!ext || ext.length > 6 || !/^[a-z0-9]+$/i.test(ext)) {
    if (category === 'fonts') ext = 'woff2';
    else if (category === 'css') ext = 'css';
    else ext = 'bin';
  }
  return ext.toLowerCase();
}

export function mimeFromExt(ext) {
  return EXT_MIME[(ext || '').toLowerCase()] || 'application/octet-stream';
}

export function contentTypeForFile(filePath) {
  const ext = (path.extname(filePath) || '').replace('.', '').toLowerCase();
  return EXT_MIME[ext] || 'application/octet-stream';
}

export function relPosixPath(fromFileRel, targetRel) {
  const fromDir = path.posix.dirname(fromFileRel.split('\\').join('/'));
  return path.posix.relative(fromDir, targetRel.split('\\').join('/'));
}

export function truncate(s, n = 200) {
  const str = String(s ?? '');
  return str.length > n ? str.slice(0, n) + '…' : str;
}

export function humanBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${(v / 1024 / 1024).toFixed(2)} MB`;
}

export const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 768, height: 1024 },
  mobile: { width: 390, height: 844 },
};

export function normalizeViewportList(input) {
  const arr = Array.isArray(input) ? input : String(input || '').split(',');
  const out = [];
  for (const raw of arr) {
    const k = String(raw || '').trim().toLowerCase();
    if (VIEWPORTS[k] && !out.includes(k)) out.push(k);
  }
  if (!out.length) out.push('desktop', 'mobile');
  if (!out.includes('desktop')) out.unshift('desktop');
  return out;
}
