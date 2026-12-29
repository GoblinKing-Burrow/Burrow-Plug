import { createView } from './view.js';
import { mountLegacy } from './legacy.js';

const part = encodeURIComponent;
const statusLabel = { pending: 'Awaiting sign-in', connected: 'Connected', disconnected: 'Disconnected', disconnect_pending: 'Removal pending', reconnect_required: 'Reconnect required' };
const stamp = (value) => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString() : 'Not checked';
const accountOk = (a) => a?.id && a.brokerId && a.appId && Number.isInteger(a.revision) && Array.isArray(a.grants) && Array.isArray(a.actions);
const brokerOk = (b) => b?.id && b.kind === 'composio' && Array.isArray(b.accounts) && b.accounts.every(accountOk);
const assert = (test) => { if (!test) throw new Error('Invalid Burrow Plug-ins response.'); };
const message = (error, fallback) => error?.code?.startsWith('plug_') && error.message && error.message !== error.code ? error.message : fallback;
function https(value, hosted = false) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && (!hosted || (url.hostname === 'connect.composio.dev' && !url.port))) return url.href;
  } catch { /* Ignore unusable destinations. */ }
  return null;
}
let mounts = 0;

export function mountControl({ root, api }) {
  const doc = root.ownerDocument;
  const { el, icon, button, badge } = createView(doc, { semantic: false });
  const prefix = `bp-broker-${++mounts}`;
  const lifetime = new AbortController();
  const alive = () => !lifetime.signal.aborted;
  const notice = el('p', { class: 'bp-message', role: 'status', hidden: true });
  const rail = el('nav', { class: 'bp-navigation', 'aria-label': 'Burrow Plug-ins navigation' });
  const pane = el('div', { class: 'bp-content' });
  const consolePanel = el('div', { class: 'bp-console', hidden: true }, rail, pane);
  const shell = el('section', { class: 'bp-shell', 'aria-labelledby': `${prefix}-title` },
    el('div', { class: 'bp-workspace' },
      el('header', { class: 'bp-branding' },
        el('h2', { id: `${prefix}-title` }, 'Burrow Plug-ins'),
        el('p', { class: 'bp-note' }, 'Seamless integration. Questionable insertion.')), notice, consolePanel));
  const stylesheet = el('link', { rel: 'stylesheet', href: new URL('./control.css', import.meta.url).href });
  shell.prepend(stylesheet);
  root.replaceChildren(shell);
  let state, mode = 'browse', selectedBroker = '', selectedApp = null, selectedAccount = '';
  let catalog = null, catalogError = '', catalogBusy = false, catalogEpoch = 0;
  let query = '', allApps = false, listScroll = 0, appPane;
  let resolution = null, resolveError = '', resolving = false, resolveEpoch = 0;
  let modal, legacyCleanup;
  const authorizations = new Map(); // Session-only links; never persisted or logged.
  const replace = (node, ...children) => node.replaceChildren(...children.flat(Infinity).filter((child) => child != null && child !== false));
  const note = (text) => el('p', { class: 'bp-note' }, text);
  const actions = (...nodes) => el('div', { class: 'bp-actions' }, nodes);
  const alert = (text) => el('p', { class: 'bp-message bp-error', role: 'alert' }, text);
  const empty = (title, text) => el('div', { class: 'bp-empty' }, el('p', {}, el('strong', {}, title)), text && el('p', {}, text));
  const section = (title, content) => el('section', { class: 'bp-section settings-stack' }, el('h3', {}, title), content);
  const broker = () => state?.brokers.find((b) => b.id === selectedBroker);
  const accounts = () => state?.brokers.flatMap((b) => b.accounts) ?? [];
  const account = () => accounts().find((a) => a.id === selectedAccount);
  const appName = (id) => catalog?.apps.find((a) => a.id === id)?.name ?? id;
  const brokerName = (id) => state.brokers.find((b) => b.id === id)?.name ?? id;
  const title = (name, description, ...controls) => el('header', { class: 'bp-heading' },
    el('div', {}, el('h3', { tabindex: '-1' }, name), description && note(description)), actions(controls));
  function announce(text, error = false) {
    notice.textContent = text;
    notice.hidden = !text;
    notice.classList.toggle('settings-request-error', error);
    notice.setAttribute('role', error ? 'alert' : 'status');
  }
  function focus(key) {
    const node = [...shell.querySelectorAll('[data-bp-focus]')].find((n) => n.dataset.bpFocus === key && !n.disabled);
    node?.focus({ preventScroll: true });
    return Boolean(node);
  }
  async function request(path, method = 'GET', body) {
    const init = { method, signal: lifetime.signal };
    if (body !== undefined) { init.headers = { 'Content-Type': 'application/json' }; init.body = JSON.stringify(body); }
    const data = await api(path, init);
    lifetime.signal.throwIfAborted();
    if (data?.ok === false) throw Object.assign(new Error(data.message ?? data.error), { code: data.error });
    assert(data?.ok === true);
    return data;
  }
  async function readState() {
    const data = await request('/broker-state');
    assert(Array.isArray(data.brokers) && data.brokers.every(brokerOk) && Array.isArray(data.agents));
    state = data;
    if (!broker()) selectedBroker = state.brokers[0]?.id ?? '';
  }
  async function load() {
    announce('Loading Burrow Plug-ins…');
    try { await readState(); announce(''); paint(); void loadApps(); }
    catch (error) {
      if (!alive()) return;
      announce(message(error, 'Couldn’t load Burrow Plug-ins. Try again.'), true);
      notice.append(' ', button('Retry', load));
    }
  }
  function putAccount(value) {
    assert(accountOk(value));
    const b = state.brokers.find((b) => b.id === value.brokerId);
    assert(b);
    const i = b.accounts.findIndex((a) => a.id === value.id);
    if (i < 0) b.accounts.push(value); else b.accounts[i] = value;
    if (value.status !== 'pending') authorizations.delete(value.id);
    paint();
  }
  function navigate(next, id) {
    resolveEpoch++;
    resolving = false;
    if (next === 'account') selectedAccount = id;
    mode = next;
    if (next === 'browse' && selectedApp) mode = 'app';
    announce(''); paint();
    (pane.querySelector('.bp-app-detail h3') || pane.querySelector('h3'))?.focus({ preventScroll: true });
  }
  function paint() {
    if (!alive() || !state) return;
    consolePanel.hidden = false;
    legacyCleanup?.(); legacyCleanup = undefined;
    const nav = (label, next, glyph, id) => button(label, () => navigate(next, id), {
      glyph, focus: id ? `account:${id}` : next,
      attrs: { 'aria-current': (mode === next || (next === 'browse' && mode === 'app')) && (next !== 'account' || selectedAccount === id) ? 'page' : null },
    });
    const linked = accounts().filter((a) => a.status !== 'disconnected');
    const picker = el('select', { 'aria-label': 'Connected account' }, el('option', { value: '' }, 'Choose an account'), linked.map(a =>
      el('option', { value: a.id, selected: mode === 'account' && selectedAccount === a.id }, `${a.label} · ${appName(a.appId)} · ${brokerName(a.brokerId)}`)));
    picker.addEventListener('change', () => { if (picker.value) navigate('account', picker.value); });
    rail.replaceChildren(actions(nav('Browse apps', 'browse', 'grid'), state.legacyAvailable && nav('Existing direct connections', 'legacy', 'account')), linked.length ? field('Connected account', picker) : note('No connected accounts'));
    for (const row of state.attempts ?? []) {
      rail.append(button(`Review ${appName(row.appId)} sign-in · ${brokerName(row.brokerId)} · ${stamp(row.startedAt)}`, () => reviewAttempt(row)));
    }
    if (mode === 'account') paintBrowse();
    else if (mode === 'app') paintBrowse();
    else if (mode === 'legacy') {
      const host = el('div', {}); replace(pane, host);
      legacyCleanup = mountLegacy({ root: host, api });
    } else paintBrowse();
  }
  function brokerPicker(onChange) {
    const select = el('select', { name: 'broker', 'aria-label': 'Broker account' }, state.brokers.map((b) => el('option', { value: b.id, selected: b.id === selectedBroker }, b.name)));
    select.addEventListener('change', () => { selectedBroker = select.value; onChange?.(); });
    return field('Broker account', select);
  }
  async function loadApps(refresh = false) {
    const epoch = ++catalogEpoch;
    catalogBusy = true; catalogError = '';
    if (mode === 'browse' || mode === 'app') paintBrowse();
    try {
      const data = await request(refresh ? '/apps/refresh' : '/apps', refresh ? 'POST' : 'GET', refresh ? {} : undefined);
      assert(Array.isArray(data.apps) && data.catalog);
      if (epoch === catalogEpoch) catalog = data;
    } catch (error) {
      if (epoch === catalogEpoch) catalogError = message(error, 'Couldn’t load the app library. Try again.');
    } finally {
      if (epoch === catalogEpoch) {
        catalogBusy = false;
        if (alive() && mode !== 'legacy') { paint(); if (refresh && (mode === 'browse' || mode === 'app')) focus('refresh-apps'); }
      }
    }
  }
  function appLogo(value) {
    const slot = el('span', { class: 'bp-app-logo', 'aria-hidden': 'true' });
    const ns = 'http://www.w3.org/2000/svg';
    const fallback = doc.createElementNS(ns, 'svg');
    fallback.setAttribute('viewBox', '0 0 16 16');
    const glyph = doc.createElementNS(ns, 'path');
    glyph.setAttribute('d', 'M1 1h6v6H1zM9 1h6v6H9zM1 9h6v6H1zM9 9h6v6H9z');
    fallback.append(glyph);
    slot.append(fallback);
    const url = typeof value === 'string' && https(value);
    if (url) {
      const image = el('img', { alt: '', width: 32, height: 32, loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer' });
      image.addEventListener('load', () => { fallback.remove(); image.classList.add('bp-app-logo-loaded'); }, { once: true });
      image.addEventListener('error', () => { image.remove(); }, { once: true });
      image.src = url;
      slot.append(image);
    }
    return slot;
  }
  function paintBrowse() {
    listScroll = pane.querySelector('.bp-app-grid')?.scrollTop ?? listScroll;
    const search = input({ type: 'search', name: 'search', value: query, placeholder: 'Search apps', 'aria-label': 'Search apps', 'data-bp-focus': 'app-search' });
    const filter = el('select', { 'aria-label': 'Connection setup' }, el('option', { value: 'managed', selected: !allApps }, 'Managed OAuth'), el('option', { value: 'all', selected: allApps }, 'All apps'));
    const results = el('div', { class: 'bp-browse-results' });
    const grid = el('div', { class: 'bp-app-grid', 'aria-label': 'App catalogue' });
    grid.addEventListener('scroll', () => { listScroll = grid.scrollTop; });
    search.addEventListener('input', () => { query = search.value; listScroll = 0; renderResults(); });
    filter.addEventListener('change', () => { allApps = filter.value === 'all'; listScroll = 0; renderResults(); });
    function renderResults() {
      const rows = (catalog?.apps ?? []).filter((a) => (allApps || a.managedOAuth) && `${a.name} ${a.id}`.toLowerCase().includes(query.trim().toLowerCase()));
      replace(grid, rows.length ? rows.map((app) =>
        button([appLogo(app.logoUrl), el('span', { class: 'bp-app-tile-label' }, el('strong', {}, app.name), el('span', { class: 'bp-note' }, `${app.tools} actions${app.managedOAuth ? '' : ' · Custom setup'}`))],
          () => {
            resolveEpoch++; resolving = false;
            selectedApp = app; resolution = null; resolveError = ''; mode = 'app';
            grid.querySelectorAll('button').forEach(node => node.setAttribute('aria-pressed', String(node.dataset.appId === app.id)));
            paintApp(); if (broker()) void resolveApp();
          }, { attrs: { class: 'bp-app-tile', 'data-app-id': app.id, 'aria-pressed': String(selectedApp?.id === app.id), 'aria-label': `Open ${app.name}` } })) :
        empty(catalogBusy ? 'Loading apps…' : 'No matching apps', !catalogBusy && 'Try another search or show all apps.'));
      replace(results, note(`${rows.length} apps${allApps ? '' : ' · Managed OAuth'}`), grid);
      grid.scrollTop = listScroll;
    }
    renderResults();
    const c = catalog?.catalog;
    const source = c && https(c.sourceUrl);
    appPane = el('section', { class: 'bp-app-detail', 'aria-label': 'App details' });
    const library = el('section', { class: 'bp-library', 'aria-label': 'Browse apps' },
      title('Browse apps', null, button(catalogBusy ? 'Refreshing…' : 'Refresh', () => void loadApps(true), { focus: 'refresh-apps', attrs: { disabled: catalogBusy } })),
      el('div', { class: 'bp-browse-toolbar' }, field('Find an app', search), field('Connection setup', filter)),
      catalogError && el('div', {}, alert(catalogError), button('Retry library', () => void loadApps())),
      c?.stale && alert(`Showing the last saved app list. ${c.error?.message ?? 'The latest refresh did not complete.'}`), results,
      c && el('details', { class: 'bp-catalog-source' }, el('summary', {}, 'Catalogue source'), note(`Public documentation · Checked ${stamp(c.checkedAt)} · Consumer availability not checked`), source && link('Catalog source', source)));
    replace(pane, el('div', { class: 'bp-browser' }, library, appPane));
    grid.scrollTop = listScroll;
    if (mode === 'account') paintAccount();
    else if (selectedApp) paintApp();
    else replace(appPane, empty('Choose an app', 'Browse or search the catalogue to view connection options.'));
  }
  async function resolveApp() {
    if (!broker() || !selectedApp || mode !== 'app') return;
    const epoch = ++resolveEpoch, brokerId = selectedBroker, appId = selectedApp.id;
    resolving = true; resolveError = ''; paintApp();
    try {
      const value = await request(`/brokers/${part(brokerId)}/apps/${part(appId)}/resolve`, 'POST', {});
      assert(value.appId === appId && Array.isArray(value.actions) && Array.isArray(value.accounts));
      if (epoch === resolveEpoch) resolution = value;
    } catch (error) {
      if (epoch === resolveEpoch) resolveError = message(error, 'Couldn’t verify this app with your broker. Try again.');
    } finally {
      if (epoch === resolveEpoch) { resolving = false; if (alive() && mode === 'app') paintApp(); }
    }
  }
  function paintApp() {
    const app = selectedApp;
    if (!app) return navigate('browse');
    const remote = resolution?.accounts ?? [];
    if (!appPane?.isConnected) return;
    replace(appPane, title(app.name, `${app.tools} advertised actions`),
      state.brokers.length ? el('div', { class: 'bp-section' }, brokerPicker(() => { resolution = null; void resolveApp(); }),
        actions(button(resolving ? 'Checking app…' : resolution ? 'Check availability again' : 'Check availability', () => void resolveApp(), { attrs: { disabled: resolving } }),
          button('Connect', () => connectDialog(app, selectedBroker), { variant: 'primary', glyph: 'plus', attrs: { disabled: resolving || !resolution } })),
        resolveError && alert(resolveError),
        resolution && note(`Available through ${brokerName(selectedBroker)}.`)) :
        section('Connection', el('div', { class: 'bp-stack' }, note('Add a broker in Settings → Plug-ins → Brokers to connect this app.'), button('Connect', null, { variant: 'primary', attrs: { disabled: true } }))),
      el('div', { class: 'bp-section' },
        !app.managedOAuth && note('This app needs custom setup at the broker.'),
        https(app.documentationUrl) && link('App documentation', app.documentationUrl)),
      resolution && section('Accounts at this broker', remote.length ? el('div', { class: 'bp-account-list' }, remote.map((r) => {
        const local = accounts().find((a) => a.brokerId === selectedBroker && a.appId === app.id && a.remoteAccountId === r.id && a.status !== 'disconnected');
        return el('div', { class: 'bp-account' }, el('div', {}, el('strong', {}, r.label || r.id), note(r.status === 'ACTIVE' ? 'Connected' : pendingRemote(r) ? 'Awaiting sign-in' : 'Unavailable')),
          local ? button('Manage account', () => navigate('account', local.id)) : pendingRemote(r) ? button('Cancel at Composio', () => cancelPending(app, selectedBroker, r)) : button('Use this account', () => importAccount(app, selectedBroker, r), { attrs: { disabled: r.status !== 'ACTIVE' } }));
      })) : empty('No accounts found', 'Connect an account with hosted sign-in.')));
  }
  function paintAccount() {
    const a = account();
    if (!a) { replace(appPane, title('Account unavailable'), empty('This account is no longer listed', 'Choose another account or browse apps.')); return; }
    const active = a.status === 'connected';
    const pending = a.status === 'pending';
    replace(appPane, title(a.label, `${appName(a.appId)} · ${brokerName(a.brokerId)}`,
      (active || pending) && button('Rename', () => renameAccount(a)),
      pending && button(authorizations.has(a.id) ? 'Continue sign-in' : 'Check sign-in', () => showAuthorization(a, authorizations.get(a.id))),
      (a.status === 'reconnect_required' || active) && button('Reconnect', () => connectDialog({ id: a.appId, name: appName(a.appId) }, a.brokerId, a)),
      a.status === 'reconnect_required' ? button('Remove', () => removeExpired(a)) : a.status !== 'disconnected' && button(a.status === 'disconnect_pending' ? 'Retry removal' : pending ? 'Cancel sign-in' : 'Disconnect', () => disconnectDialog(a), { focus: 'disconnect' })),
      el('div', { class: 'bp-section' }, el('div', { class: 'bp-title-row' }, badge(statusLabel[a.status] ?? a.status, active ? 'positive' : 'warning')),
        note(`Last checked ${stamp(a.checkedAt)}`),
        a.status === 'disconnect_pending' && alert(`Goblin access is revoked. Broker removal is not confirmed. ${a.disconnectReason ?? ''}`),
        a.status === 'reconnect_required' && alert('Access is blocked. Reconnect creates a new account; previous grants are not carried over.'),
        pending && note('Sign in with the broker, then check the exact account here. Goblins have no access while sign-in is pending.')),
      active && section('Agent access', note('Configure access in Settings → Plug-ins → Agent access.')));
  }

  function input(attrs) {
    return el('input', { autocomplete: 'off', spellcheck: 'false', ...attrs });
  }
  function field(label, control) { return el('label', { class: 'bp-field' }, el('span', {}, label), control); }
  function link(label, url) { return el('a', { class: 'secondary', href: https(url), target: '_blank', rel: 'noopener noreferrer', referrerpolicy: 'no-referrer' }, label, icon('external')); }
  function openDialog() {
    if (modal) closeDialog(modal);
    const m = { trigger: doc.activeElement, key: doc.activeElement?.dataset?.bpFocus, pending: false,
      dialog: el('dialog', { class: 'bp-dialog', 'aria-labelledby': `${prefix}-dialog-title` }) };
    modal = m; m.dialog.style.color = 'inherit'; shell.append(m.dialog);
    m.dialog.addEventListener('cancel', (event) => { event.preventDefault(); if (!m.pending) closeDialog(m); });
    return m;
  }
  function closeDialog(m, key = m.key) {
    if (modal !== m) return;
    modal = null; m.dialog.close(); m.dialog.remove();
    if (!alive() || focus(key)) return;
    if (m.trigger?.isConnected) m.trigger.focus({ preventScroll: true });
    else (pane.querySelector('.bp-app-detail h3') || pane.querySelector('h3'))?.focus({ preventScroll: true });
  }
  function stage(m, { title, summary, content, footer, submit, firstFocus, wide = false }) {
    m.dialog.classList.toggle('bp-dialog-wide', wide);
    m.feedback = alert(''); m.feedback.hidden = true;
    const heading = el('h2', { id: `${prefix}-dialog-title`, tabindex: '-1' }, title);
    m.form = el('form', { class: 'bp-dialog-frame' }, el('header', { class: 'bp-dialog-head' }, heading, summary && note(summary)),
      el('div', { class: 'bp-dialog-body' }, content, m.feedback), el('footer', { class: 'bp-dialog-footer' }, footer));
    m.form.addEventListener('submit', (event) => { event.preventDefault(); if (!m.pending) submit?.(); });
    m.dialog.replaceChildren(m.form);
    if (!m.dialog.open) m.dialog.showModal();
    (firstFocus ?? heading).focus({ preventScroll: true });
  }
  async function perform(m, operation, fallback, onError) {
    if (modal !== m || m.pending) return;
    m.pending = true;
    const form = m.form, controls = [...form.elements], disabled = controls.map((c) => c.disabled);
    form.setAttribute('aria-busy', 'true'); controls.forEach((c) => { c.disabled = true; }); m.feedback.hidden = true;
    try { await operation(); }
    catch (error) {
      if (!alive() || modal !== m) return;
      let text;
      try { text = onError ? await onError(error) : message(error, fallback); }
      catch (recoveryError) { text = message(recoveryError, fallback); }
      if (modal === m && text) { m.feedback.textContent = text; m.feedback.hidden = false; }
    } finally {
      m.pending = false;
      if (modal === m && form === m.form) { form.removeAttribute('aria-busy'); controls.forEach((c, i) => { c.disabled = disabled[i]; }); }
    }
  }
  const pendingRemote = r => ['INITIATED', 'INITIALIZING'].includes(r.status);
  const appPath = (brokerId, appId) => `/brokers/${part(brokerId)}/apps/${part(appId)}`;
  function cancelPending(app, brokerId, remote, row) {
    const m = openDialog();
    stage(m, { title: 'Cancel pending sign-in at Composio?', summary: `${app.name} · ${brokerName(brokerId)}`,
      content: [note(`This removes “${remote.label}” from Composio. It does not clear local attempts.`), note(`Broker account: ${remote.id}`)],
      footer: [button('Keep sign-in', () => row ? reviewAttempt(row) : closeDialog(m)),
        button('Cancel sign-in', null, { variant: 'destructive', submit: true })],
      submit: () => void perform(m, async () => {
        const result = await request(`${appPath(brokerId, app.id)}/cancel-pending`, 'POST', { remoteAccountId: remote.id });
        assert(result.cancelled === remote.id);
        closeDialog(m);
        if (mode === 'app' && selectedBroker === brokerId && selectedApp?.id === app.id) { resolution = null; void resolveApp(); }
        if (row) reviewAttempt(row);
        announce('Pending sign-in cancelled at Composio.');
      }, 'Cancellation not confirmed. Check again before retrying.') });
  }
  function reviewAttempt(row, reason) {
    const m = openDialog(), app = { id: row.appId, name: appName(row.appId) };
    const path = appPath(row.brokerId, app.id);
    const results = el('div', { class: 'bp-stack', role: 'status' }, note(row.running ? 'Sign-in is still starting.' : 'Checking Composio…'));
    const retry = button('Retry', () => connectDialog(app, row.brokerId, null, row), { variant: 'primary' });
    retry.disabled = true;
    const remove = () => void perform(m, async () => {
      const result = await request(`${path}/remove-attempt`, 'POST', { attemptId: row.id });
      assert(result.removed === row.id);
      state.attempts = state.attempts.filter(item => item.id !== row.id);
      paint(); closeDialog(m); announce('Sign-in attempt removed. No accounts changed.');
    }, 'Couldn’t remove the attempt. Refresh and try again.', error => reviewAttempt(row, message(error, 'Removal not confirmed.')));
    stage(m, { title: `${app.name} sign-in ${row.running ? 'in progress' : 'unfinished'}`, summary: `${brokerName(row.brokerId)} · ${stamp(row.startedAt)}`,
      content: [reason && alert(reason), results, !row.running && note('Remove clears only this attempt in Burrow. Retry opens a new sign-in form.'),
        el('details', {}, el('summary', {}, 'Details'), note(`Attempt: ${row.id}`), note(`Broker account: ${row.remoteAccountId || 'Unknown'}`))],
      footer: [button('Close', () => closeDialog(m)), !row.running && button('Remove', remove), !row.running && retry] });
    if (row.running) {
      results.append(button('Check again', () => void perform(m, async () => {
        await readState(); paint();
        const current = state.attempts?.find(item => item.id === row.id);
        if (current) reviewAttempt(current); else closeDialog(m);
      }, 'Couldn’t refresh the sign-in.')));
      return;
    }
    void request(`${path}/review`, 'POST', { attemptId: row.id }).then(data => {
      if (modal !== m || m.pending) return;
      const available = data.accounts.filter(r => !accounts().some(a => a.brokerId === row.brokerId && a.remoteAccountId === r.id && a.status !== 'disconnected'));
      const options = available.filter(r => pendingRemote(r) || r.status === 'ACTIVE');
      replace(results, note(options.length ? 'Other accounts at Composio' : 'No other active or pending accounts found at Composio.'),
        options.map(r => el('div', { class: 'bp-account' }, note(`${r.label} · ${pendingRemote(r) ? 'Awaiting sign-in' : 'Active'}`),
          pendingRemote(r) ? button('Cancel at Composio', () => cancelPending(app, row.brokerId, r, row)) :
            button('Use this account', () => importAccount(app, row.brokerId, r)))));
      retry.disabled = false;
    }).catch(() => {
      if (modal !== m || m.pending) return;
      replace(results, note('Couldn’t check Composio. You can still remove the local attempt.'), button('Check again', () => reviewAttempt(row)));
    });
  }
  function connectDialog(app, brokerId, old, retry) {
    const history = (state.attempts ?? []).filter(row => row.brokerId === brokerId && row.appId === app.id);
    const blocked = history.find(row => !row.acknowledgedAt);
    if (blocked && blocked.id !== retry?.id) return reviewAttempt(blocked);
    const afterAcknowledgment = history.at(-1)?.id;
    const m = openDialog(), label = input({ name: 'label', required: true, maxlength: 100, value: old ? `${old.label} (new)` : '', placeholder: 'e.g. Work account' });
    stage(m, { title: `${old ? 'Reconnect' : 'Connect'} ${app.name}`, summary: brokerName(brokerId), firstFocus: label,
      content: [retry && note('Starting over leaves existing accounts and pending sign-ins at Composio unchanged.'), field('Account label', label), note('Continue on Composio’s sign-in page. Agent access is configured separately in Settings.'),
        old && alert('This creates a new account. No grants are copied. Disconnect the old account explicitly after the new sign-in succeeds.')],
      footer: [button('Cancel', () => closeDialog(m)), button('Start sign-in', null, { variant: 'primary', submit: true })],
      submit: () => { if (!label.value.trim()) return;
        void perform(m, async () => {
          const value = await request(`/brokers/${part(brokerId)}/apps/${part(app.id)}/connect`, 'POST', { label: label.value.trim(), ...(afterAcknowledgment && { afterAcknowledgment }), ...(retry && { retryAttemptId: retry.id }) });
          assert(accountOk(value.account) && value.account.brokerId === brokerId && value.account.appId === app.id);
          if (retry) state.attempts = state.attempts.filter(row => row.id !== retry.id);
          const url = https(value.authorizationUrl, true);
          if (url) authorizations.set(value.account.id, url);
          selectedAccount = value.account.id; mode = 'account';
          putAccount(value.account);
          showAuthorization(value.account, url, old, m);
        }, 'Sign-in was not confirmed. Check the account list before starting again.', async (error) => {
          try { await readState(); if (alive()) paint(); } catch { /* No confirmed result. */ }
          const failed = state.attempts?.find(row => row.brokerId === brokerId && row.appId === app.id && !row.acknowledgedAt);
          if (failed && modal === m) return reviewAttempt(failed, message(error, 'Sign-in was not confirmed.'));
          return message(error, 'Sign-in was not confirmed. Check the account list before starting again.');
        });
      } });
  }
  function showAuthorization(a, url, old, existingModal) {
    const m = existingModal ?? openDialog();
    stage(m, { title: a.status === 'connected' ? 'Account connected' : 'Complete hosted sign-in', summary: a.label,
      content: [a.status === 'connected' ? empty('Account connected', 'Agent access is configured in Settings → Plug-ins → Agent access.') :
        el('div', { class: 'bp-stack' }, note('Open the broker’s sign-in page, approve there, then come back and check this account.'),
          url ? link('Open Composio sign-in', url) : alert('No usable hosted sign-in link is available in this session. Check sign-in if you already completed it, or cancel and start again.'),
          note(`Status: ${statusLabel[a.status] ?? a.status}`)),
        old && note(`The old account “${old.label}” is still separate. Its grants were not copied.`)],
      footer: a.status === 'connected' ? [button('Close', () => closeDialog(m)), old && button('Disconnect old account', () => { closeDialog(m); disconnectDialog(old); })] :
        [button('Cancel sign-in', () => { closeDialog(m); disconnectDialog(a); }), button('Close', () => closeDialog(m)),
          button('Check sign-in', null, { variant: 'primary', submit: true })],
      submit: () => void perform(m, async () => {
        const value = await request(`/broker-accounts/${part(a.id)}/check`, 'POST', {});
        assert(value.account?.id === a.id); putAccount(value.account);
        showAuthorization(value.account, url, old, m);
      }, 'Couldn’t confirm sign-in. Try checking again.') });
  }
  function importAccount(app, brokerId, remote) {
    const m = openDialog();
    stage(m, { title: 'Use existing broker account?', summary: `${app.name} · ${remote.label || remote.id}`,
      content: note('This adds the verified active account to Burrow Plug-ins. No goblin access is granted.'),
      footer: [button('Cancel', () => closeDialog(m)), button('Use account', null, { variant: 'primary', submit: true })],
      submit: () => void perform(m, async () => {
        const data = await request(`/brokers/${part(brokerId)}/apps/${part(app.id)}/import`, 'POST', { remoteAccountId: remote.id });
        assert(data.account?.remoteAccountId === remote.id && data.account.brokerId === brokerId && data.account.appId === app.id);
        state.attempts = (state.attempts ?? []).filter(row => row.acknowledgedAt || row.brokerId !== brokerId || row.appId !== app.id || row.remoteAccountId !== remote.id);
        putAccount(data.account); selectedAccount = data.account.id; mode = 'account'; paint(); closeDialog(m);
        announce('Account added. No goblin access was granted.');
      }, 'Couldn’t add this account. Check availability and try again.') });
  }
  function renameAccount(a) {
    const m = openDialog(), label = input({ name: 'label', value: a.label, required: true, maxlength: 100 });
    stage(m, { title: 'Rename account', summary: 'The name is confirmed with the broker.', content: field('Account label', label), firstFocus: label,
      footer: [button('Cancel', () => closeDialog(m)), button('Save name', null, { variant: 'primary', submit: true })], submit: () => {
        if (!label.value.trim()) return;
        void perform(m, async () => { const data = await request(`/broker-accounts/${part(a.id)}`, 'PUT', { label: label.value.trim() });
          assert(data.account?.id === a.id); putAccount(data.account); closeDialog(m); announce('Account renamed.');
        }, 'Couldn’t confirm the new name. Try again.');
      } });
  }
  function removeExpired(a) {
    const m = openDialog();
    stage(m, { title: `Remove ${a.label}?`, content: note('Remove this expired connection from Burrow only. Nothing changes at Composio.'),
      footer: [button('Keep account', () => closeDialog(m)), button('Remove', null, { submit: true, variant: 'destructive' })],
      submit: () => void perform(m, async () => {
        const result = await request(`/broker-accounts/${part(a.id)}/remove-expired`, 'POST', { revision: a.revision });
        assert(result.removed === a.id);
        authorizations.delete(a.id); await readState(); closeDialog(m); navigate('browse'); announce('Connection removed from Burrow.');
      }, 'Couldn’t remove the connection. Refresh and try again.') });
  }
  function disconnectDialog(a) {
    const m = openDialog(), cancel = button('Keep account', () => closeDialog(m));
    stage(m, { title: `${a.status === 'pending' ? 'Cancel sign-in for' : a.status === 'disconnect_pending' ? 'Retry removing' : 'Disconnect'} ${a.label}?`, firstFocus: cancel,
      content: [el('p', {}, 'Goblin access is revoked first, then Plug-ins asks Composio to remove this account. If broker removal fails, local access stays blocked and you can retry.'), note('This does not claim to revoke the original provider’s OAuth consent.')],
      footer: [cancel, button('Disconnect account', null, { variant: 'destructive', submit: true })],
      submit: () => void perform(m, async () => {
        const data = await request(`/broker-accounts/${part(a.id)}`, 'DELETE', {});
        assert(data.disconnected === true && data.account?.id === a.id); putAccount(data.account); authorizations.delete(a.id); closeDialog(m);
        announce(data.remoteAccountsRemoved ? 'Account disconnected and removed from the broker.' : 'Goblin access revoked. Broker removal is pending; retry from this account.', !data.remoteAccountsRemoved);
      }, 'Disconnect not confirmed. Refresh before retrying.', async (error) => {
        try { await readState(); if (alive()) paint(); } catch { /* Unknown outcome stays unknown. */ }
        return message(error, 'Disconnect not confirmed. Refresh before retrying.');
      }) });
  }
  void load();
  return () => { lifetime.abort(); resolveEpoch++; catalogEpoch++; legacyCleanup?.(); if (modal) closeDialog(modal); authorizations.clear(); shell.remove(); };
}
