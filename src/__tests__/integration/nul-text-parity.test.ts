/**
 * Text holding U+0000 (NUL), on every provider.
 *
 * PostgreSQL cannot store NUL in text, and `jsonb` refuses its JSON escape `\u0000` (SQLSTATE 22P05). Documents,
 * crawled pages and model output can carry one. The Postgres provider drops it from every bound string and from the
 * JSON it writes (src/lib/utils/postgresText.ts), so the write succeeds and a later query that reads the stored JSON
 * through `json_extract` / `json_each` (`::jsonb`) does not fail on that row. SQLite and MongoDB store it unchanged.
 */

import { beforeEach, expect, it } from 'vitest';
import type { IRagChunk } from '@/lib/database';
import { describeForEachProvider, parityKindOf } from './db-parity.helper';

const NUL = '\u0000';

describeForEachProvider('Text with NUL characters', (getDb) => {
  let tenantId: string;
  const projectId = 'proj-nul';

  beforeEach(async () => {
    const slug = `nul-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const db = getDb();
    const tenant = await db.createTenant({ companyName: 'Nul Co', slug, dbName: `tenant_${slug}`, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    await db.switchToTenant(`tenant_${slug}`);
  });

  /** What the provider gives back for a string written with NUL in it. */
  const stored = (value: string) => (parityKindOf(getDb()) === 'postgres' ? value.split(NUL).join('') : value);

  it('a RAG chunk with NUL in its text, heading path and nested metadata is written and read back', async () => {
    const db = getDb();
    const documentId = `doc-${Math.random().toString(36).slice(2, 8)}`;
    const chunk: Omit<IRagChunk, '_id' | 'createdAt'> = {
      tenantId, projectId, ragModuleKey: 'kb', documentId, chunkIndex: 0, vectorId: `${documentId}-0`,
      content: `page one${NUL} text${NUL}`,
      headingPath: [`H${NUL}1`, 'H2'],
      tokenCount: 4,
      metadata: { source: `scan${NUL}.pdf`, nested: { list: [`a${NUL}b`, 1], flag: true } },
    };
    await db.bulkInsertRagChunks([chunk, { ...chunk, chunkIndex: 1, vectorId: `${documentId}-1`, content: 'plain', metadata: {} }]);

    const [first, second] = await db.findRagChunksByDocumentId(documentId);
    expect(first.content).toBe(stored(`page one${NUL} text${NUL}`));
    expect(first.headingPath).toEqual([stored(`H${NUL}1`), 'H2']);
    expect(first.metadata).toEqual({ source: stored(`scan${NUL}.pdf`), nested: { list: [stored(`a${NUL}b`), 1], flag: true } });
    expect(second.content).toBe('plain');
  });

  it('a tracing session with NUL in its metadata is stored, and a metadata filter over every session still answers', async () => {
    const db = getDb();
    const session = (sessionId: string, metadata: Record<string, string>) => ({
      sessionId, projectId, tenantId, agentName: 'Worker', status: 'in_progress', startedAt: new Date(),
      errors: [], modelsUsed: [], toolsUsed: [], eventCounts: {}, totalEvents: 0,
      totalInputTokens: 0, totalOutputTokens: 0, totalCachedInputTokens: 0, metadata,
    });
    const suffix = Math.random().toString(36).slice(2, 8);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await db.createAgentTracingSession(session(`with-nul-${suffix}`, { note: `x${NUL}y`, workspace: 'ws_nul' }) as any);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await db.createAgentTracingSession(session(`target-${suffix}`, { workspace: 'ws_target' }) as any);

    const found = await db.findAgentTracingSessionById(`with-nul-${suffix}`, projectId);
    expect(found?.metadata).toEqual({ note: stored(`x${NUL}y`), workspace: 'ws_nul' });

    // The filter reads every session's metadata (Postgres: json_extract, a jsonb cast), the one with NUL included.
    const listed = await db.listAgentTracingSessions({ metadataKey: 'workspace', metadataValue: 'ws_target' }, projectId);
    expect(listed.sessions.map((s) => s.sessionId)).toEqual([`target-${suffix}`]);
    const byNote = await db.listAgentTracingSessions({ metadataKey: 'note', metadataValue: stored(`x${NUL}y`) }, projectId);
    expect(byNote.sessions.map((s) => s.sessionId)).toEqual([`with-nul-${suffix}`]);
  });

  it('a session mark with NUL is added (a JSON list read with json_each) and found again', async () => {
    const db = getDb();
    const conversation = await db.createAgentConversation({
      tenantId, projectId, agentKey: 'support', title: 't', messages: [], metadata: {}, createdBy: 'u1',
    } as never);
    const id = String(conversation._id);
    await db.addAgentConversationRestriction(id, [`kb${NUL}a`]);
    await db.addAgentConversationRestriction(id, ['kb-b']);

    const reloaded = await db.findAgentConversationById(id);
    expect([...(reloaded?.kbRestricted ?? [])].sort()).toEqual([stored(`kb${NUL}a`), 'kb-b'].sort());
    const restricted = await db.findRestrictedAgentConversations([id]);
    expect(restricted.map((c) => String(c._id))).toEqual([id]);
  });
});
