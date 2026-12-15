/**
 * This change on the real stores (SQLite and MongoDB, PostgreSQL when the parity server is set): a conversation that kept
 * its first message as its title because the title model refused the request gets its generated title once the
 * refused request is asked again plainly, and keeps the first message when the model refuses that too.
 *
 * The model is scripted like a managed GPT-6.1 on the Responses API: the tuned title request (a 40-token cap, a
 * temperature, `effort: none`) comes back as the gateway's sanitized 400; the plain one is answered.
 */
import { beforeEach, expect, it, vi } from 'vitest';
import { UpstreamRequestError } from '@/lib/providers/contracts/upstreamError';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const h = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  build: vi.fn(),
  plainAnswer: { current: 'İnternet araması' as string | null },
}));

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return { ...actual, getDatabase: h.getDatabase };
});
vi.mock('@/lib/services/models/modelService', () => ({
  getModelByKey: async (_db: string, key: string) => ({
    key, providerKey: 'platform', providerDriver: 'platform', modelId: 'gpt-6.1', category: 'llm', settings: {}, pricing: {},
  }),
}));
vi.mock('@/lib/services/agents/gatewayChatModel', () => ({ buildGatewayChatModel: h.build, isDynamicModel: () => false }));
vi.mock('@/lib/services/agents/agentSpendLimits', () => ({
  resolveAgentSpendScope: vi.fn().mockResolvedValue(undefined),
  assertAgentSpendAllowed: vi.fn().mockResolvedValue(undefined),
  agentSpendSettler: vi.fn().mockReturnValue(vi.fn()),
}));

import type { DatabaseProvider } from '@/lib/database';
import { generateAndStoreConversationTitle } from '@/lib/services/agents/conversationTitle';
import { describeForEachProvider } from './db-parity.helper';
import { createConversationWithMessages } from '../helpers/conversationMessages';

const FIRST_MESSAGE = 'Hi internet aramasınyapabilşy mi';

describeForEachProvider('a first-turn title the model refused', (getDb) => {
  let db: DatabaseProvider;
  let dbName: string;
  let tenantId: string;
  const projectId = 'proj-1';

  beforeEach(async () => {
    const slug = `title-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    dbName = `tenant_${slug}`;
    db = getDb();
    const tenant = await db.createTenant({ companyName: 'Acme', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    await db.switchToTenant(dbName);
    h.getDatabase.mockResolvedValue(db);
    h.plainAnswer.current = 'İnternet araması';
    h.build.mockReset();
    h.build.mockImplementation(async (input: { overrides?: Record<string, unknown> }) => ({
      invoke: async () => {
        if (input.overrides?.max_tokens !== undefined) throw new UpstreamRequestError('Managed model provider request failed.', 400);
        if (h.plainAnswer.current === null) throw new UpstreamRequestError('Managed model provider request failed.', 400);
        return { content: h.plainAnswer.current };
      },
    }));
  });

  /** A first exchange whose title the turn set to the first message (the turn's own fallback). */
  const answeredConversation = async () => {
    const created = await createConversationWithMessages(db, {
      tenantId, projectId, agentKey: 'daily', title: FIRST_MESSAGE, createdBy: 'u1',
      messages: [
        { role: 'user', content: FIRST_MESSAGE, timestamp: new Date() },
        { role: 'assistant', content: 'Evet, internette arayabilirim.', timestamp: new Date() },
      ],
      metadata: { source: 'portal', channel: 'portal' },
    });
    return String(created._id);
  };

  const name = (conversationId: string) => generateAndStoreConversationTitle({
    tenantDbName: dbName, tenantId, projectId, modelKey: 'platform.gpt-6.1', userId: 'u1', conversationId,
  });

  it('stores the generated title, marked generated, once the refused request is asked again plainly', async () => {
    const id = await answeredConversation();

    expect(await name(id)).toBe('İnternet araması');

    const stored = await db.findAgentConversationById(id);
    expect(stored?.title).toBe('İnternet araması');
    expect(stored?.metadata).toMatchObject({ titleSource: 'generated', source: 'portal', channel: 'portal' });
    // The tuned request, then the plain one.
    expect(h.build).toHaveBeenCalledTimes(2);
    expect(h.build.mock.calls[0][0].overrides).toEqual({ max_tokens: 40, temperature: 0.2 });
    expect(h.build.mock.calls[1][0].overrides).toEqual({});
  });

  it('keeps the first message, and leaves the title open, when the plain request is refused too', async () => {
    h.plainAnswer.current = null;
    const id = await answeredConversation();

    expect(await name(id)).toBeNull();

    const stored = await db.findAgentConversationById(id);
    expect(stored?.title).toBe(FIRST_MESSAGE);
    expect(stored?.metadata?.titleSource).toBeUndefined();
    expect(h.build).toHaveBeenCalledTimes(2);
  });
});
