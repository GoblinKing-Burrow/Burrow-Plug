import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { problem } from './errors.mjs';

export const GRAPH_ORIGIN = 'https://graph.microsoft.com';
export const CALENDAR_SCOPE = 'Calendars.ReadBasic';
export const DIGEST = /^[a-f0-9]{64}$/;
export const ID = /^[a-z][a-z0-9-]{0,63}$/;
export const VERSION = /^[0-9][a-zA-Z0-9.-]{0,39}$/;
const KEY = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const QUERY_KEY = /^\$?[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const UNSAFE_KEY = new Set(['__proto__', 'prototype', 'constructor']);
const NOT_KEY_HEADERS = /^(?:x-forwarded(?:-|$)|x-real-ip$|x-http-method(?:-override)?$|x-method-override$|x-original-(?:url|host)$|x-rewrite-url$)/i;
const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
export const JSON_DOCUMENT_LIMIT = 128 * 1024;
export const isRecord = (x) => x !== null && typeof x === 'object' && Object.getPrototypeOf(x) === Object.prototype;
export const text = (x, max) => typeof x === 'string' && x === x.trim() && x.length > 0 && x.length <= max && !/[\x00-\x1f\x7f]/.test(x);
export const fields = (x, required, optional = []) => isRecord(x) && required.every((k) => Object.hasOwn(x, k)) && Object.keys(x).every((k) => required.includes(k) || optional.includes(k));
const named = (x, pattern) => typeof x === 'string' && pattern.test(x) && !UNSAFE_KEY.has(x);
const pathField = (x) => typeof x === 'string' && x.length <= 160 && x.split('.').every((part) => named(part, KEY));
const bounded = (x, min, max) => Number.isSafeInteger(x) && x >= min && x <= max;
const unique = (xs) => new Set(xs).size === xs.length;
const badManifest = (where) => problem('manifest_invalid', 400, `Connector manifest is invalid: ${where}.`);

// Everything admitted at this boundary is canonical HTTPS, without userinfo,
// redirects, credential-bearing source queries or nonstandard ports. Public
// addressing is checked again and pinned at the actual socket boundary.
export function publicUrl(raw, { originOnly = false } = {}) {
  let url;
  if (text(raw, 2048) && /^https:\/\//i.test(raw) && !/[\\?#]/.test(raw)) {
    try { url = new URL(raw); } catch { /* handled below */ }
  }
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port
      || isIP(url.hostname.replace(/^\[|\]$/g, '')) || !url.hostname.includes('.')
      || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(url.hostname)
      || /(?:\.|^)(localhost|local|internal|lan|home|onion|test|invalid)$/.test(url.hostname)
      || (originOnly && url.pathname !== '/')) {
    problem('destination_invalid', 400, 'Use a public HTTPS URL without credentials, a query, or a fragment. API destinations must be an origin.');
  }
  return originOnly ? url.origin : url.href;
}

function inputValue(value, spec) {
  if (spec.type === 'integer') return bounded(value, spec.min ?? -1_000_000, spec.max ?? 1_000_000);
  if (spec.type === 'boolean') return typeof value === 'boolean';
  return text(value, spec.maxLength ?? 250);
}
function validateInput(spec) {
  if (!fields(spec, ['type'], ['required', 'default', 'min', 'max', 'maxLength']) || !['integer', 'string', 'boolean'].includes(spec.type)
      || (Object.hasOwn(spec, 'required') && typeof spec.required !== 'boolean')
      || (Object.hasOwn(spec, 'min') && (spec.type !== 'integer' || !bounded(spec.min, -1_000_000, 1_000_000)))
      || (Object.hasOwn(spec, 'max') && (spec.type !== 'integer' || !bounded(spec.max, -1_000_000, 1_000_000)))
      || (spec.min !== undefined && spec.max !== undefined && spec.min > spec.max)
      || (Object.hasOwn(spec, 'maxLength') && (spec.type !== 'string' || !bounded(spec.maxLength, 1, 2000)))
      || (Object.hasOwn(spec, 'default') && !inputValue(spec.default, spec))) badManifest('input definition');
}

function mapping(map, inputs, { query = false, outlook = false } = {}) {
  if (!isRecord(map) || Object.keys(map).length > 24) badManifest('request parameters');
  for (const [name, value] of Object.entries(map)) {
    if (!named(name, query ? QUERY_KEY : KEY)) badManifest('request parameter name');
    if (text(value, 1024) || typeof value === 'boolean' || bounded(value, -1_000_000, 1_000_000)) continue;
    if (fields(value, ['input']) && typeof value.input === 'string' && Object.hasOwn(inputs, value.input)) continue;
    if (outlook && query && fields(value, ['now']) && value.now === true) continue;
    if (outlook && query && fields(value, ['daysFromNow']) && typeof value.daysFromNow === 'string'
        && Object.hasOwn(inputs, value.daysFromNow) && inputs[value.daysFromNow].type === 'integer'
        && inputs[value.daysFromNow].min >= 1 && inputs[value.daysFromNow].max <= 30
        && Object.hasOwn(inputs[value.daysFromNow], 'default')) continue;
    badManifest('request parameter binding');
  }
}

function validateAction(action, access, outlook) {
  if (!fields(action, ['id', 'name', 'description', 'method', 'path', 'inputs', 'response'], ['query', 'body'])
      || !named(action.id, ID) || !text(action.name, 80) || !text(action.description, 300)
      || !(access === 'read' ? action.method === 'GET' : WRITE.has(action.method))
      || !text(action.path, 300) || !/^\/(?:[a-zA-Z0-9_.~-]+\/)*[a-zA-Z0-9_.~-]+$/.test(action.path)
      || action.path.split('/').some((p) => p === '.' || p === '..')
      || !isRecord(action.inputs) || Object.keys(action.inputs).length > 16) badManifest('action method, fixed path, or inputs');
  // Microsoft Graph credentials are constrained to the read-only calendar endpoint.
  if (outlook && action.path !== '/v1.0/me/calendarView') badManifest('Outlook calendar endpoint');
  for (const [name, spec] of Object.entries(action.inputs)) {
    if (!named(name, KEY)) badManifest('input name');
    validateInput(spec);
  }
  if (Object.hasOwn(action, 'query')) mapping(action.query, action.inputs, { query: true, outlook });
  if (Object.hasOwn(action, 'body')) {
    if (action.method === 'GET' || action.method === 'DELETE') badManifest('body is only supported for POST, PUT and PATCH');
    mapping(action.body, action.inputs);
  }
  const response = action.response;
  if (!fields(response, ['fields', 'limit'], ['collection', 'continuation']) || !bounded(response.limit, 1, 50)
      || (Object.hasOwn(response, 'continuation') && !pathField(response.continuation))
      || (Object.hasOwn(response, 'collection') && !pathField(response.collection)) || !isRecord(response.fields)
      || Object.keys(response.fields).length < 1 || Object.keys(response.fields).length > 20
      || Object.entries(response.fields).some(([key, val]) => !named(key, KEY) || !pathField(val))) badManifest('response field projection');
}

export function validateManifest(value) {
  if (!fields(value, ['schemaVersion', 'id', 'name', 'version', 'description', 'origin', 'auth', 'features'])
      || value.schemaVersion !== 1 || !named(value.id, ID) || !text(value.name, 80) || !text(value.description, 300)
      || !named(value.version, VERSION) || !Array.isArray(value.features) || !value.features.length || value.features.length > 12) badManifest('connector identity or feature list');
  const origin = publicUrl(value.origin, { originOnly: true });
  const outlook = origin === GRAPH_ORIGIN || value.auth?.type === 'microsoft_device_code';
  if (outlook) {
    if (origin !== GRAPH_ORIGIN || !fields(value.auth, ['type']) || value.auth.type !== 'microsoft_device_code') badManifest('Outlook authentication');
  } else if (!fields(value.auth, ['type', 'header', 'format']) || value.auth.type !== 'api_key'
      || !text(value.auth.header, 64) || NOT_KEY_HEADERS.test(value.auth.header) || !['raw', 'bearer'].includes(value.auth.format)
      || !(value.auth.header.toLowerCase() === 'authorization' ? value.auth.format === 'bearer' : /^(?:x-[a-z][a-z0-9-]*|api-key|apikey)$/i.test(value.auth.header))) badManifest('API key header/format');
  const actionIds = [];
  for (const feature of value.features) {
    if (!fields(feature, ['id', 'name', 'access', 'actions'], ['scopes']) || !named(feature.id, ID) || !text(feature.name, 80)
        || !['read', 'write'].includes(feature.access) || !Array.isArray(feature.actions) || !feature.actions.length || feature.actions.length > 16) badManifest('feature definition');
    if (outlook ? feature.id !== 'calendar' || feature.access !== 'read' || !Array.isArray(feature.scopes)
          || feature.scopes.length !== 1 || feature.scopes[0] !== CALENDAR_SCOPE : Object.hasOwn(feature, 'scopes')) badManifest('feature permissions');
    for (const action of feature.actions) { validateAction(action, feature.access, outlook); actionIds.push(action.id); }
  }
  if (!unique(actionIds) || !unique(value.features.map((f) => f.id))) badManifest('feature and action names must be unique');
  return { ...value, origin };
}

export function validateCatalog(value) {
  const invalid = () => problem('catalog_invalid', 400, 'The catalog must contain a version-1 entries array with unique IDs, versioned HTTPS manifest URLs, and SHA-256 digests.');
  if (!fields(value, ['schemaVersion', 'entries']) || value.schemaVersion !== 1 || !Array.isArray(value.entries) || value.entries.length > 100) invalid();
  const entries = value.entries.map((e) => {
    if (!fields(e, ['id', 'name', 'version', 'description', 'url', 'digest']) || !named(e.id, ID)
        || !named(e.version, VERSION) || !text(e.name, 80) || !text(e.description, 300)
        || !named(e.digest, DIGEST)) invalid();
    return { ...e, url: publicUrl(e.url) };
  });
  if (!unique(entries.map((e) => e.id)) || !unique(entries.map((e) => e.url))) invalid();
  return entries;
}

export function parseDocument(bytes) {
  if (bytes.length > JSON_DOCUMENT_LIMIT) problem('document_too_large', 413, 'The connector document exceeds 128 KiB.');
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { problem('document_json_invalid', 400, 'The source did not return valid UTF-8 JSON. Use the raw file URL, not a repository page.'); }
}
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function makeRequest(manifest, action, inputs, now) {
  if (!isRecord(inputs) || Object.keys(inputs).some((key) => !Object.hasOwn(action.inputs, key))) {
    problem('inputs_invalid', 400, 'Supply only the inputs declared for this action.');
  }
  const values = Object.create(null);
  for (const [key, spec] of Object.entries(action.inputs)) {
    const provided = Object.hasOwn(inputs, key);
    const value = provided ? inputs[key] : spec.default;
    if (((provided || value !== undefined) && !inputValue(value, spec)) || (value === undefined && spec.required)) {
      problem('inputs_invalid', 400, `Invalid or missing input: ${key}.`);
    }
    values[key] = value;
  }
  const resolve = (binding) => !isRecord(binding) ? binding
    : binding.now ? new Date(now).toISOString()
      : binding.daysFromNow ? new Date(now + values[binding.daysFromNow] * 86_400_000).toISOString() : values[binding.input];
  const url = new URL(action.path, manifest.origin);
  for (const [key, binding] of Object.entries(action.query || {})) {
    const value = resolve(binding);
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const body = action.body ? Object.fromEntries(Object.entries(action.body).map(([key, val]) => [key, resolve(val)])) : undefined;
  return { url, method: action.method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) };
}

function at(value, path) {
  for (const name of path.split('.')) value = isRecord(value) && Object.hasOwn(value, name) ? value[name] : undefined;
  return value;
}

export function projectResponse(action, data, credentials, options) {
  return responsePages(action, data, credentials, options).next().value;
}

export function* responsePages(action, data, credentials, { outlook = false } = {}) {
  if (data === null && action.method !== 'GET') { yield { items: [], hasMore: false }; return; }
  const { collection, continuation, fields: projection, limit } = action.response;
  const marker = continuation ? at(data, continuation) : undefined;
  if (marker !== undefined && marker !== null && typeof marker !== 'string') {
    problem('response_shape_invalid', 502, 'The provider response did not contain a valid declared continuation marker.');
  }
  const rows = collection ? at(data, collection) : isRecord(data) ? [data] : null;
  if (!Array.isArray(rows) || rows.some((row) => !isRecord(row))) {
    problem('response_shape_invalid', 502, 'The provider response did not contain the declared record or collection.');
  }
  const secrets = credentials.filter(Boolean).sort((a, b) => b.length - a.length);
  const safeValue = (value) => {
    if (typeof value === 'string') {
      for (const secret of secrets) value = value.replaceAll(secret, '[redacted]');
      return value.slice(0, 1000);
    }
    return (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) ? value : null;
  };
  const remote = (typeof marker === 'string' && marker.length > 0) || Boolean(outlook && typeof data?.['@odata.nextLink'] === 'string');
  for (let offset = 0; offset < rows.length || offset === 0; offset += limit) {
    const items = rows.slice(offset, offset + limit).map((row) => Object.fromEntries(
      Object.entries(projection).map(([key, path]) => [key, safeValue(at(row, path))]),
    ));
    yield { items, hasMore: offset + limit < rows.length || remote };
  }
}
