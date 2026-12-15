/**
 * "The trace stays, the data goes" for traced steps, on every backend.
 *
 * The retention `content` class clears a step's `sections`, `metadata` and
 * `error`. In the same batch it keeps `sectionShells` (the sections without
 * their content) and `errorType`, and the providers read those back once the
 * content is gone. So the timeline still shows each step's kind, actor, tool,
 * tool menu and human decision, and none of the content survives.
 *
 * Two kinds of row are covered:
 * - one written by the app, which stores the kept values with the row;
 * - one without them: written before tenant migration 8, or copied from
 *   MongoDB. MongoDB never stores them before a redaction. For this row the
 *   redaction derives the kept values from the row's own content.
 *
 * Both read exactly as before until the redaction, and identically after it.
 */
import { beforeEach, expect, it } from 'vitest';

import type { DatabaseProvider, IAgentTracingEvent } from '@/lib/database';
import { REDACTED_AT_COLUMN } from '@/lib/database/provider/retentionStamp';
import { getRetentionTargets } from '@/lib/retention/targets';
import { SECTION_SHELL_PROJECTION, shellsOf } from '@/lib/shared/tracingSectionShells';
import { describeForEachProvider, parityKindOf } from './db-parity.helper';

type Row = Record<string, unknown>;
type RawHandle = {
  prepare?: (sql: string) => { all: () => Row[] };
  query?: (sql: string) => Promise<{ rows: Row[] }>;
  collection?: (name: string) => { find: (q: object) => { toArray: () => Promise<Row[]> } };
};

const SECTIONS = [
  { kind: 'message', role: 'user', label: 'Prompt', content: 'SECRET prompt text' },
  { kind: 'tool_call', tool: 'search', direction: 'input', arguments: { q: 'SECRET query' } },
  { kind: 'tool_definitions', tools: [{ name: 'search', description: 'SECRET tool doc', parameters: { type: 'object' } }, { name: 'fetch' }] },
  { kind: 'metadata', data: { approvalId: 'ap-1', decision: 'approved', decidedBy: 'user-1', note: 'SECRET note' } },
  { kind: 'message', role: 'assistant', name: { nested: 'SECRET object in a shell key' } },
];
const ERROR = { type: 'ToolTimeout', message: 'SECRET message', stack: 'SECRET stack' };
const METADATA = { prompt: 'SECRET metadata', finishReason: 'stop' };

const SHELLS = [
  { kind: 'message', role: 'user', label: 'Prompt' },
  { kind: 'tool_call', tool: 'search', direction: 'input' },
  { kind: 'tool_definitions', tools: [{ name: 'search' }, { name: 'fetch' }] },
  { kind: 'metadata', data: { approvalId: 'ap-1', decision: 'approved', decidedBy: 'user-1' } },
  { kind: 'message', role: 'assistant' },
];

const target = getRetentionTargets().find((t) => t.id === 'agent_tracing_events');
const contentFields = target?.phases.find((p) => p.class === 'content')?.fields ?? [];

it('shellsOf keeps exactly the summary fields', () => {
  expect(shellsOf(SECTIONS)).toEqual(SHELLS);
  expect(shellsOf('not sections')).toEqual([]);
  expect(contentFields.map((f) => f.field)).toEqual(['sections', 'metadata', 'error']);
});

describeForEachProvider('tracing: content redaction keeps the trace', (getDb) => {
  let db: DatabaseProvider;
  let dbName: string;
  let tenantId: string;
  let projectId: string;
  let run = 0;

  const inTenant = <T>(fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  beforeEach(async () => {
    run += 1;
    db = getDb();
    const slug = `tcr-${Date.now()}-${run}-${Math.random().toString(36).slice(2, 6)}`;
    dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'T', slug, dbName, licenseType: 'ENTERPRISE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    projectId = String((await inTenant(() => db.createProject({ tenantId, key: 'main', name: 'Main', createdBy: 'test' })))._id);
  });

  const sessionId = () => `s-${run}`;

  /** `app`: written by the app (kept values stored). `bare`: without them, as a copied or older row. */
  async function seed(): Promise<void> {
    await inTenant(async () => {
      await db.createAgentTracingSession({ sessionId: sessionId(), tenantId, projectId, agentName: 'a', status: 'error', startedAt: new Date() });
      for (const [sequence, id] of [[1, 'app'], [2, 'bare']] as const) {
        await db.createAgentTracingEvent({
          sessionId: sessionId(), tenantId, projectId, id, type: 'ai_call', status: 'error', sequence,
          timestamp: new Date(), actor: { scope: 'agent', name: 'planner' },
          sections: SECTIONS as IAgentTracingEvent['sections'], metadata: METADATA, error: ERROR,
        });
      }
      if (parityKindOf(db) !== 'mongodb') {
        const raw = (db as unknown as { getTenantDb(): { prepare(sql: string): { run(params: unknown): unknown } } }).getTenantDb();
        await raw.prepare('UPDATE agent_tracing_events SET sectionShells = NULL, errorType = NULL WHERE eventId = @id').run({ id: 'bare' });
      }
    });
  }

  const events = (projection?: Record<string, 0 | 1>) =>
    inTenant(() => db.listAgentTracingEvents(sessionId(), projectId, projection ? { projection } : undefined));

  const redact = (limit = 100) => inTenant(() => db.retentionRedactBatch(
    'agent_tracing_events',
    { timeField: 'createdAt', before: new Date(Date.now() + 60_000), projectField: 'projectId', projectIn: [projectId] },
    contentFields,
    limit,
  ));

  it('reads every step as written until the redaction', async () => {
    await seed();
    const stored = await events();
    expect(stored.map((e) => e.id)).toEqual(['app', 'bare']);
    for (const event of stored) {
      expect(event.sections).toEqual(SECTIONS);
      expect(event.error).toEqual(ERROR);
      expect(event.metadata).toEqual(METADATA);
    }
  });

  it('clears the content and keeps the shells and the error type, for rows with and without kept values', async () => {
    await seed();
    const countable = () => inTenant(() => db.retentionCountRedactable(
      'agent_tracing_events',
      { timeField: 'createdAt', before: new Date(Date.now() + 60_000) },
      contentFields,
    ));
    expect(await countable()).toBe(2);

    expect(await redact(1)).toBe(1);
    expect(await redact()).toBe(1);
    expect(await redact()).toBe(0);
    expect(await countable()).toBe(0);

    const after = await events();
    expect(after.map((e) => e.id)).toEqual(['app', 'bare']);
    for (const event of after) {
      expect(JSON.stringify(event)).not.toContain('SECRET');
      expect(event.sections).toEqual(SHELLS);
      expect(event.error).toEqual({ type: 'ToolTimeout' });
      expect(event.metadata ?? {}).toEqual({});
      // The metadata row is untouched.
      expect(event).toMatchObject({ type: 'ai_call', status: 'error', actor: { scope: 'agent', name: 'planner' } });
      expect(event).not.toHaveProperty('sectionShells');
      expect(event).not.toHaveProperty('errorType');
    }
    const single = await inTenant(() => db.findAgentTracingEventById(sessionId(), 'bare', projectId));
    expect(single?.sections).toEqual(SHELLS);
    expect(single?.error).toEqual({ type: 'ToolTimeout' });

    // The redaction stamp (../provider/retentionStamp) is written in the same update as the kept values.
    const stored = await inTenant(async () => {
      const handle = (db as unknown as { getTenantDb(): RawHandle }).getTenantDb();
      const kind = parityKindOf(db) ?? 'sqlite';
      const rows = kind === 'mongodb'
        ? await handle.collection!('agent_tracing_events').find({}).toArray()
        : kind === 'sqlite'
          ? handle.prepare!('SELECT * FROM agent_tracing_events').all()
          : (await handle.query!('SELECT * FROM "agent_tracing_events"')).rows;
      return rows.filter((row) => row.sessionId === sessionId());
    });
    expect(stored).toHaveLength(2);
    for (const row of stored) expect(row[REDACTED_AT_COLUMN], String(row.eventId ?? row.id)).toBeTruthy();
  });

  it('the timeline read (summary projection) shows the same shells before and after', async () => {
    await seed();
    const projection = { id: 1, sequence: 1, type: 1, status: 1, actor: 1, ...SECTION_SHELL_PROJECTION } as Record<string, 0 | 1>;
    const shellsIn = (list: IAgentTracingEvent[]) => list.map((e) => shellsOf(e.sections));

    const before = await events(projection);
    await redact();
    const after = await events(projection);

    expect(shellsIn(before)).toEqual([SHELLS, SHELLS]);
    expect(shellsIn(after)).toEqual([SHELLS, SHELLS]);
  });

  it('a nested projection reads a redacted step as it read the stored one', async () => {
    await seed();
    const kinds = { id: 1, 'sections.kind': 1 } as Record<string, 0 | 1>;
    const errorType = { id: 1, 'error.type': 1 } as Record<string, 0 | 1>;
    const decision = { id: 1, 'sections.data.decision': 1 } as Record<string, 0 | 1>;
    const noData = { 'sections.data': 0, metadata: 0 } as Record<string, 0 | 1>;

    // `_id: 1` in an exclusion projection (MongoDB's `_id` exception): still an exclusion, and a valid read.
    const exclusionWithId = { _id: 1, 'sections.kind': 0 } as Record<string, 0 | 1>;
    // A path below a scalar: MongoDB leaves the scalar out (`error: {}`, `sections: [{}, ...]`).
    const pastScalar = { id: 1, 'error.type.code': 1, 'sections.kind.name': 1 } as Record<string, 0 | 1>;

    const read = async () => ({
      kinds: await events(kinds),
      errorType: await events(errorType),
      decision: await events(decision),
      exclusionWithId: await events(exclusionWithId),
      pastScalar: await events(pastScalar),
    });
    const before = await read();
    await redact();
    const after = await read();

    // Every provider: the part the projection asks for is the same before and after.
    const kindsOf = (list: IAgentTracingEvent[]) => list.map((e) => (e.sections ?? []).map((s) => (s as { kind?: string }).kind));
    expect(kindsOf(after.kinds)).toEqual(kindsOf(before.kinds));
    expect(after.errorType.map((e) => e.error?.type)).toEqual(['ToolTimeout', 'ToolTimeout']);
    expect(after.errorType.map((e) => e.error?.type)).toEqual(before.errorType.map((e) => e.error?.type));
    expect(after.exclusionWithId.map((e) => e.id)).toEqual(['app', 'bare']);
    for (const event of Object.values(after).flat()) {
      expect(event).not.toHaveProperty('sectionShells');
      expect(event).not.toHaveProperty('errorType');
    }
    const excluded = await events(noData);
    expect(excluded.map((e) => e.sections?.length)).toEqual([SHELLS.length, SHELLS.length]);

    // MongoDB applies the projection itself (the SQL providers return whole steps): the rebuilt shells and error
    // are cut the same way, nothing extra.
    if (parityKindOf(db) === 'mongodb') {
      expect(after.kinds).toEqual(before.kinds);
      expect(after.errorType).toEqual(before.errorType);
      expect(after.decision).toEqual(before.decision);
      expect(excluded.every((e) => (e.sections ?? []).every((s) => !('data' in (s as object))))).toBe(true);

      const withoutKind = SHELLS.map((shell) => Object.fromEntries(Object.entries(shell).filter(([key]) => key !== 'kind')));
      for (const event of after.exclusionWithId) {
        expect(event.sections).toEqual(withoutKind);
        expect(event.error).toEqual({ type: 'ToolTimeout' });
      }
      expect(before.exclusionWithId.every((e) => (e.sections ?? []).every((s) => !('kind' in (s as object))))).toBe(true);

      expect(before.pastScalar.map((e) => [e.error, e.sections])).toEqual([
        [{}, SECTIONS.map(() => ({}))],
        [{}, SECTIONS.map(() => ({}))],
      ]);
      expect(after.pastScalar).toEqual(before.pastScalar);
    }
  });

  it('an update of a redacted step returns the step as reads show it', async () => {
    await seed();
    await redact();
    for (const patch of [{ finishReason: 'stop' }, {}] as const) {
      for (const id of ['app', 'bare']) {
        const updated = await inTenant(() => db.updateAgentTracingEvent(sessionId(), id, patch, projectId));
        expect(updated?.sections).toEqual(SHELLS);
        expect(updated?.error).toEqual({ type: 'ToolTimeout' });
        expect(updated).not.toHaveProperty('sectionShells');
        expect(updated).not.toHaveProperty('errorType');
        expect(JSON.stringify(updated)).not.toContain('SECRET');
      }
    }
  });

  it('a project outside the filter keeps its content', async () => {
    await seed();
    const n = await inTenant(() => db.retentionRedactBatch(
      'agent_tracing_events',
      { timeField: 'createdAt', before: new Date(Date.now() + 60_000), projectField: 'projectId', projectIn: ['another-project'] },
      contentFields,
      100,
    ));
    expect(n).toBe(0);
    expect((await events()).every((e) => JSON.stringify(e.sections) === JSON.stringify(SECTIONS))).toBe(true);
  });
});
