// Keep telemetry optional for cores that predate Mod observation. Only fixed
// phase names cross this boundary; request data stays inside the callback.
export function observer(telemetry) {
  return (phase, asyncFn) => typeof telemetry?.observe === 'function'
    ? telemetry.observe(phase, asyncFn)
    : asyncFn();
}
