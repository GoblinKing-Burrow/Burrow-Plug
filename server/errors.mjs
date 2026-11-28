export class PlugError extends Error {
  constructor(code, statusCode, message) {
    super(message);
    this.code = code;
    this.statusCode = statusCode;
  }
}
export function problem(code, status, message) { throw new PlugError(`plug_${code}`, status, message); }
export function failure(error) {
  return error instanceof PlugError
    ? { status: error.statusCode, body: { ok: false, error: error.code, message: error.message } }
    : { status: 503, body: { ok: false, error: 'plug_storage_or_host_unavailable', message: 'Burrow Plug-ins could not read or save its data. Retry and check that the mod is available.' } };
}
