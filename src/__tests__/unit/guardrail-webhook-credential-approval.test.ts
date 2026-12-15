/**
 * Stored credentials of a guardrail webhook policy (`credentialProviderKey`, `signingSecretRef`) are sent only to
 * the URL a Providers admin approved:
 * - the write path seals a new or changed URL + references only for a caller who may approve (fails closed), keeps
 *   the stored seal for an unchanged policy, never takes a seal from the request, and approves a policy saved before
 *   approvals existed only on an explicit `approveCredential` from an approver;
 * - the run refuses a policy whose seal does not verify before any secret is resolved or any request is sent.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  safeFetch: vi.fn(),
  loadProviderRuntimeData: vi.fn(async () => ({ record: {}, credentials: { apiKey: 'sk-provider' } })),
}));

vi.mock('@/lib/security/outboundFetch', () => ({ safeFetch: hoisted.safeFetch }));
vi.mock('@/lib/services/providers/providerService', () => ({ loadProviderRuntimeData: hoisted.loadProviderRuntimeData }));

import type { GuardrailHooksConfig } from '@/lib/database';
import { GUARDRAIL_CONTRACT_VERSION } from '@/lib/services/guardrail/hooks/contract';
import {
  isWebhookCredentialBindingSealed,
  runWebhookPolicy,
  sealWebhookCredentialBinding,
  WEBHOOK_CODES,
} from '@/lib/services/guardrail/families/webhook';
import {
  applyWebhookCredentialApprovals,
  GuardrailWebhookCredentialForbiddenError,
} from '@/server/api/plugins/guardrail-webhook-credentials';

const TENANT = 'tenant-a';
let urlSeq = 0;
const freshUrl = () => `https://hook-${++urlSeq}.example.test/verdict`;

const policy = (fields: Record<string, unknown>) => ({
  id: 'wh',
  family: 'webhook',
  enabled: true,
  hooks: ['input.pre'],
  send: 'text',
  ...fields,
});
const hooksOf = (...policies: Array<Record<string, unknown>>) =>
  ({ contractVersion: GUARDRAIL_CONTRACT_VERSION, bindings: {}, policies }) as unknown as GuardrailHooksConfig;
const first = (hooks: GuardrailHooksConfig) => (hooks.policies as unknown as Array<Record<string, unknown>>)[0];

let canApprove: ReturnType<typeof vi.fn>;
const approvals = (next: GuardrailHooksConfig, stored?: GuardrailHooksConfig, withAnswer = true) =>
  applyWebhookCredentialApprovals(next, stored, {
    tenantId: TENANT,
    workspace: false,
    ...(withAnswer ? { canApprove: canApprove as never } : {}),
  });

beforeEach(() => {
  vi.clearAllMocks();
  canApprove = vi.fn().mockResolvedValue(false);
});

describe('write path', () => {
  it('a new policy naming a stored credential needs an approver; fails closed with no answer', async () => {
    const url = freshUrl();
    await expect(approvals(hooksOf(policy({ url, credentialProviderKey: 'openai' }))))
      .rejects.toBeInstanceOf(GuardrailWebhookCredentialForbiddenError);
    await expect(approvals(hooksOf(policy({ url, signingSecretRef: 'signing' })), undefined, false))
      .rejects.toBeInstanceOf(GuardrailWebhookCredentialForbiddenError);
  });

  it('an approver\'s save seals it, and the seal verifies only for that URL and those references', async () => {
    canApprove.mockResolvedValue(true);
    const url = freshUrl();
    const next = hooksOf(policy({ url, credentialProviderKey: 'openai' }));
    await approvals(next);
    const saved = first(next);
    expect(isWebhookCredentialBindingSealed(saved, TENANT)).toBe(true);
    expect(isWebhookCredentialBindingSealed({ ...saved, url: freshUrl() }, TENANT)).toBe(false);
    expect(isWebhookCredentialBindingSealed({ ...saved, credentialProviderKey: 'anthropic' }, TENANT)).toBe(false);
    expect(isWebhookCredentialBindingSealed(saved, 'tenant-b')).toBe(false);
  });

  it('a changed URL on a stored, approved policy needs an approver again', async () => {
    const url = freshUrl();
    const stored = hooksOf(policy({ url, credentialProviderKey: 'openai', credentialSeal: sealWebhookCredentialBinding({ url, credentialProviderKey: 'openai' }, TENANT) }));
    await expect(approvals(hooksOf(policy({ url: freshUrl(), credentialProviderKey: 'openai' })), stored))
      .rejects.toBeInstanceOf(GuardrailWebhookCredentialForbiddenError);
  });

  it('an unchanged policy keeps the stored seal for any writer, whatever seal the request carries', async () => {
    const url = freshUrl();
    const seal = sealWebhookCredentialBinding({ url, credentialProviderKey: 'openai' }, TENANT);
    const stored = hooksOf(policy({ url, credentialProviderKey: 'openai', credentialSeal: seal }));
    const next = hooksOf(policy({ url, credentialProviderKey: 'openai', credentialSeal: 'f'.repeat(64), label: 'renamed' }));
    await approvals(next, stored);
    expect(first(next).credentialSeal).toBe(seal);
    expect(canApprove).not.toHaveBeenCalled();
  });

  it('a seal typed into a new policy is dropped (and the write still needs an approver)', async () => {
    const url = freshUrl();
    const copied = sealWebhookCredentialBinding({ url: freshUrl(), credentialProviderKey: 'openai' }, TENANT);
    await expect(approvals(hooksOf(policy({ url, credentialProviderKey: 'openai', credentialSeal: copied }))))
      .rejects.toBeInstanceOf(GuardrailWebhookCredentialForbiddenError);
  });

  it('a policy saved before approvals existed stays unapproved on any save without approveCredential', async () => {
    const url = freshUrl();
    const stored = hooksOf(policy({ url, credentialProviderKey: 'openai' }));
    canApprove.mockResolvedValue(true);
    const next = hooksOf(policy({ url, credentialProviderKey: 'openai' }));
    await approvals(next, stored);
    expect(first(next).credentialSeal).toBeUndefined();
    expect(canApprove).not.toHaveBeenCalled();
  });

  it('approveCredential approves it for an approver, is refused for anyone else, and is never stored', async () => {
    const url = freshUrl();
    const stored = hooksOf(policy({ url, credentialProviderKey: 'openai' }));
    await expect(approvals(hooksOf(policy({ url, credentialProviderKey: 'openai', approveCredential: true })), stored))
      .rejects.toBeInstanceOf(GuardrailWebhookCredentialForbiddenError);
    canApprove.mockResolvedValue(true);
    const next = hooksOf(policy({ url, credentialProviderKey: 'openai', approveCredential: true }));
    await approvals(next, stored);
    expect(isWebhookCredentialBindingSealed(first(next), TENANT)).toBe(true);
    expect('approveCredential' in first(next)).toBe(false);
  });

  it('policies without stored credentials ask nothing', async () => {
    const next = hooksOf(policy({ url: freshUrl(), headers: { 'x-team': 'a' } }));
    await approvals(next);
    expect(canApprove).not.toHaveBeenCalled();
  });
});

describe('run time', () => {
  const run = (fields: Record<string, unknown>) => {
    const text = 'subject text';
    return runWebhookPolicy({
      policy: policy({ schedule: { timing: 'sync', onFail: 'block' }, retries: 0, budgetMs: 5_000, ...fields }),
      subject: { kind: 'text', text, segments: [{ path: '/text', text }] },
      hook: 'input.pre',
      scope: {
        tenantId: TENANT,
        tenantDbName: 't_tenant_a',
        actor: { id: 'u1', kind: 'user', roles: ['developer'] },
        surface: 'api',
        source: 'unit-test',
        traceId: 'trace-credential-approval',
      },
      action: 'block',
      failMode: 'closed',
      guardrailKey: 'approval',
    } as unknown as Parameters<typeof runWebhookPolicy>[0]);
  };

  it('an unapproved stored credential is never resolved or sent', async () => {
    const result = await run({ url: freshUrl(), credentialProviderKey: 'openai' });
    expect(JSON.stringify(result)).toContain(WEBHOOK_CODES.credentialUnapproved);
    expect(hoisted.loadProviderRuntimeData).not.toHaveBeenCalled();
    expect(hoisted.safeFetch).not.toHaveBeenCalled();
  });

  it('an approved one is sent to its URL', async () => {
    hoisted.safeFetch.mockResolvedValue({
      status: 200,
      body: null,
      headers: { get: () => null },
      text: async () => JSON.stringify({ contractVersion: GUARDRAIL_CONTRACT_VERSION, decision: 'allow', findings: [] }),
    });
    const url = freshUrl();
    await run({ url, credentialProviderKey: 'openai-approved', credentialSeal: sealWebhookCredentialBinding({ url, credentialProviderKey: 'openai-approved' }, TENANT) });
    expect(hoisted.safeFetch).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = hoisted.safeFetch.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(calledUrl).toBe(url);
    expect(init.headers.authorization).toBe('Bearer sk-provider');
  });

  it('a policy without stored credentials runs as before', async () => {
    hoisted.safeFetch.mockResolvedValue({
      status: 200,
      body: null,
      headers: { get: () => null },
      text: async () => JSON.stringify({ contractVersion: GUARDRAIL_CONTRACT_VERSION, decision: 'allow', findings: [] }),
    });
    await run({ url: freshUrl() });
    expect(hoisted.safeFetch).toHaveBeenCalledTimes(1);
  });
});
