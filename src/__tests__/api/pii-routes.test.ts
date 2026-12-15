/**
 * API tests — PII service Fastify plugin.
 * Mocks the service layer; verifies routing, validation, request shape.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@/lib/database', async () => {
  const actual = await vi.importActual<typeof import('@/lib/database')>('@/lib/database');
  const getDatabase = vi.fn();
  return {
    ...actual,
    getDatabase,
    // The gate reads the caller (and the engine its policies) through the tenant scope,
    // which must reach this mock and not the real database.
    runWithTenantScope: async (_tenantDbName: string, fn: (db: unknown) => unknown) => fn(await getDatabase()),
  };
});

vi.mock('@/lib/services/pii', () => ({
  // Pass-through stub of the save-time validator: undefined → absent, array → accepted.
  parseCustomPatternsInput: vi.fn((input: unknown) =>
    input === undefined ? {} : Array.isArray(input) ? { patterns: input } : { error: 'customPatterns must be an array' },
  ),
  // Pass-through stub of the detection validator: undefined → absent, object → accepted.
  parseDetectionInput: vi.fn((input: unknown) =>
    input === undefined ? {} : typeof input === 'object' && input !== null && !Array.isArray(input)
      ? { detection: input }
      : { error: 'detection must be an object' },
  ),
  buildDefaultPolicyCategories: vi.fn().mockReturnValue({ email: true, phone: true }),
  createPiiPolicy: vi.fn(),
  deletePiiPolicy: vi.fn(),
  detectPii: vi.fn(),
  getCategoryCatalog: vi.fn().mockReturnValue([
    { id: 'email', label: 'Email address', description: '', languages: ['global'], severity: 'high', defaultEnabled: true },
  ]),
  getPiiPolicy: vi.fn(),
  listPiiPolicies: vi.fn(),
  maskPii: vi.fn(),
  redactPii: vi.fn(),
  tokenizePii: vi.fn(),
  detokenizePii: vi.fn(),
  scanWithPolicy: vi.fn(),
  updatePiiPolicy: vi.fn(),
}));

vi.mock('@/lib/services/pii/scanLog', () => ({
  listPiiScanLogs: vi.fn(),
  logPiiDetokenize: vi.fn(),
  logPiiScan: vi.fn(),
}));

vi.mock('@/lib/services/projects/projectContext', () => {
  class ProjectContextError extends Error {
    status: number;
    constructor(msg: string, status: number) {
      super(msg);
      this.status = status;
    }
  }
  return {
    ProjectContextError,
    resolveProjectContext: vi.fn().mockResolvedValue({
      projectId: 'proj-1',
      project: { _id: 'proj-1', key: 'default', name: 'Default' },
      userProject: null,
      user: { _id: 'user-1', role: 'owner' },
    }),
  };
});

import { piiApiPlugin } from '@/server/api/plugins/pii';
import {
  createPiiPolicy,
  detectPii,
  getPiiPolicy,
  listPiiPolicies,
  maskPii,
  redactPii,
  tokenizePii,
  detokenizePii,
  scanWithPolicy,
  updatePiiPolicy,
} from '@/lib/services/pii';
import { listPiiScanLogs, logPiiDetokenize, logPiiScan } from '@/lib/services/pii/scanLog';
import { getDatabase } from '@/lib/database';
import { createMockDb } from '../helpers/db.mock';
import { createFastifyApiTestApp, parseJsonBody } from '../helpers/fastify-api';

const HEADERS = {
  'x-tenant-db-name': 'tenant_acme',
  'x-tenant-id': 'tenant-1',
  'x-tenant-slug': 'acme',
  'x-user-id': 'user-1',
  'x-user-email': 'a@b.com',
  'x-user-role': 'admin',
  'x-license-type': 'PROFESSIONAL',
};

const MOCK_POLICY = {
  id: 'p-1',
  key: 'default-pii-scan',
  name: 'Default PII Scan',
  tenantId: 'tenant-1',
  projectId: 'proj-1',
  defaultAction: 'detect',
  categories: { email: true, phone: true },
  customPatterns: [],
  languages: [],
  enabled: true,
  createdBy: 'user-1',
};

beforeEach(() => {
  vi.clearAllMocks();
  // The signed-in caller the gate loads: the workspace owner.
  const db = createMockDb();
  db.findUserById.mockResolvedValue({
    _id: 'user-1',
    email: 'a@b.com',
    role: 'owner',
    tenantId: 'tenant-1',
    servicePermissions: {},
  } as never);
  (getDatabase as ReturnType<typeof vi.fn>).mockResolvedValue(db);
  (listPiiPolicies as ReturnType<typeof vi.fn>).mockResolvedValue([MOCK_POLICY]);
  (createPiiPolicy as ReturnType<typeof vi.fn>).mockResolvedValue(MOCK_POLICY);
  (detectPii as ReturnType<typeof vi.fn>).mockReturnValue({
    inputLength: 17,
    findings: [{ category: 'email', value: 'a@b.com', start: 0, end: 7 }],
    outputText: 'a@b.com',
    hasBlocking: false,
    action: 'detect',
    languages: ['global'],
  });
  (redactPii as ReturnType<typeof vi.fn>).mockReturnValue({
    inputLength: 17,
    findings: [],
    outputText: '[REDACTED_EMAIL]',
    hasBlocking: false,
    action: 'redact',
    languages: ['global'],
  });
  (maskPii as ReturnType<typeof vi.fn>).mockReturnValue({
    inputLength: 17,
    findings: [],
    outputText: 'a*****@b.com',
    hasBlocking: false,
    action: 'mask',
    languages: ['global'],
  });
  (tokenizePii as ReturnType<typeof vi.fn>).mockReturnValue({
    inputLength: 17,
    findings: [],
    outputText: '[EMAIL_1]',
    hasBlocking: false,
    action: 'tokenize',
    languages: ['global'],
    vault: { '[EMAIL_1]': { value: 'a@b.com', category: 'email' } },
  });
  (detokenizePii as ReturnType<typeof vi.fn>).mockReturnValue({ outputText: 'a@b.com' });
  (scanWithPolicy as ReturnType<typeof vi.fn>).mockResolvedValue({
    inputLength: 17,
    findings: [],
    outputText: 'a@b.com',
    hasBlocking: false,
    action: 'detect',
    languages: ['global'],
    policyId: 'p-1',
    policyKey: 'default-pii-scan',
    policyName: 'Default PII Scan',
  });
  (listPiiScanLogs as ReturnType<typeof vi.fn>).mockResolvedValue([]);
});

describe('GET /api/pii/categories', () => {
  it('returns the catalog with defaults and supported languages', async () => {
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({ method: 'GET', url: '/api/pii/categories', headers: HEADERS });
    expect(res.statusCode).toBe(200);
    const body = parseJsonBody<{ categories: unknown[]; defaults: unknown; supportedLanguages: string[] }>(res.body);
    expect(Array.isArray(body.categories)).toBe(true);
    expect(body.supportedLanguages).toContain('tr');
    expect(body.supportedLanguages).toContain('en');
  });
});

describe('GET /api/pii/policies', () => {
  it('returns 200 with policies array', async () => {
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({ method: 'GET', url: '/api/pii/policies', headers: HEADERS });
    expect(res.statusCode).toBe(200);
    const body = parseJsonBody<{ policies: unknown[] }>(res.body);
    expect(body.policies).toHaveLength(1);
  });
});

describe('POST /api/pii/policies', () => {
  it('rejects when name is missing', async () => {
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({
      method: 'POST',
      url: '/api/pii/policies',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: { defaultAction: 'detect' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects invalid defaultAction', async () => {
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({
      method: 'POST',
      url: '/api/pii/policies',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: { name: 'X', defaultAction: 'nope' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('creates a policy on valid payload', async () => {
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({
      method: 'POST',
      url: '/api/pii/policies',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: { name: 'Default PII Scan', defaultAction: 'detect' },
    });
    expect(res.statusCode).toBe(201);
    expect(createPiiPolicy).toHaveBeenCalled();
  });

  it('forwards detection to the service', async () => {
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({
      method: 'POST',
      url: '/api/pii/policies',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: { name: 'X', defaultAction: 'block', detection: { minConfidence: 0.6 } },
    });
    expect(res.statusCode).toBe(201);
    expect(createPiiPolicy).toHaveBeenCalledWith('tenant_acme', 'tenant-1', 'user-1', expect.objectContaining({
      detection: { minConfidence: 0.6 },
    }));
  });

  it('rejects an invalid detection with 400', async () => {
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({
      method: 'POST',
      url: '/api/pii/policies',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: { name: 'X', defaultAction: 'block', detection: 'high' },
    });
    expect(res.statusCode).toBe(400);
    expect(createPiiPolicy).not.toHaveBeenCalled();
  });
});

describe('PATCH /api/pii/policies/:id', () => {
  it('forwards detection to the service', async () => {
    (getPiiPolicy as ReturnType<typeof vi.fn>).mockResolvedValue(MOCK_POLICY);
    (updatePiiPolicy as ReturnType<typeof vi.fn>).mockResolvedValue(MOCK_POLICY);
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({
      method: 'PATCH',
      url: '/api/pii/policies/p-1',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: { detection: { minConfidence: 0.8, contextBoost: false } },
    });
    expect(res.statusCode).toBe(200);
    expect(updatePiiPolicy).toHaveBeenCalledWith('tenant_acme', 'p-1', 'user-1', expect.objectContaining({
      detection: { minConfidence: 0.8, contextBoost: false },
    }));
  });
});

describe('POST /api/pii/detect', () => {
  it('rejects when text is missing', async () => {
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({
      method: 'POST',
      url: '/api/pii/detect',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: {},
    });
    expect(res.statusCode).toBe(400);
  });

  it('returns detection result', async () => {
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({
      method: 'POST',
      url: '/api/pii/detect',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: { text: 'a@b.com', locale: 'tr' },
    });
    expect(res.statusCode).toBe(200);
    // No engine in the request: the route names the default, Cognipeer.
    expect(detectPii).toHaveBeenCalledWith(expect.objectContaining({ engine: 'cognipeer' }));
    // A draft test run (no stored policy) is not logged.
    expect(logPiiScan).not.toHaveBeenCalled();
  });

  it('forwards an unsaved detection (the test panel\'s draft threshold)', async () => {
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({
      method: 'POST',
      url: '/api/pii/detect',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: { text: 'a@b.com', engine: 'cognipeer', detection: { minConfidence: 0.5 } },
    });
    expect(res.statusCode).toBe(200);
    expect(detectPii).toHaveBeenCalledWith(expect.objectContaining({ engine: 'cognipeer', detection: { minConfidence: 0.5 } }));
  });
});

describe('POST /api/pii/redact', () => {
  it('returns redacted output', async () => {
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({
      method: 'POST',
      url: '/api/pii/redact',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: { text: 'a@b.com' },
    });
    expect(res.statusCode).toBe(200);
    expect(redactPii).toHaveBeenCalled();
  });
});

describe('POST /api/pii/mask', () => {
  it('returns masked output', async () => {
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({
      method: 'POST',
      url: '/api/pii/mask',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: { text: 'a@b.com' },
    });
    expect(res.statusCode).toBe(200);
    expect(maskPii).toHaveBeenCalled();
  });
});

describe('POST /api/pii/tokenize', () => {
  it('returns tokenized output with a vault', async () => {
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({
      method: 'POST',
      url: '/api/pii/tokenize',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: { text: 'a@b.com' },
    });
    expect(res.statusCode).toBe(200);
    expect(tokenizePii).toHaveBeenCalled();
    const body = parseJsonBody<{ outputText: string; vault: Record<string, unknown> }>(res.body);
    expect(body.vault['[EMAIL_1]']).toBeDefined();
  });
});

describe('POST /api/pii/detokenize', () => {
  it('rejects when text is missing', async () => {
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({
      method: 'POST',
      url: '/api/pii/detokenize',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: { vault: {} },
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects when vault is missing or not an object', async () => {
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({
      method: 'POST',
      url: '/api/pii/detokenize',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: { text: '[EMAIL_1]', vault: [] },
    });
    expect(res.statusCode).toBe(400);
  });

  it('restores the original text from the vault', async () => {
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({
      method: 'POST',
      url: '/api/pii/detokenize',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: { text: '[EMAIL_1]', vault: { '[EMAIL_1]': { value: 'a@b.com', category: 'email' } } },
    });
    expect(res.statusCode).toBe(200);
    expect(detokenizePii).toHaveBeenCalled();
    const body = parseJsonBody<{ outputText: string }>(res.body);
    expect(body.outputText).toBe('a@b.com');
    // Logged without the text or the vault: their sizes only.
    expect(logPiiDetokenize).toHaveBeenCalledWith(
      { tenantDbName: 'tenant_acme', tenantId: 'tenant-1', source: 'dashboard' },
      { inputLength: 9, vaultSize: 1 },
      expect.any(Number),
    );
  });

  it('logs nothing for a refused call', async () => {
    const app = await createFastifyApiTestApp(piiApiPlugin);
    await app.inject({
      method: 'POST',
      url: '/api/pii/detokenize',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: { text: '[EMAIL_1]', vault: [] },
    });
    expect(logPiiDetokenize).not.toHaveBeenCalled();
  });
});

describe('POST /api/pii/scan', () => {
  it('rejects when policy_key is missing', async () => {
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({
      method: 'POST',
      url: '/api/pii/scan',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: { text: 'a@b.com' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects when text is missing', async () => {
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({
      method: 'POST',
      url: '/api/pii/scan',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: { policy_key: 'default-pii-scan' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('runs a scan with a stored policy', async () => {
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({
      method: 'POST',
      url: '/api/pii/scan',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: { policy_key: 'default-pii-scan', text: 'a@b.com' },
    });
    expect(res.statusCode).toBe(200);
    expect(scanWithPolicy).toHaveBeenCalledWith(expect.objectContaining({
      policyKey: 'default-pii-scan',
      text: 'a@b.com',
    }));
    expect(logPiiScan).toHaveBeenCalledWith(
      { tenantDbName: 'tenant_acme', tenantId: 'tenant-1', projectId: 'proj-1', source: 'dashboard' },
      'scan',
      expect.objectContaining({ policyId: 'p-1', policyKey: 'default-pii-scan' }),
      expect.any(Number),
    );
  });

  it('logs nothing when the policy is not found', async () => {
    (scanWithPolicy as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('PII policy with key "x" not found'));
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({
      method: 'POST',
      url: '/api/pii/scan',
      headers: { ...HEADERS, 'content-type': 'application/json' },
      payload: { policy_key: 'x', text: 'a@b.com' },
    });
    expect(res.statusCode).toBe(404);
    expect(logPiiScan).not.toHaveBeenCalled();
  });
});

describe('GET /api/pii/policies/:id/scans', () => {
  it('lists the policy\'s logged calls with clamped paging', async () => {
    (getPiiPolicy as ReturnType<typeof vi.fn>).mockResolvedValue(MOCK_POLICY);
    (listPiiScanLogs as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 's-1', policyId: 'p-1', operation: 'redact', action: 'redact', inputLength: 40, findingCount: 2, categories: { email: 2 }, hasBlocking: false, source: 'api' },
    ]);
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({
      method: 'GET',
      url: '/api/pii/policies/p-1/scans?limit=1000&skip=20&from=2026-12-01&to=2026-12-09',
      headers: HEADERS,
    });
    expect(res.statusCode).toBe(200);
    const body = parseJsonBody<{ scans: Array<{ id: string }>; limit: number; skip: number }>(res.body);
    expect(body.scans.map((s) => s.id)).toEqual(['s-1']);
    expect(body.limit).toBe(200);
    expect(body.skip).toBe(20);
    expect(listPiiScanLogs).toHaveBeenCalledWith('tenant_acme', 'p-1', {
      limit: 200,
      skip: 20,
      from: new Date('2026-12-01T00:00:00.000Z'),
      to: expect.any(Date),
    });
  });

  it('answers 404 for another project\'s policy and reads no log', async () => {
    (getPiiPolicy as ReturnType<typeof vi.fn>).mockResolvedValue({ ...MOCK_POLICY, projectId: 'proj-other' });
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({ method: 'GET', url: '/api/pii/policies/p-1/scans', headers: HEADERS });
    expect(res.statusCode).toBe(404);
    expect(listPiiScanLogs).not.toHaveBeenCalled();
  });

  it('refuses an unreadable date', async () => {
    (getPiiPolicy as ReturnType<typeof vi.fn>).mockResolvedValue(MOCK_POLICY);
    const app = await createFastifyApiTestApp(piiApiPlugin);
    const res = await app.inject({ method: 'GET', url: '/api/pii/policies/p-1/scans?from=not-a-date', headers: HEADERS });
    expect(res.statusCode).toBe(400);
    expect(listPiiScanLogs).not.toHaveBeenCalled();
  });
});
