import { lookup as resolveHost } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { PlugError, problem } from './errors.mjs';
import { parseDocument, publicUrl, JSON_DOCUMENT_LIMIT } from './manifest.mjs';

const ipv4 = new BlockList();
for (const [network, size] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) ipv4.addSubnet(network, size, 'ipv4');
const ipv6Global = new BlockList();
ipv6Global.addSubnet('2000::', 3, 'ipv6');
const ipv6Special = new BlockList();
for (const [network, size] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  ipv6Special.addSubnet(network, size, 'ipv6');
}

export function isPublicAddress(address, family) {
  if (typeof address !== 'string' || address.includes('%') || isIP(address) !== family) return false;
  if (family === 4) return !ipv4.check(address, 'ipv4');
  return family === 6 && ipv6Global.check(address, 'ipv6') && !ipv6Special.check(address, 'ipv6');
}

function abortable(dnsPromise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    dnsPromise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export function createHttpClient({ lookup = resolveHost, request = httpsRequest, timeoutMs = 7_000 } = {}) {
  return async function send(url, { method = 'GET', headers = {}, body, signal, onDispatch, maxBytes = 256 * 1024 } = {}) {
    // An action may have constructed query parameters; only the canonical
    // origin ever determines DNS, TLS identity and credential destination.
    if (!(url instanceof URL) || url.protocol !== 'https:' || url.username || url.password || url.hash) {
      problem('destination_invalid', 400, 'Use an approved HTTPS destination.');
    }
    publicUrl(url.origin, { originOnly: true });
    const deadline = AbortSignal.timeout(timeoutMs);
    const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      active.throwIfAborted();
      const records = await abortable(lookup(url.hostname, { all: true, verbatim: true }), active);
      if (!Array.isArray(records) || !records.length || records.some(({ address, family }) => !isPublicAddress(address, family))) {
        problem('destination_not_public', 400, 'The hostname did not resolve exclusively to public IP addresses.');
      }
      // Dial exactly the address checked above. No second resolution, shared
      // socket, redirect, proxy, user-controlled Host, or relaxed TLS.
      const pin = records.find((entry) => entry.family === 4) ?? records[0];
      active.throwIfAborted();
      return await new Promise((resolve, reject) => {
        const req = request(url, {
          method, agent: false, signal: active, rejectUnauthorized: true, servername: url.hostname,
          headers: { accept: 'application/json', 'accept-encoding': 'identity', ...headers,
            ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }) },
          lookup(_host, options, callback) {
            if (options.all) callback(null, [pin]); else callback(null, pin.address, pin.family);
          },
        }, (res) => {
          const fail = (code, message) => { res.destroy(); reject(new PlugError(`plug_${code}`, 502, message)); };
          const status = res.statusCode;
          if (status >= 300 && status < 400) return fail('redirect_refused', 'The destination redirected. Use the final approved HTTPS URL; Plug-ins does not follow redirects.');
          if (res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity') {
            return fail('content_encoding_unsupported', 'The destination returned unsupported content encoding.');
          }
          if (Number(res.headers['content-length']) > maxBytes) return fail('response_too_large', 'The destination response exceeded its size limit.');
          let size = 0;
          const chunks = [];
          res.on('error', reject);
          res.on('data', (chunk) => {
            size += chunk.length;
            if (size > maxBytes) fail('response_too_large', 'The destination response exceeded its size limit.');
            else chunks.push(chunk);
          });
          res.on('end', () => resolve({ status, bytes: Buffer.concat(chunks) }));
        });
        req.on('error', reject);
        onDispatch?.();
        req.end(body);
      });
    } catch (error) {
      if (signal?.aborted) problem('request_cancelled', 409, 'The request was cancelled or access was removed.');
      if (deadline.aborted) problem('destination_timeout', 504, 'The destination did not respond in time.');
      if (error instanceof PlugError) throw error;
      problem('destination_unavailable', 502, 'Could not establish an HTTPS connection to the destination.');
    }
  };
}

export async function readSource(send, url, signal) {
  const result = await send(new URL(publicUrl(url)), { signal, maxBytes: JSON_DOCUMENT_LIMIT });
  if (result.status !== 200) problem('source_http_error', 502, `The connector source returned HTTP ${result.status}. Use a directly readable raw HTTPS URL.`);
  return { bytes: result.bytes, value: parseDocument(result.bytes) };
}

export function providerHttpFailure(status) {
  if (status === 401 || status === 403) problem('provider_access_denied', 502, `The provider denied this action (HTTP ${status}). Check the account, permissions or tenant policy.`);
  if (status === 429) problem('provider_rate_limited', 429, 'The provider is rate limiting this request (HTTP 429). Try again later.');
  problem('provider_http_error', 502, `The provider returned HTTP ${status}.`);
}
