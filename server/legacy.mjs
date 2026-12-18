import { observer } from './telemetry.mjs';
import { resultPages } from './result-pages.mjs';
import { randomUUID } from 'node:crypto';
import { failure, problem, unresolved } from './errors.mjs';
import { eligibleAgents } from './eligibility.mjs';
import { createHttpClient, providerHttpFailure, readSource } from './http.mjs';
import { DIGEST, ID, GRAPH_ORIGIN, fields, makeRequest, parseDocument, responsePages, publicUrl, sha256, text, validateCatalog, validateManifest } from './manifest.mjs';
import { microsoft, microsoftRegistration } from './microsoft.mjs';

// This URL must be published as public, immutable raw GitHub bytes before release.
export const DEFAULT_CATALOG_URL = 'https://raw.githubusercontent.com/GoblinKing-Burrow/Burrow-Plug/v2026.12.18/catalog/index.json';
const LIBRARY = 'library-v1';
const ACCOUNTS = 'accounts-v1';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const PREVIEW_MS = 10 * 60_000;
const MAX_PREVIEWS = 32;
const MAX_DEVICES = 12;
const MAX_ACCOUNTS = 50;
const MAX_CONNECTORS = 50;
const EMPTY_LIBRARY = { catalogUrl: DEFAULT_CATALOG_URL, entries: [] };
const noStore = Object.freeze({ 'cache-control': 'no-store' });
const iso = (time) => new Date(time).toISOString();
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const shapes = (xs, validation, min, max) => Array.isArray(xs) && xs.length >= min && xs.length <= max && new Set(xs).size === xs.length && xs.every(validation);
const requireBody = (value, required, optional = []) => { if (!fields(value, required, optional)) problem('request_invalid', 400, 'Required fields are missing or unsupported fields were supplied.'); };
const requireId = (value) => { if (!matches(value, UUID)) problem('id_invalid', 400, 'Pass a valid Burrow Plug-ins record ID.'); return value; };
const live = (signal) => { if (signal?.aborted) problem('request_cancelled', 409, 'The request was cancelled or access was removed.'); };
const noAccount = () => problem('account_unavailable', 404, 'This account is not connected or is not available to this goblin.');

function accountView(account, status = 'connected') {
  return { id: account.id, label: account.label, featureIds: account.featureIds, agentIds: account.agentIds, status };
}
function connectorView(entry, accounts = []) {
  const { manifest, digest, source } = entry;
  return { id: manifest.id, name: manifest.name, version: manifest.version, description: manifest.description,
    authType: manifest.auth.type, destination: manifest.origin, credentialHeader: manifest.auth.header || 'Authorization',
    features: manifest.features.map(({ id, name, access, scopes = [], actions }) => ({ id, name, access, scopes,
      actions: actions.map(({ id, name, description }) => ({ id, name, description })) })),
    source, digest, accounts: accounts.filter((a) => a.connectorId === manifest.id).map((a) => accountView(a, a.digest === digest ? 'connected' : 'reconnect_required')) };
}
function deviceView(device) {
  return { id: device.id, userCode: device.userCode, verificationUri: device.verificationUri, expiresAt: iso(device.expiresAt), nextCheckAt: iso(device.nextCheckAt) };
}
function route(handler) {
  return async (request, { signal } = {}) => {
    try {
      if (request?.auth?.enabled !== true || request.auth.authenticated !== true) {
        problem('operator_sign_in_required', 401, 'Sign in to Burrow with interactive operator authentication to manage connectors and accounts.');
      }
      if (request.method !== 'GET' && (request.headers?.['sec-fetch-site'] && request.headers['sec-fetch-site'] !== 'same-origin'
          || !/^application\/json(?:;|$)/i.test(request.headers?.['content-type'] ?? ''))) {
        problem('operator_request_invalid', 415, 'Use a same-origin JSON request from Burrow Plug-ins.');
      }
      live(signal);
      const body = await handler(request, signal);
      return { status: 200, headers: noStore, body: { ok: true, ...body } };
    } catch (error) { return { ...failure(error), headers: noStore }; }
  };
}


// Test seams select transport and clock for disposable fixtures; never exposed
// as persisted settings, operator routes, connector parameters or tool args.
export function registerLegacyPlug(context, { send = createHttpClient(), clock = Date.now } = {}) {
  const observe = observer(context.telemetry);
  const providerSend = send;
  send = (...args) => observe('provider', async () => providerSend(...args));
  const ms = microsoft(send, clock);
  const previews = new Map();
  const devices = new Map();
  const startingDevices = new Set();
  let catalogView = null;
  const inFlight = new Map();
  const pages = resultPages(clock);
  const refreshLocks = new Map();
  const lifetime = new AbortController();
  let tail = Promise.resolve();
  // One installed mod host owns this ledger. Hold the lock for storage only,
  // never provider I/O. All account metadata and secrets commit together.
  const mutate = (fn) => {
    const action = tail.then(fn);
    tail = action.catch(() => {});
    return action;
  };
  let ready;
  const pruneDeleted = async (agentId) => mutate(async () => {
    const all = await accounts();
    let changed = false;
    const next = all.map((account) => {
      if (!account.agentIds.includes(agentId)) return account;
      changed = true;
      return { ...account, agentIds: account.agentIds.filter((id) => id !== agentId) };
    });
    pages.drop(row => row.agentId === agentId);
    if (changed) await saveAccounts(next);
    for (const device of devices.values()) device.account.agentIds = device.account.agentIds.filter((id) => id !== agentId);
    for (const [id, operations] of inFlight) {
      for (const operation of operations) if (operation.agentId === agentId) operation.controller.abort();
      if (!operations.size) inFlight.delete(id);
    }
  });
  ready = (async () => {
    const directory = await observe('resolve', async () => context.agents.list({ includeHidden: true }));
    if (!Array.isArray(directory) || directory.some(agent => !agent || typeof agent.id !== 'string')) throw new Error('agent_directory_invalid');
    const present = new Set(directory.filter((agent) => agent && typeof agent.id === 'string').map((agent) => agent.id));
    for (const agentId of new Set([...(await accounts()).flatMap((account) => account.agentIds), ...[...devices.values()].flatMap((device) => device.account.agentIds)]))
      if (!present.has(agentId)) await pruneDeleted(agentId);
  })();
  void ready.catch(() => {});
  if (typeof context.agents.onDeleted === 'function') context.agents.onDeleted((event) => {
    const action = ready.catch(() => {}).then(() => pruneDeleted(event.agentId)); ready = action; return action;
  });
  const guardedRoute = (handler) => route(async (...args) => { await ready; return handler(...args); });
  const library = async () => {
    const saved = await observe('resolve', async () => context.settings.get(LIBRARY, EMPTY_LIBRARY));
    // v1 stored null for the absent default. An explicitly cleared source also
    // stored null, so this legacy shape cannot distinguish the two. Prefer the
    // usable curated source; subsequent explicit clears carry a marker.
    return saved.catalogUrl === null && saved.catalogSourceCleared !== true
      ? { ...saved, catalogUrl: DEFAULT_CATALOG_URL } : saved;
  };
  const accounts = async () => {
    const value = await observe('resolve', async () => context.secrets.get(ACCOUNTS));
    if (value === null) return [];
    const result = JSON.parse(value);
    if (!Array.isArray(result)) throw new Error('account_ledger_invalid');
    return result;
  };
  const saveAccounts = (all) => all.length ? observe('persist', async () => context.secrets.set(ACCOUNTS, JSON.stringify(all))) : observe('persist', async () => context.secrets.clear(ACCOUNTS));
  const connector = (installed, id) => installed.entries.find((e) => e.manifest.id === id);
  const activeAgents = () => observe('authorize', async () => eligibleAgents(context));
  async function checkedGrants(ids) {
    if (!shapes(ids, (id) => text(id, 128), 0, 100)) problem('agent_access_invalid', 400, 'Select up to 100 unique eligible goblins per direct account.');
    if (ids.length) {
      const available = new Set((await activeAgents()).map((a) => a.id));
      if (ids.some((id) => !available.has(id))) problem('agent_access_invalid', 400, 'Only currently enabled ordinary goblins can be granted app access.');
    }
    return ids;
  }
  function binding(installed, id, digest) {
    const entry = connector(installed, id);
    if (!entry || entry.digest !== digest) problem('connector_changed', 409, 'The installed connector version changed. Review it and give consent again.');
    return entry;
  }
  function prune(map, now) {
    for (const [id, item] of map) if (now >= item.expiresAt) {
      item.controller?.abort();
      map.delete(id);
    }
  }
  function abortAccount(id, predicate = () => true) {
    pages.drop(row => row.accountId === id && predicate(row));
    for (const operation of inFlight.get(id) ?? []) if (predicate(operation)) operation.controller.abort();
  }

  context.api.get('/state', guardedRoute(async () => {
    const [snapshot, grants, agents] = await Promise.all([library(), accounts(), activeAgents()]);
    return { catalogUrl: snapshot.catalogUrl, connectors: snapshot.entries.map((e) => connectorView(e, grants)), agents };
  }));
  context.api.put('/catalog', guardedRoute(async ({ body }, signal) => {
    requireBody(body, ['url']);
    const url = body.url === null ? null : publicUrl(body.url);
    return mutate(async () => {
      const snapshot = await library();
      live(signal);
      await observe('persist', async () => context.settings.set(LIBRARY, { ...snapshot, catalogUrl: url, catalogSourceCleared: url === null }));
      catalogView = null;
      return { catalogUrl: url };
    });
  }));
  context.api.get('/catalog', guardedRoute(async (_request, signal) => {
    const { catalogUrl } = await library();
    if (catalogUrl === null) return { sourceUrl: null, entries: [] };
    const { value } = await readSource(send, catalogUrl, signal);
    const entries = validateCatalog(value);
    if ((await library()).catalogUrl === catalogUrl) catalogView = { url: catalogUrl, entries };
    return { sourceUrl: catalogUrl, entries };
  }));
  context.api.post('/preview', guardedRoute(async ({ body }, signal) => {
    requireBody(body, ['url'], ['digest']);
    if (Object.hasOwn(body, 'digest') && !matches(body.digest, DIGEST)) problem('digest_invalid', 400, 'Supply the listed SHA-256 digest.');
    const url = publicUrl(body.url);
    const catalog = catalogView;
    const listed = catalog?.url === (await library()).catalogUrl ? catalog.entries.find((e) => e.url === url) : null;
    if (listed && body.digest && body.digest !== listed.digest) problem('digest_mismatch', 409, 'The catalog listing changed. Refresh it before reviewing.');
    const { bytes, value } = await readSource(send, url, signal);
    const digest = sha256(bytes);
    if ((listed?.digest ?? body.digest ?? digest) !== digest) problem('digest_mismatch', 409, 'The connector file does not match the listed SHA-256 digest. Nothing was installed.');
    const manifest = validateManifest(value);
    if (listed && (manifest.id !== listed.id || manifest.version !== listed.version)) problem('catalog_identity_mismatch', 409, 'The reviewed connector ID or version does not match the catalog listing.');
    live(signal);
    const previewId = randomUUID();
    const expiresAt = clock() + PREVIEW_MS;
    prune(previews, clock());
    if (previews.size >= MAX_PREVIEWS) problem('preview_limit', 409, 'All 32 connector reviews are reserved. Existing reviews remain valid until expiry. Wait up to ten minutes.');
    const entry = { manifest, digest, source: { kind: listed ? 'catalog' : 'url', url } };
    previews.set(previewId, { entry, expiresAt });
    return { previewId, connector: connectorView(entry), expiresAt: iso(expiresAt) };
  }));
  context.api.post('/install', guardedRoute(async ({ body }, signal) => {
    requireBody(body, ['previewId']);
    const id = requireId(body.previewId);
    return mutate(async () => {
      prune(previews, clock());
      const preview = previews.get(id);
      if (!preview) problem('preview_expired', 410, 'The connector review expired. Preview the source again.');
      const entry = preview.entry;
      const snapshot = await library();
      const existing = connector(snapshot, entry.manifest.id);
      const linked = await accounts();
      live(signal);
      if (existing?.digest === entry.digest) return { connector: connectorView(existing, linked) };
      if (linked.some((a) => a.connectorId === entry.manifest.id && a.digest !== entry.digest)) {
        problem('update_requires_disconnect', 409, 'Disconnect the linked accounts before replacing this connector, then review and connect under the new permissions.');
      }
      if (existing?.manifest.version === entry.manifest.version) problem('version_reused', 409, 'Different content cannot replace the same connector version. Ask the author for a new version.');
      if (!existing && snapshot.entries.length >= MAX_CONNECTORS) problem('connector_limit', 409, `The direct connector library is full (${MAX_CONNECTORS} connectors). Remove an unused connector before installing another.`);
      await observe('persist', async () => context.settings.set(LIBRARY, { ...snapshot, entries: [...snapshot.entries.filter((e) => e.manifest.id !== entry.manifest.id), entry] }));
      return { connector: connectorView(entry) };
    });
  }));

  context.api.post('/uninstall', guardedRoute(async ({ body }, signal) => {
    requireBody(body, ['connectorId', 'digest']);
    const { connectorId, digest } = body;
    if (!matches(connectorId, ID) || !matches(digest, DIGEST)) problem('connector_invalid', 400, 'Supply the installed connector ID and digest.');
    return mutate(async () => {
      const snapshot = await library();
      const entry = binding(snapshot, connectorId, digest);
      const linked = await accounts();
      prune(devices, clock());
      const uses = account => account.connectorId === connectorId;
      if (linked.some(uses) || [...startingDevices].some(uses) || [...devices.values()].some(device => uses(device.account))) {
        problem('connector_in_use', 409, 'Disconnect linked accounts and finish or cancel pending sign-ins before removal.');
      }
      live(signal);
      await observe('persist', async () => context.settings.set(LIBRARY, { ...snapshot, entries: snapshot.entries.filter(item => item !== entry) }));
      return { removed: connectorId };
    });
  }));

  async function saveNew(account, signal, device = null) {
    return mutate(async () => {
      if (device && (devices.get(device.id) !== device || clock() >= device.expiresAt)) {
        problem('device_expired', 410, 'The Microsoft sign-in was cancelled or expired. Start again.');
      }
      binding(await library(), account.connectorId, account.digest);
      const all = await accounts();
      if (all.length >= MAX_ACCOUNTS) problem('account_limit', 409, `Direct accounts are limited to ${MAX_ACCOUNTS}. Disconnect one before linking another.`);
      await checkedGrants(account.agentIds);
      live(signal);
      await saveAccounts([...all, account]);
      if (device) devices.delete(device.id);
      return accountView(account);
    });
  }
  const setupFields = ['connectorId', 'digest', 'label', 'featureIds', 'agentIds', 'consent'];
  context.api.post('/accounts', guardedRoute(async ({ body }, signal) => {
    requireBody(body, setupFields, ['tenant', 'clientId', 'apiKey']);
    if (!matches(body.connectorId, ID) || !matches(body.digest, DIGEST) || !text(body.label, 100) || body.consent !== true) {
      problem('consent_required', 400, 'Review the current connector and permissions, enter an account label and explicitly approve this connection.');
    }
    const entry = binding(await library(), body.connectorId, body.digest);
    const permitted = new Set(entry.manifest.features.map((f) => f.id));
    if (!shapes(body.featureIds, (id) => permitted.has(id), 1, 12)) problem('feature_access_invalid', 400, 'Select at least one available feature.');
    const agentIds = await checkedGrants(body.agentIds);
    const account = { id: randomUUID(), connectorId: body.connectorId, digest: body.digest, label: body.label, featureIds: body.featureIds, agentIds };
    if (entry.manifest.auth.type === 'api_key') {
      requireBody(body, [...setupFields, 'apiKey']);
      if (typeof body.apiKey !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(body.apiKey)) problem('api_key_invalid', 400, 'Provide a non-empty API key without spaces or line breaks.');
      return { account: await saveNew({ ...account, credential: { apiKey: body.apiKey } }, signal) };
    }
    requireBody(body, [...setupFields, 'tenant', 'clientId']);
    const registration = microsoftRegistration(body.tenant, body.clientId);
    // Reserve under the same lock as removal, without holding it over provider I/O.
    await mutate(async () => {
      binding(await library(), account.connectorId, account.digest);
      live(signal);
      prune(devices, clock());
      if (devices.size + startingDevices.size >= MAX_DEVICES) problem('device_limit', 409, 'Too many sign-ins are pending. Cancel one or wait for it to expire.');
      startingDevices.add(account);
    });
    try {
      const challenge = await ms.start(registration, signal);
      await checkedGrants(account.agentIds);
      live(signal);
      const device = { ...challenge, id: randomUUID(), account: { ...account, registration }, controller: new AbortController(), checking: false };
      devices.set(device.id, device);
      return { device: deviceView(device) };
    } finally { startingDevices.delete(account); }
  }));
  context.api.post('/device/:id/check', guardedRoute(async ({ params }, signal) => {
    const id = requireId(params?.id);
    prune(devices, clock());
    const device = devices.get(id);
    if (!device) problem('device_expired', 410, 'The sign-in expired, was cancelled, or the mod reloaded. Start Microsoft sign-in again.');
    if (device.checking || clock() < device.nextCheckAt) return { status: 'pending', device: deviceView(device) };
    device.checking = true;
    device.nextCheckAt = clock() + device.intervalMs;
    const active = AbortSignal.any([device.controller.signal, lifetime.signal, ...(signal ? [signal] : [])]);
    try {
      await checkedGrants(device.account.agentIds);
      const result = await ms.check(device.account.registration, device.deviceCode, active);
      live(active);
      if (result.pending) {
        if (result.slowDown) device.intervalMs += 5000;
        device.nextCheckAt = clock() + device.intervalMs;
        return { status: 'pending', device: deviceView(device) };
      }
      await checkedGrants(device.account.agentIds);
      return { status: 'connected', account: await saveNew({ ...device.account, credential: result.token }, active, device) };
    } catch (error) {
      if (['plug_device_expired', 'plug_microsoft_sign_in_declined', 'plug_microsoft_sign_in_required',
        'plug_microsoft_token_invalid', 'plug_microsoft_scope_unexpected', 'plug_connector_changed', 'plug_agent_access_invalid'].includes(error.code)) devices.delete(id);
      throw error;
    } finally { device.checking = false; }
  }));
  context.api.delete('/device/:id', guardedRoute(async ({ params }, signal) => {
    const id = requireId(params?.id);
    return mutate(() => {
      live(signal);
      devices.get(id)?.controller.abort();
      devices.delete(id);
      return { cancelled: true };
    });
  }));
  context.api.put('/accounts/:id/access', guardedRoute(async ({ params, body }, signal) => {
    requireBody(body, ['agentIds']);
    const id = requireId(params?.id);
    const agentIds = await checkedGrants(body.agentIds);
    return mutate(async () => {
      const all = await accounts();
      const selected = all.find((a) => a.id === id);
      if (!selected) noAccount();
      binding(await library(), selected.connectorId, selected.digest);
      const updated = { ...selected, agentIds };
      await checkedGrants(agentIds);
      live(signal);
      await saveAccounts(all.map((a) => a.id === id ? updated : a));
      abortAccount(id, (op) => !agentIds.includes(op.agentId));
      return { account: accountView(updated) };
    });
  }));
  context.api.delete('/accounts/:id', guardedRoute(async ({ params }, signal) => {
    const id = requireId(params?.id);
    return mutate(async () => {
      const all = await accounts();
      live(signal);
      if (all.some((a) => a.id === id)) await saveAccounts(all.filter((a) => a.id !== id));
      abortAccount(id);
      return { disconnected: true };
    });
  }));

  async function agent(caller) {
    await ready;
    live(caller?.signal);
    if (!text(caller?.agentId, 128) || !(await activeAgents()).some(({ id }) => id === caller.agentId)) noAccount();
    live(caller.signal);
    return caller.agentId;
  }
  function authorized(all, id, agentId) {
    const account = all.find((a) => a.id === id && a.agentIds.includes(agentId));
    if (!account) noAccount();
    return account;
  }
  const tool = (name, description, inputSchema, handle) => context.tools.register({ name, description,
    availability: 'mod-authorized', inputSchema, async handler(args, caller) {
      try { return { ok: true, ...await handle(args, await agent(caller), caller.signal) }; }
      catch (error) { return failure(error).body; }
    } });
  tool('plug_actions', 'List only your linked Burrow Plug-ins accounts and allowed actions, including each action’s inputs and read/write access.',
    { type: 'object', properties: {}, additionalProperties: false }, async (args, agentId, signal) => {
      requireBody(args, []);
      const [snapshot, all] = await Promise.all([library(), accounts()]);
      await agent({ agentId, signal });
      live(signal);
      return { accounts: all.flatMap((a) => {
        if (!a.agentIds.includes(agentId)) return [];
        const entry = connector(snapshot, a.connectorId);
        if (entry?.digest !== a.digest) return [];
        return [{ id: a.id, label: a.label, connector: entry.manifest.name, actions: entry.manifest.features.flatMap((feature) =>
          a.featureIds.includes(feature.id) ? feature.actions.map(({ id, name, description, inputs }) => ({ id, name, description, inputs, access: feature.access })) : []) }];
      }) };
    });

  async function currentCredential(admission) {
    const { account, agentId, signal } = admission;
    if (account.credential.apiKey) return account.credential;
    // Serialize refresh for one account; parallel actions reread the rotated
    // token rather than racing refresh-token replacement or overwriting ACLs.
    live(signal);
    const before = refreshLocks.get(account.id) ?? Promise.resolve();
    const update = before.catch(() => {}).then(async () => {
      live(signal);
      const current = authorized(await accounts(), account.id, agentId);
      await agent({ agentId, signal });
      live(signal);
      if (current.credential.expiresAt > clock() + 60_000) return current.credential;
      const credential = await ms.refresh(current.registration, current.credential.refreshToken, signal);
      await mutate(async () => {
        const all = await accounts();
        const latest = authorized(all, account.id, agentId);
        await agent({ agentId, signal });
        live(signal);
        await saveAccounts(all.map((a) => a.id === latest.id ? { ...latest, credential } : a));
      });
      return credential;
    });
    refreshLocks.set(account.id, update);
    try { return await update; }
    finally { if (refreshLocks.get(account.id) === update) refreshLocks.delete(account.id); }
  }

  tool('plug_result', 'Read a previously received direct result without execution. Supply the original accountId and action plus resultId and page from nextPage. No provider calls.',
    { type: 'object', properties: { accountId: { type: 'string', maxLength: 36 }, action: { type: 'string', maxLength: 64 },
      resultId: { type: 'string', maxLength: 36 }, page: { type: 'integer', minimum: 2 } },
      required: ['accountId', 'action', 'resultId', 'page'], additionalProperties: false }, async (args, agentId, signal) => {
      requireBody(args, ['accountId', 'action', 'resultId', 'page']);
      const accountId = requireId(args.accountId);
      requireId(args.resultId);
      return mutate(async () => {
        const account = authorized(await accounts(), accountId, agentId);
        const { manifest } = binding(await library(), account.connectorId, account.digest);
        const action = args.action;
        if (!manifest.features.some(f => account.featureIds.includes(f.id) && f.actions.some(a => a.id === action))) {
          problem('action_unavailable', 404, 'This action is not available on the selected account.');
        }
        await agent({ agentId, signal });
        live(lifetime.signal);
        return { accountId, action, ...pages.read(args, { agentId, accountId, action, digest: account.digest }) };
      });
    });

  tool('plug_call', 'Run a named allowed Burrow Plug-ins action on a linked account. Discover account IDs, named actions and inputs with plug_actions first.',
    { type: 'object', properties: { accountId: { type: 'string', maxLength: 36 }, action: { type: 'string', maxLength: 64 }, inputs: { type: 'object' } },
      required: ['accountId', 'action'], additionalProperties: false }, async (args, agentId, callerSignal) => {
      requireBody(args, ['accountId', 'action'], ['inputs']);
      const id = requireId(args.accountId);
      if (!matches(args.action, ID)) problem('action_unavailable', 404, 'This action is not available on the selected account.');
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, lifetime.signal, ...(callerSignal ? [callerSignal] : [])]);
      const op = { agentId, controller };
      try {
        const admission = await mutate(async () => {
          const account = authorized(await accounts(), id, agentId);
          const { manifest } = binding(await library(), account.connectorId, account.digest);
          const action = manifest.features.filter((f) => account.featureIds.includes(f.id)).flatMap((f) => f.actions).find((a) => a.id === args.action);
          if (!action) problem('action_unavailable', 404, 'This action is not available on the selected account.');
          const request = makeRequest(manifest, action, args.inputs === undefined ? {} : args.inputs, clock());
          await agent({ agentId, signal });
          live(signal);
          const operations = inFlight.get(id) ?? new Set();
          operations.add(op);
          inFlight.set(id, operations);
          return { account, agentId, signal, action, request, manifest };
        });
        async function recheck() {
          await mutate(async () => {
            live(signal);
            const current = authorized(await accounts(), id, agentId);
            binding(await library(), current.connectorId, current.digest);
            await agent({ agentId, signal });
            live(signal);
          });
        }
        const { action, request, manifest } = admission;
        const credential = await currentCredential(admission);
        live(signal);
        const outlook = manifest.origin === GRAPH_ORIGIN && manifest.auth.type === 'microsoft_device_code';
        const auth = manifest.auth;
        const headers = outlook
          ? { authorization: `Bearer ${credential.accessToken}`, prefer: 'outlook.timezone="UTC"' }
          : { [auth.header.toLowerCase()]: auth.format === 'bearer' ? `Bearer ${credential.apiKey}` : credential.apiKey };
        if (request.body !== undefined) headers['content-type'] = 'application/json';
        // Credential refresh and provider output are asynchronous boundaries.
        await recheck();
        const { status, bytes } = await send(request.url, { ...request, headers, signal, onDispatch: () => { op.dispatched = true; } });
        await recheck();
        live(signal);
        if (status < 200 || status >= 300) providerHttpFailure(status);
        let data = null;
        if (bytes.length) {
          try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
          catch { problem('response_json_invalid', 502, 'The provider did not return a JSON response for this action.'); }
        }
        const projectedAction = outlook ? { ...action, response: { ...action.response, limit: Number(request.url.searchParams.get('$top')) } } : action;
        const remaining = responsePages(projectedAction, data, [credential.apiKey, credential.accessToken, credential.refreshToken], { outlook });
        const projection = remaining.next().value;
        if (projection.hasMore) {
          const scope = { agentId, accountId: id, action: action.id, digest: admission.account.digest };
          Object.assign(projection, pages.save(scope, remaining));
        }
        return { accountId: id, action: action.id, ...projection };
      } catch (error) {
        if (op.dispatched) return unresolved(error);
        throw error;
      } finally {
        const operations = inFlight.get(id);
        operations?.delete(op);
        if (!operations?.size) inFlight.delete(id);
      }
    });

  return () => { lifetime.abort(); pages.drop(() => true); for (const device of devices.values()) device.controller.abort(); devices.clear(); previews.clear(); };
}
