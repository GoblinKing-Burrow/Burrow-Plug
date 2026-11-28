export const LOGO_SOURCE = 'https://composio.dev/toolkits';
const MAX_BYTES = 4_000_000; // Composio's catalog page is currently about 2.5 MB decoded.
const DEADLINE_MS = 2_000;
const MAX_AGE_MS = 24 * 60 * 60_000;
const RETRY_MS = 5 * 60_000;

function safeLogoUrl(value) {
  if (typeof value !== 'string' || !value.startsWith('https://')) return null;
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.search || url.hash) return null;
  // Only public Composio assets, not arbitrary third-party sites from the page.
  const composio = url.origin === 'https://logos.composio.dev' && /^\/api\/[\w.-]+$/.test(url.pathname);
  const openLogos = url.origin === 'https://cdn.jsdelivr.net' && /^\/gh\/ComposioHQ\/open-logos@master\/(?:icons\/|\/)?[\w.-]+$/.test(url.pathname);
  return composio || openLogos ? `${url.origin}${url.pathname}` : null;
}

function parseLogoIndex(html) {
  // Undocumented Next.js hydration format: decode the quoted chunks and the
  // catalog's JSON row without executing scripts. A format change is cosmetic.
  const chunks = [];
  for (const script of html.split('<script>self.__next_f.push(').slice(1)) {
    const end = script.indexOf(')</script>');
    if (end < 0) continue;
    const chunk = JSON.parse(script.slice(0, end));
    if (Array.isArray(chunk) && chunk[0] === 1 && typeof chunk[1] === 'string') chunks.push(chunk[1]);
  }
  const row = chunks.join('').split('\n').find(line => line.includes('"initialToolkits":'));
  if (!row) return null;
  const model = JSON.parse(row.slice(row.indexOf(':') + 1));
  const entries = Array.isArray(model) && model[3]?.initialToolkits;
  if (!Array.isArray(entries)) return null;
  const logos = new Map(), seen = new Set();
  for (const entry of entries) {
    const slug = entry?.slug;
    if (typeof slug !== 'string' || !/^[a-z0-9_-]+$/.test(slug)) continue;
    if (seen.has(slug)) { logos.delete(slug); continue; }
    seen.add(slug);
    const url = safeLogoUrl(entry.logo_url);
    if (url) logos.set(slug, url);
  }
  return logos.size ? logos : null;
}

async function fetchLogoIndex(fetchImpl, lifetime) {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(DEADLINE_MS)]);
  try {
    const response = await fetchImpl(LOGO_SOURCE, {
      method: 'GET', credentials: 'omit', headers: { accept: 'text/html' }, redirect: 'error', signal,
    });
    if (!response?.ok || !response.body || !/^text\/html(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
      void response?.body?.cancel().catch(() => {});
      return null;
    }
    const chunks = []; let total = 0;
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > MAX_BYTES) return null;
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    return parseLogoIndex(Buffer.concat(chunks).toString('utf8'));
  } catch { return null; }
}

export function createLogoLookup({ fetchImpl, signal, clock }) {
  let index = new Map(), retryAt = -Infinity, pending;
  return (force = false) => {
    if (signal.aborted || (!force && clock() < retryAt)) return index;
    if (!pending) pending = fetchLogoIndex(fetchImpl, signal).then(fetched => {
      if (fetched) index = fetched;
      retryAt = clock() + (fetched ? MAX_AGE_MS : RETRY_MS);
      return index;
    }).finally(() => { pending = null; });
    return pending;
  };
}
