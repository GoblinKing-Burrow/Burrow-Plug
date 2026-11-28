import { createView } from './view.js';

const errorCode = (error) => error?.code ?? '';
const connectorOk = (connector) => Boolean(connector?.id && Array.isArray(connector.features) && Array.isArray(connector.accounts));
const sourceLabel = (kind) => ({ catalog: 'Catalog', url: 'Imported' })[kind] ?? 'Connector';
const routePart = encodeURIComponent;
const plural = (count, singular) => `${count} ${singular}${count === 1 ? '' : 's'}`;
let mounts = 0;

function expect(condition) {
  if (!condition) throw new Error('Invalid Burrow Plug-ins response.');
}

function explain(error, fallback) {
  const code = errorCode(error);
  // Current ModPanelHost preserves the safe message and code. Older hosts can
  // throw only the code. Never print a raw browser/network exception.
  if (code?.startsWith('plug_') && typeof error?.message === 'string'
      && error.message !== code && !/^HTTP \d+$/.test(error.message)) return error.message;
  return fallback;
}

export function mountLegacy({ root, api }) {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const { el, icon, button, badge } = createView(doc);
  const prefix = `burrow-plug-${++mounts}`;
  const lifetime = new AbortController();
  const alive = () => !lifetime.signal.aborted;
  const notice = el('p', { class: 'bp-message', role: 'status', hidden: true });
  const railHead = el('h2', { id: `${prefix}-connectors` }, 'Connectors');
  const rail = el('section', { class: 'settings-stack', 'aria-labelledby': railHead.id });
  const pane = el('div', { class: 'settings-stack' });
  const consolePanel = el('div', { class: 'settings-field-pair', hidden: true }, rail, pane);
  const heading = el('h2', { id: `${prefix}-title` }, 'Existing direct connections');
  const main = el('div', { class: 'settings-stack' },
    el('header', { class: 'bp-legacy-head' }, heading,
      el('p', { class: 'bp-note' }, 'Directly connected accounts. Configure agent access in Settings → Plug-ins → Agent access.')),
    notice, consolePanel);
  const shell = el('section', { class: 'bp-shell', 'aria-labelledby': heading.id }, main);
  root.replaceChildren(shell);

  let state;
  let selectedId;
  let mode = 'connectors';
  let modal;

  async function request(path, method = 'GET', body) {
    const init = { method, signal: lifetime.signal };
    if (method !== 'GET') init.headers = { 'Content-Type': 'application/json' };
    if (body !== undefined) init.body = JSON.stringify(body);
    const data = await api(path, init);
    lifetime.signal.throwIfAborted();
    if (data?.ok === false) throw Object.assign(new Error(data.message ?? data.error), { code: data.error });
    expect(data?.ok === true);
    return data;
  }

  async function readState() {
    const value = await request('/state');
    expect(Array.isArray(value.connectors) && value.connectors.every(connectorOk) && Array.isArray(value.agents));
    value.connectors = value.connectors.filter((connector) => connector.accounts.length);
    state = value;
    if (!state.connectors.some(({ id }) => id === selectedId)) selectedId = state.connectors[0]?.id;
    return state;
  }

  function announce(text, error = false) {
    notice.setAttribute('role', error ? 'alert' : 'status');
    notice.classList.toggle('settings-request-error', error);
    notice.hidden = !text;
    notice.textContent = text;
  }

  function focusKey(key) {
    if (!key) return false;
    const node = Array.from(shell.querySelectorAll('[data-bp-focus]')).find((item) => item.dataset.bpFocus === key);
    if (!node || node.disabled) return false;
    node.focus({ preventScroll: true });
    return true;
  }

  function paneTitle() {
    return pane.querySelector('h2[tabindex]');
  }

  async function loadState() {
    announce('Loading connectors…');
    try {
      await readState();
      announce('');
      paint();
    } catch (error) {
      if (!alive()) return;
      announce(explain(error, 'Couldn’t load Burrow Plug-ins. Try again.'), true);
      notice.append(' ', button('Retry', loadState));
    }
  }

  const note = (text) => el('p', { class: 'bp-note' }, text);
  const actions = (...children) => el('div', { class: 'bp-actions' }, children);
  const empty = (title, text) => el('div', { class: 'bp-empty' }, el('p', {}, el('strong', {}, title)), text && el('p', {}, text));
  const alert = (text) => el('p', { class: 'bp-message bp-error', role: 'alert' }, text);
  const glyph = (connector) => connector.id === 'outlook-calendar' ? 'calendar' : 'plug';
  const mark = (name, outlook = false) => el('span', { class: `bp-mark${outlook ? ' bp-outlook' : ''}` }, icon(name));
  const connectorMark = (connector) => mark(glyph(connector), connector.id === 'outlook-calendar');

  function paint() {
    if (!state) return;
    consolePanel.hidden = false;
    paintRail();
    paintPane();
  }

  function paintRail() {
    const list = el('div', { class: 'memory-connection-list' });
    for (const connector of state.connectors) {
      const key = `connector:${connector.id}`;
      const item = el('button', { type: 'button', class: 'bp-nav-item memory-connection-select', 'data-bp-focus': key,
        'aria-pressed': mode === 'connectors' && selectedId === connector.id },
        connectorMark(connector), el('span', {}, el('strong', {}, connector.name),
          el('span', { class: 'bp-note' }, connector.accounts.length ? plural(connector.accounts.length, 'account') : sourceLabel(connector.source?.kind))),
        icon('arrow'));
      item.addEventListener('click', () => {
        if (mode === 'connectors' && selectedId === connector.id) return;
        selectedId = connector.id;
        mode = 'connectors';
        announce('');
        paint();
        focusKey(key);
      });
      list.append(el('div', { class: 'memory-connection' }, item));
    }
    rail.replaceChildren(el('header', { class: 'bp-rail-head' }, railHead, badge(`${state.connectors.length}`)), list);
  }

  function paneHeading(title, artwork, metadata, description, ...controls) {
    return el('header', { class: 'bp-heading' }, el('div', { class: 'bp-lockup' }, artwork,
      el('div', {}, el('div', { class: 'bp-title-row' }, el('h2', { tabindex: '-1' }, title), metadata), description && note(description))),
    actions(controls));
  }

  function section(title, content) {
    return el('section', { class: 'bp-section' }, el('header', { class: 'bp-section-head' }, el('h3', {}, title)), content);
  }

  function accountRow(connector, account) {
    const reconnect = account.status === 'reconnect_required';
    const accountFeatures = account.featureIds.map((id) => connector.features.find((feature) => feature.id === id)?.name ?? id);
    const access = account.agentIds.length ? plural(account.agentIds.length, 'goblin') : 'No goblin access';
    return el('div', { class: 'bp-account' }, el('div', { class: 'bp-lockup' }, mark('account'), el('div', {},
      el('div', { class: 'bp-title-row' }, el('strong', {}, account.label), badge(reconnect ? 'Reconnect required' : 'Connected', reconnect ? 'warning' : 'positive')),
      note([...accountFeatures, reconnect ? 'Connector changed; access is blocked' : access].join(' · ')))),
    actions(button('Disconnect', () => confirmDisconnect(connector, account), {
      focus: `disconnect:${account.id}`, attrs: { 'aria-label': `Disconnect ${account.label}` },
    })));
  }

  function paintPane() {
    const connector = state.connectors.find(({ id }) => id === selectedId);
    if (!connector) {
      pane.replaceChildren(empty('No existing direct connections', 'No direct accounts are currently stored.'));
      return;
    }
    pane.replaceChildren(
      paneHeading(connector.name, connectorMark(connector), badge(sourceLabel(connector.source?.kind)), connector.description,
        null),
      section('Accounts', connector.accounts.length
        ? el('div', { class: 'bp-account-list' }, connector.accounts.map((account) => accountRow(connector, account)))
        : empty('No connected accounts', 'Connect an account to enable its features for selected goblins.')),
    );
  }

  function openDialog() {
    announce('');
    const m = {
      trigger: doc.activeElement, focusKey: doc.activeElement?.dataset?.bpFocus,
      dialog: el('dialog', { class: 'bp-dialog', 'aria-labelledby': `${prefix}-dialog-title` }),
      pending: false, timer: 0,
    };
    modal = m;
    m.dialog.style.color = 'inherit';
    shell.append(m.dialog);
    m.dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      if (!m.pending) m.dismiss?.();
    });
    return m;
  }

  const modalAlive = (m) => alive() && m === modal;

  function closeDialog(m, nextFocus = m.focusKey) {
    if (m !== modal) return;
    modal = undefined;
    win.clearTimeout(m.timer);
    m.dialog.close();
    m.dialog.remove();
    if (!alive() || focusKey(nextFocus)) return;
    if (m.trigger?.isConnected && !m.trigger.disabled) m.trigger.focus({ preventScroll: true });
    else paneTitle()?.focus({ preventScroll: true });
  }

  function stage(m, { title, summary, content, footer, submit, firstFocus, dismiss, wide = false }) {
    win.clearTimeout(m.timer);
    m.dialog.classList.toggle('bp-dialog-wide', wide);
    m.updateControls = null;
    const titleNode = el('h2', { id: `${prefix}-dialog-title`, tabindex: '-1' }, title);
    const desc = summary ? el('p', { id: `${prefix}-dialog-desc`, class: 'bp-note' }, summary) : null;
    if (desc) m.dialog.setAttribute('aria-describedby', desc.id);
    else m.dialog.removeAttribute('aria-describedby');
    m.feedback = alert('');
    m.feedback.hidden = true;
    m.form = el('form', { class: 'bp-dialog-frame' }, el('header', { class: 'bp-dialog-head' }, titleNode, desc),
      el('div', { class: 'bp-dialog-body' }, content, m.feedback), el('footer', { class: 'bp-dialog-footer' }, footer));
    m.form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!m.pending && modalAlive(m)) submit?.();
    });
    m.dismiss = dismiss ?? (() => closeDialog(m));
    m.dialog.replaceChildren(m.form);
    if (!m.dialog.open) m.dialog.showModal();
    (firstFocus ?? titleNode).focus({ preventScroll: true });
  }

  function showError(m, text) {
    m.feedback.hidden = !text;
    m.feedback.textContent = text;
    if (text) m.feedback.scrollIntoView({ block: 'nearest' });
  }

  async function perform(m, operation, fallback, onError) {
    if (!modalAlive(m) || m.pending) return;
    m.pending = true;
    const form = m.form;
    const focused = doc.activeElement;
    const controls = [...form.elements].filter((input) => input.tagName !== 'FIELDSET');
    const wasDisabled = controls.map((input) => input.disabled);
    form.setAttribute('aria-busy', 'true');
    controls.forEach((input) => { input.disabled = true; });
    showError(m, '');
    try {
      await operation();
    } catch (error) {
      if (!modalAlive(m)) return;
      const text = onError ? await onError(error) : explain(error, fallback);
      if (modalAlive(m) && text) showError(m, text);
    } finally {
      m.pending = false;
      if (modalAlive(m)) {
        if (m.form === form) {
          form.removeAttribute('aria-busy');
          controls.forEach((input, index) => { input.disabled = wasDisabled[index]; });
          if (form.contains(focused) && doc.activeElement === doc.body) focused.focus({ preventScroll: true });
        }
        m.updateControls?.();
      }
    }
  }

  function confirmDisconnect(connector, account) {
    const m = openDialog();
    const cancel = button('Cancel', () => closeDialog(m));
    stage(m, { title: `Disconnect ${account.label}?`, summary: connector.name,
      content: el('p', {}, 'This removes the account from Burrow Plug-ins. Goblins will no longer be able to use it.'), firstFocus: cancel,
      footer: [cancel, button('Disconnect', null, { variant: 'destructive', submit: true })],
      submit: () => void perform(m, async () => {
        const result = await request(`/accounts/${routePart(account.id)}`, 'DELETE', {});
        expect(result.disconnected === true);
        const current = state.connectors.find(({ id }) => id === connector.id);
        if (current) current.accounts = current.accounts.filter(({ id }) => id !== account.id);
        paint();
        closeDialog(m, 'connect');
        announce(`${account.label} disconnected.`);
      }, 'Disconnect not confirmed. Try again.', async (error) => {
        // A lost reply may follow a committed disconnect. Re-read the account
        // before making a completion claim or asking the operator to retry.
        try {
          const latest = await readState();
          if (!modalAlive(m)) return '';
          paint();
          if (!latest.connectors.some((item) => item.accounts.some(({ id }) => id === account.id))) {
            closeDialog(m, 'connect');
            announce(`${account.label} is no longer listed in Burrow Plug-ins.`);
            return '';
          }
        } catch { /* No confirmed state change. */ }
        return explain(error, 'Disconnect not confirmed. Try again.');
      }),
    });
  }

  void loadState();
  return () => {
    lifetime.abort();
    if (modal) closeDialog(modal);
    shell.remove();
  };
}
