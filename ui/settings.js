import { mountBrokerSettings } from './broker-settings.js';
import { mountAccessSettings } from './access-settings.js';

export const settingsSections = [
  { id: 'brokers', label: 'Brokers', layout: 'form-inventory' },
  { id: 'access', label: 'Agent access', layout: 'form-inventory' },
];

export function mountSettings(context) {
  if (context.section === 'access') return mountAccessSettings(context);
  context.setEntitySelector?.(null);
  return mountBrokerSettings(context);
}
