/**
 * The owner key of an owned record, as the SQL providers store it.
 *
 * An owned agent (`IAgentOwner`) and an owned MCP server (`IMcpServerOwner`) keep their owner as JSON plus ONE derived,
 * indexed scalar column that every default list filters on (`agents.ownerFlowId`, `mcp_servers.ownerAgentId`: `IS NULL`
 * = a shared record). The column holds the owner's key:
 *
 *   flow node / agent   its id, as before (ids are 24-hex ObjectIds or UUIDs)
 *   person              `person:<userId>`
 *
 * so a person's records stay out of every list that does not ask for them, with no new column. MongoDB keeps the owner
 * document itself and filters on its fields; nothing outside the providers sees an owner key.
 */
import type { IAgentOwner, IMcpServerOwner } from './types.domain';

const PERSON_PREFIX = 'person:';

/** The owner key of a person's record. */
export function personOwnerKey(userId: string): string {
  return `${PERSON_PREFIX}${userId}`;
}

/**
 * Whether `key` is a person's owner key. An agent or flow id a list is asked for never is one: a list filter that
 * names one (`ownerAgentId`, `ownerFlowId`) matches nothing, so nobody reaches a person's records by passing their
 * key as an id. A person's records are listed with `ownerUserId` only.
 */
export function isPersonOwnerKey(key: unknown): boolean {
  return typeof key === 'string' && key.startsWith(PERSON_PREFIX);
}

/** The value of `agents.ownerFlowId` for an agent with this owner (null: an ordinary agent). */
export function ownerKeyOfAgent(owner: IAgentOwner | null | undefined): string | null {
  if (!owner) return null;
  return owner.kind === 'person' ? personOwnerKey(owner.userId) : owner.flowId;
}

/** The value of `mcp_servers.ownerAgentId` for a server with this owner (null: a shared server). */
export function ownerKeyOfResource(owner: IMcpServerOwner | null | undefined): string | null {
  if (!owner) return null;
  return owner.kind === 'person' ? personOwnerKey(owner.userId) : owner.agentId;
}

/** The owner a stored owner key stands for (`ownerKeyOfResource` read back). */
export function resourceOwnerOfKey(key: unknown): IMcpServerOwner | undefined {
  if (typeof key !== 'string' || key === '') return undefined;
  if (key.startsWith(PERSON_PREFIX)) {
    const userId = key.slice(PERSON_PREFIX.length);
    return userId ? { kind: 'person', userId } : undefined;
  }
  return { kind: 'agent', agentId: key };
}
