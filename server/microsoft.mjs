import { problem } from './errors.mjs';
import { CALENDAR_SCOPE, GRAPH_ORIGIN, isRecord } from './manifest.mjs';

const LOGIN = 'https://login.microsoftonline.com';
const CALENDAR = `${GRAPH_ORIGIN}/${CALENDAR_SCOPE}`;
const SCOPE = `${CALENDAR} offline_access`;
const VERIFY_URI = 'https://microsoft.com/devicelogin';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const ALIASES = new Set(['common', 'organizations', 'consumers']);
const tokenValue = (value) => typeof value === 'string' && /^[\x21-\x7e]{1,16384}$/.test(value);
const whole = (v, max) => {
  if (typeof v === 'string' && /^\d{1,8}$/.test(v)) v = Number(v);
  return Number.isSafeInteger(v) && v > 0 && v <= max ? v : null;
};

export function microsoftRegistration(tenant, clientId) {
  if (typeof tenant !== 'string' || !(UUID.test(tenant) || ALIASES.has(tenant)) || typeof clientId !== 'string' || !UUID.test(clientId)) {
    problem('microsoft_registration_invalid', 400, 'Enter your Entra tenant ID (or supported account type) and the Application (client) ID. No client secret is used.');
  }
  return { tenant: tenant.toLowerCase(), clientId: clientId.toLowerCase() };
}

function deviceChallenge(data, now) {
  let uri;
  if (typeof data.verification_uri === 'string') {
    try { uri = new URL(data.verification_uri); } catch { /* handled below */ }
  }
  const expiry = whole(data.expires_in, 3600);
  const interval = data.interval === undefined ? 5 : whole(data.interval, 300);
  if (!tokenValue(data.device_code) || typeof data.user_code !== 'string' || !/^[A-Z0-9-]{4,24}$/i.test(data.user_code)
      || !uri || !['https://microsoft.com', 'https://www.microsoft.com'].includes(uri.origin) || uri.pathname !== '/devicelogin'
      || uri.search || uri.hash || uri.username || uri.password || !expiry || !interval) {
    problem('microsoft_device_response_invalid', 502, 'Microsoft did not return a valid device-code challenge.');
  }
  return { deviceCode: data.device_code, userCode: data.user_code, verificationUri: VERIFY_URI,
    intervalMs: interval * 1000, nextCheckAt: now + interval * 1000, expiresAt: now + expiry * 1000 };
}

function tokenSet(data, now, previousRefresh = null) {
  const scopes = typeof data.scope === 'string' ? data.scope.toLowerCase().split(/\s+/).filter(Boolean) : [];
  const calendar = [CALENDAR.toLowerCase(), CALENDAR_SCOPE.toLowerCase()];
  if (!scopes.some((s) => calendar.includes(s)) || scopes.some((s) => !calendar.includes(s) && s !== 'offline_access')) {
    problem('microsoft_scope_unexpected', 502, 'Microsoft returned permissions outside the selected Calendar scope, or omitted it. Plug-ins did not save the token.');
  }
  const expiry = whole(data.expires_in, 86_400);
  const refresh = Object.hasOwn(data, 'refresh_token') ? data.refresh_token : previousRefresh;
  if (!tokenValue(data.access_token) || !tokenValue(refresh) || !expiry || data?.token_type?.toLowerCase?.() !== 'bearer') {
    problem('microsoft_token_invalid', 502, 'Microsoft did not return a usable calendar access and refresh token.');
  }
  return { accessToken: data.access_token, refreshToken: refresh, expiresAt: now + expiry * 1000 };
}

function microsoftFailure(result) {
  const { status, data } = result;
  switch (data.error) {
    case 'authorization_declined':
    case 'access_denied':
      problem('microsoft_sign_in_declined', 409, 'Microsoft sign-in was declined. Start again if you want to link this account.');
      break;
    case 'expired_token':
    case 'bad_verification_code':
      problem('device_expired', 410, 'The Microsoft code expired or was not recognized. Start sign-in again.');
      break;
    case 'interaction_required':
    case 'invalid_grant':
      problem('microsoft_sign_in_required', 409, 'Microsoft requires a new sign-in. Disconnect and reconnect this account.');
      break;
    case 'invalid_client':
    case 'unauthorized_client':
      problem('microsoft_client_rejected', 409, `Microsoft rejected this client registration (HTTP ${status}). Check the tenant, client ID and public client flows setting.`);
      break;
    case 'invalid_scope':
      problem('microsoft_scope_rejected', 409, `Microsoft rejected Calendars.ReadBasic (HTTP ${status}). Check the app's delegated permission and tenant consent policy.`);
      break;
    default:
      if (status === 429) problem('microsoft_rate_limited', 429, 'Microsoft is rate limiting sign-in (HTTP 429). Try again after the next allowed check.');
      problem('microsoft_auth_http_error', 502, `Microsoft sign-in returned HTTP ${status}.`);
  }
}

export function microsoft(send, clock) {
  async function form(registration, endpoint, params, signal) {
    const url = new URL(`/${registration.tenant}/oauth2/v2.0/${endpoint}`, LOGIN);
    const body = new URLSearchParams({ client_id: registration.clientId, ...params }).toString();
    const { status, bytes } = await send(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body, signal, maxBytes: 64 * 1024 });
    let data;
    try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { /* no provider text in errors */ }
    if (!isRecord(data)) {
      problem('microsoft_auth_response_invalid', 502, `Microsoft sign-in returned an invalid response (HTTP ${status}).`);
    }
    return { status, data };
  }
  return {
    async start(registration, signal) {
      const result = await form(registration, 'devicecode', { scope: SCOPE }, signal);
      return result.status === 200 ? deviceChallenge(result.data, clock()) : microsoftFailure(result);
    },
    async check(registration, deviceCode, signal) {
      const result = await form(registration, 'token', {
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: deviceCode,
      }, signal);
      if (result.status === 200) return { token: tokenSet(result.data, clock()) };
      if (result.data.error === 'authorization_pending') return { pending: true };
      if (result.data.error === 'slow_down' || result.status === 429) return { pending: true, slowDown: true };
      return microsoftFailure(result);
    },
    async refresh(registration, refreshToken, signal) {
      const result = await form(registration, 'token', {
        grant_type: 'refresh_token', refresh_token: refreshToken, scope: SCOPE,
      }, signal);
      return result.status === 200 ? tokenSet(result.data, clock(), refreshToken) : microsoftFailure(result);
    },
  };
}
