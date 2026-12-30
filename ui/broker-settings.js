import { createView } from './view.js';

let selection = '';

export function mountBrokerSettings({ sharedActions, primary, overflow, api, confirm, navigate, setDraft }) {
  const doc = document;
  const { el, button } = createView(doc);
  const panel = el('section', { class: 'setting-section settings-form settings-stack' });
  const inventory = el('section', { class: 'setting-section memory-saved settings-stack' });
  const editorSurface = el('div', { class: 'settings-content-normalized settings-content-standard' }, panel);
  const inventorySurface = el('div', { class: 'settings-content-normalized settings-content-standard settings-family-documents' }, inventory);
  primary.replace(editorSurface); overflow?.replace(inventorySurface);
  if (![confirm, navigate, setDraft].every(fn => typeof fn === 'function')) {
    panel.append(el('h2', {}, 'Burrow Plug-ins settings unavailable'), el('p', { class: 'settings-request-error', role: 'alert' }, 'Update Burrow UI to use shared draft protection. Existing accounts are unchanged.'));
    return () => { editorSurface.remove(); inventorySurface.remove(); };
  }
  const controller = new AbortController();
  let alive = true, ready = false, brokers = [], draft = { name: 'My Composio', apiKey: '' }, busy = false, confirming = false, failed = '', feedback = '', saveButton, discardButton, nameInput, keyInput, status;
  const selected = () => brokers.find(b => b.id === selection);
  const dirty = () => !selected() && (draft.name !== 'My Composio' || draft.apiKey !== '');
  const help = text => el('p', { class: 'settings-help' }, text);
  const field = (label, control) => el('label', { class: 'field' }, label, control);
  function publish() {
    if (!alive) return;
    if (discardButton) discardButton.disabled = busy || confirming || !dirty();
    if (saveButton) saveButton.disabled = busy || confirming || !draft.name.trim() || !draft.apiKey.trim();
    if (status) status.textContent = busy ? 'Validating…' : dirty() ? 'Unsaved changes' : '';
    setDraft({ dirty: dirty(), busy: busy || confirming, save, discard });
  }
  function discard() { if (!alive || busy || confirming) return; draft = { name: 'My Composio', apiKey: '' }; failed = ''; render(); }
  function transition(id) {
    if (busy || confirming || (id && id === selection)) return;
    navigate(() => { if (!alive) return; selection = id; draft = { name: 'My Composio', apiKey: '' }; failed = ''; feedback = ''; render(); });
  }
  async function request(path, method = 'GET', body) {
    const data = await api(path, { method, signal: controller.signal, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) });
    controller.signal.throwIfAborted();
    if (data?.ok !== true) throw new Error(data?.message || 'Request was not confirmed.');
    return data;
  }
  async function load() {
    busy = true; publish();
    try {
      const data = await request('/broker-state');
      if (!Array.isArray(data.brokers)) throw new Error('Invalid broker response.');
      brokers = data.brokers; ready = true;
      if (!brokers.some(b => b.id === selection)) selection = brokers[0]?.id || '';
      failed = '';
    } catch (error) { if (alive) failed = error.message || 'Couldn’t load brokers.'; }
    finally { busy = false; if (alive) render(); }
  }
  async function save() {
    if (!alive || !ready || busy || confirming || selected()) return false;
    if (!draft.name.trim() || !draft.apiKey.trim()) { failed = 'Enter a broker name and Composio API key.'; render(); return false; }
    busy = true; failed = ''; feedback = ''; publish();
    const body = { name: draft.name.trim(), apiKey: draft.apiKey };
    // Keep the credential only in this mount's transient draft through failed saves.
    // Busy fields prevent newer edits; success, discard and disposal clear the draft.
    if (nameInput) nameInput.disabled = true; if (keyInput) keyInput.disabled = true;
    try {
      const data = await request('/brokers', 'POST', body);
      if (!data.broker?.id || !Array.isArray(data.broker.accounts)) throw new Error('Broker save not confirmed. Reload before retrying.');
      brokers.push(data.broker); selection = data.broker.id; draft = { name: 'My Composio', apiKey: '' }; feedback = 'Broker validated.';
      return true;
    } catch (error) {
      if (alive) failed = error.message || 'Broker save not confirmed. Reload before retrying.';
      return false;
    } finally { busy = false; body.apiKey = ''; if (alive) render(); }
  }
  async function remove(b) {
    if (busy || confirming) return;
    confirming = true; publish();
    const accepted = await confirm({ title: `Remove ${b.name}?`, message: 'This removes the API key and all local goblin access for this broker. Remote accounts remain at Composio and provider consent is not revoked. To replace a key, add a new broker afterward; accounts and permissions are not transferred.', confirmLabel: 'Remove broker', tone: 'danger' });
    confirming = false;
    if (!alive) return;
    if (!accepted) { publish(); return; }
    busy = true; failed = ''; publish(); render();
    try {
      const data = await request(`/brokers/${encodeURIComponent(b.id)}`, 'DELETE', {});
      if (data.removed !== true || data.remoteAccountsRemoved !== false) throw new Error('Broker removal not confirmed. Reload before retrying.');
      brokers = brokers.filter(item => item.id !== b.id); selection = brokers[0]?.id || '';
      feedback = 'Broker key and local access removed. Remote accounts remain at Composio.';
    } catch (error) { if (alive) failed = error.message || 'Broker removal not confirmed.'; }
    finally { busy = false; if (alive) render(); }
  }
  function render() {
    if (!alive) return;
    if (keyInput) keyInput.value = '';
    saveButton = discardButton = nameInput = keyInput = status = null;
    const list = el('div', { class: 'memory-connection-list profile-document-selector' }, brokers.map(b =>
      button(el('span', {}, el('strong', {}, b.name), el('br'), el('small', { class: 'settings-status' }, b.status === 'validated' ? 'Validated · Composio' : b.status)), () => transition(b.id), { attrs: { class: `memory-connection-select${selection === b.id ? ' active' : ''}`, 'aria-pressed': selection === b.id, disabled: busy || confirming } })));
    inventory.replaceChildren(el('h2', {}, 'Brokers'), list, ...(!brokers.length ? [help('No brokers added.')] : []), el('div', { class: 'model-actions' }, button('Add broker', () => transition(''), { attrs: { disabled: busy || confirming } })));
    const b = selected();
    panel.replaceChildren(el('h2', {}, b ? b.name : 'Add Composio broker'));
    if (failed) panel.append(el('p', { class: 'settings-request-error', role: 'alert' }, failed), button('Reload brokers', () => { if (!busy && !confirming) navigate(() => void load()); }, { attrs: { disabled: busy || confirming } }));
    if (!ready) { publish(); return; }
    if (feedback) panel.append(el('p', { class: 'settings-status', role: 'status' }, feedback));
    if (b) {
      const date = b.validatedAt && Number.isFinite(Date.parse(b.validatedAt)) ? new Date(b.validatedAt).toLocaleString() : 'Not checked';
      panel.append(el('dl', { class: 'settings-facts' }, el('dt', {}, 'Status'), el('dd', {}, b.status === 'validated' ? 'Validated' : b.status), el('dt', {}, 'Validated'), el('dd', {}, date), el('dt', {}, 'Accounts'), el('dd', {}, String(b.accounts.filter(a => a.status !== 'disconnected').length))),
        help('Your Composio consumer account owns its service and premium action charges. The API key is stored securely and is never shown again.'),
        el('div', { class: 'settings-danger-actions' }, button('Remove broker', () => void remove(b), { variant: 'destructive', attrs: { disabled: busy || confirming } })));
    } else {
      const form = el('form', { class: 'settings-stack' });
      nameInput = el('input', { name: 'name', value: draft.name, required: true, maxlength: 100, disabled: busy || confirming });
      keyInput = el('input', { name: 'apiKey', type: 'password', required: true, autocomplete: 'new-password', disabled: busy || confirming });
      keyInput.value = draft.apiKey;
      nameInput.addEventListener('input', () => { draft.name = nameInput.value; publish(); });
      keyInput.addEventListener('input', () => { draft.apiKey = keyInput.value; publish(); });
      discardButton = button('Discard', discard);
      status = el('span', { class: 'settings-status', role: 'status' });
      saveButton = button('Save changes', null, { variant: 'primary', submit: true });
      form.append(field('Broker name', nameInput), field('Composio API key', keyInput), help('Use your consumer MCP API key, not a developer app registration. You own this account and its service or premium action charges. The key is stored securely and never shown again.'), el('div', { class: 'general-draft-actions' }, status, ...(sharedActions === true ? [] : [discardButton, saveButton])));
      form.addEventListener('submit', event => { event.preventDefault(); if (sharedActions !== true) void save(); }); panel.append(form);
    }
    if (!overflow) {
      const details = el('details', { class: 'settings-disclosure' }, el('summary', {}, 'Broker inventory'), inventory);
      panel.prepend(details);
    }
    publish();
  }
  panel.append(el('h2', {}, 'Brokers'), help('Loading brokers…'));
  void load();
  return () => { alive = false; controller.abort(); draft.apiKey = ''; if (keyInput) keyInput.value = ''; setDraft(null); editorSurface.remove(); inventorySurface.remove(); };
}
