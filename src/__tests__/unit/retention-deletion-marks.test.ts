/**
 * How far retention has deleted (retention/deletionMarks.ts): recorded per class and scope before each delete, never
 * lowered, and read per project or for the whole tenant.
 */
import { describe, expect, it } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import {
  classDeletedThrough,
  entityDeletedThrough,
  recordDeletionsAhead,
  recordEntityDeletionAhead,
  type DeletionAhead,
} from '@/lib/retention/deletionMarks';

const DAY = 86_400_000;
const NOW = new Date('2026-11-15T12:00:00.000Z');
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const iso = (ms: number | null | undefined) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

function memoryStore() {
  const docs = new Map<string, Record<string, unknown>>();
  let puts = 0;
  const db = {
    iamDocGet: async (_collection: string, id: string) => {
      const data = docs.get(id);
      return data ? { id, data: JSON.parse(JSON.stringify(data)), updatedAt: NOW } : null;
    },
    iamDocPut: async (_collection: string, id: string, data: Record<string, unknown>) => {
      puts += 1;
      docs.set(id, JSON.parse(JSON.stringify(data)));
      return { id, data, updatedAt: NOW };
    },
  } as unknown as Pick<DatabaseProvider, 'iamDocGet' | 'iamDocPut'>;
  return { db, docs, puts: () => puts };
}

const telemetry = (before: Date, scope: DeletionAhead['scope'] = {}): DeletionAhead => ({ class: 'telemetry', before, scope });

describe('recordDeletionsAhead / classDeletedThrough', () => {
  it('keeps the furthest cut-off per scope and reads the marks that cover a project', async () => {
    const { db } = memoryStore();
    await recordDeletionsAhead(db, [
      telemetry(ago(30), { projectNotIn: ['long', 'short'] }),
      telemetry(ago(365), { projectIn: ['long'] }),
      telemetry(ago(10), { projectIn: ['short'] }),
    ]);

    expect(iso(await classDeletedThrough(db, 'telemetry', 'other'))).toBe(ago(30).toISOString());
    expect(iso(await classDeletedThrough(db, 'telemetry', 'long'))).toBe(ago(365).toISOString());
    expect(iso(await classDeletedThrough(db, 'telemetry', 'short'))).toBe(ago(10).toISOString());
    // The whole tenant: the furthest of any scope.
    expect(iso(await classDeletedThrough(db, 'telemetry'))).toBe(ago(10).toISOString());
    expect(await classDeletedThrough(db, 'trace', 'other')).toBeNull();
  });

  it('never lowers a mark: a longer duration later leaves it where the shorter one got', async () => {
    const { db, puts } = memoryStore();
    await recordDeletionsAhead(db, [telemetry(ago(30))]);
    await recordDeletionsAhead(db, [telemetry(ago(90))]);
    expect(iso(await classDeletedThrough(db, 'telemetry', 'p'))).toBe(ago(30).toISOString());
    // Nothing changed: nothing written.
    expect(puts()).toBe(1);

    await recordDeletionsAhead(db, [telemetry(ago(29))]);
    expect(iso(await classDeletedThrough(db, 'telemetry', 'p'))).toBe(ago(29).toISOString());
  });

  it('keeps a project an override no longer excludes covered by the scope that deleted it', async () => {
    const { db } = memoryStore();
    // `short` had its own 10 days; the rest of the tenant 90.
    await recordDeletionsAhead(db, [telemetry(ago(90), { projectNotIn: ['short'] }), telemetry(ago(10), { projectIn: ['short'] })]);
    // The override is removed: the next sweep deletes everything at 90 days.
    await recordDeletionsAhead(db, [telemetry(ago(90))]);
    expect(iso(await classDeletedThrough(db, 'telemetry', 'short'))).toBe(ago(10).toISOString());
    expect(iso(await classDeletedThrough(db, 'telemetry', 'other'))).toBe(ago(90).toISOString());
  });

  it('keeps one entry per set of excluded projects, and drops the ones another mark covers', async () => {
    const { db, docs } = memoryStore();
    await recordDeletionsAhead(db, [telemetry(ago(60), { projectNotIn: ['a', 'b'] })]);
    await recordDeletionsAhead(db, [telemetry(ago(50), { projectNotIn: ['b'] })]);
    // `a` is no longer excluded and was deleted to 50 days with the rest; `b` to neither.
    expect(iso(await classDeletedThrough(db, 'telemetry', 'a'))).toBe(ago(50).toISOString());
    expect(await classDeletedThrough(db, 'telemetry', 'b')).toBeNull();
    // {except: [a, b], 60 d} covers fewer rows, less far, than {except: [b], 50 d}: dropped.
    const classes = docs.get('deleted-through')?.classes as Record<string, { rest?: unknown[] }>;
    expect(classes.telemetry.rest).toEqual([{ before: ago(50).toISOString(), except: ['b'] }]);

    await recordDeletionsAhead(db, [telemetry(ago(40))]);
    // The tenant-wide mark covers every project further than the rest entry: dropped too.
    expect((docs.get('deleted-through')?.classes as Record<string, { rest?: unknown[] }>).telemetry.rest).toBeUndefined();
    expect(iso(await classDeletedThrough(db, 'telemetry', 'b'))).toBe(ago(40).toISOString());
  });

  it('skips a delete held to the epoch (it deletes nothing) and reads an unreadable document as no mark', async () => {
    const { db, docs, puts } = memoryStore();
    await recordDeletionsAhead(db, [{ class: 'trace', before: new Date(0), scope: {} }]);
    expect(puts()).toBe(0);
    docs.set('deleted-through', { classes: { trace: { all: 'not a date', rest: 'x', projects: { p: 7 } } } });
    expect(await classDeletedThrough(db, 'trace', 'p')).toBeNull();
    await recordDeletionsAhead(db, [{ class: 'trace', before: ago(30), scope: {} }]);
    expect(iso(await classDeletedThrough(db, 'trace', 'p'))).toBe(ago(30).toISOString());
  });

  it('throws when the marks cannot be saved, so the caller deletes nothing', async () => {
    const db = {
      iamDocGet: async () => null,
      iamDocPut: async () => {
        throw new Error('store down');
      },
    } as unknown as Pick<DatabaseProvider, 'iamDocGet' | 'iamDocPut'>;
    await expect(recordDeletionsAhead(db, [telemetry(ago(30))])).rejects.toThrow('store down');
  });
});

describe('recordEntityDeletionAhead / entityDeletedThrough', () => {
  it('keeps the furthest cut-off per entity in its own document', async () => {
    const { db, docs } = memoryStore();
    await recordEntityDeletionAhead(db, 'appgw:g1', ago(30));
    await recordEntityDeletionAhead(db, 'appgw:g1', ago(90));
    await recordEntityDeletionAhead(db, 'appgw:g2', ago(7));
    const marks = await entityDeletedThrough(db, ['appgw:g1', 'appgw:g2', 'appgw:g3']);
    expect(iso(marks.get('appgw:g1'))).toBe(ago(30).toISOString());
    expect(iso(marks.get('appgw:g2'))).toBe(ago(7).toISOString());
    expect(marks.has('appgw:g3')).toBe(false);
    expect(docs.has('deleted-through')).toBe(false);
  });
});
