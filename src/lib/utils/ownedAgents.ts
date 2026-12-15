/**
 * Hidden agents owned by something else: a flow node (its inline agent) or a person (an agent they made for
 * themselves in a portal). An owned agent is created and managed by its owner and never shows up in agent lists,
 * pickers, portals, channels or discovery surfaces; it runs on the normal agent engine. Pure helpers, safe for server
 * and client code.
 */
import type { IAgentFlowOwner, IAgentOwner, IAgentPersonOwner } from '@/lib/database/provider/types.domain';

type MaybeOwned = { owner?: Partial<IAgentOwner> | null } | null | undefined;

/** True for an agent that something else owns (lenient on purpose: anything with an owner stays out of lists). */
export function isOwnedAgent(agent: unknown): agent is { owner: IAgentOwner } {
  const owner = (agent as MaybeOwned)?.owner;
  return Boolean(owner && typeof owner === 'object' && typeof owner.kind === 'string');
}

/** Drops owned agents from a list (a defensive filter: the API already leaves them out). */
export function withoutOwnedAgents<T>(agents: readonly T[]): T[] {
  return agents.filter((agent) => !isOwnedAgent(agent));
}

/** The flow node that owns this agent, when a flow owns it. */
export function flowOwnerOf(agent: unknown): IAgentFlowOwner | undefined {
  const owner = (agent as MaybeOwned)?.owner;
  return owner?.kind === 'flow' && typeof owner.flowId === 'string' ? (owner as IAgentFlowOwner) : undefined;
}

/** The person who made this agent for themselves in a portal, when a person owns it. */
export function personOwnerOf(agent: unknown): IAgentPersonOwner | undefined {
  const owner = (agent as MaybeOwned)?.owner;
  return owner?.kind === 'person' && typeof owner.userId === 'string' && typeof owner.portalId === 'string'
    ? (owner as IAgentPersonOwner)
    : undefined;
}
