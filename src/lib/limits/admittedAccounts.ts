/**
 * Accounts a portal admission writes, and how it takes such a write back when the pool is over its ceiling once the write was
 * made (another admission got in while this one stalled past its lease; see `admission.ts`). Two rules hold for every caller:
 *
 *   - nothing an admission wrote is DELETED: somebody else may already hold the account (a request that resolved the same
 *     identity, an SSO sign-in of the same person). An account the admission created or enabled is disabled again; a role it
 *     gave is taken back, together with everything else that write replaced (the service permissions a move to the portal
 *     clears, for one);
 *   - the take-back is conditional on the account still being what the admission made it, checked by the database as it writes
 *     (a guarded update): a later decision (an administrator's role change or disable) is never undone. The pool may then stay
 *     over its ceiling until somebody leaves it: that decision was made after the admission, by somebody entitled to make it.
 *     A write that gives a role is itself conditional on the account it was decided from, so a decision made before it (a
 *     demotion while the admission stalled) is not overwritten either, and what a take-back writes back is what was there.
 *
 * What the platform cached about the account is dropped once it is taken back, so a request that holds it already sees it.
 */
import { createLogger } from '@/lib/core/logger';
import type { DatabaseProvider, IUser, UserWriteGuard } from '@/lib/database';
import { invalidateUserAuthState } from '@/lib/services/users/userAuthState';
import { withPortalAdmission } from './admission';
import { assertSeats } from './seats';
import type { PlanLimitSource } from './types';

const log = createLogger('limits:admission');

/**
 * `disabledBy` of an account that a portal admission took back out of a full pool. Like an inactivity disable, a sign-in of
 * that person brings it back through the portal seat check (delegated identities and SSO); an administrator can enable it.
 */
export const ADMISSION_WITHDRAWN_BY = 'system:admission';
/** The reason written beside it. */
export const ADMISSION_WITHDRAWN_REASON = 'portal seats full';

/** Takes an account that an admission created back out of the pool: disabled while it is still active (nothing else changes). */
export async function withdrawAdmittedAccount(db: DatabaseProvider, tenantDbName: string, userId: string): Promise<void> {
  const withdrawn = await db.updateUser(
    userId,
    { status: 'disabled', disabledAt: new Date(), disabledBy: ADMISSION_WITHDRAWN_BY, disabledReason: ADMISSION_WITHDRAWN_REASON },
    { status: 'active' },
  );
  if (withdrawn) await invalidateUserAuthState(tenantDbName, userId);
  else log.info('An account an admission created was no longer active when the admission took it back; left as it is', { userId });
}

/**
 * A new account that takes a portal seat (an administrator's invitation of a portal user): the seat check and the account are
 * ONE admission. Over the ceiling once it is written, the account is taken back out of the pool ({@link withdrawAdmittedAccount})
 * and the caller is told to try again.
 */
export async function admitNewPortalAccount(
  db: DatabaseProvider,
  input: { tenantId: string; tenantDbName: string; source: PlanLimitSource },
  create: () => Promise<IUser>,
): Promise<IUser> {
  return withPortalAdmission(input.tenantId, async (scope) => {
    await assertSeats({ tenantId: input.tenantId, kind: 'portal', source: input.source });
    const created = await create();
    scope.written(() => withdrawAdmittedAccount(db, input.tenantDbName, String(created._id)));
    return created;
  });
}

/**
 * A write made only while the account is still exactly as it was read: its role, and its revision (every write of an account
 * moves it on). With it, a write that gives a role cannot overwrite a decision made after the account was read, and the fields it
 * replaces are known: they are the ones read.
 */
export function unchangedSinceRead(read: Pick<IUser, 'role' | 'updatedAt'>): UserWriteGuard {
  return { role: read.role, ...(read.updatedAt ? { updatedAt: new Date(read.updatedAt) } : {}) };
}

/**
 * Takes back a role an admission gave: writes back `replaced`, everything that write replaced as it was before (the role, and
 * whatever else the same write changed), and only while the account is exactly as that write left it (`written`, the account the
 * admission's write returned: its role and its revision). Any write of the account since - an administrator's role change, even
 * back to the same role, or a change of its permissions - keeps the account as it is; the pool may then stay over its ceiling
 * until somebody leaves it. (The forward write itself must have been conditional on the account it was decided from, so that
 * `replaced` is what it overwrote: see the callers.)
 */
export async function restoreAdmittedAccount(
  db: DatabaseProvider,
  tenantDbName: string,
  written: Pick<IUser, '_id' | 'role' | 'updatedAt'>,
  replaced: Partial<IUser> & Pick<IUser, 'role'>,
): Promise<void> {
  const userId = String(written._id);
  const restored = await db.updateUser(userId, replaced, unchangedSinceRead(written));
  if (restored) await invalidateUserAuthState(tenantDbName, userId);
  else log.info('The account was written again after an admission gave it its role; it stays as it is', { userId });
}
