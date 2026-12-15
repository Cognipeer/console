/**
 * Which department / cost centre fields of which people the community core treats as the directory's. The answer comes
 * from the resolver the enterprise overlay registers; with none registered (the community edition) nothing is locked.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerDirectoryAttributeSyncResolver, resolveDirectoryAttributeSync } from '@/enterprise/directory-attribute-sync';
import { lockedAttributesOf, lockedAttributesPredicate } from '@/lib/services/users/attributeManagement';

const tenant = { tenantDbName: 'tenant_acme', tenantId: 't1' };
const ldapPerson = { authProvider: 'ldap' };
const oidcPerson = { authProvider: 'oidc' };
const localPerson = { authProvider: 'local' };

afterEach(() => registerDirectoryAttributeSyncResolver(null));

describe('the attribute-sync seam', () => {
  it('has nothing locked without a registered resolver', async () => {
    expect((await resolveDirectoryAttributeSync(tenant))?.size).toBe(0);
    expect(await lockedAttributesOf(tenant, ldapPerson)).toEqual([]);
  });

  it('answers per provider, and a resolver that fails answers "unknown", not "nothing mapped"', async () => {
    registerDirectoryAttributeSyncResolver(async () => ({ ldap: ['department', 'costCenter'], oidc: ['costCenter'] }));
    const mapped = await resolveDirectoryAttributeSync(tenant);
    expect([...(mapped?.get('ldap') ?? [])]).toEqual(['department', 'costCenter']);

    registerDirectoryAttributeSyncResolver(async () => { throw new Error('settings unreadable'); });
    expect(await resolveDirectoryAttributeSync(tenant)).toBeNull();
  });
});

describe('lockedAttributesPredicate', () => {
  it('locks the mapped fields of the accounts of that directory only', async () => {
    registerDirectoryAttributeSyncResolver(async () => ({ ldap: ['costCenter'], oidc: ['department', 'costCenter'] }));
    const locked = await lockedAttributesPredicate(tenant, [ldapPerson, oidcPerson, localPerson]);
    expect(locked(ldapPerson)).toEqual(['costCenter']);
    expect(locked(oidcPerson)).toEqual(['department', 'costCenter']);
    expect(locked(localPerson)).toEqual([]);
  });

  it('while the connection settings cannot be read, locks every field of a directory account and none of a local one', async () => {
    registerDirectoryAttributeSyncResolver(async () => { throw new Error('settings unreadable'); });
    const locked = await lockedAttributesPredicate(tenant, [ldapPerson, oidcPerson, localPerson]);
    expect(locked(ldapPerson)).toEqual(['department', 'costCenter']);
    expect(locked(oidcPerson)).toEqual(['department', 'costCenter']);
    expect(locked(localPerson)).toEqual([]);
  });

  it('does not ask the resolver when the page holds no directory account', async () => {
    const resolver = vi.fn(async () => ({ ldap: ['department' as const] }));
    registerDirectoryAttributeSyncResolver(resolver);
    const locked = await lockedAttributesPredicate(tenant, [localPerson, {}]);
    expect(resolver).not.toHaveBeenCalled();
    expect(locked(ldapPerson)).toEqual([]);
  });
});
