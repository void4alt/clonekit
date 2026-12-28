import dns from 'node:dns/promises';
import net from 'node:net';

function ipv4ToInt(ip) {
  const parts = ip.split('.').map((p) => parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

const PRIVATE_V4 = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
].map(([base, bits]) => {
  const n = ipv4ToInt(base);
  const mask = bits === 0 ? 0 : (~((1 << (32 - bits)) - 1)) >>> 0;
  return { n, mask };
});

function isPrivateV4(ip) {
  const n = ipv4ToInt(ip);
  if (n === null) return true;
  return PRIVATE_V4.some(({ n: base, mask }) => (n & mask) === (base & mask));
}

function normalizeV6(ip) {
  return ip.toLowerCase().split('%')[0];
}

function v6ToWords(ip) {
  let addr = normalizeV6(ip);
  if (addr === '::') return [0, 0, 0, 0, 0, 0, 0, 0];
  let embeddedV4 = null;
  const v4m = addr.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4m) {
    embeddedV4 = v4m[1];
    addr = addr.slice(0, -v4m[1].length);
    if (addr.endsWith(':')) addr += '0';
    if (addr.endsWith('::')) addr += '0';
  }
  const [leftRaw, rightRaw] = addr.split('::');
  const left = leftRaw ? leftRaw.split(':').filter(Boolean) : [];
  const right = rightRaw !== undefined ? rightRaw.split(':').filter(Boolean) : [];
  const fill = 8 - left.length - right.length - (embeddedV4 ? 2 : 0);
  const words = [];
  for (const w of left) words.push(parseInt(w, 16) || 0);
  for (let i = 0; i < Math.max(fill, 0); i++) words.push(0);
  for (const w of right) words.push(parseInt(w, 16) || 0);
  if (embeddedV4) {
    const n = ipv4ToInt(embeddedV4);
    if (n !== null) {
      words.push((n >>> 16) & 0xffff, n & 0xffff);
    }
  }
  while (words.length < 8) words.push(0);
  return words.slice(0, 8);
}

function isPrivateV6(ip) {
  const w = v6ToWords(ip);
  const zeroUpTo = (n) => w.slice(0, n).every((x) => x === 0);
  if (zeroUpTo(7) && (w[7] === 0 || w[7] === 1)) return true;
  if (zeroUpTo(5) && w[5] === 0xffff) {
    const v4 = `${w[6] >> 8}.${w[6] & 255}.${w[7] >> 8}.${w[7] & 255}`;
    return isPrivateV4(v4);
  }
  if ((w[0] & 0xfe00) === 0xfc00) return true;
  if ((w[0] & 0xffc0) === 0xfe80) return true;
  if ((w[0] & 0xff00) === 0xff00) return true;
  if (w[0] === 0x64 && w[1] === 0xff9b) {
    const v4 = `${w[6] >> 8}.${w[6] & 255}.${w[7] >> 8}.${w[7] & 255}`;
    return isPrivateV4(v4);
  }
  if (w[0] === 0x2001 && w[1] === 0x0db8) return true;
  return false;
}

export function isPrivateIp(ip) {
  const type = net.isIP(ip);
  if (type === 4) return isPrivateV4(ip);
  if (type === 6) return isPrivateV6(ip);
  return true;
}

function hostIsLocalName(hostname) {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal') ||
    h === 'metadata.google.internal'
  );
}

export async function assertPublicUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw Object.assign(new Error('Invalid URL'), { code: 'SSRF_BLOCKED' });
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw Object.assign(new Error('Only http(s) URLs are allowed'), { code: 'SSRF_BLOCKED' });
  }
  const host = u.hostname;
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (hostIsLocalName(bare)) {
    throw Object.assign(new Error(`Blocked local hostname: ${host}`), { code: 'SSRF_BLOCKED' });
  }
  if (net.isIP(bare)) {
    if (isPrivateIp(bare)) {
      throw Object.assign(new Error(`Blocked private address: ${bare}`), { code: 'SSRF_BLOCKED' });
    }
    return u.toString();
  }
  let addrs;
  try {
    addrs = await dns.lookup(bare, { all: true, verbatim: true });
  } catch (err) {
    throw Object.assign(new Error(`DNS lookup failed for ${host}: ${err.code || err.message}`), { code: 'DNS_FAILED' });
  }
  for (const a of addrs) {
    if (isPrivateIp(a.address)) {
      throw Object.assign(new Error(`Blocked: ${host} resolves to private address`), { code: 'SSRF_BLOCKED' });
    }
  }
  return u.toString();
}

export function isLiteralPrivateHost(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
    const h = u.hostname;
    const bare = h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
    if (hostIsLocalName(bare)) return true;
    if (net.isIP(bare)) return isPrivateIp(bare);
    return false;
  } catch {
    return true;
  }
}

export async function safeFetch(url, { timeoutMs = 8000, maxBytes = 25 * 1024 * 1024, maxHops = 5 } = {}) {
  let current = url;
  for (let hop = 0; hop <= maxHops; hop++) {
    await assertPublicUrl(current);
    let res;
    try {
      res = await fetch(current, {
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          'user-agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          accept: '*/*',
        },
      });
    } catch (err) {
      throw new Error(`fetch failed: ${err.message}`);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error(`redirect without location (${res.status})`);
      current = new URL(loc, current).toString();
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const lenHeader = res.headers.get('content-length');
    if (lenHeader && Number(lenHeader) > maxBytes) throw new Error('response too large');
    const contentType = res.headers.get('content-type') || '';
    const reader = res.body?.getReader();
    if (!reader) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) throw new Error('response too large');
      return { buffer: buf, contentType };
    }
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('response too large');
      }
      chunks.push(Buffer.from(value));
    }
    return { buffer: Buffer.concat(chunks, total), contentType };
  }
  throw new Error('too many redirects');
}
