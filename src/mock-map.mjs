export function parseApiResponses(mocks) {
  const entries = [];
  const seen = new Set();
  for (const [key, val] of mocks) {
    if (!val || typeof val.text !== 'string') continue;
    if (key.includes(' ')) continue;
    if (seen.has(val.url)) continue;
    seen.add(val.url);
    entries.push(val);
  }
  return entries;
}

export function matchMock(mocks, url, method = 'GET') {
  const m = String(method || 'GET').toUpperCase();
  const direct = mocks.get(`${m} ${url}`) || mocks.get(url) || mocks.get(`${m} ${new URL(url).origin}${new URL(url).pathname}${new URL(url).search}`);
  if (direct) return direct;
  const pathOnly = new URL(url).pathname + new URL(url).search;
  return mocks.get(pathOnly) || mocks.get(`GET ${pathOnly}`) || null;
}
