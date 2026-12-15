/**
 * Agent Observability internal MCP provider, `list_sessions`, on the REAL providers (SQLite and MongoDB): a row of a
 * session that held passages of knowledge base documents not open to everyone is shown to a caller it was not made
 * for the way `get_session_detail` shows it: the numbers, not what was written into it (OWASP MCP10).
 *
 *  - allow: the person the session was made for (its own user, or the starter of its conversation) sees the full row;
 *    a session with no marks is listed in full to everybody (negative control of the stripping);
 *  - deny: any other caller, and a call with no person, gets the row without `metadata` and `flow`, marked
 *    `restricted: true`, with the numbers intact;
 *  - the list and the detail agree for the same caller and session;
 *  - one batched read of the page's conversations, a bounded number of access-facts reads at a time;
 *  - a read that fails restricts the row (a failure never shows more).
 * Real tracing rows and agent conversations; nothing is mocked but which provider the services talk to.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({ getDatabase: vi.fn() }));

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runWithTenantScope: async (tenantDbName: string, fn: (db: any) => unknown) => {
      const db = await hoisted.getDatabase();
      return db.runWithTenant(tenantDbName, () => fn(db));
    },
  };
});

import type { DatabaseProvider } from '@/lib/database';
import { AgentTracingService } from '@/lib/services/agentTracing';
import { agentObservabilityProvider } from '@/lib/services/mcp/internal/agentObservabilityProvider';
import { describeForEachProvider } from './db-parity.helper';

const PROJECT = 'proj-1';
const KB_TAG = `${PROJECT}:kb-secret`;
const DEVICE_TAG = 'device:cowork';
const FLOW_META = { flowId: 'flow-1', flowName: 'Flow One' };

interface Row {
  sessionId: string;
  threadId?: string | null;
  agentName: string;
  status: string;
  totalEvents: number;
  totalTokens: number;
  metadata?: Record<string, unknown>;
  flow?: { id: string; name?: string };
  restricted?: true;
}

describeForEachProvider('Agent Observability list_sessions and restricted sessions', (getDb) => {
  let db: DatabaseProvider;
  let dbName: string;
  let tenantId: string;
  let seq = 0;
  let restrictedThread: string;
  let plainThread: string;

  const inTenant = <T>(fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  async function addSession(sessionId: string, extra: Record<string, unknown> = {}): Promise<void> {
    seq += 1;
    await inTenant(() => db.createAgentTracingSession({
      sessionId,
      projectId: PROJECT,
      tenantId,
      agentName: `Agent ${sessionId}`,
      status: 'success',
      startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)),
      errors: [{ message: `ERROR-TEXT-${sessionId}` }],
      modelsUsed: [],
      toolsUsed: [],
      eventCounts: {},
      totalEvents: 3,
      totalInputTokens: 40,
      totalOutputTokens: 2,
      totalCachedInputTokens: 0,
      ...extra,
    } as never));
  }

  beforeEach(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    const slug = `p4obs-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'P4 Observability', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);

    // Two agent conversations: one that drew on a restricted knowledge base (started by ann), one that did not (bob).
    const restricted = await inTenant(() => db.createAgentConversation({
      tenantId, projectId: PROJECT, agentKey: 'bot', title: 'restricted', messages: [], createdBy: 'ann', metadata: { source: 'api' },
    } as never));
    restrictedThread = String(restricted._id);
    await inTenant(() => db.addAgentConversationRestriction(restrictedThread, [KB_TAG]));
    const plain = await inTenant(() => db.createAgentConversation({
      tenantId, projectId: PROJECT, agentKey: 'bot', title: 'plain', messages: [], createdBy: 'bob', metadata: { source: 'api' },
    } as never));
    plainThread = String(plain._id);

    // s-open: nothing restricted. The others hold what a caller who was not there must not read.
    await addSession('s-open', { threadId: plainThread, userId: 'bob', metadata: { team: 'blue', ...FLOW_META } });
    await addSession('s-own-mark', { userId: 'ann', kbRestricted: [KB_TAG], metadata: { note: 'OWN-MARK-NOTE', ...FLOW_META } });
    await addSession('s-thread-mark', { threadId: restrictedThread, userId: 'ann', metadata: { note: 'THREAD-MARK-NOTE', ...FLOW_META } });
    await addSession('s-thread-asker', { threadId: restrictedThread, userId: 'zed', metadata: { note: 'ASKER-NOTE' } });
    await addSession('s-device', { userId: 'ann', kbRestricted: [DEVICE_TAG], metadata: { note: 'DEVICE-NOTE' } });
  });

  const ctxFor = (userId?: string) => ({
    tenantDbName: dbName,
    tenantId,
    projectId: PROJECT,
    ...(userId ? { identity: { userId } } : {}),
  });
  const run = (tool: string, args: Record<string, unknown>, userId?: string) =>
    agentObservabilityProvider.execute(ctxFor(userId), 'project', {}, tool, args);
  async function list(userId?: string, limit = 100): Promise<Record<string, Row>> {
    const page = await run('list_sessions', { limit }, userId) as { sessions: Row[]; total: number };
    return Object.fromEntries(page.sessions.map((row) => [row.sessionId, row]));
  }

  /** What a restricted row still tells a caller: the numbers. */
  const NUMBERS = { status: 'success', totalEvents: 3, totalTokens: 42 };

  describe('allow: the person the session was made for, and sessions with no marks', () => {
    it('lists every row in full to the session user (own mark, mark of the conversation, device content)', async () => {
      const rows = await list('ann');
      for (const id of ['s-own-mark', 's-thread-mark', 's-device']) {
        expect(rows[id].restricted, id).toBeUndefined();
        expect(rows[id].metadata, id).toBeDefined();
      }
      expect(rows['s-own-mark'].metadata).toMatchObject({ note: 'OWN-MARK-NOTE' });
      expect(rows['s-own-mark'].flow).toMatchObject({ id: 'flow-1', name: 'Flow One' });
      expect(rows['s-thread-mark'].metadata).toMatchObject({ note: 'THREAD-MARK-NOTE' });
    });

    it('lists the session of a conversation to the person who started that conversation', async () => {
      // s-thread-asker was recorded for user "zed", but its conversation was started by ann: she is one of its askers.
      const asAnn = await list('ann');
      expect(asAnn['s-thread-asker'].restricted).toBeUndefined();
      expect(asAnn['s-thread-asker'].metadata).toMatchObject({ note: 'ASKER-NOTE' });
      // and zed, the recorded user of that session, is one as well
      const asZed = await list('zed');
      expect(asZed['s-thread-asker'].restricted).toBeUndefined();
      expect(asZed['s-thread-asker'].metadata).toMatchObject({ note: 'ASKER-NOTE' });
    });

    it('lists a session with no marks in full to everybody, a call with no person included (negative control)', async () => {
      for (const caller of [undefined, 'bob', 'ann', 'mallory']) {
        const rows = await list(caller);
        expect(rows['s-open'].restricted, String(caller)).toBeUndefined();
        expect(rows['s-open'].metadata, String(caller)).toMatchObject({ team: 'blue', flowId: 'flow-1' });
        expect(rows['s-open'].flow, String(caller)).toMatchObject({ id: 'flow-1' });
      }
    });
  });

  describe('deny: every other caller gets the numbers only', () => {
    it.each([['another person', 'mallory'], ['a call with no person', undefined]])('%s', async (_label, caller) => {
      const rows = await list(caller);
      for (const id of ['s-own-mark', 's-thread-mark', 's-thread-asker', 's-device']) {
        expect(rows[id], id).toMatchObject({ restricted: true, ...NUMBERS });
        expect(rows[id].metadata, id).toBeUndefined();
        expect(rows[id].flow, id).toBeUndefined();
        // what the row still says about the session: who it ran for and when, nothing written into it
        expect(rows[id].agentName).toBe(`Agent ${id}`);
      }
      const text = JSON.stringify(rows);
      for (const secret of ['OWN-MARK-NOTE', 'THREAD-MARK-NOTE', 'ASKER-NOTE', 'DEVICE-NOTE', 'ERROR-TEXT-']) {
        expect(text, secret).not.toContain(secret);
      }
    });

    it('does not let a person who started another conversation read this one', async () => {
      // bob started the plain conversation, not the restricted one; he is not one of s-thread-mark's askers
      const rows = await list('bob');
      expect(rows['s-thread-mark']).toMatchObject({ restricted: true, ...NUMBERS });
      expect(rows['s-thread-mark'].metadata).toBeUndefined();
      expect(rows['s-own-mark'].restricted).toBe(true);
    });

    it('keeps the page total and the paging as they were', async () => {
      const page = await run('list_sessions', { limit: 2 }, 'mallory') as { sessions: Row[]; total: number };
      expect(page.sessions).toHaveLength(2);
      expect(page.total).toBe(5);
    });
  });

  describe('the list and the detail answer the same', () => {
    it.each([['ann'], ['bob'], ['mallory'], [undefined]])('for the caller %s', async (caller) => {
      const rows = await list(caller);
      for (const id of Object.keys(rows)) {
        const detail = await run('get_session_detail', { sessionId: id }, caller) as { restricted?: true; session: { metadata?: unknown } };
        expect(rows[id].restricted, `${id} as ${String(caller)}`).toBe(detail.restricted);
        // the detail withholds the metadata exactly where the list does
        expect(rows[id].metadata === undefined, `${id} as ${String(caller)}`).toBe(detail.session.metadata === undefined);
      }
    });
  });

  describe('how the page is read', () => {
    it('reads the conversations of the whole page in ONE batched call', async () => {
      const batched = vi.spyOn(db, 'findRestrictedAgentConversations');
      await list('mallory');
      expect(batched).toHaveBeenCalledTimes(1);
      const ids = batched.mock.calls[0][0];
      expect([...ids].sort()).toEqual([plainThread, restrictedThread].sort());
      batched.mockRestore();
    });

    it('reads the access facts of at most 8 rows at the same time', async () => {
      for (let i = 0; i < 24; i += 1) await addSession(`s-bulk-${i}`, { userId: 'bob' });
      const original = AgentTracingService.getSessionAccessFacts.bind(AgentTracingService);
      let inFlight = 0;
      let peak = 0;
      const spy = vi.spyOn(AgentTracingService, 'getSessionAccessFacts').mockImplementation(async (...args) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        try {
          return await original(...args);
        } finally {
          inFlight -= 1;
        }
      });
      try {
        const rows = await list('mallory');
        expect(Object.keys(rows)).toHaveLength(29);
        expect(spy).toHaveBeenCalledTimes(29);
        expect(peak).toBeGreaterThan(1);
        expect(peak).toBeLessThanOrEqual(8);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('a read that fails restricts the row', () => {
    it('hides the row whose access facts could not be read, and only that row', async () => {
      const original = AgentTracingService.getSessionAccessFacts.bind(AgentTracingService);
      const spy = vi.spyOn(AgentTracingService, 'getSessionAccessFacts').mockImplementation(async (...args) => {
        if (args[2] === 's-open') throw new Error('store unavailable');
        return original(...args);
      });
      try {
        const rows = await list('mallory');
        expect(rows['s-open']).toMatchObject({ restricted: true, ...NUMBERS });
        expect(rows['s-open'].metadata).toBeUndefined();
        // the failure did not spill onto the other rows: they are decided as before
        expect(rows['s-own-mark'].restricted).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });

    it('treats every conversation of the page as marked when the marks could not be read', async () => {
      const spy = vi.spyOn(db, 'findRestrictedAgentConversations').mockRejectedValue(new Error('store unavailable'));
      try {
        // s-open is not marked, but with the marks unreadable a caller it was not made for does not get it in full
        const asMallory = await list('mallory');
        expect(asMallory['s-open']).toMatchObject({ restricted: true, ...NUMBERS });
        expect(asMallory['s-open'].metadata).toBeUndefined();
        // the person it was made for still does (the session record names bob), and so does ann her own sessions
        const asBob = await list('bob');
        expect(asBob['s-open'].restricted).toBeUndefined();
        const asAnn = await list('ann');
        expect(asAnn['s-own-mark'].restricted).toBeUndefined();
        // ...but not the session of a conversation she started and the session record does not name her for
        expect(asAnn['s-thread-asker']).toMatchObject({ restricted: true });
      } finally {
        spy.mockRestore();
      }
    });
  });

  it('answers an empty list without reading any conversation', async () => {
    const batched = vi.spyOn(db, 'findRestrictedAgentConversations');
    const page = await run('list_sessions', { agent: 'no such agent anywhere' }, 'mallory') as { sessions: Row[]; total: number };
    expect(page).toEqual({ sessions: [], total: 0 });
    expect(batched).not.toHaveBeenCalled();
    batched.mockRestore();
  });
});
