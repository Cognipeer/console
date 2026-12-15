/**
 * Webhook policy header values are credentials (the catalog marks the field
 * `secretValues`). They are stored as written, never returned as written: every
 * read shows the placeholder, and a placeholder sent back on save keeps the stored value.
 * Same placeholder convention as the MCP, tool and crawler secret vaults.
 */
import type { GuardrailHooksConfig, GuardrailPolicy } from '@/lib/database';

export const GUARDRAIL_SECRET_MASK = '••••••';

type WithHeaders = GuardrailPolicy & { headers?: Record<string, string> };

function hasHeaders(policy: GuardrailPolicy): policy is WithHeaders {
  const headers = (policy as WithHeaders).headers;
  return policy.family === 'webhook' && !!headers && typeof headers === 'object';
}

function mapPolicies(
  hooks: GuardrailHooksConfig,
  fn: (policy: WithHeaders) => Record<string, string>,
): GuardrailHooksConfig {
  if (!Array.isArray(hooks.policies)) return hooks;
  return {
    ...hooks,
    policies: hooks.policies.map((policy) =>
      hasHeaders(policy) ? ({ ...policy, headers: fn(policy) } as GuardrailPolicy) : policy),
  };
}

/** Header values replaced by the placeholder; names stay visible. */
export function maskWebhookHeaders(hooks: GuardrailHooksConfig): GuardrailHooksConfig {
  // The obsolete `checks` spelling of the list is never part of a read view: it could carry the stored values.
  const { checks: _obsolete, ...current } = hooks as GuardrailHooksConfig & { checks?: unknown };
  void _obsolete;
  return mapPolicies(current as GuardrailHooksConfig, (policy) =>
    Object.fromEntries(
      Object.entries(policy.headers ?? {}).map(([name, value]) => [name, value ? GUARDRAIL_SECRET_MASK : value]),
    ));
}

/**
 * Header values that arrive as the placeholder take the stored value of the same
 * policy (matched by id) and header name; with nothing stored they are dropped.
 */
export function restoreMaskedWebhookHeaders(
  incoming: GuardrailHooksConfig,
  stored: GuardrailHooksConfig | undefined,
): GuardrailHooksConfig {
  return mapPolicies(incoming, (policy) => {
    const prior = (stored?.policies ?? []).find(
      (candidate): candidate is WithHeaders => candidate.id === policy.id && hasHeaders(candidate),
    );
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(policy.headers ?? {})) {
      if (value !== GUARDRAIL_SECRET_MASK) {
        out[name] = value;
        continue;
      }
      const storedName = Object.keys(prior?.headers ?? {}).find((n) => n.toLowerCase() === name.toLowerCase());
      if (prior && storedName !== undefined) out[name] = prior.headers![storedName];
    }
    return out;
  });
}
