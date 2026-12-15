/**
 * The condition of a guarded user write (`updateUser(id, data, guard)`, see {@link UserWriteGuard}) and the words the
 * retention rule writes into a removed profile. Shared by the three providers so they cannot disagree.
 */
import type { IUser } from './types.base';
import type { UserWriteGuard } from './types.extended';

/** What the retention rule writes as the name of a profile it removed (the email is emptied). */
export const REMOVED_PERSON_NAME = 'Removed person';

function timeOf(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(time) ? time : null;
}

/** The moment an account was last seen: its `lastSeenAt`, else when it was made (0 when neither is readable). */
export function lastSeenTimeOf(user: Pick<IUser, 'lastSeenAt' | 'createdAt'>): number {
  return timeOf(user.lastSeenAt) ?? timeOf(user.createdAt) ?? 0;
}

/** True when the account, as it is now, satisfies every field of the guard. Used by the SQL providers inside their write section. */
export function userMatchesGuard(user: IUser, guard: UserWriteGuard): boolean {
  if (guard.status !== undefined && (user.status === 'disabled') !== (guard.status === 'disabled')) return false;
  if (guard.disabledBy !== undefined && (user.disabledBy ?? null) !== guard.disabledBy) return false;
  if (guard.disabledAt !== undefined && timeOf(user.disabledAt) !== timeOf(guard.disabledAt)) return false;
  if (guard.kind !== undefined && (user.kind === 'external') !== (guard.kind === 'external')) return false;
  if (guard.lastSeenBefore !== undefined && !(lastSeenTimeOf(user) < guard.lastSeenBefore.getTime())) return false;
  if (guard.role !== undefined && user.role !== guard.role) return false;
  if (guard.updatedAt !== undefined && timeOf(user.updatedAt) !== timeOf(guard.updatedAt)) return false;
  return true;
}

/** The same guard as conditions of a MongoDB filter (to be AND-ed with the id), for the one atomic conditional update. */
export function userGuardConditions(guard: UserWriteGuard): Record<string, unknown>[] {
  const and: Record<string, unknown>[] = [];
  if (guard.status === 'disabled') and.push({ status: 'disabled' });
  else if (guard.status === 'active') and.push({ status: { $ne: 'disabled' } });
  // equals null: absent or null
  if (guard.disabledBy !== undefined) and.push({ disabledBy: guard.disabledBy });
  if (guard.disabledAt !== undefined) and.push({ disabledAt: guard.disabledAt });
  if (guard.kind === 'external') and.push({ kind: 'external' });
  else if (guard.kind === 'member') and.push({ kind: { $ne: 'external' } });
  if (guard.lastSeenBefore !== undefined) {
    and.push({ $or: [{ lastSeenAt: { $lt: guard.lastSeenBefore } }, { lastSeenAt: null, createdAt: { $lt: guard.lastSeenBefore } }] });
  }
  if (guard.role !== undefined) and.push({ role: guard.role });
  if (guard.updatedAt !== undefined) and.push({ updatedAt: new Date(guard.updatedAt) });
  return and;
}
