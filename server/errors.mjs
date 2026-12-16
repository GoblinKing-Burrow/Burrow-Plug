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

// No usable, authorized result after dispatch is not evidence of non-execution.
export function unresolved(error) {
  const body = failure(error).body;
  if (!(error instanceof PlugError)) body.message = 'The action result could not be verified.';
  return { ...body, resultStatus: 'unresolved',
    recovery: 'The action may already have run. Check the destination before retrying. Another plug_call is a new execution, not recovery.' };
}
