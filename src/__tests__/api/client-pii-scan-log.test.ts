/**
 * API tests — the client PII API logs each call (services/pii/scanLog): the policy endpoints with the scan's result,
 * detokenize with the sizes of its input. The tenant and project come from the token; the response is unchanged.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/services/apiTokenAuth', () => {
  class ApiTokenAuthError extends Error {
    status: number;

    constructor(message: string, status = 401) {
      super(message);
      this.name = 'ApiTokenAuthError';
      this.status = status;
    }
  }
  return { ApiTokenAuthError, requireApiTokenFromHeader: vi.fn() };
});

// Sync factories only: an async `vi.mock` factory does not intercept here.
vi.mock('@/lib/database', () => {
  const getDatabase = vi.fn();
  return {
    getDatabase,
    getTenantDatabase: vi.fn(),
    runWithTenantScope: async (_tenantDbName: string, fn: (db: unknown) => unknown) => fn(await getDatabase()),
  };
});

vi.mock('@/lib/quota/serviceQuota', () => ({
  enforceServiceQuota: vi.fn(async () => undefined),
  isQuotaExceededError: vi.fn(() => false),
  quotaExceededBody: vi.fn(),
}));

vi.mock('@/lib/services/pii', () => ({
  buildDefaultPolicyCategories: vi.fn(),
  createPiiPolicy: vi.fn(),
  deletePiiPolicy: vi.fn(),
  detokenizePii: vi.fn(),
  getPiiPolicyByKey: vi.fn(),
  parseCustomPatternsInput: vi.fn(() => ({})),
  scanWithPolicy: vi.fn(),
  updatePiiPolicy: vi.fn(),
}));

vi.mock('@/lib/services/pii/scanLog', () => ({
  listPiiScanLogs: vi.fn(),
  logPiiDetokenize: vi.fn(),
  logPiiScan: vi.fn(),
}));

import { requireApiTokenFromHeader } from '@/lib/services/apiTokenAuth';
import { getDatabase } from '@/lib/database';
import { detokenizePii, scanWithPolicy } from '@/lib/services/pii';
import { logPiiDetokenize, logPiiScan } from '@/lib/services/pii/scanLog';
import { clientPiiApiPlugin } from '@/server/api/plugins/client-pii';
import { createMockDb } from '../helpers/db.mock';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';

function mockFn(fn: unknown): ReturnType<typeof vi.fn> {
  return fn as ReturnType<typeof vi.fn>;
}

const AUTH_CTX = {
  token: 'tok_abc',
  tokenRecord: { _id: 'tok-1', userId: 'user-1' },
  tenant: { licenseType: 'PROFESSIONAL' },
  tenantId: 'tenant-1',
  tenantSlug: 'acme',
  tenantDbName: 'tenant_acme',
  projectId: 'proj-1',
  user: { _id: 'user-1', role: 'owner', tenantId: 'tenant-1' },
};

const SCOPE = { tenantDbName: 'tenant_acme', tenantId: 'tenant-1', projectId: 'proj-1', source: 'api' };

const SCAN_RESULT = {
  inputLength: 24,
  findings: [{ category: 'email', value: 'a@b.com', start: 8, end: 15 }],
  outputText: 'mail to [REDACTED_EMAIL] now',
  hasBlocking: false,
  action: 'redact',
  languages: ['global'],
  policyId: 'p-1',
  policyKey: 'default-pii',
  policyName: 'Default PII',
};

describe('client PII API call log', () => {
  let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockFn(requireApiTokenFromHeader).mockResolvedValue(AUTH_CTX);
    mockFn(getDatabase).mockResolvedValue(createMockDb());
    mockFn(scanWithPolicy).mockResolvedValue(SCAN_RESULT);
    mockFn(detokenizePii).mockReturnValue({ outputText: 'mail to a@b.com now' });
    app = await createFastifyApiTestApp(clientPiiApiPlugin);
  });

  afterEach(async () => {
    await app.close();
  });

  function post(path: string, payload: Record<string, unknown>) {
    return app.inject({
      method: 'POST',
      url: `/api/client/v1/pii/${path}`,
      headers: { authorization: 'Bearer tok_abc', 'content-type': 'application/json' },
      payload,
    });
  }

  it.each(['detect', 'redact', 'mask', 'tokenize', 'scan'] as const)('logs a %s call with the scan result, in the token\'s project', async (op) => {
    const res = await post(op, { policy_key: 'default-pii', text: 'mail to a@b.com now' });
    expect(res.statusCode).toBe(200);
    expect(logPiiScan).toHaveBeenCalledTimes(1);
    expect(logPiiScan).toHaveBeenCalledWith(SCOPE, op, SCAN_RESULT, expect.any(Number));
    // The response is the one the API always gave: the policy id does not leak into it.
    expect(parseJsonBody<Record<string, unknown>>(res.body)).not.toHaveProperty('policy_id');
  });

  it('logs nothing when the call is refused or fails', async () => {
    expect((await post('redact', { text: 'no policy' })).statusCode).toBe(400);
    mockFn(scanWithPolicy).mockRejectedValueOnce(new Error('PII policy with key "x" not found'));
    expect((await post('redact', { policy_key: 'x', text: 'a@b.com' })).statusCode).toBe(404);
    expect(logPiiScan).not.toHaveBeenCalled();
  });

  it('logs a detokenize call with the sizes of its input, not the text or the vault', async () => {
    const res = await post('detokenize', {
      text: 'mail to [EMAIL_1] now',
      vault: { '[EMAIL_1]': { value: 'a@b.com', category: 'email' } },
    });
    expect(res.statusCode).toBe(200);
    expect(logPiiDetokenize).toHaveBeenCalledWith(SCOPE, { inputLength: 21, vaultSize: 1 }, expect.any(Number));
  });
});
