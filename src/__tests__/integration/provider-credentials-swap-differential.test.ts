/**
 * Differential suite of the provider credential compare-and-set (`swapProviderCredentials`): it writes a provider's
 * stored credential only while the stored value is still the one the caller read. MongoDB is the reference (see
 * differential.helper.ts).
 *
 * Callers pass back what they read (`provider.credentialsEnc ?? null`), so on every provider the value a read returns
 * must be accepted as the expected value, whatever the provider stores for "no credential" (a missing field, NULL or
 * an empty string). Skipped on a checkout whose providers do not have the method yet.
 */

import { describe, it } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import { SQLiteProvider } from '@/lib/database/sqlite.provider';
import { describeDifferential } from './differential.helper';

type Swap = (id: string, expectedCredentialsEnc: string | null, credentialsEnc: string) => Promise<boolean>;

const HAS_SWAP = typeof (SQLiteProvider.prototype as unknown as Record<string, unknown>).swapProviderCredentials === 'function';

const swap = (db: DatabaseProvider, ...args: Parameters<Swap>) =>
  (db as unknown as { swapProviderCredentials: Swap }).swapProviderCredentials(...args);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const mk = (db: DatabaseProvider, tenantId: string, over: Record<string, unknown> = {}) =>
  db.createProvider({
    tenantId, key: `p-${Math.random().toString(36).slice(2, 8)}`, type: 'model', driver: 'openai', label: 'P', status: 'active',
    credentialsEnc: 'enc:v1:first', settings: {}, createdBy: 'u1', ...over,
  } as never);

const stored = async (db: DatabaseProvider, id: string) => {
  const back = await db.findProviderById(id);
  return { credentialsEnc: back?.credentialsEnc ?? null, updatedAt: back?.updatedAt ? new Date(back.updatedAt).getTime() : null };
};

if (!HAS_SWAP) {
  describe.skip('Provider credential compare-and-set [no swapProviderCredentials in this checkout]', () => {
    it('skipped', () => undefined);
  });
} else {
  describeDifferential('Provider credential compare-and-set', (scenario) => {
    scenario('the value read back is accepted; a second swap from the same value loses', async (db, { tenantId }) => {
      const p = await mk(db, tenantId);
      const id = String(p._id);
      const read = (await db.findProviderById(id))?.credentialsEnc ?? null;
      const first = await swap(db, id, read, 'enc:v1:second');
      const second = await swap(db, id, read, 'enc:v1:third');
      return { first, second, now: (await stored(db, id)).credentialsEnc };
    });

    scenario('a provider created with an empty credential: the value read back is accepted', async (db, { tenantId }) => {
      const p = await mk(db, tenantId, { credentialsEnc: '' });
      const id = String(p._id);
      const read = (await db.findProviderById(id))?.credentialsEnc ?? null;
      return { swapped: await swap(db, id, read, 'enc:v1:set'), now: (await stored(db, id)).credentialsEnc };
    });

    scenario('a stale expected value, null or an empty string does not overwrite a stored credential', async (db, { tenantId }) => {
      const p = await mk(db, tenantId);
      const id = String(p._id);
      return {
        stale: await swap(db, id, 'enc:v1:other', 'enc:v1:x'),
        none: await swap(db, id, null, 'enc:v1:x'),
        empty: await swap(db, id, '', 'enc:v1:x'),
        now: (await stored(db, id)).credentialsEnc,
      };
    });

    scenario('an unknown or malformed id is false, not an error', async (db) => {
      const answer = async (id: string) => {
        try {
          return await swap(db, id, 'enc:v1:first', 'enc:v1:x');
        } catch (error) {
          return { threw: (error as Error)?.name ?? 'unknown' };
        }
      };
      return { unknown: await answer('0123456789abcdef01234567'), malformed: await answer('zzz'), empty: await answer('') };
    });

    scenario('updatedAt moves on a successful swap only', async (db, { tenantId }) => {
      const p = await mk(db, tenantId);
      const id = String(p._id);
      const before = await stored(db, id);
      await sleep(5);
      await swap(db, id, 'enc:v1:stale', 'enc:v1:x');
      const afterLost = await stored(db, id);
      await sleep(5);
      await swap(db, id, 'enc:v1:first', 'enc:v1:won');
      const afterWon = await stored(db, id);
      return {
        lostKeepsUpdatedAt: afterLost.updatedAt === before.updatedAt,
        wonMovesUpdatedAt: (afterWon.updatedAt ?? 0) > (before.updatedAt ?? 0),
        now: afterWon.credentialsEnc,
      };
    });

    scenario('10 swaps from the same value at once: exactly one wins, and its value is stored', async (db, { tenantId }) => {
      const p = await mk(db, tenantId);
      const id = String(p._id);
      const results = await Promise.all(Array.from({ length: 10 }, (_, i) => swap(db, id, 'enc:v1:first', `enc:v1:w${i}`)));
      const winners = results.flatMap((won, i) => (won ? [`enc:v1:w${i}`] : []));
      const now = (await stored(db, id)).credentialsEnc;
      return { winners: winners.length, storedIsTheWinner: winners.length === 1 && now === winners[0] };
    });
  });
}
