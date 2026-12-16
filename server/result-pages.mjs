import { randomUUID } from 'node:crypto';
import { problem } from './errors.mjs';

// Cache only projected output, never raw documents, inputs or remote cursors.
// Independent reads of a page are safe even if delivery of that page failed.
const TTL = 10 * 60_000;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_RESULTS = 32;
export function resultPages(clock) {
  const results = new Map();
  let used = 0;
  function drop(predicate) {
    for (const [id, row] of results) {
      if (clock() >= row.expires || predicate(row)) {
        used -= row.bytes;
        clearTimeout(row.timer);
        results.delete(id);
      }
    }
  }
  function save(scope, remaining) {
    drop(() => false);
    const unavailable = { continuationUnavailable: 'Result cache capacity exceeded. Do not repeat the action to recover rows.' };
    const pages = [];
    let bytes = 0;
    for (const page of remaining) {
      if (results.size >= MAX_RESULTS) return unavailable;
      const encoded = JSON.stringify(page);
      bytes += Buffer.byteLength(encoded) + 64;
      if (used + bytes > MAX_BYTES) return unavailable;
      pages.push(encoded);
    }
    if (!pages.length) return {};
    const resultId = randomUUID();
    const expires = clock() + TTL;
    const timer = setTimeout(() => drop(row => row.resultId === resultId), TTL);
    timer.unref?.();
    results.set(resultId, { ...scope, resultId, expires, pages, bytes, timer });
    used += bytes;
    return { nextPage: { resultId, page: 2 }, expiresAt: new Date(expires).toISOString() };
  }
  function read({ resultId, page }, scope) {
    drop(() => false);
    const row = results.get(resultId);
    if (!row || !Number.isSafeInteger(page) || page < 2 || page > row.pages.length + 1 ||
        Object.entries(scope).some(([key, value]) => row[key] !== value)) {
      problem('result_unavailable', 404, 'Result page unavailable or expired. No action was executed.');
    }
    const projection = JSON.parse(row.pages[page - 2]);
    if (page <= row.pages.length) {
      projection.nextPage = { resultId, page: page + 1 };
      projection.expiresAt = new Date(row.expires).toISOString();
    }
    return projection;
  }
  return { save, read, drop };
}
