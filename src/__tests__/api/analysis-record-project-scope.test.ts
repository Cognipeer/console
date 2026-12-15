/**
 * Analysis conversations and definitions addressed by id answer only inside their own project: a record of
 * another project is a 404 and is neither read, changed nor deleted. A record stored without a project stays
 * reachable (as for runs). The service layer is mocked; the HTTP contract is what is covered.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockDb } from '../helpers/db.mock';

const h = vi.hoisted(() => ({
  db: null as unknown as ReturnType<typeof createMockDb>,
  getDefinition: vi.fn(),
  updateDefinition: vi.fn(),
  deleteDefinition: vi.fn(),
  getConversation: vi.fn(),
  deleteConversation: vi.fn(),
  requireProjectContextForRequest: vi.fn(),
  sessionListScope: vi.fn(),
}));

vi.mock('@/server/api/fastify-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/api/fastify-utils')>();
  return { ...actual, requireProjectContextForRequest: h.requireProjectContextForRequest };
});
vi.mock('@/lib/database', () => ({
  getDatabase: vi.fn(async () => h.db),
  runWithTenantScope: vi.fn(async (_name: string, fn: (db: unknown) => unknown) => fn(h.db)),
}));
vi.mock('@/lib/core/lifecycle', () => ({ isShuttingDown: vi.fn().mockReturnValue(false) }));
vi.mock('@/lib/services/analysis/service', () => ({
  createDefinition: vi.fn(),
  getDefinition: h.getDefinition,
  updateDefinition: h.updateDefinition,
  deleteDefinition: h.deleteDefinition,
  deleteConversation: h.deleteConversation,
  getConversation: h.getConversation,
  getRun: vi.fn(),
  ingestConversations: vi.fn(),
  listConversations: vi.fn(),
  listDefinitions: vi.fn(),
  listRuns: vi.fn(),
}));
vi.mock('@/lib/services/analysis/results', () => ({
  AnalysisReviewError: class extends Error {},
  estimateRun: vi.fn(),
  getCalibration: vi.fn(),
  getResultDetail: vi.fn(),
  listAgentSessionRows: vi.fn(),
  listResults: vi.fn(),
  saveResultReview: vi.fn(),
  visibleRunItems: vi.fn(),
}));
vi.mock('@/lib/services/analysis/analysisRunJob', () => ({ enqueueDefinitionRun: vi.fn() }));
vi.mock('@/server/api/plugins/agent-session-access', () => ({
  sessionListScope: h.sessionListScope,
  SESSION_RESTRICTED_MESSAGE: 'restricted',
}));
vi.mock('@/lib/services/agents', () => ({ getAgentByKey: vi.fn() }));
vi.mock('@/lib/services/models/modelService', () => ({ getModelByKey: vi.fn() }));
vi.mock('@/lib/services/evaluation/service', () => ({ getDataset: vi.fn() }));

import { analysisApiPlugin } from '@/server/api/plugins/analysis';
import { createFastifyApiTestApp } from '../helpers/fastify-api';

const headers = {
  'x-license-type': 'ENTERPRISE',
  'x-tenant-db-name': 'tenant_acme',
  'x-tenant-id': 'tenant-1',
  'x-tenant-slug': 'acme',
  'x-user-email': 'ada@acme.test',
  'x-user-id': 'user-1',
  'x-user-role': 'owner',
  'content-type': 'application/json',
};
const SESSION = { tenantDbName: 'tenant_acme', tenantId: 'tenant-1', userId: 'user-1' };

const record = (projectId?: string) => ({
  id: 'rec-1', key: 'k', name: 'N', fieldSet: [{ key: 'a', type: 'string' }], source: { kind: 'conversations' },
  ...(projectId ? { projectId } : {}),
});

describe('analysis records by id are project-scoped', () => {
  let app: Awaited<ReturnType<typeof createFastifyApiTestApp>>;
  const send = (method: 'GET' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({
      method,
      url,
      headers: payload !== undefined ? headers : { ...headers, 'content-type': undefined as unknown as string },
      ...(payload !== undefined ? { payload: JSON.stringify(payload) } : {}),
    });

  beforeEach(async () => {
    vi.clearAllMocks();
    h.db = createMockDb();
    h.db.findUserById.mockResolvedValue({ _id: 'user-1', role: 'owner', tenantId: 'tenant-1' } as never);
    h.requireProjectContextForRequest.mockResolvedValue({ projectId: 'proj-1', session: SESSION });
    h.sessionListScope.mockResolvedValue({ userId: 'user-1' });
    h.updateDefinition.mockImplementation(async () => record('proj-1'));
    h.deleteDefinition.mockResolvedValue(true);
    h.deleteConversation.mockResolvedValue(true);
    app = await createFastifyApiTestApp(analysisApiPlugin);
  });

  describe('of another project', () => {
    beforeEach(() => {
      h.getDefinition.mockResolvedValue(record('proj-2'));
      h.getConversation.mockResolvedValue(record('proj-2'));
    });

    it('definition GET is a 404', async () => {
      expect((await send('GET', '/api/analysis/definitions/rec-1')).statusCode).toBe(404);
    });
    it('definition PATCH is a 404 and changes nothing', async () => {
      expect((await send('PATCH', '/api/analysis/definitions/rec-1', { name: 'x' })).statusCode).toBe(404);
      expect(h.updateDefinition).not.toHaveBeenCalled();
    });
    it('definition DELETE is a 404 and deletes nothing', async () => {
      expect((await send('DELETE', '/api/analysis/definitions/rec-1')).statusCode).toBe(404);
      expect(h.deleteDefinition).not.toHaveBeenCalled();
    });
    it('conversation GET is a 404', async () => {
      expect((await send('GET', '/api/analysis/conversations/rec-1')).statusCode).toBe(404);
    });
    it('conversation DELETE is a 404 and deletes nothing', async () => {
      expect((await send('DELETE', '/api/analysis/conversations/rec-1')).statusCode).toBe(404);
      expect(h.deleteConversation).not.toHaveBeenCalled();
    });
  });

  describe('of the active project', () => {
    beforeEach(() => {
      h.getDefinition.mockResolvedValue(record('proj-1'));
      h.getConversation.mockResolvedValue(record('proj-1'));
    });

    it('is readable, changeable and deletable', async () => {
      expect((await send('GET', '/api/analysis/definitions/rec-1')).statusCode).toBe(200);
      expect((await send('PATCH', '/api/analysis/definitions/rec-1', { name: 'x' })).statusCode).toBe(200);
      expect((await send('DELETE', '/api/analysis/definitions/rec-1')).statusCode).toBe(200);
      expect((await send('GET', '/api/analysis/conversations/rec-1')).statusCode).toBe(200);
      expect((await send('DELETE', '/api/analysis/conversations/rec-1')).statusCode).toBe(200);
    });
  });

  it('a record stored without a project stays reachable', async () => {
    h.getConversation.mockResolvedValue(record(undefined));
    expect((await send('GET', '/api/analysis/conversations/rec-1')).statusCode).toBe(200);
  });
});
