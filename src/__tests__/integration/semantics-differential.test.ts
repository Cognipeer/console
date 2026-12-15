/**
 * Storage semantics where a document store and a SQL store answer differently unless the provider takes care:
 * ordering (case, accents, Turkish letters, ties), null versus a missing key, free-text search (wildcards, Unicode
 * case), value types (counts as numbers, Dates as Dates, nested JSON, big documents, NUL bytes), id handling, and
 * concurrent writes. Every scenario is compared with the MongoDB provider's answer (see differential.helper.ts).
 */

import { expect, it } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import { describeForEachProvider, parityKindOf } from './db-parity.helper';
import { describeDifferential } from './differential.helper';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Creates rows one at a time with a gap, so `createdAt` never ties (tie order is unspecified on MongoDB too). */
async function sequential<T>(items: T[], create: (item: T, index: number) => Promise<unknown>): Promise<void> {
  for (const [index, item] of items.entries()) {
    await create(item, index);
    await sleep(3);
  }
}

const NAMES = ['beta', 'Alpha', 'alpha', 'İstanbul', 'istanbul', 'Istanbul', 'ışık', 'Zeta', 'çorum', 'Çorum', 'ömer', 'Ömer', '10', '9', '_x', ' leading', 'émile', 'Ünal', 'ünal', 'şeker', 'Şeker'];

async function project(db: DatabaseProvider, tenantId: string, key: string, name: string, description?: string) {
  return db.createProject({ tenantId, key, name, ...(description !== undefined ? { description } : {}), createdBy: 'u1' });
}

describeDifferential('Ordering', (scenario) => {
  scenario('listProjects: newest first, names as stored', async (db, { tenantId }) => {
    await sequential(NAMES, (name, index) => project(db, tenantId, `p-${index}`, name));
    return (await db.listProjects(tenantId)).map((row) => row.name);
  });

  scenario('listProjects: rows created in the same millisecond come back complete (order ignored)', async (db, { tenantId }) => {
    await Promise.all(NAMES.map((name, index) => project(db, tenantId, `tie-${index}`, name)));
    return (await db.listProjects(tenantId)).map((row) => row.key);
  }, { unordered: true });

  scenario('listAuditLogs: skip/limit pages cover every row exactly once', async (db, { tenantId }) => {
    // Created apart: rows whose createdAt ties have no defined order on MongoDB (see the tie-break invariant test).
    await sequential(Array.from({ length: 37 }, (_, index) => index), (index) => db.createAuditLog({
      tenantId, actorType: 'system', service: 'agents', action: 'read', event: `e-${index}`, outcome: 'success',
    }));
    const seen: string[] = [];
    for (let skip = 0; skip < 50; skip += 10) {
      const page = await db.listAuditLogs({ skip, limit: 10 });
      seen.push(...page.map((row) => row.event));
    }
    return { total: seen.length, distinct: new Set(seen).size, count: await db.countAuditLogs({}) };
  });
});

describeDifferential('Null, missing and empty values', (scenario) => {
  scenario('project description: absent, empty and set read back', async (db, { tenantId }) => {
    const absent = await project(db, tenantId, 'absent', 'A');
    const empty = await project(db, tenantId, 'empty', 'B', '');
    const set = await project(db, tenantId, 'set', 'C', 'text');
    return {
      absent: await db.findProjectById(String(absent._id)),
      empty: await db.findProjectById(String(empty._id)),
      set: await db.findProjectById(String(set._id)),
    };
  });

  scenario('a patch with `description: undefined` clears the field', async (db, { tenantId }) => {
    const set = await project(db, tenantId, 'set', 'C', 'text');
    await db.updateProject(String(set._id), { description: undefined });
    return (await db.findProjectById(String(set._id)))?.description ?? 'cleared';
  }, { knownDiff: { postgres: 'accepted (hub C1): an undefined field in a patch leaves the stored value on PostgreSQL, as on SQLite; MongoDB $set stores null. Callers that mean to clear pass null', sqlite: 'SQLite skips undefined keys of a patch; MongoDB $set stores null' } });

  scenario('tenant license dates: null clears, a Date round-trips to the millisecond', async (db) => {
    const slug = `dates-${Math.random().toString(36).slice(2, 8)}`;
    const tenant = await db.createTenant({ companyName: 'Dates', slug, dbName: `tenant_${slug}`, licenseType: 'FREE', ownerId: 'o' });
    const id = String(tenant._id);
    const exact = new Date('2031-02-03T04:05:06.789Z');
    await db.updateTenant(id, { licenseExpiresAt: exact, licenseActivatedAt: new Date('1970-01-01T00:00:00.001Z') });
    const afterSet = await db.findTenantById(id);
    await db.updateTenant(id, { licenseExpiresAt: null });
    const afterClear = await db.findTenantById(id);
    return {
      expiresIsDate: afterSet?.licenseExpiresAt instanceof Date,
      expires: afterSet?.licenseExpiresAt instanceof Date ? afterSet.licenseExpiresAt.toISOString() : afterSet?.licenseExpiresAt,
      activated: afterSet?.licenseActivatedAt instanceof Date ? afterSet.licenseActivatedAt.toISOString() : afterSet?.licenseActivatedAt,
      cleared: afterClear?.licenseExpiresAt ?? 'missing',
    };
  }, { strictNull: true, keepDates: true });

  scenario('api token allowlist: set, then null clears it', async (db, { tenantId }) => {
    const token = await db.createApiToken({ userId: 'u1', tenantId, label: 'T', tokenHash: `h-${Math.random()}`, tokenPrefix: 'cp_test', allowedIpRanges: ['10.0.0.0/8', '::1'] } as never);
    const id = String(token._id);
    const set = await db.findApiTokenById(id, tenantId);
    await db.updateApiToken(id, tenantId, { allowedIpRanges: null, expiresAt: null });
    const cleared = await db.findApiTokenById(id, tenantId);
    return { set: set?.allowedIpRanges, cleared: cleared?.allowedIpRanges ?? 'missing', expires: cleared?.expiresAt ?? 'missing' };
  }, { strictNull: true });
});

describeDifferential('Free-text search', (scenario) => {
  // The dotted capital İ (U+0130) is kept apart: MongoDB's PCRE does not fold it to i, PostgreSQL's builtin C.UTF-8 does.
  const EVENTS = ['Şifre değiştirildi', 'şifre', 'istanbul girişi', 'ISTANBUL', '100% ok', '1000 ok', 'a_b', 'axb', 'a\\b', 'Ünal oturum', 'ünal', 'naïve café', 'ÇAĞRI', 'çağrı merkezi', 'Öğe', 'öğe listesi'];
  const QUERIES = ['şifre', 'Şifre', 'ŞIFRE', 'istanbul', 'ISTANBUL', '100%', '%', '_', 'a_b', 'a\\b', 'ünal', 'ÜNAL', 'café', 'CAFÉ', '.*', '(', '[', 'çağrı', 'ÇAĞRI', 'öğe', 'ÖĞE'];
  const DOTTED_EVENTS = ['ŞİFRE SIFIRLANDI', 'İstanbul girişi', 'istanbul çıkışı', 'şifre'];
  const DOTTED_QUERIES = ['İstanbul', 'istanbul', 'ŞİFRE', 'şifre', 'İ', 'i'];

  async function search(db: DatabaseProvider, tenantId: string, events: string[], queries: string[]) {
    await sequential(events, (event) => db.createAuditLog({ tenantId, actorType: 'system', service: 'agents', action: 'read', event, outcome: 'success' }));
    const out: Record<string, { found: string[]; count: number }> = {};
    for (const q of queries) {
      out[q] = {
        found: (await db.listAuditLogs({ q, limit: 100 })).map((row) => row.event).sort(),
        count: await db.countAuditLogs({ q }),
      };
    }
    return out;
  }

  scenario('audit log q: Unicode case, wildcards and regex metacharacters are literal', (db, { tenantId }) => search(db, tenantId, EVENTS, QUERIES), {
    knownDiff: { sqlite: 'SQLite LIKE folds the case of ASCII letters only (Ş/ş, Ü/ü, Ç/ç, Ö/ö do not match); MongoDB regex i folds Unicode' },
  });

  scenario('audit log q: the dotted capital İ', (db, { tenantId }) => search(db, tenantId, DOTTED_EVENTS, DOTTED_QUERIES), {
    knownDiff: {
      postgres: 'accepted: PostgreSQL (builtin C.UTF-8) folds İ to i, so şifre finds ŞİFRE and istanbul finds İstanbul; MongoDB PCRE does not fold İ',
    },
  });

  scenario('user lookup by email: case and surrounding spaces', async (db, { tenantId }) => {
    await db.createUser({ email: 'Ayse.Yilmaz@Example.COM', password: 'x', name: 'Ayşe', tenantId, role: 'user', licenseId: 'l' });
    const probes = ['ayse.yilmaz@example.com', 'AYSE.YILMAZ@EXAMPLE.COM', '  Ayse.Yilmaz@Example.COM  ', 'ayse.yilmaz@example.co', 'ayse%@example.com', 'ayse_yilmaz@example.com'];
    const out: Record<string, string | null> = {};
    for (const probe of probes) out[probe] = (await db.findUserByEmail(probe))?.name ?? null;
    return out;
  }, { strictNull: true });
});

describeDifferential('Value types and document shapes', (scenario) => {
  scenario('counts are numbers', async (db, { tenantId }) => {
    for (let index = 0; index < 3; index += 1) {
      await db.createAuditLog({ tenantId, actorType: 'user', service: 'agents', action: 'read', event: 'x', outcome: 'success' });
    }
    const count = await db.countAuditLogs({});
    const external = await db.countExternalUsers();
    return { count, countType: typeof count, external, externalType: typeof external };
  });

  scenario('nested JSON metadata round-trips exactly', async (db, { tenantId }) => {
    const metadata = {
      int: 42, negative: -7, float: 0.1 + 0.2, big: 9007199254740991, tiny: 1e-12, zero: 0,
      bool: true, falsy: false, emptyString: '', emptyArray: [], emptyObject: {},
      nested: { deep: { deeper: { list: [1, 'two', { three: 3 }, [4, [5]]] } } },
      unicode: 'emoji 😀 Türkçe ğüşiöç İı', 'dotted.key': 'v', spaces: '  padded  ', newline: 'a\nb\tc',
      mixedArray: [1, 'a', true, { k: 'v' }],
    };
    const created = await db.createAuditLog({ tenantId, actorType: 'system', service: 'agents', action: 'read', event: 'meta', outcome: 'success', metadata });
    const [read] = await db.listAuditLogs({ q: 'meta' });
    return { created: created.metadata, read: read?.metadata };
  });

  scenario('a large document (2 MB of text, 5k array items) round-trips', async (db, { tenantId }) => {
    const big = 'x'.repeat(2 * 1024 * 1024);
    const items = Array.from({ length: 5000 }, (_, index) => ({ index, label: `item-${index}` }));
    await db.createAuditLog({ tenantId, actorType: 'system', service: 'agents', action: 'read', event: 'big', outcome: 'success', metadata: { big, items } });
    const [read] = await db.listAuditLogs({ q: 'big' });
    const meta = read?.metadata as { big?: string; items?: Array<{ index: number }> } | undefined;
    return { length: meta?.big?.length, items: meta?.items?.length, last: meta?.items?.[4999] };
  }, { timeout: 60_000 });

  scenario('a NUL character inside text is kept', async (db, { tenantId }) => {
    const created = await project(db, tenantId, 'nul', 'with\u0000nul', 'desc\u0000x');
    const read = await db.findProjectById(String(created._id));
    return { name: read?.name, description: read?.description };
  }, { knownDiff: { postgres: 'PostgreSQL text/jsonb cannot hold U+0000: the provider strips it (a documented migration transform)' } });

  scenario('a lone surrogate and control characters survive', async (db, { tenantId }) => {
    const created = await project(db, tenantId, 'ctl', 'bell\u0007 esc\u001b del\u007f', 'emoji 👩‍💻 rtl ‮abc');
    const read = await db.findProjectById(String(created._id));
    return { name: read?.name, description: read?.description };
  });

  scenario('ids: created ids are strings and a malformed id finds nothing', async (db, { tenantId }) => {
    const created = await project(db, tenantId, 'ids', 'Ids');
    const out: Record<string, unknown> = { idType: typeof created._id };
    for (const probe of ['', 'not-an-id', '000000000000000000000000', 'zzzzzzzzzzzzzzzzzzzzzzzz', "' OR 1=1 --", '../../etc']) {
      try {
        out[`find:${probe}`] = (await db.findProjectById(probe))?.name ?? null;
      } catch (error) {
        out[`find:${probe}`] = `threw ${(error as Error).name}`;
      }
    }
    return out;
  }, { strictNull: true });
});

describeDifferential('Concurrent writes', (scenario) => {
  scenario('20 parallel upserts of one membership leave one row', async (db, { tenantId }) => {
    await Promise.all(Array.from({ length: 20 }, (_, index) => db.upsertUserProject({
      tenantId, userId: 'u-1', projectId: 'p-1', role: index % 2 ? 'member' : 'admin',
    } as never)));
    const rows = await db.listUserProjectsByProject('p-1');
    return { rows: rows.length };
  });

  scenario('10 parallel creates of one project key: how many succeed', async (db, { tenantId }) => {
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => project(db, tenantId, 'same-key', 'Same')));
    const rows = (await db.listProjects(tenantId)).filter((row) => row.key === 'same-key');
    return { fulfilled: results.filter((r) => r.status === 'fulfilled').length, rows: rows.length };
  }, {
    knownDiff: {
      sqlite: 'SQLite has a unique (tenantId, key) index on projects; the MongoDB manifest has a plain one, so racing creates duplicate',
      postgres: 'decided (Q2): PostgreSQL enforces the natural key; MongoDB lets racing creates duplicate it',
    },
  });

  scenario('a scheduler slot is claimed by exactly one of 25 racers', async (db) => {
    const until = new Date(Date.now() + 60_000);
    const wins = await Promise.all(Array.from({ length: 25 }, () => db.claimSchedulerSlot('job:nightly', until)));
    const again = await db.claimSchedulerSlot('job:nightly', until);
    return { winners: wins.filter(Boolean).length, again };
  });

  scenario('tenants stay apart under interleaved runWithTenant', async (db) => {
    const make = async (label: string) => {
      const slug = `iso-${label}-${Math.random().toString(36).slice(2, 8)}`;
      const tenant = await db.createTenant({ companyName: label, slug, dbName: `tenant_${slug.replace(/-/g, '_')}`, licenseType: 'FREE', ownerId: 'o' });
      return { id: String(tenant._id), dbName: tenant.dbName };
    };
    const [a, b] = await Promise.all([make('a'), make('b')]);
    if (!db.runWithTenant) return 'no runWithTenant';
    await Promise.all(Array.from({ length: 20 }, (_, index) => {
      const target = index % 2 ? a : b;
      return db.runWithTenant!(target.dbName, async () => {
        await sleep(index % 3);
        return project(db, target.id, `k-${index}`, `n-${index}`);
      });
    }));
    const seenA = await db.runWithTenant(a.dbName, () => db.listProjects(a.id));
    const seenB = await db.runWithTenant(b.dbName, () => db.listProjects(b.id));
    const leakA = await db.runWithTenant(a.dbName, () => db.listProjects(b.id));
    return { a: seenA.length, b: seenB.length, leakA: leakA.length };
  });
});

/**
 * Invariant (not a comparison with MongoDB, which breaks it today): a list sorted by a timestamp must still page
 * through rows whose timestamps tie exactly once each. MongoDB sorts by `createdAt` alone, so skip/limit pages over a
 * burst of rows written in one millisecond can repeat one row and lose another; a SQL provider must add a tie-breaker
 * (`ORDER BY createdAt DESC, id DESC`).
 */
/**
 * Decision Q2: on PostgreSQL a natural key taken twice is a conflict the caller can recognise, not a raw driver error
 * (`23505 duplicate key value violates unique constraint`) that surfaces as a 500. SQLite and MongoDB are out of scope.
 */
describeForEachProvider('Natural-key conflicts', (getDb) => {
  it('a second project with the same key fails with a neutral error, not a raw driver error', async (ctx) => {
    const db = getDb();
    if (parityKindOf(db) !== 'postgres') ctx.skip();
    const slug = `nk-${Math.random().toString(36).slice(2, 8)}`;
    const tenant = await db.createTenant({ companyName: 'NK', slug, dbName: `tenant_${slug.replace(/-/g, '_')}`, licenseType: 'FREE', ownerId: 'o' });
    await db.switchToTenant(tenant.dbName);
    await project(db, String(tenant._id), 'dup-key-value', 'First');
    const error = await project(db, String(tenant._id), 'dup-key-value', 'Second').then(() => null, (e: unknown) => e as Error & { code?: string });
    expect(error).not.toBeNull();
    // Not the driver's own error object (its detail carries the key and its values)...
    expect(error?.constructor?.name).not.toBe('DatabaseError');
    // ...but one the services' duplicate-key checks recognise (they match "UNIQUE constraint failed", like SQLite's).
    expect(error?.message).toMatch(/UNIQUE constraint failed/);
    // No stored value and no tenant in the message: it can reach a log or an API response.
    expect(error?.message).not.toContain('dup-key-value');
    expect(error?.message).not.toContain(String(tenant._id));
  });
});

describeForEachProvider('Paging over tied timestamps', (getDb) => {
  it('audit log pages hold every row exactly once', async () => {
    const db = getDb();
    const slug = `ties-${Math.random().toString(36).slice(2, 8)}`;
    const tenant = await db.createTenant({ companyName: 'Ties', slug, dbName: `tenant_${slug.replace(/-/g, '_')}`, licenseType: 'FREE', ownerId: 'o' });
    await db.switchToTenant(tenant.dbName);
    await Promise.all(Array.from({ length: 60 }, (_, index) => db.createAuditLog({
      tenantId: String(tenant._id), actorType: 'system', service: 'agents', action: 'read', event: `t-${index}`, outcome: 'success',
    })));
    const seen: string[] = [];
    for (let skip = 0; skip < 60; skip += 7) seen.push(...(await db.listAuditLogs({ skip, limit: 7 })).map((row) => row.event));
    expect(seen).toHaveLength(60);
    expect(new Set(seen).size).toBe(60);
  });
});
