/**
 * The lifecycle of external accounts (people of a host application that arrive through a portal's embed).
 *
 * An external account takes a PORTAL seat for as long as it is active (lib/limits/seats.ts), so the workspace must not keep
 * paying for people who stopped coming:
 *
 *   - an active external account not seen for {@link EXTERNAL_INACTIVITY_DAYS} days is DISABLED by the system
 *     (`disabledBy` = {@link INACTIVITY_DISABLED_BY}). Nothing is deleted: the row, its identity link and its conversations stay;
 *   - when that person comes back, the embed sign-in brings the account back (`reviveInactiveExternal`), through the portal
 *     seat check. An account an ADMINISTRATOR disabled (or a directory sync did) is never brought back this way. The same holds for
 *     an account a portal admission took back out of a full pool ({@link ADMISSION_WITHDRAWN_BY}): the person is let in again
 *     when a seat is free;
 *   - an external account that has been disabled for {@link EXTERNAL_PII_DAYS} days loses what identifies the person in the
 *     workspace: name and email are replaced. The identity link (issuer + subject, a pseudonym the host application chose)
 *     and the conversations stay, so a person who returns years later finds their history under a profile the next token fills in.
 *
 * Both rules only act on `kind` external. Members, portal users who signed up themselves and service accounts are never touched.
 * Nothing here backfills anything: an account with no `lastSeenAt` counts from `createdAt`.
 */

import { createLogger } from '@/lib/core/logger';
import { runWithTenantScope, type IUser } from '@/lib/database';
import { REMOVED_PERSON_NAME } from '@/lib/database/provider/userGuard';
import { ADMISSION_WITHDRAWN_BY } from '@/lib/limits/admittedAccounts';
import { isPlanLimitError } from '@/lib/limits/errors';
import { setUserStatus } from '@/lib/services/users/userLifecycle';
import { isUserDisabled } from '@/lib/services/users/userAuthState';

const logger = createLogger('iam:external-lifecycle');

/** Days without a sign-in before an external account is disabled by the system. */
export const EXTERNAL_INACTIVITY_DAYS = 90;
/** Days a disabled external account keeps its name and email before they are replaced. */
export const EXTERNAL_PII_DAYS = 365;
/** `disabledBy` of an account the system disabled for inactivity: the only kind a sign-in brings back. */
export const INACTIVITY_DISABLED_BY = 'system:inactivity';
/** The reason written beside it. */
export const INACTIVITY_DISABLED_REASON = 'inactive';
/** A sign-in refreshes `lastSeenAt` at most this often (one write an hour for a busy person, not one per request). */
export const LAST_SEEN_TOUCH_MS = 60 * 60 * 1000;
/** Accounts read per page when the sweep walks a workspace. */
const PAGE = 200;
/**
 * Pages a single sweep reads at most, of EACH list (a workspace with more due accounts is finished by the next sweep: both lists
 * only hold accounts that are due, and every account the sweep handles leaves its list, so a capped sweep always makes progress).
 */
const MAX_PAGES = 100;

const DAY_MS = 86_400_000;

/** The moment an external account was last seen: its `lastSeenAt`, else when it was made. */
export function lastSeenOf(user: Pick<IUser, 'lastSeenAt' | 'createdAt'>): number {
  const seen = user.lastSeenAt ?? user.createdAt;
  const time = seen instanceof Date ? seen.getTime() : new Date(seen as unknown as string).getTime();
  return Number.isFinite(time) ? time : 0;
}

/** True when an active external account has not been seen for the inactivity window. Pure. */
export function isInactiveExternal(user: Pick<IUser, 'kind' | 'status' | 'lastSeenAt' | 'createdAt'>, now: number, days = EXTERNAL_INACTIVITY_DAYS): boolean {
  if (user.kind !== 'external' || user.status === 'disabled') return false;
  return now - lastSeenOf(user) >= days * DAY_MS;
}

/** True when a disabled external account has been disabled long enough for its name and email to go. Pure. */
export function isDueForPiiRemoval(user: Pick<IUser, 'kind' | 'status' | 'disabledAt' | 'email' | 'name'>, now: number, days = EXTERNAL_PII_DAYS): boolean {
  if (user.kind !== 'external' || user.status !== 'disabled' || !user.disabledAt) return false;
  if (!user.email && user.name === REMOVED_NAME) return false; // already done
  return now - new Date(user.disabledAt).getTime() >= days * DAY_MS;
}

/** What a removed profile reads as. */
export const REMOVED_NAME = REMOVED_PERSON_NAME;

/** True when the account was disabled by the inactivity sweep (so a sign-in may bring it back). */
export function wasDisabledForInactivity(user: Pick<IUser, 'kind' | 'status' | 'disabledBy'>): boolean {
  return user.kind === 'external' && user.status === 'disabled' && user.disabledBy === INACTIVITY_DISABLED_BY;
}

/**
 * True when the system disabled the account and a sign-in may bring it back: the inactivity sweep did, or a portal admission
 * took it back out of a full pool. (An administrator's or a directory's disable is never undone this way.)
 */
export function wasDisabledBySystem(user: Pick<IUser, 'kind' | 'status' | 'disabledBy'>): boolean {
  return user.kind === 'external' && user.status === 'disabled' && (user.disabledBy === INACTIVITY_DISABLED_BY || user.disabledBy === ADMISSION_WITHDRAWN_BY);
}

export interface ReviveContext {
  tenantDbName: string;
  tenantId: string;
}

/**
 * Brings an external account that the system disabled (the inactivity sweep, or an admission that took it back out of a full
 * pool) back, through the portal seat check, or returns null when the account is not of that kind (the caller then refuses it
 * as disabled). Throws {@link ExternalSeatRefusal} when the workspace has no portal seat left to give back.
 */
export async function reviveInactiveExternal(context: ReviveContext, user: IUser): Promise<IUser | null> {
  if (!wasDisabledBySystem(user)) return null;
  const disabledBy = user.disabledBy as string;
  // One conditional transition: the account is brought back only while it is STILL disabled by the system, by the very
  // disable the caller saw (`user` may be old: an administrator may have disabled the account since, which replaced it). It is
  // also the portal seat check: a person who takes a portal seat again is admitted by `setUserStatus` as ONE step with the
  // write, under the workspace's one admission at a time, so two people coming back at once never both pass the ceiling.
  let result: Awaited<ReturnType<typeof setUserStatus>>;
  try {
    result = await setUserStatus({
      tenantDbName: context.tenantDbName,
      tenantId: context.tenantId,
      actor: { type: 'system', userId: disabledBy },
      targetUserId: String(user._id),
      status: 'active',
      reason: 'returned',
      ifDisabled: { by: disabledBy, at: user.disabledAt ?? null },
    });
  } catch (error) {
    if (isPlanLimitError(error) && error.code === 'seat_limit_reached') throw new ExternalSeatRefusal(error.message);
    throw error;
  }
  if (!result.ok) return null;
  if (result.changed) return result.user;
  // nothing was written: the account is active (the same person arrived twice at once, another node brought it back) or it
  // is disabled for another reason now (an administrator's disable), which stays
  return isUserDisabled(result.user) ? null : result.user;
}

/** The workspace has no portal seat left (its ceiling is reached) for an external person who came back. */
export class ExternalSeatRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExternalSeatRefusal';
  }
}

export interface SweepResult {
  /** Active external accounts looked at. */
  checked: number;
  /** Accounts disabled for inactivity. */
  disabled: number;
  /** Disabled accounts whose name and email were removed. */
  anonymized: number;
}

/** What bounds one sweep (the defaults are what runs; a test makes them small). */
export interface SweepOptions {
  /** Accounts read per page. */
  page?: number;
  /** Pages read at most from each of the two lists. */
  maxPages?: number;
}

/**
 * One workspace: disables the external accounts that stopped coming and removes the profile of those disabled long enough.
 * Never throws for one account (it is logged and the next one is tried); a failure to list stops the sweep, the next one resumes.
 *
 * Both lists are asked for only what is DUE (not seen since the cutoff; disabled before the cutoff and not yet removed), so every
 * account a sweep handles leaves its list, and a sweep that stops at its page cap leaves the rest for the next one at the head of
 * the list: no account is hidden behind accounts that are not due. Each change is written conditionally (see below), so an
 * account that changed after it was listed (a sign-in, an administrator, a returning person) is left as it now is.
 */
export async function sweepExternalAccounts(context: ReviveContext, now: number = Date.now(), options: SweepOptions = {}): Promise<SweepResult> {
  const result: SweepResult = { checked: 0, disabled: 0, anonymized: 0 };
  const { tenantDbName, tenantId } = context;
  const pageSize = options.page ?? PAGE;
  const maxPages = options.maxPages ?? MAX_PAGES;

  // 1. the ones that stopped coming. The list holds only due accounts, and each one handled leaves it (disabled, or no longer
  // due because the person signed in meanwhile): the next page starts after the accounts that did NOT leave (a failure), or the
  // accounts that moved up into the page just read would be skipped until the next sweep.
  const inactiveBefore = new Date(now - EXTERNAL_INACTIVITY_DAYS * DAY_MS);
  let offset = 0;
  for (let page = 0; page < maxPages; page += 1) {
    const batch = await runWithTenantScope(tenantDbName, (db) =>
      db.iamListUsers({ tenantId, external: true, status: 'active', lastSeenBefore: inactiveBefore, limit: pageSize, offset, sort: 'createdAt', dir: 'asc' }));
    let stayed = 0;
    for (const user of batch.items) {
      result.checked += 1;
      try {
        // (conditional on the account being active and still unseen since the cutoff when it is written)
        const done = await setUserStatus({
          tenantDbName,
          tenantId,
          actor: { type: 'system', userId: INACTIVITY_DISABLED_BY },
          targetUserId: String(user._id),
          status: 'disabled',
          reason: INACTIVITY_DISABLED_REASON,
          ifInactiveSince: inactiveBefore,
        });
        if (done.ok && done.changed) result.disabled += 1;
      } catch (error) {
        stayed += 1;
        logger.warn('Could not disable an inactive external account', { tenantDbName, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (!batch.hasMore) break;
    offset += stayed;
  }

  // 2. the ones disabled long enough to lose their profile (those whose profile is already removed are not listed)
  const disabledBefore = new Date(now - EXTERNAL_PII_DAYS * DAY_MS);
  offset = 0;
  for (let page = 0; page < maxPages; page += 1) {
    const batch = await runWithTenantScope(tenantDbName, (db) =>
      db.iamListUsers({ tenantId, external: true, status: 'disabled', disabledBefore, profileRemoved: false, limit: pageSize, offset, sort: 'createdAt', dir: 'asc' }));
    let stayed = 0;
    for (const user of batch.items) {
      try {
        // Conditional: only while the account is still disabled by the very disable that was listed. A person who came back
        // (and whose sign-in refreshed name and email) or an administrator's new disable is left as it now is.
        // (`emailLower` too: MongoDB keeps both and only rewrites the lower-case form when the new address is not empty)
        const removed = await runWithTenantScope(tenantDbName, (db) => db.updateUser(
          String(user._id),
          { name: REMOVED_NAME, email: '', emailLower: '' },
          { status: 'disabled', disabledBy: user.disabledBy ?? null, disabledAt: user.disabledAt ?? null },
        ));
        if (removed) result.anonymized += 1;
      } catch (error) {
        stayed += 1;
        logger.warn('Could not remove the profile of a long-disabled external account', { tenantDbName, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (!batch.hasMore) break;
    offset += stayed;
  }

  if (result.disabled > 0 || result.anonymized > 0) {
    logger.info('Swept the external accounts of a workspace', { tenantDbName, ...result });
  }
  return result;
}
