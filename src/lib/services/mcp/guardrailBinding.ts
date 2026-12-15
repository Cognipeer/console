import type { IMcpServer } from '@/lib/database';
import { toGuardrailMode } from '@/lib/services/guardrail/hooks/contract';
import { DEFAULT_TOOL_GUARDRAIL_KEY } from '@/lib/services/guardrail/hooks/engine';

// ── Guardrail binding ─────────────────────────────────────────────────────

export interface McpGuardrailBinding {
  /**
   * Kept in the MCP vocabulary so it feeds `McpGuardrailContext.mode` directly.
   * 'off' = no guardrail. 'enforce' = a guardrail is selected and its own mode
   * governs. 'monitor' = a binding saved before a guardrail could be selected,
   * when the server carried a mode of its own: evaluated, never blocking.
   */
  mode: 'off' | 'monitor' | 'enforce';
  /** Absent = fall back to the tenant's default tool guardrail (bindings saved without a key). */
  guardrailKey?: string;
}

/**
 * Which guardrail (if any) evaluates this server's tool calls.
 *
 * An absent binding leaves the server unguarded; a binding without a
 * `guardrailKey` selects the tenant's default tool guardrail.
 */
export function resolveMcpGuardrailBinding(server: IMcpServer): McpGuardrailBinding {
  // `?? undefined` and `!= null` on purpose. On Mongo/Cosmos an absent binding
  // is persisted as BSON `null` (the driver runs without `ignoreUndefined`),
  // while SQLite maps its NULL to `undefined`; both must read as "no binding".
  // A `!== undefined` test here armed every unbound Cosmos-backed server in
  // 'enforce' — `toGuardrailMode(undefined, true)` is 'enforce'.
  const binding = server.guardrail ?? undefined;
  // `toGuardrailMode` folds BOTH vocabularies ('off' and 'disabled') onto the
  // canonical three. `enabled` is "a binding exists at all": a server without
  // one stays unguarded rather than being armed by an upgrade.
  const mode = toGuardrailMode(binding?.mode, binding != null);

  return { mode: mode === 'disabled' ? 'off' : mode, guardrailKey: binding?.guardrailKey };
}

/**
 * The guardrail a server's own binding evaluates on each of its tool calls, when
 * that binding can block: the selected guardrail, or the tenant's default tool
 * guardrail for a binding saved without a key. Undefined for a server with no
 * binding or a monitor-only one. An agent's guard skips this key on the
 * server's tools, so a guardrail bound on both layers runs once per call.
 */
export function mcpServerGuardrailKey(server: IMcpServer): string | undefined {
  const { mode, guardrailKey } = resolveMcpGuardrailBinding(server);
  if (mode !== 'enforce') return undefined;
  return guardrailKey ?? DEFAULT_TOOL_GUARDRAIL_KEY;
}
