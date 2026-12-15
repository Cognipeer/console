/**
 * `config.busy`: what an agent does with a message that arrives while it is answering. Pure; the editor, the config
 * validation and the session rules read the same shape.
 *
 * The setting replaces `session.whenBusy` and `session.steer`, which agents saved before it still carry (published
 * versions keep them too). Those stay readable and are not written any more: `sessionWithBusy` lays `config.busy` over
 * them, so every rule that reads `session` reads one answer.
 */

import type { AgentBusyMode, IAgentBusyConfig, IAgentConfig, IAgentSessionConfig } from '@/lib/database/provider/types.domain';

export const AGENT_BUSY_MODES: ReadonlyArray<AgentBusyMode> = ['steer', 'queue', 'off'];

export const AGENT_BUSY_LIMITS = {
  maxPerTurnMin: 1,
  maxPerTurnMax: 50,
} as const;

export interface AgentBusyConfigIssue {
  field: string;
  message: string;
}

/** Validation of a stored `config.busy` (the editor's save and the config API). */
export function validateAgentBusyConfig(value: unknown, field = 'busy'): AgentBusyConfigIssue[] {
  if (value === undefined || value === null) return [];
  if (typeof value !== 'object' || Array.isArray(value)) return [{ field, message: 'must be an object' }];
  const issues: AgentBusyConfigIssue[] = [];
  const busy = value as Record<string, unknown>;
  for (const key of Object.keys(busy)) {
    if (!['mode', 'maxPerTurn', 'ack', 'senderCanEdit'].includes(key)) issues.push({ field: `${field}.${key}`, message: 'is not a busy setting' });
  }
  if (busy.mode !== undefined && !AGENT_BUSY_MODES.includes(busy.mode as AgentBusyMode)) {
    issues.push({ field: `${field}.mode`, message: `must be one of ${AGENT_BUSY_MODES.join(', ')}` });
  }
  const max = busy.maxPerTurn;
  if (max !== undefined && (typeof max !== 'number' || !Number.isInteger(max) || max < AGENT_BUSY_LIMITS.maxPerTurnMin || max > AGENT_BUSY_LIMITS.maxPerTurnMax)) {
    issues.push({ field: `${field}.maxPerTurn`, message: `must be a whole number from ${AGENT_BUSY_LIMITS.maxPerTurnMin} to ${AGENT_BUSY_LIMITS.maxPerTurnMax}` });
  }
  for (const flag of ['ack', 'senderCanEdit'] as const) {
    if (busy[flag] !== undefined && typeof busy[flag] !== 'boolean') issues.push({ field: `${field}.${flag}`, message: 'must be true or false' });
  }
  return issues;
}

/** Only the fields of `busy` that carry a value; undefined when none does. */
function definedBusy(busy: IAgentBusyConfig | null | undefined): IAgentBusyConfig | undefined {
  if (!busy || typeof busy !== 'object') return undefined;
  const out: IAgentBusyConfig = {};
  if (AGENT_BUSY_MODES.includes(busy.mode as AgentBusyMode)) out.mode = busy.mode;
  if (typeof busy.maxPerTurn === 'number') out.maxPerTurn = busy.maxPerTurn;
  if (typeof busy.ack === 'boolean') out.ack = busy.ack;
  if (typeof busy.senderCanEdit === 'boolean') out.senderCanEdit = busy.senderCanEdit;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * What a session that is not a room does with a message that arrives while the agent works: `config.busy.mode`, else
 * `off` (the 409 every conversation answered before the setting). The session's own `whenBusy` never applies here: it
 * was a room setting.
 */
export function conversationBusyMode(config: Partial<Pick<IAgentConfig, 'busy'>> | null | undefined): AgentBusyMode {
  return definedBusy(config?.busy)?.mode ?? 'off';
}

/**
 * The agent's `session` with `config.busy` laid over its `whenBusy` and `steer` (`off` = `reject`). Without a `busy`
 * the `session` is returned as it is, so an agent saved before the setting behaves as it did.
 */
export function sessionWithBusy(config: Partial<Pick<IAgentConfig, 'session' | 'busy'>> | null | undefined): IAgentSessionConfig | undefined {
  const session = config?.session ?? undefined;
  const busy = definedBusy(config?.busy);
  if (!busy) return session;
  const { mode, ...steer } = busy;
  return {
    ...(session ?? {}),
    ...(mode ? { whenBusy: mode === 'off' ? 'reject' : mode } : {}),
    ...(Object.keys(steer).length > 0 ? { steer: { ...(session?.steer ?? {}), ...steer } } : {}),
  };
}
