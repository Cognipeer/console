/**
 * Who may approve a guardrail webhook policy's stored credentials for its URL.
 *
 * A `webhook` policy may name stored provider credentials (`credentialProviderKey` for the bearer token,
 * `signingSecretRef` for the HMAC signing key) that are sent with each call to the policy's `url`. Deciding where
 * a provider's credentials go is a Providers administrator's decision, so the run uses them only while the
 * policy's `credentialSeal` approves its current URL and references (families/webhook.ts). This module is the only
 * place that writes that seal, on every guardrail write path:
 *
 * - a policy whose URL and references are new or changed in this write is sealed when the caller is a Providers
 *   admin, and the write is refused otherwise;
 * - a policy whose URL and references are already stored keeps the stored policy's seal (none, for one saved
 *   before approvals existed); a Providers admin approves such a policy explicitly with `approveCredential: true`,
 *   so an unrelated save never approves a policy nobody looked at;
 * - a seal is never taken from the request body.
 *
 * Asked in the guardrail's project; a guardrail that applies in every project (no project) asks about the
 * workspace itself, which an API token never holds.
 */

import type { FastifyRequest } from 'fastify';
import type { GuardrailHooksConfig } from '@/lib/database';
import type { ApiTokenContext } from '@/lib/services/apiTokenAuth';
import { isPlainRecord } from '@/lib/services/guardrail/hooks/contract';
import {
  isWebhookCredentialBindingSealed,
  sealWebhookCredentialBinding,
  webhookCredentialBinding,
} from '@/lib/services/guardrail/families/webhook';
import { serviceActionAllowedForRequest } from '../fastify-utils';
import { canUseTenantProviderScope } from '../clientGrantPolicy';

/** May the caller decide where provider credentials go, for one guardrail scope? */
export type CanApproveWebhookCredentials = (scope: { workspace: boolean }) => Promise<boolean>;

/** The answer for a request: Providers admin in `projectId` (or the workspace); for a token, also an owner/admin owner. */
export function requestCanApproveWebhookCredentials(
  request: FastifyRequest,
  projectId: string,
  token?: ApiTokenContext,
): CanApproveWebhookCredentials {
  return async ({ workspace }) => {
    if (token && (workspace || !canUseTenantProviderScope(token))) return false;
    return serviceActionAllowedForRequest(request, 'providers', 'admin', workspace ? { workspace: true } : { projectId });
  };
}

export const WEBHOOK_CREDENTIAL_APPROVAL_MESSAGE =
  'A guardrail webhook policy that sends stored provider credentials (credentialProviderKey, signingSecretRef) '
  + 'to a new or changed URL needs Providers admin. Remove the stored credential, keep the stored URL, or ask a '
  + 'Providers administrator to save the policy (with "approveCredential": true for a policy whose URL is unchanged).';

/** Thrown by a guardrail write that would approve stored credentials without the right to. */
export class GuardrailWebhookCredentialForbiddenError extends Error {
  readonly code = 'providers_admin_required';
  readonly field: string;

  constructor(field: string) {
    super(WEBHOOK_CREDENTIAL_APPROVAL_MESSAGE);
    this.name = 'GuardrailWebhookCredentialForbiddenError';
    this.field = field;
  }
}

export function isGuardrailWebhookCredentialForbiddenError(error: unknown): error is GuardrailWebhookCredentialForbiddenError {
  return error instanceof GuardrailWebhookCredentialForbiddenError;
}

/** The 403 body for that refusal. */
export function guardrailWebhookCredentialForbiddenBody(error: GuardrailWebhookCredentialForbiddenError): Record<string, unknown> {
  return { error: error.message, type: error.code, code: error.code, field: error.field };
}

function webhookPolicies(hooks: GuardrailHooksConfig | null | undefined): Array<Record<string, unknown>> {
  if (!hooks || !Array.isArray(hooks.policies)) return [];
  return (hooks.policies as unknown[]).filter(
    (policy): policy is Record<string, unknown> => isPlainRecord(policy) && policy.family === 'webhook',
  );
}

/**
 * Sets (or clears) `credentialSeal` on every webhook policy of `next` in place, as described above. `stored`: the
 * guardrail's stored hooks on an update, undefined on a create. Throws `GuardrailWebhookCredentialForbiddenError`
 * when the write needs an approval and `canApprove` is absent (fails closed) or answers no.
 */
export async function applyWebhookCredentialApprovals(
  next: GuardrailHooksConfig | undefined,
  stored: GuardrailHooksConfig | null | undefined,
  input: { tenantId: string; workspace: boolean; canApprove?: CanApproveWebhookCredentials },
): Promise<void> {
  const policies = webhookPolicies(next);
  if (policies.length === 0) return;

  // Seals that verify, by the binding they approve.
  const storedSeals = new Map<string, string | undefined>();
  for (const policy of webhookPolicies(stored)) {
    const binding = webhookCredentialBinding(policy);
    if (binding === null) continue;
    const verified = isWebhookCredentialBindingSealed(policy, input.tenantId) ? policy.credentialSeal as string : undefined;
    if (!storedSeals.has(binding) || verified) storedSeals.set(binding, verified);
  }

  let answer: Promise<boolean> | undefined;
  const mayApprove = () => (answer ??= input.canApprove ? input.canApprove({ workspace: input.workspace }) : Promise.resolve(false));

  for (const policy of policies) {
    const approve = policy.approveCredential === true;
    delete policy.approveCredential;
    delete policy.credentialSeal;
    const binding = webhookCredentialBinding(policy);
    if (binding === null) continue;
    const known = storedSeals.has(binding);
    if (!known || approve) {
      if (!await mayApprove()) {
        throw new GuardrailWebhookCredentialForbiddenError(
          approve ? 'approveCredential' : policy.credentialProviderKey ? 'credentialProviderKey' : 'signingSecretRef',
        );
      }
      policy.credentialSeal = sealWebhookCredentialBinding(policy, input.tenantId);
      continue;
    }
    const seal = storedSeals.get(binding);
    if (seal) policy.credentialSeal = seal;
  }
}
