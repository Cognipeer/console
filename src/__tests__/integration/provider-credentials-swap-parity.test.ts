/**
 * `swapProviderCredentials` (compare-and-set of a provider's stored credential) on every provider: it writes only
 * while the stored value is still the expected one, `updatedAt` moves only when it wins, two concurrent swaps from
 * the same value cannot both win, and a swap never reaches another tenant's provider.
 */
import { expect, it } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import { describeForEachProvider } from './db-parity.helper';

const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

async function makeTenant(db: DatabaseProvider, prefix: string): Promise<{ tenantId: string; dbName: string }> {
  const slug = `${prefix}-${uniq()}`;
  const dbName = `tenant_${slug.replace(/-/g, '_')}`;
  const tenant = await db.createTenant({ companyName: prefix, slug, dbName, licenseType: 'FREE', ownerId: 'owner-1' });
  return { tenantId: String(tenant._id), dbName };
}

async function makeProvider(db: DatabaseProvider, tenantId: string, credentialsEnc: string): Promise<string> {
  const record = await db.createProvider({
    tenantId, key: `p-${uniq()}`, type: 'model', driver: 'openai', label: 'Provider', status: 'active',
    credentialsEnc, settings: {}, createdBy: 'u1',
  } as never);
  return String(record._id);
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describeForEachProvider('Provider credential compare-and-set', (getDb) => {
  it('swaps while the stored credential is the expected one, and only then moves updatedAt', async () => {
    const db: DatabaseProvider = getDb();
    const { tenantId, dbName } = await makeTenant(db, 'swap');
    await db.switchToTenant(dbName);
    const id = await makeProvider(db, tenantId, 'enc-1');
    const before = await db.findProviderById(id);

    await wait(5);
    expect(await db.swapProviderCredentials(id, 'enc-0', 'enc-x')).toBe(false);
    const unchanged = await db.findProviderById(id);
    expect(unchanged?.credentialsEnc).toBe('enc-1');
    expect(new Date(unchanged!.updatedAt!).getTime()).toBe(new Date(before!.updatedAt!).getTime());

    expect(await db.swapProviderCredentials(id, 'enc-1', 'enc-2')).toBe(true);
    const swapped = await db.findProviderById(id);
    expect(swapped?.credentialsEnc).toBe('enc-2');
    expect(new Date(swapped!.updatedAt!).getTime()).toBeGreaterThan(new Date(before!.updatedAt!).getTime());

    // The old value no longer matches.
    expect(await db.swapProviderCredentials(id, 'enc-1', 'enc-3')).toBe(false);
    expect((await db.findProviderById(id))?.credentialsEnc).toBe('enc-2');
  });

  it('treats an empty stored credential as a value, which a null expectation does not match', async () => {
    const db: DatabaseProvider = getDb();
    const { tenantId, dbName } = await makeTenant(db, 'swap-empty');
    await db.switchToTenant(dbName);
    const id = await makeProvider(db, tenantId, '');

    expect(await db.swapProviderCredentials(id, null, 'enc-1')).toBe(false);
    expect((await db.findProviderById(id))?.credentialsEnc).toBe('');
    expect(await db.swapProviderCredentials(id, '', 'enc-1')).toBe(true);
    expect((await db.findProviderById(id))?.credentialsEnc).toBe('enc-1');
    expect(await db.swapProviderCredentials(id, null, 'enc-2')).toBe(false);
  });

  it('is false for a provider that is gone', async () => {
    const db: DatabaseProvider = getDb();
    const { tenantId, dbName } = await makeTenant(db, 'swap-gone');
    await db.switchToTenant(dbName);
    const id = await makeProvider(db, tenantId, 'enc-1');
    expect(await db.deleteProvider(id)).toBe(true);
    expect(await db.swapProviderCredentials(id, 'enc-1', 'enc-2')).toBe(false);
  });

  it('lets exactly one of two concurrent swaps from the same value win', async () => {
    const db: DatabaseProvider = getDb();
    const { tenantId, dbName } = await makeTenant(db, 'swap-race');
    await db.switchToTenant(dbName);
    const id = await makeProvider(db, tenantId, 'enc-1');

    const results = await Promise.all([
      db.swapProviderCredentials(id, 'enc-1', 'enc-a'),
      db.swapProviderCredentials(id, 'enc-1', 'enc-b'),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const winner = results[0] ? 'enc-a' : 'enc-b';
    expect((await db.findProviderById(id))?.credentialsEnc).toBe(winner);
  });

  it('never reaches the provider of another tenant', async () => {
    const db: DatabaseProvider = getDb();
    const a = await makeTenant(db, 'swap-a');
    const b = await makeTenant(db, 'swap-b');
    await db.switchToTenant(a.dbName);
    const id = await makeProvider(db, a.tenantId, 'enc-1');

    await db.switchToTenant(b.dbName);
    expect(await db.swapProviderCredentials(id, 'enc-1', 'stolen')).toBe(false);

    await db.switchToTenant(a.dbName);
    expect((await db.findProviderById(id))?.credentialsEnc).toBe('enc-1');
  });
});
