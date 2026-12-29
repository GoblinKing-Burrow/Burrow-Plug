import { createHash } from 'node:crypto';
import { problem } from './errors.mjs';

export const CATALOG_SOURCE = 'https://docs.composio.dev/toolkits.md';
const MAX_BYTES = 3_000_000;
const DEADLINE_MS = 10_000;
export function parsePublicCatalog(markdown) {
  if (typeof markdown !== 'string') problem('catalog_invalid', 502, 'Catalog document is invalid.');
  const lines = markdown.split(/\r?\n/);
  const advertised = lines.find(line => /^Composio supports \d+ toolkits /.test(line));
  const count = advertised ? Number(advertised.split(' ')[2]) : null;
  const header = '| Toolkit | Slug | Tools | Triggers | Auth | Managed App |';
  const start = lines.indexOf(header);
  if (start < 0 || !Number.isSafeInteger(count) || count < 1) problem('catalog_format_changed', 502, 'Catalog format changed.');
  if (!/^\|[-| ]+\|$/.test(lines[start + 1] || '')) problem('catalog_format_changed', 502, 'Catalog table header changed.');
  const apps = [], ids = new Set();
  for (const line of lines.slice(start + 2)) {
    if (!line.startsWith('|')) break;
    const raw = line.split('|').slice(1, -1);
    if (raw.length < 6) problem('catalog_row_invalid', 502, 'Catalog row is invalid.');
    const cells = [raw.slice(0, -5).join('|').trim(), ...raw.slice(-5).map(s => s.trim())];
    const [link, slugCell, tools, triggers, auth, managed] = cells;
    const match = /^\[([^\]]+)\]\((\/toolkits\/[a-z0-9_-]+\.md)\)$/.exec(link);
    if (!match || !/^`[A-Z0-9_]+`$/.test(slugCell) || !/^\d+$/.test(tools) || !/^\d+$/.test(triggers) || !auth || !managed)
      problem('catalog_row_invalid', 502, 'Catalog row is invalid.');
    const id = slugCell.slice(1, -1).toLowerCase();
    if (match[2] !== `/toolkits/${id}.md` || ids.has(id)) problem('catalog_row_invalid', 502, 'Catalog row ID is invalid or duplicated.');
    ids.add(id);
    apps.push({ id, name: match[1], documentationUrl: new URL(match[2], CATALOG_SOURCE).href,
      tools: Number(tools), triggers: Number(triggers), advertisedAuth: auth.split(',').map(s => s.trim()),
      managedApp: managed, managedOAuth: managed === 'Yes', entitlement: 'not_checked' });
  }
  if (apps.length !== count) problem('catalog_incomplete', 502, 'Catalog is incomplete.');
  return { sourceUrl: CATALOG_SOURCE, sourceKind: 'public_documentation_export',
    documentSha256: createHash('sha256').update(markdown).digest('hex'), advertisedCount: count, apps };
}
export async function fetchPublicCatalog({ fetchImpl = globalThis.fetch, signal } = {}) {
  const markdown = await documentText(CATALOG_SOURCE, fetchImpl, signal);
  return { ...parsePublicCatalog(markdown), checkedAt: new Date().toISOString() };
}

// Public docs provide candidate IDs only, never schemas or grants.
export async function toolkitIds(appId, fetchImpl, signal) {
  if (!/^[a-z0-9_]+$/.test(appId)) problem('catalog_invalid', 400, 'Invalid toolkit.');
  const markdown = await documentText(`https://docs.composio.dev/toolkits/${appId}.md`, fetchImpl, signal);
  const count = Number(markdown.match(/^- \*\*Tools:\*\* (\d+)\s*$/m)?.[1]);
  const section = markdown.split(/^## Tools[ \t]*\r?$/m)[1]?.split(/^## /m)[0] || '';
  const ids = [...section.matchAll(/^\*\*Slug:\*\* `([A-Z0-9_]+)`[ \t]*\r?$/gm)].map(match => match[1]);
  if (ids.length !== count || new Set(ids).size !== count || ids.some(id => id.startsWith('COMPOSIO_')))
    problem('catalog_incomplete', 502, 'The action list is incomplete. Retry to refresh it.');
  return ids;
}

async function documentText(url, fetchImpl, signal) {
  if (typeof fetchImpl !== 'function') problem('catalog_input_invalid', 400, 'Fetch is unavailable.');
  if (signal?.aborted) problem('catalog_cancelled', 499, 'Catalog request was cancelled.');
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DEADLINE_MS);
  const cancel = () => controller.abort(); signal?.addEventListener('abort', cancel, { once: true });
  try {
    const response = await fetchImpl(url, { method: 'GET', headers: { accept: 'text/markdown, text/plain' }, redirect: 'error', signal: controller.signal });
    if (!response?.ok || !response.body) problem('catalog_unavailable', 503, `Catalog fetch failed${Number.isInteger(response?.status) ? ` (HTTP ${response.status})` : ''}.`);
    const chunks = []; let total = 0;
    for await (const chunk of response.body) {
      total += chunk.byteLength;
      if (total > MAX_BYTES) problem('catalog_too_large', 502, 'Catalog exceeded the size limit.');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  } catch (error) {
    if (error?.code?.startsWith('plug_')) throw error;
    if (controller.signal.aborted) problem(signal?.aborted ? 'catalog_cancelled' : 'catalog_timeout', signal?.aborted ? 499 : 504, signal?.aborted ? 'Catalog request was cancelled.' : 'Catalog request timed out.');
    problem('catalog_unavailable', 503, 'Could not fetch the catalog.');
  } finally { clearTimeout(timeout); signal?.removeEventListener('abort', cancel); }
}
