/**
 * The PII API's call log (src/lib/services/pii/scanLog.ts): a row says what a call did, never what it read — no text,
 * found value, output or vault reaches the database — and carries the caller of the request it was written in.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  createPiiScanLog: vi.fn(async () => undefined),
  tenants: [] as string[],
}));

// Sync factory only: an async `vi.mock` factory does not intercept here.
vi.mock('@/lib/database', () => ({
  runWithTenantScope: async (tenantDbName: string, fn: (db: unknown) => unknown) => {
    hoisted.tenants.push(tenantDbName);
    return fn({ createPiiScanLog: hoisted.createPiiScanLog });
  },
}));

import { drainPendingTasks } from '@/lib/core/asyncTask';
import { runWithRequestContext } from '@/lib/core/requestContext';
import { countFindingsByCategory, logPiiDetokenize, logPiiScan } from '@/lib/services/pii/scanLog';
import type { PiiFinding, PiiScanResult } from '@/lib/services/pii/types';

const SECRET = 'jane.doe@example.com';

function finding(category: string): PiiFinding {
  return {
    category,
    source: 'builtin',
    severity: 'high',
    value: SECRET,
    start: 0,
    end: SECRET.length,
    label: 'Email',
    message: `Found ${SECRET}`,
    action: 'redact',
    block: false,
    replacement: '[REDACTED_EMAIL]',
  } as PiiFinding;
}

const RESULT: PiiScanResult & { policyId: string; policyKey: string; policyName: string } = {
  inputLength: 40,
  findings: [finding('email'), finding('email'), finding('phone')],
  outputText: `[REDACTED_EMAIL] wrote to ${SECRET}`,
  hasBlocking: true,
  action: 'tokenize',
  languages: ['global', 'tr'],
  vault: { '[EMAIL_1]': { value: SECRET, category: 'email' } } as unknown as PiiScanResult['vault'],
  policyId: 'p-1',
  policyKey: 'default-pii',
  policyName: 'Default PII',
};

const SCOPE = { tenantDbName: 'tenant_acme', tenantId: 'tenant-1', projectId: 'proj-1', source: 'api' as const };

beforeEach(() => {
  hoisted.createPiiScanLog.mockClear();
  hoisted.tenants.length = 0;
});

describe('PII scan log', () => {
  it('writes the counts of a scan and none of its text, values, output or vault', async () => {
    runWithRequestContext(
      { requestId: 'req-1', userId: 'user-1', apiTokenId: 'tok-1', actorType: 'api_token' },
      () => logPiiScan(SCOPE, 'tokenize', RESULT, Date.now() - 5),
    );
    await drainPendingTasks();

    expect(hoisted.tenants).toEqual(['tenant_acme']);
    expect(hoisted.createPiiScanLog).toHaveBeenCalledTimes(1);
    const row = (hoisted.createPiiScanLog.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(row).toMatchObject({
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      source: 'api',
      policyId: 'p-1',
      policyKey: 'default-pii',
      policyName: 'Default PII',
      operation: 'tokenize',
      action: 'tokenize',
      inputLength: 40,
      findingCount: 3,
      categories: { email: 2, phone: 1 },
      hasBlocking: true,
      languages: ['global', 'tr'],
      // Read in the request, though the write runs after it.
      userId: 'user-1',
      apiTokenId: 'tok-1',
      actorType: 'api_token',
      requestId: 'req-1',
    });
    expect(row.latencyMs).toBeGreaterThanOrEqual(5);
    const stored = JSON.stringify(row);
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toContain('REDACTED');
    expect(row).not.toHaveProperty('findings');
    expect(row).not.toHaveProperty('vault');
    expect(row).not.toHaveProperty('outputText');
  });

  it('writes a detokenize call with the sizes it was given and no policy', async () => {
    runWithRequestContext({ requestId: 'req-2', userId: 'user-2', actorType: 'user' }, () =>
      logPiiDetokenize({ tenantDbName: 'tenant_acme', tenantId: 'tenant-1', source: 'dashboard' }, { inputLength: 12, vaultSize: 3 }, Date.now()),
    );
    await drainPendingTasks();

    const row = (hoisted.createPiiScanLog.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(row).toMatchObject({
      operation: 'detokenize',
      inputLength: 12,
      findingCount: 3,
      categories: {},
      hasBlocking: false,
      source: 'dashboard',
      userId: 'user-2',
      actorType: 'user',
    });
    expect(row.policyId).toBeUndefined();
    expect(row.action).toBeUndefined();
  });

  it('a failed write never reaches the caller', async () => {
    hoisted.createPiiScanLog.mockRejectedValueOnce(new Error('database down'));
    expect(() => logPiiScan(SCOPE, 'detect', RESULT, Date.now())).not.toThrow();
    await expect(drainPendingTasks()).resolves.toBeUndefined();
  });

  it('counts findings per category id, with ids made safe as document keys', () => {
    expect(countFindingsByCategory([
      { category: 'email' },
      { category: 'customer.id' },
      { category: '$where' },
      { category: 'customer.id' },
      { category: '' },
      { category: 'x'.repeat(100) },
    ])).toEqual({
      email: 1,
      customer_id: 2,
      _where: 1,
      unknown: 1,
      ['x'.repeat(64)]: 1,
    });
  });
});
