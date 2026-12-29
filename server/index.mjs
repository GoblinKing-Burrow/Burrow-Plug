import { actionPage, discoverySchema } from './action-pages.mjs';
import { registerLegacyPlug } from './legacy.mjs';
import { registerBrokerPlug } from './broker.mjs';
import { failure } from './errors.mjs';

export function activate(context) { return registerPlug(context); }
export function registerPlug(context, options = {}) {
  // Preserve existing direct connections and their exact tool contract. Normal
  // browsing/setup is broker-backed; legacy HTTP routes remain management-only UI.
  const deletionHandlers = [];
  const sharedContext = { ...context, agents: { ...context.agents,
    list: (...args) => context.agents.list(...args),
    onDeleted: handler => deletionHandlers.push(handler) } };
  if (typeof context.agents?.onDeleted === 'function') context.agents.onDeleted(async event => {
    for (const handler of deletionHandlers) await handler(event);
  });
  const legacy = new Map();
  const stopLegacy = registerLegacyPlug({ ...sharedContext, tools: { register: (tool) => legacy.set(tool.name, tool) } }, options);
  const broker = registerBrokerPlug(sharedContext, options);
  context.tools.register(legacy.get('plug_result'));
  for (const name of ['plug_actions', 'plug_call']) {
    const previous = legacy.get(name);
    context.tools.register({ ...previous,
      description: name === 'plug_actions'
        ? 'Search your granted actions by query, app or accountId. Use accountId + exact action for inputs before plug_call. Repeat same arguments with cursor=nextCursor until null. For oversized details concatenate actionJsonChunk strings in order and parse once. No execution.'
        : 'Execute one granted app action on its exact linked account. Use plug_actions first. Read nextPage with plug_result; repeating plug_call executes again. No broker credentials, arbitrary account selectors or broad broker meta-tools are accepted.',
      inputSchema: name === 'plug_call' ? { ...previous.inputSchema, properties: { ...previous.inputSchema.properties, action: { type: 'string', maxLength: 1024 } } } : discoverySchema,
      async handler(args, caller) {
        try {
          if (name === 'plug_actions') {
            const old = await previous.handler({}, caller);
            if (!old.ok) return old;
            const next = await broker.discover({}, caller);
            return actionPage(args, [...next.accounts, ...old.accounts]);
          }
          if (await broker.owns(args?.accountId)) return await broker.call(args, caller);
          return await previous.handler(args, caller);
        } catch (error) { return failure(error).body; }
      },
    });
  }
  return () => { broker.close(); stopLegacy(); };
}

export { DEFAULT_CATALOG_URL } from './legacy.mjs';
