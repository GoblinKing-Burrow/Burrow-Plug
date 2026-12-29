import { observer } from './telemetry.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { createComposio } from './composio.mjs';
import { fetchPublicCatalog } from './broker-catalog.mjs';
import { createLogoLookup } from './broker-logos.mjs';
import { failure, problem, unresolved } from './errors.mjs';
import { eligibleAgents } from './eligibility.mjs';
import createValidator from './vendor/schema-validator.mjs';

const STORE = 'broker-v1', CATALOG = 'broker-catalog-v1';
const empty = () => ({ brokers: [], accounts: [], resolutions: {} });
const obj = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, max = 160) => typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\u0000-\u001f]/.test(value);
const bodyIs = (body, required, optional = []) => {
  if (!obj(body) || required.some(key => !Object.hasOwn(body, key)) || Object.keys(body).some(key => !required.includes(key) && !optional.includes(key)))
    problem('request_invalid', 400, 'Required fields are missing or unsupported fields were supplied.');
};
const live = signal => { if (signal?.aborted) problem('request_cancelled', 409, 'This request was cancelled or access was removed.'); };
const unavailable = () => problem('account_unavailable', 404, 'This account or action is not available to this goblin.');
const accountView = account => {
  const { id, brokerId, appId, label, remoteAccountId, status, remoteStatus, revision, grants, actions, checkedAt, disconnectReason } = account;
  return { inventoryComplete: account.inventoryComplete === true, id, brokerId, appId, label, remoteAccountId, status, remoteStatus, revision, grants, actions, checkedAt, disconnectReason };
};
const brokerView = (broker, all) => ({ id: broker.id, name: broker.name, kind: 'composio', status: 'validated', validatedAt: broker.validatedAt,
  accounts: all.filter(account => account.brokerId === broker.id).map(accountView) });

export function registerBrokerPlug(context, { fetchImpl = globalThis.fetch, brokerFactory = createComposio, catalogLoader = fetchPublicCatalog, clock = Date.now } = {}) {
  const observe = observer(context.telemetry);
  const lifetime = new AbortController(), clients = new Map(), operations = new Map();
  // Provider annotations only. Keep strict rejection of unknown validation rules.
  const validator = createValidator().addKeyword('file_uploadable').addKeyword('example');
  const logoLookup = createLogoLookup({ fetchImpl, signal: lifetime.signal, clock });
  // Same encrypted ledger and writer as accounts. Removing a credential must
  // still revoke access, but re-adding it cannot bypass an unresolved add.
  const scope = broker => createHash('sha256').update(broker.apiKey).digest('hex');
  const creating = new Set();
  const attemptsFor = (value, broker, appId) => value.attempts.filter(row => row.scope === scope(broker) && row.appId === appId);
  const stale = () => problem('attempt_changed', 409, 'This connection attempt changed or is still running. Reload before continuing.');
  let tail = Promise.resolve(), refresh;
  const serial = fn => { const action = tail.then(fn); tail = action.catch(() => {}); return action; };
  const now = () => new Date(clock()).toISOString();
  async function read() {
    const raw = await observe('resolve', async () => context.secrets.get(STORE));
    if (raw === null) return empty();
    const value = JSON.parse(raw);
    if (!obj(value) || !Array.isArray(value.brokers) || !Array.isArray(value.accounts) || !obj(value.resolutions)) throw new Error('broker_ledger_invalid');
    if (!Object.hasOwn(value, 'attempts')) value.attempts = [];
    if (!Array.isArray(value.attempts) || value.attempts.some(row => !text(row?.id) || !text(row.scope) || !text(row.appId, 1024) ||
        row.status !== 'unresolved' || !(row.acknowledgedAt === null || Number.isFinite(Date.parse(row.acknowledgedAt))))) throw Error('attempt_ledger_invalid');
    return value;
  }
  const save = value => observe('persist', async () => context.secrets.set(STORE, JSON.stringify(value)));
  const agents = () => observe('authorize', async () => eligibleAgents(context));
  const brokerFor = (value, id) => {
    const broker = value.brokers.find(entry => entry.id === id);
    if (!broker) problem('broker_not_found', 404, 'This broker connection is no longer configured.');
    return broker;
  };
  const accountFor = (value, id) => {
    const account = value.accounts.find(entry => entry.id === id);
    if (!account) problem('account_not_found', 404, 'This Plug-ins account is no longer available.');
    return account;
  };
  function client(broker) {
    if (!clients.has(broker.id)) clients.set(broker.id, brokerFactory({ apiKey: broker.apiKey, fetchImpl }));
    return clients.get(broker.id);
  }
  const bindSignal = signal => AbortSignal.any([lifetime.signal, ...(signal ? [signal] : [])]);
  const fence = (value, snapshot) => {
    if (brokerFor(value, snapshot.id).apiKey !== snapshot.apiKey) problem('broker_changed', 409, 'The broker connection changed. Reload before continuing.');
  };
  function abortAccount(id, predicate = () => true) {
    for (const operation of operations.get(id) ?? []) if (predicate(operation)) operation.controller.abort();
  }
  let ready;
  const pruneDeleted = agentId => serial(async () => {
    const value = await read(); let changed = false;
    const accounts = value.accounts.map(account => {
      const grants = account.grants.filter(grant => grant.agentId !== agentId);
      if (grants.length === account.grants.length) return account;
      changed = true;
      return bump(account, { grants });
    });
    if (changed) await save({ ...value, accounts });
    for (const id of value.accounts.filter(account => account.grants.some(grant => grant.agentId === agentId)).map(account => account.id))
      abortAccount(id, operation => operation.agentId === agentId);
  });
  ready = (async () => {
    const directory = await observe('resolve', async () => context.agents.list({ includeHidden: true }));
    if (!Array.isArray(directory) || directory.some(agent => !agent || typeof agent.id !== 'string')) throw new Error('agent_directory_invalid');
    const present = new Set(directory.filter(agent => agent && typeof agent.id === 'string').map(agent => agent.id));
    const value = await read();
    for (const agentId of new Set(value.accounts.flatMap(account => account.grants.map(grant => grant.agentId))))
      if (!present.has(agentId)) await pruneDeleted(agentId);
  })();
  void ready.catch(() => {});
  if (typeof context.agents.onDeleted === 'function') context.agents.onDeleted(event => {
    const action = ready.catch(() => {}).then(() => pruneDeleted(event.agentId)); ready = action; return action;
  });
  function bump(account, updates) { return { ...account, ...updates, revision: account.revision + 1 }; }
  const safeReason = error => failure(error).body.message;
  function route(handle) {
    return async (request, { signal } = {}) => {
      try {
        if (request?.auth?.enabled !== true || request.auth.authenticated !== true) problem('operator_sign_in_required', 401, 'Sign in to Burrow to manage broker connections and app access.');
        if (request.method !== 'GET' && (request.headers?.['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin'
          || !/^application\/json(?:;|$)/i.test(request.headers?.['content-type'] ?? '')))
          problem('operator_request_invalid', 415, 'Use a same-origin JSON request from Burrow Plug-ins.');
        live(signal);
        await ready;
        return { status: 200, headers: { 'cache-control': 'no-store' }, body: { ok: true, ...await handle(request, bindSignal(signal)) } };
      } catch (error) { return { ...failure(error), headers: { 'cache-control': 'no-store' } }; }
    };
  }
  async function catalog(signal, force = false) {
    let saved = await observe('resolve', async () => context.settings.get(CATALOG, null));
    let error = null;
    if (!saved || force) {
      if (!refresh) refresh = (async () => {
        const data = await observe('provider', async () => catalogLoader({ fetchImpl, signal: lifetime.signal }));
        live(lifetime.signal);
        await observe('persist', async () => context.settings.set(CATALOG, data));
        return data;
      })().finally(() => { refresh = null; });
      try { saved = await refresh; } catch (cause) {
        if (!saved) throw cause;
        const failed = failure(cause).body;
        error = { code: failed.error, message: failed.message };
      }
    }
    live(signal);
    const { apps, ...metadata } = saved;
    return { catalog: { ...metadata, stale: Boolean(error) || clock() - Date.parse(metadata.checkedAt) > 24 * 60 * 60_000, error }, apps };
  }
  async function knownApp(id, signal) {
    const result = await catalog(signal);
    const app = result.apps.find(app => app.id === id);
    if (!app) problem('app_not_listed', 404, 'This app is not in the retained broker library. Refresh the library and select an app.');
    return app;
  }
  const key = (brokerId, appId) => `${brokerId}/${appId}`;
  async function resolved(value, brokerId, appId) {
    const resolution = value.resolutions[key(brokerId, appId)];
    if (!resolution?.actions?.length) problem('app_not_resolved', 409, 'Check this app with the selected broker before connecting.');
    return resolution;
  }
  function discover(adapter, appId, query, signal) {
    if (query !== undefined && !text(query, 900)) problem('query_invalid', 400, 'Enter a short action search for this app.');
    return observe('resolve', async () => query === undefined
      ? adapter.inventory(appId, signal) : adapter.search(appId, query, signal));
  }
  function checkedActions(actions) {
    if (!Array.isArray(actions)) problem('broker_schema_invalid', 502, 'The broker returned invalid action metadata.');
    for (const action of actions) {
      if (!text(action.id, 1024) || action.id.startsWith('COMPOSIO_') || !obj(action.inputSchema) || !text(action.schemaDigest, 64)) problem('broker_schema_invalid', 502, 'The broker returned invalid action metadata.');
      try { validator.compile(action.inputSchema); } catch { problem('action_schema_unsupported', 502, 'An action uses an unsupported input schema. It was not approved or executed.'); }
      finally { validator.removeSchema(action.inputSchema); }
    }
    return actions;
  }
  function mergeActions(account, incoming, inventoryComplete = account.inventoryComplete) {
    const changes = new Set(incoming.filter(next => account.actions.some(old => old.id === next.id && old.schemaDigest !== next.schemaDigest)).map(action => action.id));
    const actions = [...account.actions.filter(old => !incoming.some(next => next.id === old.id)), ...incoming];
    const grants = account.grants.map(grant => ({ ...grant, actions: grant.actions.filter(id => !changes.has(id)) })).filter(grant => grant.actions.length);
    return bump(account, { actions, grants, inventoryComplete });
  }
  context.api.get('/broker-state', route(async () => {
    const [value, goblins, legacy] = await Promise.all([read(), agents(), observe('resolve', async () => context.settings.get('library-v1', { entries: [] }))]);
    const attempts = value.brokers.flatMap(broker => value.attempts.filter(row => row.scope === scope(broker))
      .map(({ scope: _private, ...row }) => ({ ...row, brokerId: broker.id, running: creating.has(row.id) })));
    return { attempts, brokers: value.brokers.map(broker => brokerView(broker, value.accounts)), agents: goblins, legacyAvailable: Boolean(legacy.entries?.length) };
  }));
  context.api.post('/brokers', route(async ({ body }, signal) => {
    bodyIs(body, ['name', 'apiKey']);
    if (!text(body.name, 100) || typeof body.apiKey !== 'string' || !/^[\x21-\x7e]{1,1024}$/.test(body.apiKey)) problem('broker_input_invalid', 400, 'Enter a broker name and your Composio consumer API key.');
    const candidate = { id: randomUUID(), name: body.name.trim(), apiKey: body.apiKey, validatedAt: now() };
    const testClient = brokerFactory({ apiKey: body.apiKey, fetchImpl });
    try { await observe('connect', async () => testClient.validate(signal)); } finally { testClient.close(); }
    return serial(async () => {
      const value = await read(); live(signal);
      if (value.brokers.some(broker => broker.apiKey === body.apiKey)) problem('broker_already_added', 409, 'This broker credential is already configured. Choose its existing connection.');
      await save({ ...value, brokers: [...value.brokers, candidate] });
      return { broker: brokerView(candidate, []) };
    });
  }));
  context.api.delete('/brokers/:id', route(async ({ params, body }, signal) => {
    bodyIs(body, []);
    return serial(async () => {
      const value = await read(); brokerFor(value, params.id); live(signal);
      await save({ ...value, brokers: value.brokers.filter(broker => broker.id !== params.id), accounts: value.accounts.filter(account => account.brokerId !== params.id),
        resolutions: Object.fromEntries(Object.entries(value.resolutions).filter(([id]) => !id.startsWith(`${params.id}/`))) });
      for (const account of value.accounts.filter(account => account.brokerId === params.id)) abortAccount(account.id);
      clients.get(params.id)?.close(); clients.delete(params.id);
      return { removed: true, remoteAccountsRemoved: false };
    });
  }));
  async function browseApps(signal, force = false) {
    const [result, logos] = await Promise.all([catalog(signal, force), logoLookup(force)]);
    live(signal);
    return { ...result, apps: result.apps.map(app => {
      const logoUrl = logos.get(app.id);
      return logoUrl ? { ...app, logoUrl } : app;
    }) };
  }
  context.api.get('/apps', route((_request, signal) => browseApps(signal)));
  context.api.post('/apps/refresh', route(({ body }, signal) => { bodyIs(body, []); return browseApps(signal, true); }));
  context.api.post('/brokers/:id/apps/:appId/resolve', route(async ({ params, body }, signal) => {
    bodyIs(body, [], ['query']);
    const app = await knownApp(params.appId, signal);
    const broker = brokerFor(await read(), params.id);
    const result = await discover(client(broker), app.id, body.query, signal);
    checkedActions(result.actions);
    if (!result.actions.length) problem('app_unavailable', 409, 'The broker did not return actions for this exact app. No substitute app was selected.');
    const remote = await observe('sync', async () => client(broker).accounts(app.id, result.sessionId, signal));
    await serial(async () => {
      const value = await read(); fence(value, broker); live(signal);
      const accounts = value.accounts.map(account => account.brokerId === broker.id && account.appId === app.id ? mergeActions(account, result.actions, result.inventoryComplete) : account);
      await save({ ...value, accounts, resolutions: { ...value.resolutions, [key(broker.id, app.id)]: result } });
      for (const account of accounts) if (account.brokerId === broker.id && account.appId === app.id) abortAccount(account.id);
    });
    return { appId: app.id, sessionId: result.sessionId, actions: result.actions, accounts: remote };
  }));
  function newAccount(brokerId, appId, remote, resolution, label) {
    return { id: randomUUID(), brokerId, appId, label, remoteAccountId: remote.id,
      status: remote.status === 'ACTIVE' ? 'connected' : 'pending', remoteStatus: remote.status, revision: 1,
      inventoryComplete: resolution.inventoryComplete === true, grants: [], actions: resolution.actions, sessionId: resolution.sessionId, checkedAt: now(), disconnectReason: null };
  }
  function idleAttempt(value, broker, appId, id) {
    const row = attemptsFor(value, broker, appId).find(item => item.id === id);
    if (!row || creating.has(id)) stale();
    return row;
  }
  context.api.post('/brokers/:id/apps/:appId/remove-attempt', route(({ params, body }, signal) => {
    bodyIs(body, ['attemptId']);
    return serial(async () => {
      const value = await read(), broker = brokerFor(value, params.id);
      const row = idleAttempt(value, broker, params.appId, body.attemptId);
      live(signal);
      await save({ ...value, attempts: value.attempts.filter(item => item !== row) });
      return { removed: row.id };
    });
  }));
  context.api.post('/brokers/:id/apps/:appId/review', route(async ({ params, body }, signal) => {
    bodyIs(body, ['attemptId']);
    const value = await read(), broker = brokerFor(value, params.id);
    idleAttempt(value, broker, params.appId, body.attemptId);
    const resolution = await resolved(value, broker.id, params.appId);
    const accounts = await observe('sync', async () => client(broker).accounts(params.appId, resolution.sessionId, signal));
    const current = await read(); fence(current, broker); live(signal);
    idleAttempt(current, broker, params.appId, body.attemptId);
    return { accounts };
  }));
  // A remote cancellation is never implied by removing or retrying a local attempt.
  context.api.post('/brokers/:id/apps/:appId/cancel-pending', route(({ params, body }, signal) => {
    bodyIs(body, ['remoteAccountId']);
    return serial(async () => {
      const value = await read(), broker = brokerFor(value, params.id), { appId } = params;
      const id = body.remoteAccountId;
      if (!text(id, 1024) || attemptsFor(value, broker, appId).some(row => creating.has(row.id)) ||
          value.accounts.some(a => a.brokerId === broker.id && a.remoteAccountId === id)) stale();
      const { sessionId } = await resolved(value, broker.id, appId);
      const matches = (await observe('sync', async () => client(broker).accounts(appId, sessionId, signal))).filter(a => a.id === id);
      if (matches.length !== 1 || !['INITIATED', 'INITIALIZING'].includes(matches[0].status)) stale();
      live(signal);
      await observe('provider', async () => client(broker).remove(appId, id, sessionId, signal));
      return { cancelled: id };
    });
  }));
  // Compatibility for already-open clients.
  context.api.post('/brokers/:id/apps/:appId/acknowledge', route(async ({ params, body }, signal) => {
    bodyIs(body, ['attemptId', 'checkedBroker', 'acceptDuplicateRisk']);
    if (body.checkedBroker !== true || body.acceptDuplicateRisk !== true)
      problem('duplicate_risk', 400, 'Check the broker first. A new connection may create a duplicate account.');
    return serial(async () => {
      const value = await read(), broker = brokerFor(value, params.id);
      const row = attemptsFor(value, broker, params.appId).find(item => !item.acknowledgedAt);
      if (!row || row.id !== body.attemptId || creating.has(row.id)) stale();
      live(signal);
      row.acknowledgedAt = now();
      await save(value);
      return { attemptId: row.id, status: row.status, acknowledged: true };
    });
  }));
  context.api.post('/brokers/:id/apps/:appId/connect', route(async ({ params, body }, signal) => {
    bodyIs(body, ['label'], ['afterAcknowledgment', 'retryAttemptId']);
    if (!text(body.label, 100)) problem('label_invalid', 400, 'Enter a short label for this app account.');
    const { appId } = params, id = randomUUID();
    const { broker, resolution, protectedIds, retry } = await serial(async () => {
      const value = await read(), broker = brokerFor(value, params.id), resolution = await resolved(value, broker.id, appId);
      const rows = attemptsFor(value, broker, appId);
      const retry = body.retryAttemptId === undefined ? null : idleAttempt(value, broker, appId, body.retryAttemptId);
      if (rows.some(row => !row.acknowledgedAt && row !== retry)) problem('creation_unresolved', 409, 'Review the unfinished sign-in to retry or remove it.');
      if (rows.at(-1)?.id !== body.afterAcknowledgment) stale();
      // Replace the selected attempt atomically with the new reservation.
      if (retry) value.attempts = value.attempts.filter(row => row !== retry);
      live(signal);
      value.attempts.push({ id, scope: scope(broker), appId, startedAt: now(), status: 'unresolved', acknowledgedAt: null, remoteAccountId: null });
      await save(value);
      creating.add(id);
      const protectedIds = new Set([
        ...value.accounts.filter(item => item.brokerId === broker.id).map(item => item.remoteAccountId),
        ...value.attempts.filter(item => item.scope === scope(broker)).map(item => item.remoteAccountId),
      ]);
      if (retry?.remoteAccountId) protectedIds.add(retry.remoteAccountId);
      return { broker, resolution, protectedIds, retry };
    });
    const rowFor = value => {
      const row = value.attempts.find(item => item.id === id && !item.acknowledgedAt);
      if (!row) stale();
      return row;
    };
    let known, received = false, recorded = false, possiblySent = true;
    async function identified(remoteId) {
      if (!text(remoteId, 1024) || remoteId.includes('://') || remoteId.includes(broker.apiKey))
        problem('broker_response_invalid', 502, 'Invalid broker account identity. Check the broker for a possible duplicate.');
      known = remoteId;
      await serial(async () => {
        const value = await read();
        rowFor(value).remoteAccountId = remoteId;
        await save(value);
        recorded = true;
      });
    }
    try {
      // Only a positive adapter signal proves a failure was pre-dispatch.
      const remote = await observe('connect', async () => client(broker).connect(appId, body.label.trim(), resolution.sessionId, signal, {
        preparing() { possiblySent = false; }, dispatched() { possiblySent = true; }, identified,
      }));
      received = true;
      if (!recorded) await identified(remote.id);
      if (known !== remote.id) stale();
      const account = newAccount(broker.id, appId, remote, resolution, body.label.trim());
      await serial(async () => {
        const current = await read(); fence(current, broker); live(signal);
        if (rowFor(current).remoteAccountId !== remote.id) stale();
        if (current.accounts.some(other => other.brokerId === broker.id && other.remoteAccountId === remote.id)) problem('account_already_linked', 409, 'This broker account is already linked.');
        await save({ ...current, attempts: current.attempts.filter(row => row.id !== id), accounts: [...current.accounts, account] });
      });
      return { account: accountView(account), authorizationUrl: remote.authorizationUrl };
    } catch (error) {
      try {
        await serial(async () => {
          const current = await read(), row = rowFor(current);
          if (!possiblySent) {
            current.attempts = current.attempts.filter(item => item.id !== id);
            if (retry) current.attempts.push(retry);
            return save(current);
          }
          if (!known) return;
          if (!recorded) { row.remoteAccountId = known; await save(current); }
          // Never delete an existing link or compensate an invalid response.
          // A failed LOCAL commit/cancellation may leave a surviving remote.
          const owner = current.brokers.find(item => scope(item) === row.scope);
          if (received && !protectedIds.has(known) && !current.accounts.some(item => item.brokerId === owner?.id && item.remoteAccountId === known)) {
            await observe('provider', async () => client(broker).remove(appId, known, resolution.sessionId, lifetime.signal));
          }
        });
      } catch { /* The pre-dispatch reservation remains blocking on ambiguous writes or cleanup. */ }
      if (possiblySent && !error?.statusCode) problem('creation_unresolved', 503, 'Account creation or cleanup could not be confirmed. Check the broker before starting another connection.');
      throw error;
    } finally { creating.delete(id); }
  }));
  context.api.post('/brokers/:id/apps/:appId/import', route(async ({ params, body }, signal) => {
    bodyIs(body, ['remoteAccountId']);
    if (!text(body.remoteAccountId, 1024)) problem('account_invalid', 400, 'Choose an exact broker account.');
    const value = await read(), broker = brokerFor(value, params.id), resolution = await resolved(value, broker.id, params.appId);
    const matches = (await observe('sync', async () => client(broker).accounts(params.appId, resolution.sessionId, signal))).filter(account => account.id === body.remoteAccountId);
    const [remote] = matches;
    if (matches.length !== 1 || remote.status !== 'ACTIVE') problem('account_not_active', 409, 'The selected account is not active at this broker.');
    return serial(async () => {
      const current = await read(); fence(current, broker); live(signal);
      if (current.accounts.some(account => account.brokerId === broker.id && account.remoteAccountId === remote.id && account.status !== 'disconnected')) problem('account_already_linked', 409, 'This broker account is already linked.');
      const account = newAccount(broker.id, params.appId, remote, resolution, remote.label);
      const row = attemptsFor(current, broker, params.appId).find(item => item.remoteAccountId === remote.id && !item.acknowledgedAt);
      if (row && creating.has(row.id)) stale();
      if (row) current.attempts = current.attempts.filter(item => item.id !== row.id);
      await save({ ...current, accounts: [...current.accounts, account] });
      return { account: accountView(account) };
    });
  }));
  async function snapshot(id) {
    const value = await read(), account = accountFor(value, id), broker = brokerFor(value, account.brokerId);
    return { account, broker };
  }
  function sameAccount(value, prior) {
    const account = accountFor(value, prior.id);
    if (account.remoteAccountId !== prior.remoteAccountId || account.brokerId !== prior.brokerId) problem('account_changed', 409, 'The account changed. Reload before continuing.');
    return account;
  }
  context.api.post('/broker-accounts/:id/remove-expired', route(({ params, body }, signal) => {
    bodyIs(body, ['revision']);
    return serial(async () => {
      const value = await read(), account = accountFor(value, params.id);
      if (account.status !== 'reconnect_required' || account.revision !== body.revision) stale();
      live(signal);
      await save({ ...value, accounts: value.accounts.filter(a => a.id !== account.id) });
      abortAccount(account.id);
      return { removed: account.id };
    });
  }));
  context.api.post('/broker-accounts/:id/check', route(async ({ params, body }, signal) => {
    bodyIs(body, []);
    const { account, broker } = await snapshot(params.id);
    if (['disconnected', 'disconnect_pending'].includes(account.status)) return { account: accountView(account) };
    const remote = (await observe('sync', async () => client(broker).accounts(account.appId, account.sessionId, signal))).find(item => item.id === account.remoteAccountId);
    return serial(async () => {
      const value = await read(); fence(value, broker); const current = sameAccount(value, account); live(signal);
      if (['disconnected', 'disconnect_pending'].includes(current.status)) return { account: accountView(current) };
      const status = remote?.status === 'ACTIVE' ? 'connected' : ['INITIATED', 'INITIALIZING'].includes(remote?.status) ? 'pending' : 'reconnect_required';
      const next = bump(current, { status, remoteStatus: remote?.status ?? 'NOT_FOUND', checkedAt: now(), ...(status === 'connected' ? {} : { grants: [] }) });
      await save({ ...value, accounts: value.accounts.map(item => item.id === next.id ? next : item) });
      if (status !== 'connected') abortAccount(next.id);
      return { account: accountView(next) };
    });
  }));
  context.api.post('/broker-accounts/:id/actions', route(async ({ params, body }, signal) => {
    bodyIs(body, [], ['query', 'automatic']);
    if (Object.hasOwn(body, 'automatic') && typeof body.automatic !== 'boolean') problem('request_invalid', 400, 'Invalid refresh mode.');
    const { account, broker } = await snapshot(params.id);
    if (account.status !== 'connected') problem('account_not_active', 409, 'Check or reconnect this account before selecting actions.');
    const found = await discover(client(broker), account.appId, body.query, signal);
    checkedActions(found.actions);
    if (!found.actions.length) problem('app_unavailable', 409, 'No actions for this exact app matched. No permissions changed.');
    return serial(async () => {
      const value = await read(); fence(value, broker); const current = sameAccount(value, account); live(signal);
      if (current.status !== 'connected') problem('account_not_active', 409, 'This account was disconnected while searching.');
      const next = { ...mergeActions(current, found.actions, found.inventoryComplete), sessionId: found.sessionId };
      const count = row => row.grants.reduce((sum, grant) => sum + grant.actions.length, 0);
      const revokedCount = count(current) - count(next);
      if (body.automatic && revokedCount) problem('review_required', 409,
        `Action definitions changed. No permissions changed. Refresh actions will revoke ${revokedCount} affected ${revokedCount === 1 ? "grant" : "grants"} across this account.`);
      await save({ ...value, accounts: value.accounts.map(item => item.id === next.id ? next : item) });
      abortAccount(next.id);
      return { account: accountView(next), revokedCount, ...(body.query ? { actions: found.actions } : {}) };
    });
  }));
  context.api.put('/broker-accounts/:id/grants', route(async ({ params, body }, signal) => {
    bodyIs(body, ['revision', 'grants', 'consent'], ['agentId']);
    const scoped = Object.hasOwn(body, 'agentId');
    if (scoped && !text(body.agentId, 128)) problem('grant_invalid', 400, 'Choose a goblin.');
    if (!Number.isSafeInteger(body.revision) || body.consent !== true || !Array.isArray(body.grants)) problem('consent_required', 400, 'Review the current actions and explicitly approve goblin access.');
    const seen = new Set();
    for (const grant of body.grants) {
      bodyIs(grant, ['agentId', 'actions']);
      if (scoped && grant.agentId !== body.agentId) problem('grant_invalid', 400, 'Only the selected goblin can be changed.');
      if (!text(grant.agentId, 128) || seen.has(grant.agentId) || !Array.isArray(grant.actions) || new Set(grant.actions).size !== grant.actions.length || grant.actions.some(id => !text(id, 1024))) problem('grant_invalid', 400, 'Select enabled goblins and unique named actions.');
      seen.add(grant.agentId);
    }
    return serial(async () => {
      const value = await read(), current = accountFor(value, params.id); live(signal);
      if (current.revision !== body.revision) problem('revision_conflict', 409, 'The account or its action schemas changed. Reload and review before granting access.');
      if (current.status !== 'connected') problem('account_not_active', 409, 'Only confirmed active accounts can be granted to goblins.');
      if (body.grants.some(grant => grant.actions.some(id => !current.actions.some(action => action.id === id)))) problem('action_unavailable', 400, 'Choose only actions reviewed for this account.');
      // Revalidate inside the serialized commit, not before waiting for it.
      // Empty replacement remains available to revoke stale grants on old Core.
      if (body.grants.length) {
        const available = new Set((await agents()).map(agent => agent.id));
        if (body.grants.some(grant => !available.has(grant.agentId))) problem('grant_invalid', 400, 'Only currently enabled ordinary goblins can be granted app access.');
      }
      live(signal);
      // Legacy clients replace the account. Scoped saves retain every other grant
      // from the revision-checked ledger, never from a browser draft.
      const retained = scoped ? current.grants.filter(grant => grant.agentId !== body.agentId) : [];
      const next = bump(current, { grants: [...retained, ...body.grants.filter(grant => grant.actions.length)] });
      await save({ ...value, accounts: value.accounts.map(item => item.id === next.id ? next : item) });
      abortAccount(next.id);
      return { account: accountView(next) };
    });
  }));
  context.api.put('/broker-accounts/:id', route(async ({ params, body }, signal) => {
    bodyIs(body, ['label']);
    if (!text(body.label, 100)) problem('label_invalid', 400, 'Enter a short account label.');
    const { account, broker } = await snapshot(params.id);
    if (['disconnected', 'disconnect_pending'].includes(account.status)) problem('account_not_active', 409, 'A disconnected account cannot be renamed.');
    await observe('provider', async () => client(broker).rename(account.appId, account.remoteAccountId, body.label.trim(), account.sessionId, signal));
    const remote = (await observe('sync', async () => client(broker).accounts(account.appId, account.sessionId, signal))).find(item => item.id === account.remoteAccountId);
    if (remote?.label !== body.label.trim()) problem('rename_unconfirmed', 502, 'The broker did not confirm the new account label. Reload its status before retrying.');
    return serial(async () => {
      const value = await read(); fence(value, broker); const current = sameAccount(value, account); live(signal);
      const next = bump(current, { label: remote.label, checkedAt: now() });
      await save({ ...value, accounts: value.accounts.map(item => item.id === next.id ? next : item) });
      return { account: accountView(next) };
    });
  }));
  context.api.delete('/broker-accounts/:id', route(async ({ params, body }, signal) => {
    bodyIs(body, []);
    // Commit the local denial before any network call. Failed remote deletion
    // remains inspectable/retryable, never restores old grants.
    const blocked = await serial(async () => {
      const value = await read(), account = accountFor(value, params.id), broker = brokerFor(value, account.brokerId); live(signal);
      if (account.status === 'disconnected') return { account, broker, done: true };
      const next = bump(account, { status: 'disconnect_pending', grants: [], disconnectReason: 'Local access removed; broker removal is pending.' });
      await save({ ...value, accounts: value.accounts.map(item => item.id === next.id ? next : item) });
      abortAccount(next.id);
      return { account: next, broker };
    });
    if (blocked.done) return { account: accountView(blocked.account), disconnected: true, remoteAccountsRemoved: true };
    const { account, broker } = blocked;
    let reason = null;
    try {
      const remote = await observe('sync', async () => client(broker).accounts(account.appId, account.sessionId, signal));
      if (remote.some(item => item.id === account.remoteAccountId)) await observe('provider', async () => client(broker).remove(account.appId, account.remoteAccountId, account.sessionId, signal));
      if ((await observe('sync', async () => client(broker).accounts(account.appId, account.sessionId, signal))).some(item => item.id === account.remoteAccountId)) problem('disconnect_unconfirmed', 502, 'The broker still lists this account. Local access is blocked; retry broker removal.');
    } catch (error) { reason = safeReason(error); }
    return serial(async () => {
      const value = await read(); fence(value, broker); const current = sameAccount(value, account);
      const next = bump(current, { status: reason ? 'disconnect_pending' : 'disconnected', remoteStatus: reason ? current.remoteStatus : 'REMOVED', disconnectReason: reason, checkedAt: now(), grants: [] });
      await save({ ...value, accounts: value.accounts.map(item => item.id === next.id ? next : item) });
      return { account: accountView(next), disconnected: true, remoteAccountsRemoved: !reason };
    });
  }));

  async function callerId(caller) {
    await ready;
    live(caller?.signal);
    if (!text(caller?.agentId, 128) || !(await agents()).some(agent => agent.id === caller.agentId)) unavailable();
    live(caller?.signal);
    return caller.agentId;
  }
  function allowed(value, accountId, actionId, agentId) {
    const account = value.accounts.find(account => account.id === accountId && account.status === 'connected');
    if (!account || !account.grants.some(grant => grant.agentId === agentId && grant.actions.includes(actionId))) unavailable();
    const action = account.actions.find(action => action.id === actionId);
    if (!action) unavailable();
    return { account, action, broker: brokerFor(value, account.brokerId) };
  }
  return {
    owns: async id => (await read()).accounts.some(account => account.id === id),
    async discover(args, caller) {
      bodyIs(args, []);
      const agentId = await callerId(caller), value = await read();
      await callerId(caller); live(caller?.signal);
      return { accounts: value.accounts.flatMap(account => {
        const grant = account.grants.find(grant => grant.agentId === agentId);
        if (account.status !== 'connected' || !grant?.actions.length || !value.brokers.some(broker => broker.id === account.brokerId)) return [];
        return [{ id: account.id, label: account.label, connector: account.appId, broker: value.brokers.find(broker => broker.id === account.brokerId).name,
          actions: account.actions.filter(action => grant.actions.includes(action.id)).map(action => ({ id: action.id, name: action.name, description: action.description,
            inputs: action.inputSchema, access: action.access, cost: action.cost, schemaDigest: action.schemaDigest })) }];
      }) };
    },
    async call(args, caller) {
      bodyIs(args, ['accountId', 'action'], ['inputs']);
      if (!text(args.accountId, 36) || !text(args.action, 1024) || (args.inputs !== undefined && !obj(args.inputs))) problem('request_invalid', 400, 'Pass a discovered account, exact action and JSON object inputs.');
      const agentId = await callerId(caller), controller = new AbortController(), signal = bindSignal(AbortSignal.any([controller.signal, ...(caller?.signal ? [caller.signal] : [])]));
      const operation = { agentId, actionId: args.action, controller };
      let admitted;
      try {
        admitted = await serial(async () => {
          const value = await read(), selected = allowed(value, args.accountId, args.action, agentId);
          await callerId({ agentId, signal }); live(signal);
          const set = operations.get(args.accountId) ?? new Set(); set.add(operation); operations.set(args.accountId, set);
          return selected;
        });
        const { account, broker, action } = admitted, adapter = client(broker);
        const remote = (await observe('sync', async () => adapter.accounts(account.appId, account.sessionId, signal))).find(item => item.id === account.remoteAccountId);
        if (remote?.status !== 'ACTIVE') {
          await serial(async () => {
            const value = await read(); const current = value.accounts.find(item => item.id === account.id);
            if (!current || current.status !== 'connected') return;
            await save({ ...value, accounts: value.accounts.map(item => item.id === account.id ? bump(item, { status: 'reconnect_required', grants: [], checkedAt: now(), remoteStatus: remote?.status ?? 'NOT_FOUND' }) : item) });
            abortAccount(account.id);
          });
          problem('account_not_active', 409, 'The broker account is no longer active. Reconnect and grant access again.');
        }
        await callerId({ agentId, signal });
        const latest = await observe('resolve', async () => adapter.schema(action.id, account.sessionId, signal)); checkedActions([latest]);
        if (latest.schemaDigest !== action.schemaDigest) {
          await serial(async () => {
            const value = await read(); const current = value.accounts.find(item => item.id === account.id);
            if (!current || current.status !== 'connected') return;
            const next = mergeActions(current, [latest]);
            await save({ ...value, accounts: value.accounts.map(item => item.id === next.id ? next : item) });
            abortAccount(account.id);
          });
          problem('schema_changed', 409, 'The action changed since consent. Access to it was removed; the operator must review and approve its new schema.');
        }
        const inputs = args.inputs ?? {};
        let check;
        try { check = validator.compile(latest.inputSchema); } catch { problem('action_schema_unsupported', 409, 'This action schema is unsupported; nothing was executed.'); }
        if (!check(inputs)) problem('action_inputs_invalid', 400, `Action inputs do not match its reviewed schema (${check.errors.map(error => `${error.instancePath || '/'} ${error.message}`).join('; ')}).`);
        // Recheck after asynchronous status/schema reads and before dispatch.
        await serial(async () => {
          const current = await read(), selected = allowed(current, account.id, action.id, agentId);
          fence(current, broker);
          if (selected.action.schemaDigest !== action.schemaDigest) problem('schema_changed', 409, 'Action approval changed. Discover again.');
          await callerId({ agentId, signal }); live(signal);
        });
        live(signal);
        const result = await observe('execute', async () => adapter.execute(action.id, inputs, account.remoteAccountId, account.sessionId, signal, () => { operation.dispatched = true; }));
        live(signal);
        // Never release output after a concurrent local revoke/disconnect.
        await serial(async () => {
          allowed(await read(), account.id, action.id, agentId);
          await callerId({ agentId, signal }); live(signal);
        });
        const encoded = JSON.stringify(result);
        if (encoded?.includes(broker.apiKey)) problem('response_secret_redacted', 502, 'The broker response unexpectedly contained the broker credential and was withheld.');
        return { ok: true, accountId: account.id, action: action.id, data: result };
      } catch (error) {
        if (operation.dispatched) return unresolved(error);
        throw error;
      } finally {
        const set = operations.get(args.accountId); set?.delete(operation); if (!set?.size) operations.delete(args.accountId);
      }
    },
    close() { lifetime.abort(); for (const adapter of clients.values()) adapter.close(); for (const id of operations.keys()) abortAccount(id); },
  };
}
