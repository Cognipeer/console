/**
 * `listRateLimitCounters` against every real backend: the live counters under a
 * key prefix, highest first, as a read that creates nothing.
 */
import { beforeEach, expect, it } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import { describeForEachProvider } from './db-parity.helper';

describeForEachProvider('rate limit counters: listRateLimitCounters', (getDb) => {
  let db: DatabaseProvider;

  beforeEach(async () => {
    db = getDb();
    const slug = `rl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const dbName = `tenant_${slug}`;
    await db.createTenant({ companyName: 'RL', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    await db.switchToTenant(dbName);
  });

  const bump = (key: string, amount: number, windowSeconds = 3600) => db.incrementRateLimit(key, windowSeconds, amount);
  const keys = (rows: Array<{ key: string }>) => rows.map((row) => row.key);

  it('returns the counters under the prefix, highest count first', async () => {
    await bump('budget:llm:usd_micros:perDay:user:a', 5);
    await bump('budget:llm:usd_micros:perDay:user:b', 9);
    await bump('budget:llm:usd_micros:perDay:user:c', 1);
    await bump('budget:llm:usd_micros:perMonth:user:a', 100);

    const rows = await db.listRateLimitCounters('budget:llm:usd_micros:perDay:', { limit: 10 });
    expect(keys(rows)).toEqual([
      'budget:llm:usd_micros:perDay:user:b',
      'budget:llm:usd_micros:perDay:user:a',
      'budget:llm:usd_micros:perDay:user:c',
    ]);
    expect(rows.map((row) => row.count)).toEqual([9, 5, 1]);
    expect(rows[0].resetAt).toBeInstanceOf(Date);
    expect(rows[0].resetAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('honours the limit', async () => {
    for (let i = 1; i <= 5; i += 1) await bump(`limit:test:${i}`, i);
    const rows = await db.listRateLimitCounters('limit:test:', { limit: 2 });
    expect(rows.map((row) => row.count)).toEqual([5, 4]);
  });

  it('does not return a counter whose window has ended', async () => {
    await bump('expiry:test:live', 3);
    await bump('expiry:test:ended', 7, -60);
    expect(keys(await db.listRateLimitCounters('expiry:test:', { limit: 10 }))).toEqual(['expiry:test:live']);
  });

  it('treats the prefix literally: _ and % are not wildcards', async () => {
    await bump('wild_card:x', 1);
    await bump('wildXcard:x', 2);
    await bump('50%:x', 3);
    await bump('50abc:x', 4);
    expect(keys(await db.listRateLimitCounters('wild_card:', { limit: 10 }))).toEqual(['wild_card:x']);
    expect(keys(await db.listRateLimitCounters('50%:', { limit: 10 }))).toEqual(['50%:x']);
  });

  it('treats regular-expression characters in the prefix literally', async () => {
    await bump('re.gex:x', 1);
    await bump('reXgex:x', 2);
    expect(keys(await db.listRateLimitCounters('re.gex:', { limit: 10 }))).toEqual(['re.gex:x']);
  });

  it('matches the prefix case-sensitively', async () => {
    await bump('Case:one', 1);
    await bump('case:two', 2);
    expect(keys(await db.listRateLimitCounters('case:', { limit: 10 }))).toEqual(['case:two']);
  });

  it('filters by suffix before the limit, so one subject is found behind higher counters', async () => {
    await bump('sfx:test:user:u2', 50);
    await bump('sfx:test:user:u11', 40);
    await bump('sfx:test:user:U1', 30);
    await bump('sfx:test:res:m:user:u1', 3);
    await bump('sfx:test:user:u1', 2);
    expect(keys(await db.listRateLimitCounters('sfx:test:', { limit: 1, suffix: ':user:u1' }))).toEqual(['sfx:test:res:m:user:u1']);
    expect(keys(await db.listRateLimitCounters('sfx:test:', { limit: 10, suffix: ':user:u1' }))).toEqual([
      'sfx:test:res:m:user:u1',
      'sfx:test:user:u1',
    ]);
  });

  it('treats the suffix literally: _ % and regular-expression characters are not patterns', async () => {
    await bump('lit:test:user:a_b', 1);
    await bump('lit:test:user:aXb', 2);
    await bump('lit:test:user:c.d', 3);
    await bump('lit:test:user:cXd', 4);
    await bump('lit:test:user:e%', 5);
    await bump('lit:test:user:eXX', 6);
    expect(keys(await db.listRateLimitCounters('lit:test:', { limit: 10, suffix: ':user:a_b' }))).toEqual(['lit:test:user:a_b']);
    expect(keys(await db.listRateLimitCounters('lit:test:', { limit: 10, suffix: ':user:c.d' }))).toEqual(['lit:test:user:c.d']);
    expect(keys(await db.listRateLimitCounters('lit:test:', { limit: 10, suffix: ':user:e%' }))).toEqual(['lit:test:user:e%']);
  });

  it('a suffix longer than every key matches nothing', async () => {
    await bump('short:x', 1);
    expect(await db.listRateLimitCounters('short:', { limit: 10, suffix: ':a-suffix-much-longer-than-the-key' })).toEqual([]);
  });

  it('is a read: asking for a key that does not exist creates nothing', async () => {
    expect(await db.listRateLimitCounters('ghost:', { limit: 10 })).toEqual([]);
    expect(await db.listRateLimitCounters('ghost:', { limit: 10 })).toEqual([]);
    // A counter read with amount 0 would now exist, with a count of 0.
    await bump('ghost:real', 2);
    expect(keys(await db.listRateLimitCounters('ghost:', { limit: 10 }))).toEqual(['ghost:real']);
  });
});
