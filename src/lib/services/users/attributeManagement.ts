/**
 * Whose department and cost centre are decided by a directory: the people screens show such a field as "Managed by your
 * directory" and the profile endpoint refuses to change it (`directory_managed`).
 *
 * A field is the directory's when the person signs in through a directory (LDAP, SSO) whose connection maps that
 * attribute right now (`@/enterprise/directory-attribute-sync`, answered by the enterprise overlay from the live settings).
 * A local account, and a directory account whose attribute is not mapped, stay editable by hand.
 *
 * One lookup answers for a whole page of people, and it is only made when the page has an account that comes from a
 * directory at all, so a workspace of local accounts (and the community edition) pays nothing.
 */

import { resolveDirectoryAttributeSync } from '@/enterprise/directory-attribute-sync';
import { isDirectoryManaged, providerOf } from '@/lib/iam/identity';
import { USER_ATTRIBUTE_FIELDS, type UserAttributeField } from '@/lib/database/provider/userAttributes';

export interface AttributeManagementTenant {
  tenantDbName: string;
  tenantId: string;
}

type PersonFacts = { authProvider?: unknown };

const none = (): UserAttributeField[] => [];

/** A function telling which attributes of a given person of this workspace follow the directory. */
export async function lockedAttributesPredicate(
  tenant: AttributeManagementTenant,
  people: readonly PersonFacts[],
): Promise<(person: PersonFacts) => UserAttributeField[]> {
  if (!people.some((person) => isDirectoryManaged(person))) return none;
  const mapped = await resolveDirectoryAttributeSync(tenant);
  // The connection settings could not be read: any field of a directory account may be the directory's, so none is
  // changed by hand until they can be read again. A local account stays editable.
  if (mapped === null) return (person) => (isDirectoryManaged(person) ? [...USER_ATTRIBUTE_FIELDS] : []);
  if (mapped.size === 0) return none;
  return (person) => {
    const fields = mapped.get(providerOf(person));
    return fields ? USER_ATTRIBUTE_FIELDS.filter((field) => fields.has(field)) : [];
  };
}

/** The attributes of this one person that follow the directory. */
export async function lockedAttributesOf(tenant: AttributeManagementTenant, person: PersonFacts): Promise<UserAttributeField[]> {
  return (await lockedAttributesPredicate(tenant, [person]))(person);
}
