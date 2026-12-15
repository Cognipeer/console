/**
 * The message store migration at boot (src/lib/services/agents/conversationStoreBootMigration.ts): which tenants it
 * migrates, that one node migrates under a renewed cluster lock while another waits and then migrates only what is left
 * (nothing after a node that finished, the rest after a node that died), that a node that loses the lock stops after its
 * tenant and goes back to taking the lock or waiting for it (at most three times a boot), that the switch turns it into
 * a warning, that a tenant left unfinished (`held`, each reason) is a warning and a tenant that throws is an error, and
 * that neither stops the boot. The migration itself is tested on every provider in conversation-message-store-parity.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeTenant { slug: string; dbName: string; lifecycleStatus?: string; inline?: boolean; rotation?: boolean }

const h = vi.hoisted(() => ({
  tenants: [] as FakeTenant[],
  enabled: true,
  /** The cluster lock: token and expiry (ms), as a cache provider keeps it. */
  locks: new Map<string, { token: string; expiresAt: number }>(),
  lockCalls: [] as string[],
  tokens: 0,
  /** How a renewal answers: as the cache would, with an error, or never. */
  renewal: 'answers' as 'answers' | 'fails' | 'hangs',
  migrated: [] as string[],
  /** The `fenceWaitMs` each migration was asked for. */
  fenceWaits: [] as Array<number | undefined>,
  migrate: (async () => ({})) as (dbName: string) => Promise<unknown>,
  logs: [] as Array<{ level: string; message: string; meta?: Record<string, unknown> }>,
  checkFails: new Set<string>(),
}));

const report = (extra: Record<string, unknown> = {}) => ({
  transcripts: { conversations: 1, messages: 2, alreadyMoved: 0, spendRaised: 0, conflicts: 0 },
  rooms: { scopes: 0, rooms: 0, messages: 0, references: 0, skipped: 0 },
  rotation: { conversations: 0, agents: 0, versions: 0 },
  ...extra,
});

/** What the migration reports for each kind of hold (conversationStoreMigration.ts). */
const HOLDS = {
  transactions_required: report({
    held: '2 scope(s) not merged (the MongoDB server has no transactions; merging rooms needs a replica set or mongos): rotation fields kept',
    heldReason: 'transactions_required',
    rooms: { scopes: 2, rooms: 0, messages: 0, references: 0, skipped: 2, skippedReason: 'no transactions', skippedCode: 'transactions_required' },
  }),
  scopes_busy: report({
    held: '1 scope(s) not merged: rotation fields kept',
    heldReason: 'scopes_busy',
    rooms: { scopes: 3, rooms: 2, messages: 4, references: 0, skipped: 1, skippedCode: 'scopes_busy' },
  }),
  transcript_conflicts: report({
    held: '2 transcript(s) left inline: rooms not merged, rotation fields kept',
    heldReason: 'transcript_conflicts',
    transcripts: { conversations: 1, messages: 2, alreadyMoved: 0, spendRaised: 0, conflicts: 2 },
  }),
};

vi.mock('@/lib/database', () => {
  const tenantDb = (dbName: string) => {
    const tenant = () => h.tenants.find((row) => row.dbName === dbName)!;
    return {
      listInlineAgentConversationTranscripts: async () => {
        if (h.checkFails.has(dbName)) throw new Error('database unavailable');
        return tenant().inline ? [{ conversationId: 'c1', messages: [] }] : [];
      },
      hasAgentRoomRotationFields: async () => Boolean(tenant().rotation),
      dbName,
    };
  };
  return {
    getDatabase: async () => ({ listTenants: async () => h.tenants }),
    runWithTenantScope: async (dbName: string, fn: (db: unknown) => unknown) => fn(tenantDb(dbName)),
  };
});

// A cache provider's lock: one owner at a time, gone at its expiry unless renewed by its owner.
vi.mock('@/lib/core/cache', () => {
  const live = (key: string) => {
    const lock = h.locks.get(key);
    return lock && lock.expiresAt > Date.now() ? lock : undefined;
  };
  return {
    getCache: async () => ({
      acquireLock: async (key: string, ttlSeconds: number) => {
        h.lockCalls.push('acquire');
        if (live(key)) return undefined;
        const token = `token-${++h.tokens}`;
        h.locks.set(key, { token, expiresAt: Date.now() + ttlSeconds * 1000 });
        return token;
      },
      extendLock: async (key: string, token: string, ttlSeconds: number) => {
        if (h.renewal === 'fails') throw new Error('cache unavailable');
        if (h.renewal === 'hangs') return new Promise<boolean>(() => undefined);
        const lock = live(key);
        if (lock?.token !== token) return false;
        lock.expiresAt = Date.now() + ttlSeconds * 1000;
        return true;
      },
      releaseLock: async (key: string, token: string) => {
        h.lockCalls.push('release');
        if (h.locks.get(key)?.token === token) h.locks.delete(key);
      },
    }),
  };
});

vi.mock('@/lib/core/config', () => ({ getConfig: () => ({ agent: { messageStoreBootMigration: h.enabled } }) }));

vi.mock('@/lib/core/logger', () => ({
  createLogger: () => ({
    info: (message: string, meta?: Record<string, unknown>) => h.logs.push({ level: 'info', message, meta }),
    warn: (message: string, meta?: Record<string, unknown>) => h.logs.push({ level: 'warn', message, meta }),
    error: (message: string, meta?: Record<string, unknown>) => h.logs.push({ level: 'error', message, meta }),
    debug: () => undefined,
  }),
}));

vi.mock('@/lib/services/agents/conversationStoreMigration', () => ({
  migrateConversationStore: async (db: { dbName: string }, options: { apply: boolean; fenceWaitMs?: number }) => {
    expect(options.apply).toBe(true);
    h.migrated.push(db.dbName);
    h.fenceWaits.push(options.fenceWaitMs);
    return h.migrate(db.dbName);
  },
}));

const { migrateConversationStoreOnBoot, MESSAGE_STORE_MIGRATION_LOCK_KEY: KEY } = await import('@/lib/services/agents/conversationStoreBootMigration');

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Short timings, real clock: the lock lives 200 ms unless renewed. */
const fast = { lockTtlSeconds: 0.2, renewEveryMs: 30, waitStepMs: 10 };
const errors = () => h.logs.filter((log) => log.level === 'error');
const warnings = () => h.logs.filter((log) => log.level === 'warn');
const LOST = 'Message store migration: this node lost the lock; it takes it again or waits for the node that holds it';
const LEFT = 'Message store migration: tenants left to the node that holds the lock, or to the next boot';
/** Another node takes the lock (this one's expired): the next renewal finds it gone. It frees it again after `ms`. */
const takenByAnotherNode = (ms: number) => h.locks.set(KEY, { token: 'other-node', expiresAt: Date.now() + ms });
const tenant = (dbName: string) => h.tenants.find((row) => row.dbName === dbName)!;

beforeEach(() => {
  h.tenants = [];
  h.enabled = true;
  h.locks.clear();
  h.lockCalls = [];
  h.tokens = 0;
  h.renewal = 'answers';
  h.migrated = [];
  h.fenceWaits = [];
  // A migrated tenant has nothing left.
  h.migrate = async (dbName) => {
    Object.assign(tenant(dbName), { inline: false, rotation: false });
    return report();
  };
  h.logs = [];
  h.checkFails.clear();
});

describe('migrateConversationStoreOnBoot', () => {
  it('does nothing, and takes no lock, when no tenant has anything to migrate (migrated already, or a new installation)', async () => {
    h.tenants = [{ slug: 'a', dbName: 'tenant_a' }, { slug: 'b', dbName: 'tenant_b' }];
    await migrateConversationStoreOnBoot();
    expect(h.migrated).toEqual([]);
    expect(h.lockCalls).toEqual([]);
    expect(h.logs).toEqual([]);
  });

  it('migrates the tenants with an inline transcript or a rotation field, under the lock, and skips closed tenants', async () => {
    h.tenants = [
      { slug: 'inline', dbName: 'tenant_inline', inline: true },
      { slug: 'clean', dbName: 'tenant_clean' },
      { slug: 'rotated', dbName: 'tenant_rotated', rotation: true },
      { slug: 'closed', dbName: 'tenant_closed', inline: true, lifecycleStatus: 'purging' },
    ];
    await migrateConversationStoreOnBoot();
    expect(h.migrated).toEqual(['tenant_inline', 'tenant_rotated']);
    expect(h.lockCalls).toEqual(['acquire', 'release']);
    expect(h.locks.has(KEY)).toBe(false);
    expect(h.logs.filter((log) => log.message.includes('tenant migrated')).map((log) => log.meta?.tenant)).toEqual(['inline', 'rotated']);
  });

  it('does not wait for a room in use: each tenant\'s room merge is asked for no wait, so the node is ready without delay', async () => {
    h.tenants = [{ slug: 'a', dbName: 'tenant_a', inline: true }, { slug: 'b', dbName: 'tenant_b', rotation: true }];
    await migrateConversationStoreOnBoot();
    expect(h.migrated).toEqual(['tenant_a', 'tenant_b']);
    expect(h.fenceWaits).toEqual([0, 0]);
  });

  it('only warns, naming the tenants left, when AGENT_MESSAGE_STORE_BOOT_MIGRATION is off', async () => {
    h.enabled = false;
    h.tenants = [{ slug: 'inline', dbName: 'tenant_inline', inline: true }, { slug: 'clean', dbName: 'tenant_clean' }];
    await migrateConversationStoreOnBoot();
    expect(h.migrated).toEqual([]);
    expect(h.lockCalls).toEqual([]);
    const [warning] = h.logs.filter((log) => log.level === 'warn');
    expect(warning.message).toContain('scripts/migrate-conversation-messages.ts --apply');
    expect(warning.meta).toEqual({ tenants: ['inline'] });
  });

  it('waits while another node holds the lock and, once it is released after that node migrated, has nothing left to do', async () => {
    h.tenants = [{ slug: 'inline', dbName: 'tenant_inline', inline: true }];
    h.locks.set(KEY, { token: 'other-node', expiresAt: Date.now() + 60_000 });
    let waits = 0;
    const sleep = async () => {
      waits += 1;
      // The other node finishes during the second wait.
      if (waits === 2) {
        tenant('tenant_inline').inline = false;
        h.locks.delete(KEY);
      }
    };
    await migrateConversationStoreOnBoot({ sleep });
    expect(waits).toBe(2);
    expect(h.migrated).toEqual([]);
    expect(h.lockCalls).toEqual(['acquire', 'acquire', 'acquire', 'release']);
    expect(h.locks.has(KEY)).toBe(false);
  });

  it('takes over from a node that died: once its lock expires, migrates what it left', async () => {
    h.tenants = [{ slug: 'inline', dbName: 'tenant_inline', inline: true }];
    // The node that held it stopped renewing: its lock runs out shortly, the transcript still inline.
    h.locks.set(KEY, { token: 'dead-node', expiresAt: Date.now() + 50 });
    await migrateConversationStoreOnBoot(fast);
    expect(h.migrated).toEqual(['tenant_inline']);
    expect(tenant('tenant_inline').inline).toBe(false);
    expect(h.locks.has(KEY)).toBe(false);
  });

  it('keeps the lock while it migrates, past its TTL: a waiting node goes on only after the migration ended', async () => {
    h.tenants = [{ slug: 'inline', dbName: 'tenant_inline', inline: true }];
    const events: string[] = [];
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    h.migrate = async (dbName) => {
      events.push('migration started');
      await finished;
      tenant(dbName).inline = false;
      events.push('migration ended');
      return report();
    };
    const first = migrateConversationStoreOnBoot(fast).then(() => events.push('first node ready'));
    await vi.waitFor(() => expect(events).toContain('migration started'));
    const second = migrateConversationStoreOnBoot(fast).then(() => events.push('second node ready'));
    // Three TTLs: the lock lives on only because the first node renews it.
    await pause(600);
    expect(events).toEqual(['migration started']);
    finish();
    await Promise.all([first, second]);
    expect(events.slice(0, 2)).toEqual(['migration started', 'migration ended']);
    expect(events).toContain('second node ready');
    expect(h.migrated).toEqual(['tenant_inline']);
    expect(h.locks.has(KEY)).toBe(false);
  });

  describe('a node that loses its lock', () => {
    const twoTenants = () => {
      h.tenants = [
        { slug: 'one', dbName: 'tenant_one', inline: true },
        { slug: 'two', dbName: 'tenant_two', inline: true },
      ];
    };

    it('stops after the tenant it is on, takes the lock again once it is free and migrates the rest', async () => {
      twoTenants();
      // The held tenant stays pending (its rotation fields are kept), but this node does not do it twice in a boot.
      h.tenants[0].rotation = true;
      h.migrate = async (dbName) => {
        if (dbName === 'tenant_one') {
          // Held for longer than the pause, so a renewal (every 30 ms) finds it taken even on a slow runner.
          takenByAnotherNode(400);
          await pause(150);
          return HOLDS.scopes_busy;
        }
        tenant(dbName).inline = false;
        return report();
      };
      await migrateConversationStoreOnBoot(fast);
      expect(h.migrated).toEqual(['tenant_one', 'tenant_two']);
      expect(errors()).toEqual([]);
      const lost = warnings().find((log) => log.message === LOST);
      expect(lost?.meta).toEqual({ tenants: ['two'], reason: 'lock taken by another node', round: 1 });
      expect(h.locks.has(KEY)).toBe(false);
    });

    it('waits while another node holds the lock and re-reads the tenants: nothing left when that node finished them', async () => {
      twoTenants();
      h.migrate = async (dbName) => {
        takenByAnotherNode(60_000);
        await pause(150);
        tenant(dbName).inline = false;
        return report();
      };
      let waits = 0;
      const sleep = async () => {
        waits += 1;
        // The other node migrates tenant two and releases the lock.
        tenant('tenant_two').inline = false;
        h.locks.delete(KEY);
      };
      await migrateConversationStoreOnBoot({ ...fast, sleep });
      expect(waits).toBe(1);
      expect(h.migrated).toEqual(['tenant_one']);
      expect(errors()).toEqual([]);
      expect(warnings().filter((log) => log.message === LOST)).toHaveLength(1);
      expect(h.locks.has(KEY)).toBe(false);
    });

    it('gives up after three rounds, naming the tenants left, and the boot goes on (it never loops forever)', async () => {
      h.tenants = ['one', 'two', 'three', 'four', 'five'].map((slug) => ({ slug, dbName: `tenant_${slug}`, inline: true }));
      h.migrate = async (dbName) => {
        // Every round another node takes the lock while this node migrates its tenant.
        takenByAnotherNode(60_000);
        await pause(150);
        tenant(dbName).inline = false;
        return report();
      };
      await migrateConversationStoreOnBoot({ ...fast, sleep: async () => { h.locks.delete(KEY); } });
      expect(h.migrated).toEqual(['tenant_one', 'tenant_two', 'tenant_three']);
      expect(warnings().filter((log) => log.message === LOST).map((log) => log.meta?.round)).toEqual([1, 2]);
      expect(errors()).toHaveLength(1);
      expect(errors()[0].message).toBe(LEFT);
      expect(errors()[0].meta).toEqual({ tenants: ['four', 'five'], reason: 'lock taken by another node' });
      // Its release does not free the other node's lock.
      expect(h.locks.get(KEY)?.token).toBe('other-node');
    });

    it.each(['fails', 'hangs'] as const)('starts no further tenant once its lock may have expired (every renewal %s), then takes the lock again', async (renewal) => {
      h.renewal = renewal;
      twoTenants();
      let first = true;
      h.migrate = async (dbName) => {
        if (first) {
          first = false;
          // Longer than the lock lives without a renewal: it expires, and another node takes it.
          await pause(500);
          takenByAnotherNode(60_000);
        }
        tenant(dbName).inline = false;
        return report();
      };
      await migrateConversationStoreOnBoot({ ...fast, sleep: async () => { h.locks.delete(KEY); } });
      expect(h.migrated).toEqual(['tenant_one', 'tenant_two']);
      const lost = warnings().find((log) => log.message === LOST);
      expect(lost?.meta).toEqual({ tenants: ['two'], reason: 'lock not renewed in time', round: 1 });
      expect(errors()).toEqual([]);
    });
  });

  describe('a tenant the migration left unfinished', () => {
    it.each([
      ['transactions_required', /nothing is lost[\s\S]*separate conversations[\s\S]*MongoDB replica set or mongos[\s\S]*next boot/, { scopesNotMerged: 2 }],
      ['scopes_busy', /1 scope\(s\) left for the next boot \(a turn was running or input was queued\)/, { scopesLeft: 1 }],
    ] as const)('is one warning, not an error, for %s; the boot goes on', async (reason, text, counts) => {
      h.tenants = [
        { slug: 'held', dbName: 'tenant_held', rotation: true },
        { slug: 'fine', dbName: 'tenant_fine', inline: true },
      ];
      h.migrate = async (dbName) => {
        if (dbName === 'tenant_held') return HOLDS[reason];
        tenant(dbName).inline = false;
        return report();
      };
      await expect(migrateConversationStoreOnBoot()).resolves.toBeUndefined();
      expect(h.migrated).toEqual(['tenant_held', 'tenant_fine']);
      expect(errors()).toEqual([]);
      const held = warnings().filter((log) => log.meta?.tenant === 'held');
      expect(held).toHaveLength(1);
      expect(held[0].message).toMatch(text);
      expect(held[0].meta).toMatchObject({ tenant: 'held', heldReason: reason, ...counts });
      expect(held[0].meta?.rooms).toBeDefined();
      expect(h.logs.filter((log) => log.message.includes('tenant migrated')).map((log) => log.meta?.tenant)).toEqual(['fine']);
      expect(h.locks.has(KEY)).toBe(false);
    });

    it('is one error for transcript_conflicts (their earlier messages stay hidden, and the conflict may not clear); the boot goes on', async () => {
      h.tenants = [
        { slug: 'held', dbName: 'tenant_held', rotation: true },
        { slug: 'fine', dbName: 'tenant_fine', inline: true },
      ];
      h.migrate = async (dbName) => {
        if (dbName === 'tenant_held') return HOLDS.transcript_conflicts;
        tenant(dbName).inline = false;
        return report();
      };
      await expect(migrateConversationStoreOnBoot()).resolves.toBeUndefined();
      expect(h.migrated).toEqual(['tenant_held', 'tenant_fine']);
      const held = errors().filter((log) => log.meta?.tenant === 'held');
      expect(held).toHaveLength(1);
      expect(held[0].message).toMatch(/2 transcript\(s\) left inline[\s\S]*earlier messages stay hidden/);
      expect(held[0].meta).toMatchObject({ tenant: 'held', heldReason: 'transcript_conflicts', transcriptsLeft: 2 });
      expect(warnings().filter((log) => log.meta?.tenant === 'held')).toEqual([]);
      expect(h.locks.has(KEY)).toBe(false);
    });
  });

  it('never stops the boot: a tenant that fails is an error, one that cannot be checked is logged, the others go on', async () => {
    h.tenants = [
      { slug: 'broken', dbName: 'tenant_broken', inline: true },
      { slug: 'unreachable', dbName: 'tenant_unreachable', inline: true },
      { slug: 'held', dbName: 'tenant_held', rotation: true },
      { slug: 'fine', dbName: 'tenant_fine', inline: true },
    ];
    h.checkFails.add('tenant_unreachable');
    h.migrate = async (dbName) => {
      if (dbName === 'tenant_broken') throw new Error('boom');
      return dbName === 'tenant_held' ? HOLDS.transactions_required : report();
    };
    await expect(migrateConversationStoreOnBoot()).resolves.toBeUndefined();
    expect(h.migrated).toEqual(['tenant_broken', 'tenant_held', 'tenant_fine']);
    // The unreachable tenant is checked twice: before the lock and under it. The held tenant is a warning.
    expect(errors().map((log) => log.meta?.tenant)).toEqual(['unreachable', 'unreachable', 'broken']);
    expect(errors().find((log) => log.meta?.tenant === 'broken')?.meta?.error).toBe('boom');
    expect(warnings().map((log) => log.meta?.tenant)).toEqual(['held']);
    expect(h.locks.has(KEY)).toBe(false);
  });
});
