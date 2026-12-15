/**
 * Unit tests - webhook policy header values are masked on read and kept on save when sent back masked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/database', () => {
  const getDatabase = vi.fn();
  return {
    getDatabase,
    runWithTenantScope: async (_t: string, fn: (db: unknown) => unknown) => fn(await getDatabase()),
  };
});

import { getDatabase } from '@/lib/database';
import { createMockDb } from '../helpers/db.mock';
import { createGuardrail, serializeGuardrail, updateGuardrail } from '@/lib/services/guardrail/guardrailService';
import { GUARDRAIL_SECRET_MASK, maskWebhookHeaders, restoreMaskedWebhookHeaders } from '@/lib/services/guardrail/webhookSecrets';
import type { GuardrailHooksConfig, GuardrailPolicy } from '@/lib/services/guardrail/hooks/contract';

const SYNC = { timing: 'sync', onFail: 'block' } as const;

function webhook(headers: Record<string, string>, id = 'wh:1'): GuardrailPolicy {
  return {
    id, family: 'webhook', enabled: true, hooks: ['input.pre'], schedule: SYNC,
    url: 'https://hooks.example/check', send: 'text', headers,
  } as unknown as GuardrailPolicy;
}
function hooksOf(...policies: GuardrailPolicy[]): GuardrailHooksConfig {
  return { contractVersion: 2, policies, bindings: { 'input.pre': { enabled: true, schedule: SYNC } } };
}
function headersOf(hooks: GuardrailHooksConfig, index = 0): Record<string, string> {
  return (hooks.policies[index] as unknown as { headers: Record<string, string> }).headers;
}
function record(hooks: GuardrailHooksConfig) {
  return {
    _id: 'g1', tenantId: 't', key: 'k', name: 'n', type: 'preset', target: 'input', action: 'block',
    enabled: true, hooks, hooksVersion: 2,
  } as any;
}

describe('maskWebhookHeaders / restoreMaskedWebhookHeaders', () => {
  it('masks values and keeps names', () => {
    const out = maskWebhookHeaders(hooksOf(webhook({ Authorization: 'Bearer s3cret', 'x-region': 'eu' })));
    expect(headersOf(out)).toEqual({ Authorization: GUARDRAIL_SECRET_MASK, 'x-region': GUARDRAIL_SECRET_MASK });
  });

  it('does not change the stored config object', () => {
    const stored = hooksOf(webhook({ Authorization: 'Bearer s3cret' }));
    maskWebhookHeaders(stored);
    expect(headersOf(stored).Authorization).toBe('Bearer s3cret');
  });

  it('puts the stored value back for a masked value and keeps new values', () => {
    const stored = hooksOf(webhook({ Authorization: 'Bearer s3cret', 'x-a': 'old' }));
    const incoming = hooksOf(webhook({ authorization: GUARDRAIL_SECRET_MASK, 'x-a': 'new' }));
    expect(headersOf(restoreMaskedWebhookHeaders(incoming, stored))).toEqual({ authorization: 'Bearer s3cret', 'x-a': 'new' });
  });

  it('drops a masked value with nothing stored to keep', () => {
    const incoming = hooksOf(webhook({ Authorization: GUARDRAIL_SECRET_MASK }, 'wh:new'));
    expect(headersOf(restoreMaskedWebhookHeaders(incoming, hooksOf(webhook({ Authorization: 'x' }))))).toEqual({});
    expect(headersOf(restoreMaskedWebhookHeaders(incoming, undefined))).toEqual({});
  });
});

describe('guardrail service', () => {
  let db: ReturnType<typeof createMockDb>;
  beforeEach(() => {
    vi.clearAllMocks();
    db = createMockDb();
    (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
  });

  it('returns masked header values on read', () => {
    const view = serializeGuardrail(record(hooksOf(webhook({ Authorization: 'Bearer s3cret' }))));
    expect(JSON.stringify(view)).not.toContain('s3cret');
    expect(headersOf(view.hooks as GuardrailHooksConfig).Authorization).toBe(GUARDRAIL_SECRET_MASK);
  });

  it('saves the stored value when the masked value is sent back', async () => {
    const stored = hooksOf(webhook({ Authorization: 'Bearer s3cret' }));
    db.findGuardrailById.mockResolvedValue(record(stored));
    db.updateGuardrail.mockImplementation(async (_id: string, patch: any) => record(patch.hooks));

    await updateGuardrail('tenant_acme', 'g1', 'u1', {
      hooks: hooksOf(webhook({ Authorization: GUARDRAIL_SECRET_MASK })),
    } as any);

    const patch = db.updateGuardrail.mock.calls[0][1] as { hooks: GuardrailHooksConfig };
    expect(headersOf(patch.hooks).Authorization).toBe('Bearer s3cret');
  });

  it('never stores the placeholder on create', async () => {
    db.findGuardrailByKey.mockResolvedValue(null);
    db.createGuardrail.mockImplementation(async (data: any) => record(data.hooks));

    await createGuardrail('tenant_acme', 't', 'u1', {
      name: 'n', action: 'block', hooks: hooksOf(webhook({ Authorization: GUARDRAIL_SECRET_MASK })),
    } as any);

    const data = db.createGuardrail.mock.calls[0][0] as { hooks: GuardrailHooksConfig };
    expect(JSON.stringify(data.hooks)).not.toContain(GUARDRAIL_SECRET_MASK);
  });

  it('keeps the stored header of a legacy `checks` record when its masked view is saved back unchanged', async () => {
    const { policies, ...rest } = hooksOf(webhook({ Authorization: 'Bearer s3cret' }));
    const legacy = { ...rest, checks: policies } as unknown as GuardrailHooksConfig;
    const view = serializeGuardrail(record(legacy));
    expect(JSON.stringify(view)).not.toContain('s3cret');
    db.findGuardrailById.mockResolvedValue(record(legacy));
    db.updateGuardrail.mockImplementation(async (_id: string, patch: any) => record(patch.hooks));

    await updateGuardrail('tenant_acme', 'g1', 'u1', { hooks: view.hooks } as any);

    const patch = db.updateGuardrail.mock.calls[0][1] as { hooks: GuardrailHooksConfig };
    expect(headersOf(patch.hooks).Authorization).toBe('Bearer s3cret');
  });

  it('never shows values through an obsolete `checks` list next to `policies`', () => {
    const current = hooksOf(webhook({ Authorization: 'Bearer s3cret' }));
    const both = { ...current, checks: current.policies } as unknown as GuardrailHooksConfig;
    const view = serializeGuardrail(record(both));
    expect(JSON.stringify(view)).not.toContain('s3cret');
    expect((view.hooks as unknown as { checks?: unknown }).checks).toBeUndefined();
    expect(headersOf(view.hooks as GuardrailHooksConfig).Authorization).toBe(GUARDRAIL_SECRET_MASK);
  });
});
