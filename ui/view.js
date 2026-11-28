// Settings and legacy surfaces retain native aliases; the control workspace owns only its token-based collection layout.
const classes = {
  'bp-note': 'settings-section-description', 'bp-message': 'settings-section-description', 'bp-error': 'settings-request-error',
  'bp-actions': 'memory-form-actions settings-row', 'bp-title-row': 'settings-row', 'bp-stack': 'settings-stack',
  'bp-field': 'field', 'bp-empty': 'settings-empty', 'bp-section': 'settings-group',
  'bp-section-head': 'settings-row', 'bp-heading': 'settings-row', 'bp-lockup': 'settings-stack',
  'bp-schema': 'settings-disclosure', 'bp-choice': 'settings-checkbox-row',
  'bp-grant-action': 'settings-group', 'bp-choice-list': 'settings-stack',
  'bp-dialog': 'oauth-modal', 'bp-dialog-frame': 'settings-form settings-stack',
  'bp-dialog-head': 'settings-stack', 'bp-dialog-body': 'settings-stack', 'bp-dialog-footer': 'memory-form-actions settings-row',
  'bp-app-grid': 'settings-field-pair', 'bp-app-tile': 'memory-connection-select',
  'bp-feature-list': 'settings-stack', 'bp-feature': 'settings-group',
  'bp-account-list': 'memory-connection-list', 'bp-account': 'memory-connection',
  'bp-browse-toolbar': 'settings-field-pair settings-stack', 'bp-action-search': 'settings-form settings-stack',
  'bp-catalog-source': 'settings-group', 'bp-setup-strip': 'settings-group',
};
export function createView(doc, { semantic = true } = {}) {
  function el(tag, attrs = {}, ...children) {
    const node = doc.createElement(tag);
    for (const [name, value] of Object.entries(attrs)) {
      if (value == null || (value === false && !name.startsWith('aria-'))) continue;
      const text = name === 'class' ? String(value).split(' ').flatMap(c => [c, semantic ? classes[c] || '' : '']).join(' ') : value;
      node.setAttribute(name, text === true && !name.startsWith('aria-') ? '' : String(text));
    }
    node.append(...children.flat(Infinity).filter(child => child != null && child !== false));
    return node;
  }
  function button(label, action, { variant = '', focus, submit = false, attrs = {} } = {}) {
    const node = el('button', { type: submit ? 'submit' : 'button', class: variant === 'destructive' ? 'danger' : variant || 'secondary', 'data-bp-focus': focus, ...attrs }, label);
    if (action) node.addEventListener('click', action);
    return node;
  }
  const badge = (label, tone) => el('span', { class: `settings-status ${tone === 'positive' ? 'ok' : tone === 'warning' ? 'warn' : ''}` }, label);
  // Kept as no-op compatibility helpers for legacy operations; no ornamental shell.
  const icon = () => doc.createTextNode('');
  return { el, button, badge, icon };
}
