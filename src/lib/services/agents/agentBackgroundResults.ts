/**
 * A background sub-agent's result in its parent session (agentBackgroundSubagents.ts): the result arrives as an agent's
 * input in the parent's inbox, and the turn that answers it stores the text the parent model reads as its user message.
 * That text is not the person's: the message carries a marker (`origin: 'background_subagent'`, `backgroundResults`) so
 * the clients show a note of the results in place of the person's bubble. Pure: read by the turn, the portal's
 * transcript and its event projection alike.
 */

/** The inbox item metadata key of a child's result (`notifyBackgroundSubagentEnd`). */
export const BG_RESULT_KEY = 'backgroundSubagent';

/** One child's result a parent session's message carries: its public run id, its name and how it ended. */
export type BackgroundResultRef = { runId: string; name: string | null; status: string };

/** The marker of a user message made only of background sub-agent results. */
export type BackgroundResultOrigin = { origin: 'background_subagent'; backgroundResults: BackgroundResultRef[] };

function backgroundResultRefOf(value: unknown): BackgroundResultRef | undefined {
  const ref = (value ?? null) as { runId?: unknown; name?: unknown; status?: unknown } | null;
  if (!ref || typeof ref.runId !== 'string' || !ref.runId || typeof ref.status !== 'string' || !ref.status) return undefined;
  return { runId: ref.runId, name: typeof ref.name === 'string' && ref.name ? ref.name : null, status: ref.status };
}

/**
 * The marker a turn's own stored user message gets when every inbox item it took is a child's result (an agent's input
 * with `BG_RESULT_KEY` metadata). Undefined when the turn took anything else: a person's message among them is shown as
 * it is.
 */
export function backgroundResultOrigin(items: ReadonlyArray<unknown> | undefined): BackgroundResultOrigin | undefined {
  if (!items || items.length === 0) return undefined;
  const results: BackgroundResultRef[] = [];
  for (const item of items) {
    const value = (item ?? null) as { from?: { kind?: unknown } | null; metadata?: Record<string, unknown> | null } | null;
    const refs = value?.from?.kind === 'agent' ? backgroundResultRefsOf(value.metadata?.[BG_RESULT_KEY]) : undefined;
    if (!refs) return undefined;
    results.push(...refs);
  }
  return { origin: 'background_subagent', backgroundResults: results };
}

/**
 * The results one inbox item carries: a group's (`{ group, results: [...] }`, every child of one turn at once), or a
 * single child's (a child started before groups). Undefined when the marker is not a valid one.
 */
function backgroundResultRefsOf(marker: unknown): BackgroundResultRef[] | undefined {
  const value = (marker ?? null) as { results?: unknown } | null;
  if (value && Array.isArray(value.results)) {
    const refs = value.results.map(backgroundResultRefOf);
    return refs.length > 0 && refs.every((ref): ref is BackgroundResultRef => ref !== undefined) ? refs : undefined;
  }
  const single = backgroundResultRefOf(marker);
  return single ? [single] : undefined;
}

/** The marker read back from a stored message's metadata or a `user.message` event's data: only its own keys. */
export function backgroundResultOriginOf(meta: unknown): BackgroundResultOrigin | undefined {
  const value = (meta ?? null) as { origin?: unknown; backgroundResults?: unknown } | null;
  if (value?.origin !== 'background_subagent' || !Array.isArray(value.backgroundResults)) return undefined;
  const results = value.backgroundResults.map(backgroundResultRefOf).filter((ref): ref is BackgroundResultRef => ref !== undefined);
  return results.length > 0 ? { origin: 'background_subagent', backgroundResults: results } : undefined;
}
