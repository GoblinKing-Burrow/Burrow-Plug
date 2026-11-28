import { problem } from './errors.mjs';

// Core owns identity classification; Plug-ins owns third-party access policy.
// Never infer eligibility from names, panel visibility, tags or saved grants.
export async function eligibleAgents(context) {
  const directory = await context.agents.list({ includeHidden: true });
  if (!Array.isArray(directory) || directory.some(agent => {
    const identity = agent?.identity;
    return !identity || (identity.type !== 'agent' && identity.type !== 'mod-owned')
      || (identity.type === 'agent' ? identity.ownerModId !== null : typeof identity.ownerModId !== 'string' || !identity.ownerModId);
  })) problem('core_identity_metadata_required', 503, 'Burrow Plug-ins requires a Core version that supplies registry-derived agent identity metadata. Update Core before assigning or using app access.');
  return directory.filter(agent => agent.enabled === true && agent.identity.type === 'agent')
    .map(({ id, name }) => ({ id, name }));
}
