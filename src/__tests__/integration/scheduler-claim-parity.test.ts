/**
 * Scheduler claims parity — the exactly-once primitive behaves identically on
 * SQLite and MongoDB: one winner per key (decided by the database), losers get
 * false, and the cleanup sweep removes only expired claims.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { describeForEachProvider } from './db-parity.helper';

describeForEachProvider('Scheduler claims', (getDb) => {
  beforeEach(async () => {
    const slug = `claims-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const dbName = `tenant_${slug}`;
    const db = getDb();
    await db.createTenant({ companyName: 'Acme', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    await db.switchToTenant(dbName);
  });

  const future = () => new Date(Date.now() + 60_000);

  it('grants a key once and refuses the second claim', async () => {
    const db = getDb();
    expect(await db.claimSchedulerSlot('crawler:c1:default:2026-05-19T10:00:00.000Z', future())).toBe(true);
    expect(await db.claimSchedulerSlot('crawler:c1:default:2026-05-19T10:00:00.000Z', future())).toBe(false);
  });

  it('treats different keys independently', async () => {
    const db = getDb();
    expect(await db.claimSchedulerSlot('k:1', future())).toBe(true);
    expect(await db.claimSchedulerSlot('k:2', future())).toBe(true);
  });

  it('lets exactly one of many concurrent claimers win', async () => {
    const db = getDb();
    const results = await Promise.all(
      Array.from({ length: 12 }, () => db.claimSchedulerSlot('race:slot', future())),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  describe('leases (a claim that can be freed, and that runs out)', () => {
    const at = (ms: number) => new Date(Date.now() + ms);

    it('is taken by one holder and refused to everybody else while it lasts', async () => {
      const db = getDb();
      const now = new Date();
      expect(await db.claimSchedulerLease('lease:a', now, at(60_000))).toBe(true);
      expect(await db.claimSchedulerLease('lease:a', now, at(60_000))).toBe(false);
      expect(await db.claimSchedulerLease('lease:b', now, at(60_000))).toBe(true); // another key is another lease
      // a slot claim of the same key is not a lease either
      expect(await db.claimSchedulerSlot('lease:a', at(60_000))).toBe(false);
    });

    it('lets exactly one of many concurrent claimers take it', async () => {
      const db = getDb();
      const now = new Date();
      const results = await Promise.all(Array.from({ length: 16 }, () => db.claimSchedulerLease('lease:race', now, at(60_000))));
      expect(results.filter(Boolean)).toHaveLength(1);
    });

    it('is free again once its holder has released it', async () => {
      const db = getDb();
      const until = at(60_000);
      expect(await db.claimSchedulerLease('lease:r', new Date(), until)).toBe(true);
      await db.releaseSchedulerLease('lease:r', until);
      expect(await db.claimSchedulerLease('lease:r', new Date(), at(60_000))).toBe(true);
    });

    it('is taken over when its holder\'s lease ended (a holder that died), and the dead holder\'s release then changes nothing', async () => {
      const db = getDb();
      const ended = at(-1_000);
      expect(await db.claimSchedulerLease('lease:d', at(-5_000), ended)).toBe(true);
      const mine = at(60_000);
      expect(await db.claimSchedulerLease('lease:d', new Date(), mine)).toBe(true);
      // the first holder wakes up and frees "its" lease: it is somebody else's now
      await db.releaseSchedulerLease('lease:d', ended);
      expect(await db.claimSchedulerLease('lease:d', new Date(), at(60_000))).toBe(false);
      await db.releaseSchedulerLease('lease:d', mine);
      expect(await db.claimSchedulerLease('lease:d', new Date(), at(60_000))).toBe(true);
    });

    it('lets exactly one of many concurrent claimers take over an ended lease', async () => {
      const db = getDb();
      expect(await db.claimSchedulerLease('lease:e', at(-5_000), at(-1_000))).toBe(true);
      const now = new Date();
      const results = await Promise.all(Array.from({ length: 16 }, () => db.claimSchedulerLease('lease:e', now, at(60_000))));
      expect(results.filter(Boolean)).toHaveLength(1);
    });
  });

  it('cleanup removes only expired claims and frees their keys', async () => {
    const db = getDb();
    await db.claimSchedulerSlot('old', new Date(Date.now() - 60_000));
    await db.claimSchedulerSlot('fresh', future());
    expect(await db.cleanupSchedulerClaims(new Date())).toBe(1);
    expect(await db.claimSchedulerSlot('old', future())).toBe(true);
    expect(await db.claimSchedulerSlot('fresh', future())).toBe(false);
  });
});
