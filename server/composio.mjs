import { toolkitIds } from './broker-catalog.mjs';
import { createHash } from 'node:crypto';
import { PlugError, problem } from './errors.mjs';

const ENDPOINT = 'https://connect.composio.dev/mcp';
const REQUIRED = ['COMPOSIO_SEARCH_TOOLS', 'COMPOSIO_GET_TOOL_SCHEMAS', 'COMPOSIO_MANAGE_CONNECTIONS', 'COMPOSIO_MULTI_EXECUTE_TOOL'];
const UNCERTAIN = ' The action request was dispatched, but its outcome could not be confirmed. It may already have run; check the destination before retrying.';
const MAX_BYTES = 2_000_000;
const DEADLINE_MS = 10_000;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const requiredString = (value, field) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024) problem('broker_input_invalid', 400, `Invalid ${field}.`);
  return value;
};
const appSlug = value => {
  requiredString(value, 'app ID');
  if (!/^[a-z0-9_]+$/.test(value)) problem('broker_input_invalid', 400, 'Invalid app ID.');
  return value;
};
const actionSlug = value => {
  requiredString(value, 'action ID');
  if (!/^[A-Z0-9_]+$/.test(value) || value.startsWith('COMPOSIO_')) problem('broker_input_invalid', 400, 'Invalid action ID.');
  return value;
};
const safeReason = (value, apiKey) => {
  // Preserve broker reasons but never our credential or complete objects.
  const message = typeof value === 'string' ? value : typeof value?.message === 'string' ? value.message : null;
  if (!message) return 'The broker rejected this request without an error explanation.';
  const clean = message.replaceAll(apiKey, '[REDACTED]').replace(/[\u0000-\u001f]/g, ' ');
  if (clean.length <= 1200) return clean;
  const end = /[\uD800-\uDBFF]/.test(clean[1199]) ? 1199 : 1200;
  return `${clean.slice(0, end)}… [broker explanation truncated]`;
};
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (object(value)) return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  return value;
}
function normalizeAction(id, raw) {
  if (!object(raw) || raw.tool_slug !== id || typeof raw.toolkit !== 'string' || !object(raw.input_schema) || raw.input_schema.type !== 'object' || !object(raw.input_schema.properties) || typeof raw.description !== 'string')
    problem('broker_schema_invalid', 502, 'The broker returned an incomplete action schema.');
  const hint = raw.access ?? raw.read_write ?? raw.operation_type;
  const access = hint === 'read' || hint === 'write' ? hint : 'unknown';
  const identity = { id, toolkit: raw.toolkit.toLowerCase(), description: raw.description, inputSchema: raw.input_schema, access, cost: 'unknown' };
  return { id, name: raw.name || id, description: raw.description, inputSchema: raw.input_schema,
    schemaDigest: createHash('sha256').update(JSON.stringify(stable(identity))).digest('hex'), access, cost: 'unknown' };
}
function parseRpc(raw, contentType, id) {
  let messages;
  if (contentType.includes('text/event-stream')) {
    messages = [];
    for (const event of raw.split(/\r?\n\r?\n/)) {
      const data = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
      if (data) { try { messages.push(JSON.parse(data)); } catch { problem('broker_response_invalid', 502, 'Invalid broker event data.'); } }
    }
  } else {
    try { messages = [JSON.parse(raw)]; } catch { problem('broker_response_invalid', 502, 'Invalid broker response.'); }
  }
  const match = messages.filter(msg => object(msg) && msg.id === id);
  if (match.length !== 1) problem('broker_response_invalid', 502, 'Broker response ID was missing or ambiguous.');
  return match[0];
}
export function createComposio({ apiKey, fetchImpl = globalThis.fetch } = {}) {
  requiredString(apiKey, 'consumer API key');
  if (typeof fetchImpl !== 'function') problem('broker_input_invalid', 400, 'Fetch is unavailable.');
  let rpcId = 0, protocolVersion, transportSession, initialized = false, closed = false;
  let initializing;
  const active = new Set();
  async function post(method, params, signal, notification = false, onDispatch, timeoutMs = DEADLINE_MS) {
    if (closed) problem('broker_closed', 503, 'Broker connection is closed.');
    if (signal?.aborted) problem('broker_cancelled', 499, 'Broker request was cancelled.');
    const controller = new AbortController(); active.add(controller);
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    const cancel = () => controller.abort(); signal?.addEventListener('abort', cancel, { once: true });
    const id = notification ? undefined : ++rpcId;
    const body = { jsonrpc: '2.0', method, ...(!notification && { id }), ...(params !== undefined && { params }) };
    let executionDispatched = false;
    try {
      let encoded;
      try { encoded = JSON.stringify(body); } catch { problem('broker_input_invalid', 400, 'Broker request inputs are not JSON serializable.'); }
      if (Buffer.byteLength(encoded) > MAX_BYTES) problem('broker_input_invalid', 400, 'Broker request exceeded the size limit.');
      const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-consumer-api-key': apiKey };
      if (protocolVersion && method !== 'initialize') headers['MCP-Protocol-Version'] = protocolVersion;
      if (transportSession && method !== 'initialize') headers['Mcp-Session-Id'] = transportSession;
      executionDispatched = method === 'tools/call' && params?.name === 'COMPOSIO_MULTI_EXECUTE_TOOL';
      onDispatch?.();
      const response = await fetchImpl(ENDPOINT, { method: 'POST', headers, body: encoded, redirect: 'error', signal: controller.signal });
      if (!response || typeof response.status !== 'number' || !response.headers || !response.body && response.status !== 202)
        problem('broker_response_invalid', 502, 'Invalid broker HTTP response.');
      if (response.status === 401 || response.status === 403) problem('broker_auth_failed', 401, 'Consumer broker key was rejected.');
      if (response.status === 429) problem('broker_rate_limited', 429, 'Broker rate limit reached. Retry later.');
      if (response.status < 200 || response.status >= 300) problem('broker_unavailable', 503, `Broker HTTP ${response.status}.` + (executionDispatched ? UNCERTAIN : ''));
      const nextSession = response.headers.get('mcp-session-id');
      if (nextSession) transportSession = nextSession;
      if (notification) return;
      const chunks = []; let total = 0;
      for await (const chunk of response.body) {
        total += chunk.byteLength;
        if (total > MAX_BYTES) problem('broker_response_too_large', 502, 'Broker response exceeded the size limit.' + (executionDispatched ? UNCERTAIN : ''));
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      const rpc = parseRpc(raw, response.headers.get('content-type') || '', id);
      if (rpc.error) problem('broker_rejected', 502, safeReason(rpc.error.message, apiKey));
      if (!object(rpc.result)) problem('broker_response_invalid', 502, 'Broker result is missing.');
      return rpc.result;
    } catch (error) {
      if (typeof error?.code === 'string' && error.code.startsWith('plug_')) throw error;
      if (controller.signal.aborted) {
        const cancelled = signal?.aborted || closed;
        const message = cancelled ? 'Broker request was cancelled.' : 'Broker request timed out.';
        problem(cancelled ? 'broker_cancelled' : 'broker_timeout', cancelled ? 499 : 504,
          message + (executionDispatched ? UNCERTAIN : ''));
      }
      problem('broker_unavailable', 503, 'Could not reach the consumer broker.' + (executionDispatched ? UNCERTAIN : ''));
    } finally {
      clearTimeout(timeout); signal?.removeEventListener('abort', cancel); active.delete(controller);
    }
  }
  async function ensure(signal) {
    if (closed) problem('broker_closed', 503, 'Broker connection is closed.');
    if (signal?.aborted) problem('broker_cancelled', 499, 'Broker request was cancelled.');
    if (initialized) return;
    if (!initializing) initializing = (async () => {
      const init = await post('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'burrow-plug', version: '1.0.0' } }, signal);
      if (typeof init.protocolVersion !== 'string' || !init.protocolVersion) problem('broker_response_invalid', 502, 'Broker protocol version is missing.');
      protocolVersion = init.protocolVersion;
      await post('notifications/initialized', undefined, signal, true);
      // Keep the original list deadline across pages, even for endless unique cursors.
      const deadline = performance.now() + DEADLINE_MS;
      const missing = new Set(REQUIRED), seen = new Set();
      let params = {};
      while (missing.size) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) problem('broker_timeout', 504, 'Broker tool discovery timed out before completion.');
        const listed = await post('tools/list', params, signal, false, undefined, remaining);
        if (!Array.isArray(listed.tools)) problem('broker_response_invalid', 502, 'Invalid broker tool list.');
        for (const tool of listed.tools) missing.delete(tool?.name);
        if (!missing.size) break;
        const cursor = listed.nextCursor;
        if (cursor === undefined) problem('broker_tools_missing', 502, 'Consumer broker lacks required tools.');
        if (typeof cursor !== 'string') problem('broker_response_invalid', 502, 'Invalid broker discovery cursor.');
        const digest = createHash('sha256').update(JSON.stringify(cursor)).digest('hex');
        if (seen.has(digest)) problem('broker_response_invalid', 502, 'Broker discovery cursor repeated before completion.');
        seen.add(digest);
        params = { cursor };
      }
      initialized = true;
    })();
    try { await initializing; } finally { if (!initialized) initializing = undefined; }
  }
  async function call(name, args, signal, onDispatch) {
    await ensure(signal);
    const result = await post('tools/call', { name, arguments: args }, signal, false, onDispatch);
    let payload = result.structuredContent;
    if (!object(payload)) {
      const texts = result.content?.filter(item => item.type === 'text');
      if (texts?.length === 1) { try { payload = JSON.parse(texts[0].text); } catch { /* handled below */ } }
    }
    if (result.isError || !object(payload)) problem('broker_rejected', 502, safeReason(payload?.error, apiKey));
    if (payload.successful === false || payload.data?.success === false || payload.error)
      problem('broker_rejected', 502, safeReason(payload.error, apiKey));
    if (payload.successful !== true || !object(payload.data)) problem('broker_response_invalid', 502, 'Broker tool result is incomplete.');
    return payload.data;
  }
  function sessionArgs(sessionId) { return sessionId ? { session_id: requiredString(sessionId, 'session ID') } : {}; }
  function connectionResult(data, appId) {
    const entry = data.results?.[appId];
    if (!object(entry) || entry.toolkit !== appId || !Array.isArray(entry.accounts)) problem('broker_response_invalid', 502, 'Broker account result is incomplete.');
    return entry;
  }
  function account(raw) {
    if (!object(raw) || typeof raw.id !== 'string' || !raw.id || typeof raw.status !== 'string') problem('broker_response_invalid', 502, 'Broker account is incomplete.');
    return { id: raw.id, label: typeof raw.alias === 'string' ? raw.alias : raw.id, status: raw.status.toUpperCase() };
  }
  async function manage(appId, action, extras, sessionId, signal, onDispatch) {
    appSlug(appId);
    const data = await call('COMPOSIO_MANAGE_CONNECTIONS', { toolkits: [{ name: appId, action, ...extras }], ...sessionArgs(sessionId) }, signal, onDispatch);
    return connectionResult(data, appId);
  }
  async function accounts(appId, sessionId, signal) {
    const entry = await manage(appId, 'list', {}, sessionId, signal);
    return checkedAccounts(entry, appId);
  }
  function checkedAccounts(entry, appId) {
    return entry.accounts.map(raw => {
      if (raw?.toolkit != null && raw.toolkit !== appId) problem('broker_response_invalid', 502, 'Broker account toolkit does not match.');
      return account(raw);
    });
  }
  async function batch(appId, ids, sessionId, signal) {
    let schemas;
    try {
      schemas = (await call('COMPOSIO_GET_TOOL_SCHEMAS', { tool_slugs: ids, ...sessionArgs(sessionId) }, signal)).tool_schemas;
    } catch (error) {
      if (ids.length === 1 || error.code !== 'plug_broker_response_too_large') throw error;
      const mid = Math.floor(ids.length / 2);
      return [...await batch(appId, ids.slice(0, mid), sessionId, signal),
        ...await batch(appId, ids.slice(mid), sessionId, signal)];
    }
    return ids.map(id => {
      const raw = schemas?.[id];
      if (typeof raw?.toolkit !== 'string' || raw.toolkit.toLowerCase() !== appId)
        problem('broker_schema_invalid', 502, 'The broker did not confirm every action for this app. Retry to refresh.');
      return normalizeAction(id, raw);
    });
  }
  return Object.freeze({
    validate: async signal => { await ensure(signal); return true; },
    async inventory(appId, signal) {
      appSlug(appId);
      const ids = await toolkitIds(appId, fetchImpl, signal);
      // Search opens a consumer session; ranked results can add, never limit, candidates.
      const data = await call('COMPOSIO_SEARCH_TOOLS', { queries: [{ use_case: `List records in ${appId}` }], session: { generate_id: true }, search_strategy: 'tool_search' }, signal);
      const sessionId = requiredString(data.session?.id, 'session ID');
      const candidates = new Set(ids);
      for (const [id, raw] of Object.entries(data.tool_schemas || {})) {
        if (typeof raw?.toolkit === 'string' && raw.toolkit.toLowerCase() === appId && raw.tool_slug === id && !id.startsWith('COMPOSIO_')) candidates.add(actionSlug(id));
      }
      const all = [...candidates], actions = [];
      for (let i = 0; i < all.length; i += 50) actions.push(...await batch(appId, all.slice(i, i + 50), sessionId, signal));
      return { sessionId, actions, inventoryComplete: true };
    },
    search: async (appId, query, signal) => {
      appSlug(appId); requiredString(query, 'query');
      const data = await call('COMPOSIO_SEARCH_TOOLS', { queries: [{ use_case: `${query} in ${appId}` }], session: { generate_id: true }, search_strategy: 'tool_search' }, signal);
      const sessionId = data.session?.id;
      if (typeof sessionId !== 'string' || !sessionId || !object(data.tool_schemas)) problem('broker_response_invalid', 502, 'Broker search returned no session or action schemas.');
      const selected = Object.entries(data.tool_schemas).filter(([id, raw]) => raw?.toolkit?.toLowerCase() === appId && raw?.tool_slug === id && !id.startsWith('COMPOSIO_'));
      const missing = selected.filter(([, raw]) => !object(raw.input_schema)).map(([id]) => id);
      const hydrated = missing.length ? (await call('COMPOSIO_GET_TOOL_SCHEMAS', { tool_slugs: missing, session_id: sessionId }, signal)).tool_schemas : {};
      const actions = selected.map(([id, raw]) => {
        if (object(raw.input_schema)) return normalizeAction(id, raw);
        const schema = hydrated?.[id];
        if (typeof schema?.toolkit !== 'string' || schema.toolkit.toLowerCase() !== appId)
          problem('broker_schema_invalid', 502, 'The broker returned an action schema for a different or missing toolkit.');
        return normalizeAction(id, schema);
      });
      return { sessionId, actions };
    },
    schema: async (actionId, sessionId, signal) => {
      actionSlug(actionId);
      const data = await call('COMPOSIO_GET_TOOL_SCHEMAS', { tool_slugs: [actionId], ...sessionArgs(sessionId) }, signal);
      const raw = data.tool_schemas?.[actionId];
      return normalizeAction(actionId, raw);
    },
    accounts,
    connect: async (appId, label, sessionId, signal, observe = {}) => {
      requiredString(label, 'label');
      observe.preparing?.();
      let dispatched = false;
      try {
        // Composio can return the full inventory, including older pending sign-ins.
        // Snapshot IDs before dispatch: neither order nor a reused alias proves ownership.
        const existing = new Set((await accounts(appId, sessionId, signal)).map(item => item.id));
        const entry = await manage(appId, 'add', { alias: label }, sessionId, signal, () => { dispatched = true; observe.dispatched?.(); });
        const added = checkedAccounts(entry, appId).filter(item => !existing.has(item.id));
        const [selected] = added;
        if (added.length !== 1 || !['INITIATED', 'INITIALIZING'].includes(selected.status))
          problem('broker_response_invalid', 502, 'Broker did not identify the new account.');
        await observe.identified?.(selected.id);
        const url = entry.redirect_url;
        let parsed; try { parsed = new URL(url); } catch { /* handled below */ }
        if (!parsed || parsed.protocol !== 'https:' || parsed.hostname !== 'connect.composio.dev' || parsed.username || parsed.password || parsed.port)
          problem('broker_redirect_invalid', 502, 'Broker returned an invalid authorization link.');
        return { id: selected.id, authorizationUrl: url, status: selected.status };
      } catch (error) {
        if (dispatched && error instanceof PlugError)
          throw new PlugError(error.code, error.statusCode, error.message + ' The account-creation request was dispatched, but its outcome could not be confirmed. A remote account may already have been created. Check the broker before starting another connection.');
        throw error;
      }
    },
    rename: async (appId, accountId, label, sessionId, signal) => {
      requiredString(accountId, 'account ID'); requiredString(label, 'label');
      const entry = await manage(appId, 'rename', { account_id: accountId, alias: label }, sessionId, signal);
      const selected = entry.accounts.find(raw => raw.id === accountId);
      if (!selected) problem('broker_response_invalid', 502, 'Broker did not confirm the selected account.');
      return account(selected);
    },
    remove: async (appId, accountId, sessionId, signal) => {
      requiredString(accountId, 'account ID');
      await manage(appId, 'remove', { account_id: accountId }, sessionId, signal);
      return { id: accountId };
    },
    execute: async (actionId, inputs, accountId, sessionId, signal, onDispatch) => {
      actionSlug(actionId); requiredString(accountId, 'account ID');
      if (!object(inputs)) problem('broker_input_invalid', 400, 'Action inputs must be an object.');
      const data = await call('COMPOSIO_MULTI_EXECUTE_TOOL', { tools: [{ tool_slug: actionId, arguments: inputs, account: accountId }], sync_response_to_workbench: false, ...sessionArgs(sessionId) }, signal, onDispatch);
      const results = data.results;
      if (!Array.isArray(results) || results.length !== 1) problem('broker_response_invalid', 502, 'Broker execution result is incomplete.');
      const item = results[0];
      // Composio can identify the single account-bound call by index without echoing account.
      // Require at least one correlation field and reject any contradictory field.
      if (!object(item) || item.tool_slug !== actionId ||
          (!Object.hasOwn(item, 'account') && !Object.hasOwn(item, 'index')) ||
          (Object.hasOwn(item, 'index') && item.index !== 0) ||
          (Object.hasOwn(item, 'account') && item.account !== accountId)) problem('broker_response_invalid', 502, 'Broker execution identity did not match the request.');
      if (data.error_count > 0 || item.successful === false || item.error || item.response?.successful === false || item.response?.error)
        problem('broker_rejected', 502, safeReason(item.error || item.response?.error, apiKey));
      if (item.response?.successful !== true || !Object.hasOwn(item.response, 'data'))
        problem('broker_response_invalid', 502, 'Broker execution success is unconfirmed.');
      return item.response.data;
    },
    close: () => { closed = true; for (const controller of active) controller.abort(); },
  });
}
