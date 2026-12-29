import { createHash } from 'node:crypto';
import { problem } from './errors.mjs';

export const discoverySchema = {
  type: 'object', additionalProperties: false, properties: {
    app: { type: 'string', description: 'Exact connector name, e.g. outlook (case insensitive).' },
    accountId: { type: 'string', description: 'Exact granted account ID.' },
    query: { type: 'string', description: 'Search action IDs, names, descriptions, apps or account labels.' },
    action: { type: 'string', description: 'With accountId, get full details and inputs for this exact action ID.' },
    cursor: { type: 'string', description: 'Repeat the same arguments with nextCursor until null.' },
  },
};

// Leave room for Core's tool envelope. Count JSON after string escaping too.
// This limits one delivery, never the number of actions or the schema size.
const fits = value => Buffer.byteLength(JSON.stringify(JSON.stringify(value))) <= 8000;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('base64url');
function offset(cursor, version, length) {
  if (cursor === undefined) return 0;
  const n = Number(cursor.split('.')[1]);
  if (!Number.isSafeInteger(n) || n < 1 || n >= length || cursor !== `${version}.${n}`)
    problem('cursor_invalid', 409, 'Invalid cursor or permissions/catalog changed. Restart plug_actions without cursor.');
  return n;
}

// Called only after rebuilding the caller's authorized view on every request.
// A cursor is a position, never a grant or a reference to cached private data.
export function actionPage(args, accounts) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.entries(args).some(([key, value]) =>
    !Object.hasOwn(discoverySchema.properties, key) || typeof value !== 'string' || !value.trim()) ||
    (args.action && (!args.accountId || args.query)))
    problem('request_invalid', 400, 'Use app, accountId or query to filter; use accountId and action without query for inputs.');
  const { accountId, action, app, cursor, query } = args;
  const words = query?.trim().toLowerCase().split(/[\s_-]+/);
  const rows = [];
  for (const { actions, ...account } of accounts) {
    if ((app && account.connector.toLowerCase() !== app.toLowerCase()) || (accountId && accountId !== account.id)) continue;
    for (const item of actions) {
      if (action) {
        if (item.id === action) return detail(account, item, cursor);
        continue;
      }
      if (words) {
        const text = [account.connector, account.label, item.id, item.name, item.description].join(' ').toLowerCase();
        if (!words.every(word => text.includes(word))) continue;
      }
      const { id, name, access, cost } = item;
      rows.push([account, { id, access, cost, ...(name && name !== id ? { name: name.slice(0, 120) } : {}) }]);
    }
  }
  if (action) problem('action_unavailable', 404, 'No matching granted action. Check plug_actions.');
  const version = digest([app, accountId, query, rows]);
  const start = offset(cursor, version, rows.length);
  const page = { ok: true, nextCursor: null, totalActions: rows.length, accounts: [] };
  let last;
  for (let i = start; i < rows.length; i++) {
    const [account, summary] = rows[i];
    if (last !== account) page.accounts.push({ ...account, actions: [] });
    last = account;
    const group = page.accounts.at(-1);
    group.actions.push(summary);
    page.nextCursor = i + 1 < rows.length ? `${version}.${i + 1}` : null;
    if (!fits(page)) {
      group.actions.pop();
      if (!group.actions.length) page.accounts.pop();
      if (i === start) problem('action_invalid', 502, 'Account or action identifier too large to display.');
      page.nextCursor = `${version}.${i}`;
      break;
    }
  }
  return page;
}

function detail(account, item, cursor) {
  const result = { ok: true, nextCursor: null, accounts: [{ ...account, actions: [item] }] };
  if (cursor === undefined && fits(result)) return result;
  // Huge schemas: split the exact action JSON on Unicode code point boundaries.
  const version = digest([account, item]);
  const text = JSON.stringify(item);
  const start = offset(cursor, version, text.length);
  const page = { ok: true, nextCursor: null, actionJsonChunk: '' };
  let end = start;
  for (const char of text.slice(start)) {
    page.actionJsonChunk += char;
    end += char.length;
    if (end - start >= 3200) break;
  }
  while (true) {
    page.nextCursor = end < text.length ? `${version}.${end}` : null;
    if (fits(page)) return page;
    end = start + Math.floor((end - start) / 2);
    if (/[\uDC00-\uDFFF]/.test(text[end])) end--;
    page.actionJsonChunk = text.slice(start, end);
  }
}
