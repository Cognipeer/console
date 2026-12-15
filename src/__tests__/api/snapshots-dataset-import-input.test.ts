/**
 * API tests — snapshot and dataset-import request handling: source-service read
 * access, custom pattern validation and the remote export size limit.
 */

import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createFastifyApiTestApp } from '../helpers/fastify-api';

const mocks = vi.hoisted(() => ({
  authorize: vi.fn(),
  previewSnapshot: vi.fn(),
  listSnapshotFilterOptions: vi.fn(),
  enqueueSnapshotDataset: vi.fn(),
  createImportedDataset: vi.fn(),
  safeFetch: vi.fn(),
}));

vi.mock('@/server/api/fastify-utils', async () => {
  const actual = await vi.importActual<typeof import('@/server/api/fastify-utils')>('@/server/api/fastify-utils');
  return {
    ...actual,
    requireProjectContextForRequest: vi.fn().mockResolvedValue({
      projectId: 'proj-1',
      session: { tenantDbName: 'tenant_db', tenantId: 'tenant-1', userId: 'user-1' },
    }),
    authorizeServiceForRequest: (...args: unknown[]) => mocks.authorize(...args),
    serviceRefusalError: (_request: unknown, refusal: { service: string }) =>
      new actual.RbacAuthorizationError(`forbidden: ${refusal.service}`, 403, { error: `forbidden: ${refusal.service}` }),
    withApiRequestContext: (handler: (request: unknown, reply: unknown) => unknown) => async (request: never, reply: never) => {
      try {
        return await handler(request, reply);
      } catch (error) {
        if (error instanceof actual.RbacAuthorizationError) {
          return (reply as { code: (n: number) => { send: (b: unknown) => unknown } }).code(error.status).send(error.body);
        }
        throw error;
      }
    },
  };
});

vi.mock('@/lib/services/snapshots/snapshotService', () => ({
  previewSnapshot: (...args: unknown[]) => mocks.previewSnapshot(...args),
  listSnapshotFilterOptions: (...args: unknown[]) => mocks.listSnapshotFilterOptions(...args),
}));

vi.mock('@/lib/services/snapshots/snapshotJob', () => ({
  enqueueSnapshotDataset: (...args: unknown[]) => mocks.enqueueSnapshotDataset(...args),
}));

vi.mock('@/lib/services/pii', () => ({
  parseCustomPatternsInput: (input: unknown) => {
    if (input === undefined) return {};
    if (!Array.isArray(input)) return { error: 'customPatterns must be an array' };
    for (const [index, raw] of input.entries()) {
      if (typeof (raw as { pattern?: unknown }).pattern !== 'string') {
        return { error: `customPatterns[${index}].pattern must be a string` };
      }
    }
    return { patterns: input };
  },
}));

vi.mock('@/lib/services/datasetImport/datasetImport', () => {
  class ImportTooLargeError extends Error {}
  return {
    ImportTooLargeError,
    MAX_IMPORT_BYTES: 10,
    createImportedDataset: (...args: unknown[]) => mocks.createImportedDataset(...args),
    detectImportFormat: vi.fn(),
    parseImportItems: vi.fn(),
  };
});

vi.mock('@/lib/security/outboundFetch', async () => {
  const actual = await vi.importActual<typeof import('@/lib/security/outboundFetch')>('@/lib/security/outboundFetch');
  return { ...actual, safeFetch: (...args: unknown[]) => mocks.safeFetch(...args) };
});

import { snapshotsApiPlugin } from '@/server/api/plugins/snapshots';
import { datasetImportApiPlugin } from '@/server/api/plugins/dataset-import';

const JSON_HEADERS = { 'content-type': 'application/json' };

function allowOnly(allowed: string[]) {
  mocks.authorize.mockImplementation(async (_request: unknown, service: string) =>
    allowed.includes(service) ? { allowed: true } : { allowed: false, service, required: 'read' },
  );
}

describe('snapshots plugin', () => {
  let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;

  beforeEach(async () => {
    vi.clearAllMocks();
    allowOnly(['models', 'tracing']);
    mocks.previewSnapshot.mockResolvedValue({ matching: 0 });
    mocks.listSnapshotFilterOptions.mockResolvedValue({ models: [], agents: [] });
    mocks.enqueueSnapshotDataset.mockResolvedValue({ datasetId: 'ds-1' });
    app = await createFastifyApiTestApp(snapshotsApiPlugin, { rawJsonBody: true });
  });

  afterEach(async () => {
    await app.close();
  });

  it('previews gateway traffic when the caller can read models', async () => {
    allowOnly(['models']);
    const res = await app.inject({ method: 'POST', url: '/api/snapshots/preview', headers: JSON_HEADERS, payload: JSON.stringify({ source: 'gateway' }) });
    expect(res.statusCode).toBe(200);
    expect(mocks.authorize).toHaveBeenCalledWith(expect.anything(), 'models', { level: 'read' });
  });

  it('answers 403 for a gateway preview without models read access', async () => {
    allowOnly(['tracing']);
    const res = await app.inject({ method: 'POST', url: '/api/snapshots/preview', headers: JSON_HEADERS, payload: JSON.stringify({ source: 'gateway' }) });
    expect(res.statusCode).toBe(403);
    expect(mocks.previewSnapshot).not.toHaveBeenCalled();
  });

  it('answers 403 for a tracing preview without tracing read access', async () => {
    allowOnly(['models']);
    const res = await app.inject({ method: 'POST', url: '/api/snapshots/preview', headers: JSON_HEADERS, payload: JSON.stringify({ source: 'tracing' }) });
    expect(res.statusCode).toBe(403);
    expect(mocks.previewSnapshot).not.toHaveBeenCalled();
  });

  it('answers 403 for filter options without models read access', async () => {
    allowOnly([]);
    const res = await app.inject({ method: 'GET', url: '/api/snapshots/filters' });
    expect(res.statusCode).toBe(403);
    expect(mocks.listSnapshotFilterOptions).not.toHaveBeenCalled();
  });

  it('answers 403 when creating a tracing snapshot without tracing read access', async () => {
    allowOnly(['models']);
    const res = await app.inject({
      method: 'POST',
      url: '/api/snapshots',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ source: 'tracing', name: 'n', anonymize: { strategy: 'mask', categories: ['email'] } }),
    });
    expect(res.statusCode).toBe(403);
    expect(mocks.enqueueSnapshotDataset).not.toHaveBeenCalled();
  });

  it('answers 400 with the validator message for invalid custom patterns', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/snapshots',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ source: 'gateway', name: 'n', anonymize: { strategy: 'mask', categories: ['email'], customPatterns: [{ name: 'x' }] } }),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toBe('customPatterns[0].pattern must be a string');
    expect(mocks.enqueueSnapshotDataset).not.toHaveBeenCalled();
  });

  it('enqueues the snapshot with validated custom patterns', async () => {
    const patterns = [{ id: 'p1', pattern: 'abc' }];
    const res = await app.inject({
      method: 'POST',
      url: '/api/snapshots',
      headers: JSON_HEADERS,
      payload: JSON.stringify({ source: 'gateway', name: 'n', anonymize: { strategy: 'mask', categories: ['email'], customPatterns: patterns } }),
    });
    expect(res.statusCode).toBe(202);
    expect(mocks.enqueueSnapshotDataset.mock.calls[0][1].anonymize.customPatterns).toEqual(patterns);
  });
});

describe('dataset-import plugin', () => {
  let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.createImportedDataset.mockResolvedValue({ datasetId: 'ds-1', created: 1, skipped: {}, piiFindings: 0 });
    app = await createFastifyApiTestApp(datasetImportApiPlugin, { rawJsonBody: true });
  });

  afterEach(async () => {
    await app.close();
  });

  it('answers 400 with the validator message for invalid custom patterns on import', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/dataset-import',
      headers: JSON_HEADERS,
      payload: JSON.stringify({
        content: '{}',
        format: 'openai-chat-jsonl',
        name: 'n',
        anonymize: { strategy: 'mask', categories: ['email'], customPatterns: 'nope' },
      }),
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toBe('customPatterns must be an array');
    expect(mocks.createImportedDataset).not.toHaveBeenCalled();
  });

  it('returns the remote export text when it is within the size limit', async () => {
    mocks.safeFetch.mockResolvedValue(new Response('hello', { status: 200 }));
    const res = await app.inject({ method: 'POST', url: '/api/dataset-import/fetch', headers: JSON_HEADERS, payload: JSON.stringify({ url: 'https://example.com/x' }) });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).content).toBe('hello');
  });

  it('answers 413 when the remote export body exceeds the limit', async () => {
    mocks.safeFetch.mockResolvedValue(new Response('x'.repeat(50), { status: 200 }));
    const res = await app.inject({ method: 'POST', url: '/api/dataset-import/fetch', headers: JSON_HEADERS, payload: JSON.stringify({ url: 'https://example.com/x' }) });
    expect(res.statusCode).toBe(413);
  });
});
