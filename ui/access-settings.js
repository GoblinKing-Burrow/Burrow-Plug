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

export function mountAccessSettings({ sharedActions, primary, overflow, api, navigate, setDraft }) {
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
  let draft = new Map(), baseline = normalize(draft), failed = '', feedback = '', query = '', saveButton, discardButton, status, summary;
  let removal = '', refreshing = false, access = 'all';
  const accessLabels = { read: 'Read-only', write: 'Write', unknown: 'Unclassified' };
  const classification = action => ['read', 'write'].includes(action.access) ? action.access : 'unknown';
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
    removal = '';
    draft = item ? values(item) : new Map(); baseline = normalize(draft);
    if (!agents().some(agent => agent.id === selectedAgent)) selectedAgent = agents()[0]?.id || '';
  }
  function publish() {
    if (!alive) return;
    const item = current();
    if (saveButton) saveButton.disabled = busy || !dirty() || !item;
    if (discardButton) discardButton.disabled = busy || !dirty();
    if (status) status.textContent = refreshing ? 'Loading all actions…' : busy ? 'Saving…' : dirty() ? 'Unsaved changes' : feedback;
    if (summary) {
      const count = draft.get(selectedAgent)?.size || 0;
      summary.textContent = item?.kind === 'direct' ? (count ? 'Access enabled' : 'No access') : `${count} of ${item.account.actions.length} selected`;
    }
    setDraft({ dirty: dirty(), busy, save, discard });
  }
  async function request(path, method = 'GET', body) {
    const data = await api(path, { method, signal: lifetime.signal, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    lifetime.signal.throwIfAborted();
    if (data?.ok !== true) throw new Error('The request was not confirmed.');
    return data;
  }
  function discard() { if (!alive || busy) return; accept(current()); failed = ''; feedback = ''; render(); }
  function select(key) {
    if (!alive || busy || key === selection) return;
    navigate(() => { if (!alive) return; selection = key; accept(current()); failed = ''; feedback = ''; query = ''; access = 'all'; showAccount(); });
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
    finally { busy = false; if (alive) showAccount(); }
  }
  function showAccount() {
    const item = current();
    if (ready && !failed && item?.kind === 'broker' && item.account.status === 'connected' && item.account.inventoryComplete === false) {
      void refreshActions(true);
    } else render();
  }
  async function save() {
    const item = current();
    if (!alive || !item || !ready || busy) return false;
    if (!dirty()) { publish(); return true; }
    const scope = removal || selectedAgent;
    if (!scope || (!removal && !eligibleIds().has(scope))) return false;
    busy = true; failed = ''; feedback = ''; render();
    try {
      const entries = [...draft].filter(([id, ids]) => ids.size && (item.kind === 'direct' || id === scope));
      const data = item.kind === 'broker'
        ? await request(`/broker-accounts/${part(item.account.id)}/grants`, 'PUT', { agentId: scope, revision: item.account.revision, grants: entries.map(([agentId, actions]) => ({ agentId, actions: [...actions] })), consent: true })
        : await request(`/accounts/${part(item.account.id)}/access`, 'PUT', { agentIds: entries.map(([id]) => id) });
      replaceAccount(data.account); feedback = 'Permissions saved.'; return true;
    } catch (error) {
      if (alive) failed = errorMessage(error, 'Couldn’t save permissions. Your changes are still here.');
      return false;
    } finally { busy = false; if (alive) render(); }
  }
  async function refreshActions(automatic = false) {
    const item = current();
    if (!alive || busy || item?.kind !== 'broker') return;
    busy = refreshing = true; failed = ''; feedback = ''; render();
    try {
      const data = await request(`/broker-accounts/${part(item.account.id)}/actions`, 'POST', automatic ? { automatic: true } : {});
      replaceAccount(data.account);
      feedback = automatic ? 'Actions updated.' : Number.isInteger(data.revokedCount)
        ? `Actions updated. ${data.revokedCount} ${data.revokedCount === 1 ? 'grant' : 'grants'} revoked across all agents.`
        : 'Actions updated. Revocation count unavailable.';
    } catch (error) { if (alive) failed = errorMessage(error, 'Couldn’t refresh the full list. Showing saved actions.'); }
    finally { busy = refreshing = false; if (alive) render(); }
  }
  function unavailableRows() {
    const stageRemoval = id => navigate(() => {
      if (!alive || busy) return;
      removal = id; draft.delete(id); failed = feedback = ''; render();
    });
    const eligible = eligibleIds(), unavailable = [...draft].filter(([id, ids]) => ids.size && !eligible.has(id));
    if (!unavailable.length) return null;
    return el('div', { class: 'settings-group settings-stack' }, el('h3', {}, 'Unavailable assignments'), help('These identities cannot use third-party apps.'),
      unavailable.map(([id]) => el('div', { class: 'settings-row' }, el('span', {}, id), button('Remove access', () => stageRemoval(id), { attrs: { disabled: busy, 'aria-label': `Remove unavailable access for ${id}` } }))));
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
      el('span', { class: 'settings-status' }, ` · ${accessLabels[classification(action)]}`),
      action.description && help(action.description)));
  }
  function renderEditor() {
    if (!alive) return;
    saveButton = discardButton = status = summary = null;
    const item = current();
    const title = el('div', { class: 'settings-row' }, el('h2', {}, item?.account.label || 'Agent access'));
    panel.replaceChildren(title);
    if (failed) panel.append(alert(failed), el('div', { class: 'model-actions' }, button('Reload permissions', () => { if (!busy) navigate(() => void load()); }, { attrs: { disabled: busy } })));
    if (!ready) { if (!failed) panel.append(help('Loading account permissions…')); publish(); return; }
    if (!item) { panel.append(help('Connect an account in Burrow Plug-ins to configure agent access.')); publish(); return; }
    const a = item.account, active = item.kind === 'direct' ? a.status !== 'reconnect_required' : a.status === 'connected';
    title.append(help(`${item.source} · ${item.kind === 'direct' ? 'Direct connection' : item.appId}`));
    if (active && item.kind === 'broker' && !removal) {
      title.append(button('Refresh actions', () => { if (!busy) navigate(() => void refreshActions()); }, {
        attrs: { disabled: busy, 'aria-describedby': 'plug-refresh-scope' }
      }));
      panel.append(el('span', { class: 'settings-status', id: 'plug-refresh-scope' },
        'Refresh can revoke access to changed or removed actions for all agents on this account.'));
    }
    const unavailable = !removal && unavailableRows(); if (unavailable) panel.append(unavailable);
    if (!active) panel.append(help(`${stateLabel[a.status] || a.status}. Complete the connection in Burrow Plug-ins before enabling access.`));
    const agent = agents().find(agent => agent.id === selectedAgent);
    const rows = [];
    const form = el('form', { class: 'settings-stack' });
    if (removal) form.append(el('h3', {}, `Remove access for ${removal}`));
    else if (agent && active) {
      summary = el('span', { class: 'settings-status', role: 'status' });
      const heading = el('div', { class: 'settings-row' }, el('h3', {}, `Access for ${agent.name}`), summary);
      form.append(heading);
      if (item.kind === 'broker') {
        const input = el('input', { type: 'search', value: query, placeholder: 'e.g. find emails', disabled: busy });
        const choices = el('div', { class: 'settings-stack' });
        const count = el('span', { class: 'settings-status', role: 'status' });
        const type = el('select', { disabled: busy }, Object.entries({ all: 'All types', ...accessLabels })
          .map(([value, label]) => el('option', { value, selected: access === value }, label)));
        let matches = [];
        function changeSelection(actions, allow) {
          if (busy || !alive || current() !== item || selectedAgent !== agent.id) return;
          const ids = draft.get(agent.id) || new Set();
          for (const { id } of actions) {
            if (allow) ids.add(id); else ids.delete(id);
          }
          draft.set(agent.id, ids);
          filter(); publish();
        }
        const selectFiltered = button('Select Filtered', () => changeSelection(matches, true));
        const clearFiltered = button('Clear Filtered', () => changeSelection(matches, false));
        const filter = () => {
          const terms = query.toLowerCase().trim().split(/\s+/);
          matches = a.actions.filter(action => {
            if (access !== 'all' && classification(action) !== access) return;
            const text = `${action.id} ${actionName(action, item.appId)} ${action.description}`.toLowerCase();
            return terms.every(term => text.includes(term));
          });
          selectFiltered.disabled = clearFiltered.disabled = busy || !matches.length;
          count.textContent = matches.length === a.actions.length ? 'All shown' : `${matches.length} shown · All includes hidden actions`;
          choices.replaceChildren(...matches.map(action => actionChoice(action, item)));
        };
        type.addEventListener('change', () => { access = type.value; filter(); });
        input.addEventListener('input', () => { query = input.value; filter(); });
        input.addEventListener('keydown', event => { if (event.key === 'Enter') event.preventDefault(); });
        filter();
        heading.append(count);
        form.append(el('div', { class: 'field-pair' }, field('Filter actions', input), field('Access type', type)),
          el('div', { class: 'model-actions' }, el('div', { class: 'settings-row' }, selectFiltered, clearFiltered),
            el('div', { class: 'settings-row' },
              button('Select All', () => changeSelection(a.actions, true), { attrs: { disabled: busy || !a.actions.length } }),
              button('Clear All', () => changeSelection(a.actions, false), { attrs: { disabled: busy || !a.actions.length } }))));
        const details = el('details', { class: 'settings-disclosure' }, el('summary', {}, 'Provider details'),
          help('Action permissions apply inside Burrow. Provider sign-in permissions and billing are managed by your broker.'),
          a.actions.some(action => !['read', 'write'].includes(action.access)) && help('The provider has not classified some actions as read or write.'),
          a.actions.map(action => el('details', { class: 'settings-disclosure' }, el('summary', {}, action.id), action.description && help(action.description), el('pre', {}, JSON.stringify(action.inputSchema, null, 2)))));
        rows.push(choices, details);
      } else {
        const checkbox = el('input', { type: 'checkbox', checked: Boolean(draft.get(agent.id)?.size), disabled: busy });
        checkbox.addEventListener('change', () => { draft.set(agent.id, new Set(checkbox.checked ? ['account'] : [])); publish(); });
        form.append(el('label', { class: 'settings-checkbox-row' }, checkbox, `Allow ${agent.name} to use this account`),
          el('details', { class: 'settings-disclosure' }, el('summary', {}, 'Available actions'),
            item.connector.features.filter(feature => a.featureIds.includes(feature.id)).map(feature => el('div', { class: 'settings-stack' }, el('strong', {}, feature.name), ...feature.actions.map(action => help(action.name))))));
      }

    } else if (!agent) form.append(help('No eligible agents are available.'));
    status = el('span', { class: 'settings-status', role: 'status' });
    saveButton = button('Save changes', null, { variant: 'primary', submit: true });
    discardButton = button('Discard', discard);
    form.append(el('div', { class: 'general-draft-actions' }, status, ...(sharedActions === true ? [] : [discardButton, saveButton])), ...rows);
    form.addEventListener('submit', event => { event.preventDefault(); if (sharedActions !== true) void save(); });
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
        if (!alive || busy || (!removal && agent.id === selectedAgent)) return;
        navigate(() => {
          if (!alive || busy) return;
          selectedAgent = agent.id;
          accept(current()); failed = feedback = '';
          // Guard Save/Discard can replace the inventory while navigation is pending.
          if (!list.isConnected) { render(); return; }
          const previous = list.querySelector('[aria-pressed="true"]');
          if (previous) setSelected(previous, false);
          setSelected(control, true);
          renderEditor();
        });
      }, { attrs: { class: 'memory-connection settings-inventory-card grouped', disabled: busy } });
      setSelected(control, !removal && agent.id === selectedAgent);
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
