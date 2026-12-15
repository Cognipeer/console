/**
 * The write path of a mixin whose collection its first write creates ensures the
 * manifest's indexes (ensureTenantCollectionIndexes): once per tenant DB, a
 * required failure is retried after TENANT_COLLECTION_RETRY_MS (right away when
 * the client was not connected yet), a best-effort one is not.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Db } from 'mongodb';
import {
  ensureTenantCollectionIndexes,
  ensureTenantCollectionsIndexes,
  requireTenantCollectionIndexes,
  TENANT_COLLECTION_RETRY_MS,
  TENANT_DB_INDEXES,
} from '@/lib/database/mongodb/indexManifest';

function fakeDb(databaseName: string, failing: (name: string | undefined) => boolean = () => false, message = 'rejected') {
  const created: Array<{ coll: string; name?: string }> = [];
  const db = {
    databaseName,
    collection: (coll: string) => ({
      createIndex: async (_key: unknown, options: { name?: string }) => {
        created.push({ coll, name: options.name });
        if (failing(options.name)) throw new Error(message);
        return options.name ?? 'unnamed';
      },
    }),
  } as unknown as Db;
  return { db, created };
}

/** Like MongoDB: one index per key pattern, so a second one under another name is refused. */
function onePerKeyPatternDb(databaseName: string) {
  const byPattern = new Map<string, string | undefined>();
  const created: string[] = [];
  const db = {
    databaseName,
    collection: (coll: string) => ({
      createIndex: async (key: unknown, options: { name?: string }) => {
        created.push(`${coll}.${options.name}`);
        const pattern = `${coll}:${JSON.stringify(key)}`;
        if (byPattern.has(pattern) && byPattern.get(pattern) !== options.name) {
          throw new Error(`Index already exists with a different name: ${byPattern.get(pattern)}`);
        }
        byPattern.set(pattern, options.name);
        return options.name ?? 'unnamed';
      },
    }),
  } as unknown as Db;
  return { db, created };
}

/** Runs `fn` with only Date faked, so `later()` moves the clock past the retry interval. */
async function withClock(fn: (later: () => void) => Promise<void>): Promise<void> {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    await fn(() => vi.setSystemTime(Date.now() + TENANT_COLLECTION_RETRY_MS));
  } finally {
    vi.useRealTimers();
  }
}

let seq = 0;
const freshDb = () => `write_path_${Date.now()}_${seq++}`;

describe('ensureTenantCollectionIndexes', () => {
  it('creates every manifest index of the collection once per tenant database', async () => {
    const fake = fakeDb(freshDb());
    await ensureTenantCollectionIndexes(fake.db, 'webhook_deliveries');
    await ensureTenantCollectionIndexes(fake.db, 'webhook_deliveries');
    expect(fake.created.map((c) => c.name).sort()).toEqual(TENANT_DB_INDEXES.webhook_deliveries.map((d) => d.options.name).sort());
  });

  it('retries a collection whose required index failed once the retry interval has passed, not on every write', async () => {
    await withClock(async (later) => {
      let reject = true;
      const fake = fakeDb(freshDb(), (name) => reject && name === 'idx_status_nextAttemptAt');
      await ensureTenantCollectionIndexes(fake.db, 'webhook_deliveries');
      const first = fake.created.length;
      reject = false;
      await ensureTenantCollectionIndexes(fake.db, 'webhook_deliveries');
      expect(fake.created.length).toBe(first);
      later();
      await ensureTenantCollectionIndexes(fake.db, 'webhook_deliveries');
      expect(fake.created.length).toBe(first * 2);
      later();
      await ensureTenantCollectionIndexes(fake.db, 'webhook_deliveries');
      expect(fake.created.length).toBe(first * 2);
    });
  });

  it('retries on the next write when the client was not connected yet', async () => {
    let connected = false;
    const fake = fakeDb(freshDb(), () => !connected, 'MongoNotConnectedError: Client must be connected before running operations');
    await ensureTenantCollectionIndexes(fake.db, 'webhook_deliveries');
    const first = fake.created.length;
    connected = true;
    await ensureTenantCollectionIndexes(fake.db, 'webhook_deliveries');
    expect(fake.created.length).toBe(first * 2);
  });

  it('memoises every collection on a backend that holds one index per key pattern', async () => {
    await withClock(async (later) => {
      for (const collection of Object.keys(TENANT_DB_INDEXES)) {
        const fake = onePerKeyPatternDb(freshDb());
        await ensureTenantCollectionIndexes(fake.db, collection);
        const first = fake.created.length;
        later();
        await ensureTenantCollectionIndexes(fake.db, collection);
        expect(fake.created.length, collection).toBe(first);
      }
    });
  });

  it('does not retry a collection whose only failure is a best-effort index', async () => {
    const fake = fakeDb(freshDb(), (name) => name === 'idx_agent_runs_active_per_conversation');
    await ensureTenantCollectionIndexes(fake.db, 'agent_runs');
    const first = fake.created.length;
    expect(first).toBe(TENANT_DB_INDEXES.agent_runs.length);
    await ensureTenantCollectionIndexes(fake.db, 'agent_runs');
    expect(fake.created.length).toBe(first);
  });

  it('never rejects, even when an index is refused', async () => {
    const fake = fakeDb(freshDb(), () => true);
    await expect(ensureTenantCollectionIndexes(fake.db, 'files')).resolves.toBeUndefined();
  });

  it('builds the plain fallback of a unique index only when the unique build is refused', async () => {
    const attempts = (refuseUnique: boolean) => {
      const tried: string[] = [];
      const db = {
        databaseName: freshDb(),
        collection: () => ({
          createIndex: async (_key: unknown, options: { name?: string; unique?: boolean }) => {
            tried.push(`${options.name}${options.unique ? ' unique' : ''}`);
            if (refuseUnique && options.unique) throw new Error('E11000 duplicate key error');
            return options.name;
          },
        }),
      } as unknown as Db;
      return { db, tried };
    };
    const clean = attempts(false);
    await ensureTenantCollectionIndexes(clean.db, 'appgw_requests');
    expect(clean.tried.filter((name) => name.startsWith('id_1'))).toEqual(['id_1 unique']);
    const dirty = attempts(true);
    await ensureTenantCollectionIndexes(dirty.db, 'appgw_requests');
    expect(dirty.tried.filter((name) => name.startsWith('id_1'))).toEqual(['id_1 unique', 'id_1']);
  });

  it('ensureTenantCollectionsIndexes covers each collection', async () => {
    const fake = fakeDb(freshDb());
    const spy = vi.spyOn(fake.db, 'collection');
    await ensureTenantCollectionsIndexes(fake.db, ['webhook_endpoints', 'webhook_deliveries']);
    expect([...new Set(fake.created.map((c) => c.coll))].sort()).toEqual(['webhook_deliveries', 'webhook_endpoints']);
    spy.mockRestore();
  });
});

describe('requireTenantCollectionIndexes', () => {
  it('rejects on every call while a required index is refused, and resolves once it is built (then memoised)', async () => {
    let refuse = true;
    const fake = fakeDb(freshDb(), (name) => refuse && name === 'uniq_prescription_schedules_project', 'E11000 duplicate key error');
    await expect(requireTenantCollectionIndexes(fake.db, 'prescription_schedules')).rejects.toThrow('E11000');
    await expect(requireTenantCollectionIndexes(fake.db, 'prescription_schedules')).rejects.toThrow('E11000');
    expect(fake.created).toHaveLength(2);
    refuse = false;
    await expect(requireTenantCollectionIndexes(fake.db, 'prescription_schedules')).resolves.toBeUndefined();
    await requireTenantCollectionIndexes(fake.db, 'prescription_schedules');
    expect(fake.created).toHaveLength(3);
  });

  it('shares one attempt between concurrent callers', async () => {
    const fake = fakeDb(freshDb(), () => true, 'E11000 duplicate key error');
    const results = await Promise.allSettled([
      requireTenantCollectionIndexes(fake.db, 'prescription_schedules'),
      requireTenantCollectionIndexes(fake.db, 'prescription_schedules'),
    ]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected']);
    expect(fake.created).toHaveLength(1);
  });
});

describe('manifest entries that were defined inline in the mixins', () => {
  it.each([
    ['agent_runs', 'idx_status_createdAt'],
    ['agent_runs', 'idx_tenant_project_agent_createdAt'],
    ['agent_run_locks', 'idx_expiresAt'],
    ['usage_daily', 'uniq_usage_daily_dims_v3'],
    ['usage_daily', 'idx_usage_daily_agent_day'],
    ['external_model_pricing', 'uniq_external_model_pricing'],
    ['models', 'uniq_model_key'],
    ['providers', 'uniq_provider_tenant_key'],
    ['agent_tracing_sessions', 'uniq_project_sessionId'],
    ['agent_tracing_events', 'idx_project_session_eventId'],
    ['agent_tracing_threads', 'idx_project_latestStatus_startedAt'],
  ])('%s has %s', (collection, name) => {
    expect(TENANT_DB_INDEXES[collection]?.some((def) => def.options.name === name)).toBe(true);
  });

  it('the indexes a backend may legitimately refuse are best-effort', () => {
    const bestEffort = Object.entries(TENANT_DB_INDEXES).flatMap(([collection, defs]) =>
      defs.filter((def) => def.bestEffort).map((def) => `${collection}.${def.options.name}`),
    );
    expect(bestEffort.sort()).toEqual([
      'agent_runs.idx_agent_runs_active_per_conversation',
      'agent_tracing_sessions.idx_project_sessionId',
      'agent_tracing_sessions.uniq_project_sessionId',
      'appgw_gateways.key_1',
      'appgw_request_content.id_1',
      'appgw_requests.id_1',
      'models.uniq_model_key',
      'oauth_state_nonces.ttl_oauth_state_nonces_expiresAt',
      'providers.uniq_provider_tenant_key',
    ]);
  });
});
