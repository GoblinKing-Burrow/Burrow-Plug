import { createView } from './view.js';

const part = encodeURIComponent;
let selection = '', selectedAgent = '';
const stateLabel = { pending: 'Awaiting sign-in', connected: 'Connected', disconnect_pending: 'Removal pending', reconnect_required: 'Reconnect required', disconnected: 'Disconnected' };
const normalize = draft => JSON.stringify([...draft].filter(([, ids]) => ids.size).map(([id, ids]) => [id, [...ids].sort()]).sort(([a], [b]) => a.localeCompare(b)));
const actionName = (action, appId) => {
  if (action.name && action.name !== action.id) return action.name;
  const value = action.id.replace(new RegExp(`^${appId.replace(/[^a-z0-9]/gi, '')}_`, 'i'), '').replaceAll('_', ' ').toLowerCase();
  return value ? value[0].toUpperCase() + value.slice(1) : action.id;
};
const errorMessage = (error, fallback) => error?.code?.startsWith('plug_') && error.message && error.message !== error.code ? error.message : fallback;

export function mountAccessSettings({ primary, overflow, api, navigate, setDraft }) {
  const { el, button } = createView(document);
  const panel = el('section', { class: 'setting-section settings-form settings-stack', 'aria-label': 'Account permissions' });
  const inventory = el('section', { class: 'setting-section memory-saved settings-stack' });
  const editorSurface = el('div', { class: 'settings-content-normalized settings-content-standard' }, panel);
  const inventorySurface = el('div', { class: 'settings-content-normalized settings-content-standard settings-family-documents' }, inventory);
  primary.replace(editorSurface); overflow?.replace(inventorySurface);
  if (![navigate, setDraft].every(fn => typeof fn === 'function')) {
    panel.append(el('h2', {}, 'Agent access unavailable'), el('p', { class: 'settings-request-error', role: 'alert' }, 'Update Burrow UI to use shared draft protection.'));
    return () => { editorSurface.remove(); inventorySurface.remove(); };
  }
  if (!overflow) editorSurface.prepend(el('details', { class: 'settings-disclosure' }, el('summary', {}, 'Accounts and agents'), inventory));
  const lifetime = new AbortController();
  let alive = true, ready = false, busy = false, accounts = [], brokerAgents = [], directAgents = [];
  let draft = new Map(), baseline = '', failed = '', feedback = '', query = '', saveButton, discardButton, status, summary;
  const current = () => accounts.find(item => item.key === selection);
  // These lists are already classified and filtered by the server using Core's registry.
  // Never promote a saved grant or a display name into an assignable identity.
  const agents = () => current()?.kind === 'direct' ? directAgents : brokerAgents;
  const eligibleIds = () => new Set(agents().map(agent => agent.id));
  const dirty = () => normalize(draft) !== baseline;
  const help = text => el('p', { class: 'settings-help' }, text);
  const alert = text => el('p', { class: 'settings-request-error', role: 'alert' }, text);
  const field = (label, control) => el('label', { class: 'field' }, label, control);
  const values = item => item.kind === 'broker'
    ? new Map(item.account.grants.map(grant => [grant.agentId, new Set(grant.actions)]))
    : new Map(item.account.agentIds.map(id => [id, new Set(['account'])]));
  function accept(item) {
    draft = item ? values(item) : new Map(); baseline = normalize(draft);
    if (!agents().some(agent => agent.id === selectedAgent)) selectedAgent = agents()[0]?.id || '';
  }
  function publish() {
    if (!alive) return;
    const item = current();
    if (saveButton) saveButton.disabled = busy || !dirty() || !item;
    if (discardButton) discardButton.disabled = busy || !dirty();
    if (status) status.textContent = busy ? 'Saving…' : dirty() ? 'Unsaved changes' : feedback;
    if (summary) {
      const count = draft.get(selectedAgent)?.size || 0;
      summary.textContent = item?.kind === 'direct' ? (count ? 'Access enabled' : 'No access') : `${count} action${count === 1 ? '' : 's'} enabled`;
    }
    setDraft({ dirty: dirty(), busy, save, discard });
  }
  async function request(path, method = 'GET', body) {
    const data = await api(path, { method, signal: lifetime.signal, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    lifetime.signal.throwIfAborted();
    if (data?.ok !== true) throw new Error('The request was not confirmed.');
    return data;
  }
  function discard() { accept(current()); failed = ''; feedback = ''; render(); }
  function select(key) {
    if (!alive || busy || key === selection) return;
    navigate(() => { if (!alive) return; selection = key; accept(current()); failed = ''; feedback = ''; query = ''; render(); });
  }
  function replaceAccount(account) {
    const item = current();
    if (!item || account?.id !== item.account.id || (item.kind === 'broker' && (!Array.isArray(account.grants) || !Array.isArray(account.actions) || !Number.isInteger(account.revision))) || (item.kind === 'direct' && !Array.isArray(account.agentIds))) throw new Error('Account response was not confirmed.');
    item.account = account; accept(item);
  }
  async function load() {
    if (busy) return;
    busy = true; failed = ''; render();
    try {
      const data = await request('/broker-state');
      if (!Array.isArray(data.brokers) || !Array.isArray(data.agents)) throw new Error('Invalid account response.');
      const direct = data.legacyAvailable ? await request('/state') : { connectors: [], agents: [] };
      if (!Array.isArray(direct.connectors) || !Array.isArray(direct.agents)) throw new Error('Invalid direct-account response.');
      brokerAgents = data.agents; directAgents = direct.agents;
      accounts = data.brokers.flatMap(broker => broker.accounts.filter(account => account.status !== 'disconnected').map(account => ({ key: `broker:${account.id}`, kind: 'broker', account, appId: account.appId, source: broker.name })))
        .concat(direct.connectors.flatMap(connector => connector.accounts.map(account => ({ key: `direct:${account.id}`, kind: 'direct', account, connector, appId: connector.id, source: connector.name }))));
      if (!current()) selection = accounts[0]?.key || '';
      accept(current()); ready = true;
    } catch (error) { if (alive) failed = errorMessage(error, 'Couldn’t load account permissions. Try again.'); }
    finally { busy = false; if (alive) render(); }
  }
  async function save() {
    const item = current();
    if (!alive || !item || !ready || busy) return false;
    if (!dirty()) { publish(); return true; }
    const eligible = eligibleIds();
    if ([...draft].some(([id, actions]) => actions.size && !eligible.has(id))) {
      failed = 'Remove unavailable assignments before saving.'; renderEditor(); return false;
    }
    busy = true; failed = ''; feedback = ''; render();
    try {
      const entries = [...draft].filter(([, ids]) => ids.size);
      const data = item.kind === 'broker'
        ? await request(`/broker-accounts/${part(item.account.id)}/grants`, 'PUT', { revision: item.account.revision, grants: entries.map(([agentId, actions]) => ({ agentId, actions: [...actions] })), consent: true })
        : await request(`/accounts/${part(item.account.id)}/access`, 'PUT', { agentIds: entries.map(([id]) => id) });
      replaceAccount(data.account); feedback = 'Permissions saved.'; busy = false; render(); return true;
    } catch (error) {
      if (alive) failed = errorMessage(error, 'Couldn’t save permissions. Your changes are still here.');
      return false;
    } finally { busy = false; if (alive) render(); }
  }
  async function findActions() {
    const item = current(), search = query.trim();
    if (!alive || busy || item?.kind !== 'broker' || !search) return;
    busy = true; failed = ''; feedback = ''; render();
    try {
      const data = await request(`/broker-accounts/${part(item.account.id)}/actions`, 'POST', { query: search });
      replaceAccount(data.account); feedback = 'Actions updated.';
    } catch (error) { if (alive) failed = errorMessage(error, 'Couldn’t find actions. Try again.'); }
    finally { busy = false; if (alive) render(); }
  }
  function unavailableRows() {
    const eligible = eligibleIds(), unavailable = [...draft].filter(([id, ids]) => ids.size && !eligible.has(id));
    if (!unavailable.length) return null;
    return el('div', { class: 'settings-group settings-stack' }, el('h3', {}, 'Unavailable assignments'), help('These identities cannot use third-party apps.'),
      unavailable.map(([id]) => el('div', { class: 'settings-row' }, el('span', {}, id), button('Remove access', () => { draft.delete(id); renderEditor(); }, { attrs: { disabled: busy, 'aria-label': `Remove unavailable access for ${id}` } }))));
  }
  function actionChoice(action, item) {
    const name = actionName(action, item.appId), selected = draft.get(selectedAgent) || new Set();
    const checkbox = el('input', { type: 'checkbox', checked: selected.has(action.id), disabled: busy, 'aria-label': `Allow ${name}` });
    checkbox.addEventListener('change', () => {
      const ids = draft.get(selectedAgent) || new Set();
      if (checkbox.checked) ids.add(action.id); else ids.delete(action.id);
      draft.set(selectedAgent, ids); publish();
    });
    return el('label', { class: 'settings-checkbox-row' }, checkbox, el('span', {}, el('strong', {}, name),
      action.access === 'read' || action.access === 'write' ? el('span', { class: 'settings-status' }, ` · ${action.access === 'read' ? 'Read' : 'Write'}`) : null,
      action.description && help(action.description)));
  }
  function renderEditor() {
    if (!alive) return;
    saveButton = discardButton = status = summary = null;
    const item = current();
    panel.replaceChildren(el('h2', {}, item?.account.label || 'Agent access'));
    if (failed) panel.append(alert(failed), el('div', { class: 'model-actions' }, button('Reload permissions', () => { if (!busy) navigate(() => void load()); }, { attrs: { disabled: busy } })));
    if (!ready) { if (!failed) panel.append(help('Loading account permissions…')); publish(); return; }
    if (!item) { panel.append(help('Connect an account in Burrow Plug-ins to configure agent access.')); publish(); return; }
    const a = item.account, active = item.kind === 'direct' ? a.status !== 'reconnect_required' : a.status === 'connected';
    panel.append(help(`${item.source} · ${item.kind === 'direct' ? 'Direct connection' : item.appId}`));
    const unavailable = unavailableRows(); if (unavailable) panel.append(unavailable);
    if (!active) panel.append(help(`${stateLabel[a.status] || a.status}. Complete the connection in Burrow Plug-ins before enabling access.`));
    const agent = agents().find(agent => agent.id === selectedAgent);
    const form = el('form', { class: 'settings-stack' });
    if (agent && active) {
      form.append(el('h3', {}, `Access for ${agent.name}`));
      if (item.kind === 'broker') {
        const input = el('input', { type: 'search', value: query, placeholder: 'e.g. find emails', disabled: busy });
        input.addEventListener('input', () => { query = input.value; });
        const search = () => { if (query.trim() && !busy) navigate(() => void findActions()); };
        input.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); search(); } });
        form.append(field('Find actions', input), el('div', { class: 'model-actions' }, button('Find actions', search, { attrs: { disabled: busy } })),
          a.actions.length ? el('div', { class: 'settings-stack' }, a.actions.map(action => actionChoice(action, item))) : help('No saved actions. Find the actions this agent needs.'));
        const details = el('details', { class: 'settings-disclosure' }, el('summary', {}, 'Provider details'),
          help('Action permissions apply inside Burrow. Provider sign-in permissions and billing are managed by your broker.'),
          a.actions.some(action => !['read', 'write'].includes(action.access)) && help('The provider has not classified some actions as read or write.'),
          a.actions.map(action => el('details', { class: 'settings-disclosure' }, el('summary', {}, action.id), action.description && help(action.description), el('pre', {}, JSON.stringify(action.inputSchema, null, 2)))));
        form.append(details);
      } else {
        const checkbox = el('input', { type: 'checkbox', checked: Boolean(draft.get(agent.id)?.size), disabled: busy });
        checkbox.addEventListener('change', () => { draft.set(agent.id, new Set(checkbox.checked ? ['account'] : [])); publish(); });
        form.append(el('label', { class: 'settings-checkbox-row' }, checkbox, `Allow ${agent.name} to use this account`),
          el('details', { class: 'settings-disclosure' }, el('summary', {}, 'Available actions'),
            item.connector.features.filter(feature => a.featureIds.includes(feature.id)).map(feature => el('div', { class: 'settings-stack' }, el('strong', {}, feature.name), ...feature.actions.map(action => help(action.name))))));
      }
      summary = el('p', { class: 'settings-status' }); form.append(summary);
    } else if (!agent) form.append(help('No eligible agents are available.'));
    status = el('p', { class: 'settings-status', role: 'status' });
    saveButton = button('Save permissions', null, { variant: 'primary', submit: true });
    discardButton = button('Discard', discard);
    form.append(el('div', { class: 'model-actions' }, saveButton, discardButton), status);
    form.addEventListener('submit', event => { event.preventDefault(); void save(); });
    panel.append(form); publish();
  }
  function renderAgentInventory() {
    const list = el('div', { class: 'memory-connection-list', role: 'group', 'aria-label': 'Agents' });
    const setSelected = (control, selected) => {
      control.classList.toggle('active', selected);
      control.setAttribute('aria-pressed', String(selected));
    };
    for (const agent of agents()) {
      const control = button(el('strong', {}, agent.name), () => {
        if (!alive || busy || agent.id === selectedAgent) return;
        const previous = list.querySelector('[aria-pressed="true"]');
        if (previous) setSelected(previous, false);
        selectedAgent = agent.id;
        setSelected(control, true);
        renderEditor();
      }, { attrs: { class: 'memory-connection settings-inventory-card grouped', disabled: busy } });
      setSelected(control, agent.id === selectedAgent);
      list.append(control);
    }
    return el('section', { class: 'setting-section settings-stack' }, el('h2', {}, 'Agents'), list);
  }
  function render() {
    if (!alive) return;
    inventory.replaceChildren(el('h2', {}, 'Accounts'), accounts.length ? el('div', { class: 'memory-connection-list profile-document-selector' }, accounts.map(item =>
      button(el('span', {}, el('strong', {}, item.account.label), el('br'), el('small', { class: 'settings-status' }, `${item.source} · ${item.kind === 'direct' ? 'Direct' : item.appId}`)), () => select(item.key), { attrs: { class: `memory-connection-select${item.key === selection ? ' active' : ''}`, 'aria-pressed': item.key === selection, disabled: busy } }))) : help(ready ? 'No connected accounts.' : 'Loading accounts…'));
    if (ready && agents().length) inventory.append(renderAgentInventory());
    renderEditor();
  }
  void load();
  return () => { alive = false; lifetime.abort(); setDraft(null); editorSurface.remove(); inventorySurface.remove(); };
}
