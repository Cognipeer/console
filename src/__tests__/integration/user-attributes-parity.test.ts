/**
 * Department and cost centre of a person, on every provider.
 *
 *   person    set at creation or by an update, read back, changed, and cleared: a key present with no value removes the
 *             attribute (Mongo must not keep a null, SQLite must not keep an empty string); an update that does not
 *             name the attribute leaves it alone
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseProvider, IUser } from '@/lib/database';
import { describeForEachProvider } from './db-parity.helper';

describeForEachProvider('department and cost centre', (getDb) => {
  let db: DatabaseProvider;
  let tenantId: string;
  let tenantDbName: string;
  const run = <T,>(fn: () => Promise<T>): Promise<T> => db.runWithTenant!(tenantDbName, fn);

  const base = () => ({ tenantId, password: 'x', role: 'user' as const, licenseId: 'FREE', features: [] as string[] });
  const mk = (email: string, extra: Partial<IUser> = {}) => db.createUser({ ...base(), email, name: email.split('@')[0], ...extra });
  const reread = async (id: unknown): Promise<IUser> => (await db.findUserById(String(id)))!;

  beforeAll(async () => {
    db = getDb();
    const slug = `attr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    tenantDbName = `tenant_${slug}`;
    const row = await db.createTenant({ companyName: 'Attributes', slug, dbName: tenantDbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(row._id);
  });
  afterAll(() => undefined);
  beforeEach(async () => {
    await run(async () => {
      for (const user of await db.listUsers({ includeExternal: true })) await db.deleteUser(String(user._id));
    });
  });

  describe('a person', () => {
    it('keeps the values given at creation', async () => {
      await run(async () => {
        const created = await mk('ada@x.test', { department: 'Sales', costCenter: 'CC-1' });
        expect(created).toMatchObject({ department: 'Sales', costCenter: 'CC-1' });
        expect(await reread(created._id)).toMatchObject({ department: 'Sales', costCenter: 'CC-1' });
      });
    });

    it('has neither attribute unless one was set', async () => {
      await run(async () => {
        const created = await mk('plain@x.test');
        const found = await reread(created._id);
        expect(found.department).toBeUndefined();
        expect(found.costCenter).toBeUndefined();
      });
    });

    it('sets and changes the attributes by an update, one at a time', async () => {
      await run(async () => {
        const created = await mk('bob@x.test');
        await db.updateUser(String(created._id), { department: 'Ops' });
        expect(await reread(created._id)).toMatchObject({ department: 'Ops' });
        await db.updateUser(String(created._id), { costCenter: 'CC-9' });
        expect(await reread(created._id)).toMatchObject({ department: 'Ops', costCenter: 'CC-9' });
        await db.updateUser(String(created._id), { department: 'Support' });
        expect(await reread(created._id)).toMatchObject({ department: 'Support', costCenter: 'CC-9' });
      });
    });

    it('leaves an attribute alone when the update does not name it', async () => {
      await run(async () => {
        const created = await mk('keep@x.test', { department: 'Sales', costCenter: 'CC-1' });
        await db.updateUser(String(created._id), { name: 'Renamed' });
        expect(await reread(created._id)).toMatchObject({ name: 'Renamed', department: 'Sales', costCenter: 'CC-1' });
      });
    });

    it('clears an attribute when the key is present with no value, and leaves no null or empty text behind', async () => {
      await run(async () => {
        const created = await mk('clear@x.test', { department: 'Sales', costCenter: 'CC-1' });
        await db.updateUser(String(created._id), { department: undefined });
        const after = await reread(created._id);
        expect(after.department).toBeUndefined();
        expect(after.costCenter).toBe('CC-1');
        expect((after as unknown as Record<string, unknown>).department).not.toBeNull();

        await db.updateUser(String(created._id), { costCenter: '' });
        const cleared = await reread(created._id);
        expect(cleared.costCenter).toBeUndefined();
      });
    });

    it('lists the attributes with the people', async () => {
      await run(async () => {
        await mk('one@x.test', { department: 'Sales' });
        await mk('two@x.test');
        const byEmail = new Map((await db.listUsers()).map((user) => [user.email, user]));
        expect(byEmail.get('one@x.test')?.department).toBe('Sales');
        expect(byEmail.get('two@x.test')?.department).toBeUndefined();
      });
    });
  });
});
