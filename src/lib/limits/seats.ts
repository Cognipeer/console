/**
 * Seat limits.
 *
 *   console seats  accounts that can sign in with owner, admin, project_admin or user (pending invitations are user rows,
 *                  status active, not yet accepted, so the count already includes them). HARD: refused at the limit.
 *   portal seats   every person who uses a portal and is not a console member: `portal_user` accounts AND external
 *                  accounts (people of a host application, who arrive through a portal's embed). SOFT: passing the limit
 *                  is allowed and reported (`overage`) until the license's `portalCeiling`; with no ceiling a workspace
 *                  over its portal seats is never refused.
 *
 * Not seats: disabled accounts and service accounts (`canLogin` false and not external). Counted through
 * `iamCountUsers`, which reads the TENANT db: call inside the caller's tenant scope.
 */
import { createLogger } from '@/lib/core/logger';
import { getDatabase, type IUser } from '@/lib/database';
import { decideLimit } from './decide';
import { PlanLimitError } from './errors';
import { outcomeEventFor } from './events';
import { notePeak } from './peaks';
import { resolveTenantPlan } from './tenantLimits';
import type { PlanLimitDecision, PlanLimitSource } from './types';

const log = createLogger('limits:seats');

export type SeatKind = 'console' | 'portal';

export const CONSOLE_SEAT_ROLES = ['owner', 'admin', 'project_admin', 'user'] as const;
export const PORTAL_SEAT_ROLES = ['portal_user'] as const;

/** Portal seats are soft (overage until the ceiling), console seats are hard. */
const SOFT_SEATS: Readonly<Record<SeatKind, boolean>> = { console: false, portal: true };

/** The peak dimension the usage page's "24 h peak" reads for portal seats. */
export const PORTAL_SEATS_PEAK_DIMENSION = 'seats_portal';

/** What the portal seats in use are made of. */
export interface PortalSeatSplit {
  /** Invited and signed-in `portal_user` accounts. */
  members: number;
  /** External accounts (people of a host application). */
  externals: number;
}

export async function countPortalSeatSplit(tenantId: string): Promise<PortalSeatSplit> {
  const db = await getDatabase();
  const [members, externals] = await Promise.all([
    db.iamCountUsers({ tenantId, roles: [...PORTAL_SEAT_ROLES], status: 'active', canLogin: true, external: false }),
    // (an external account cannot sign in by design, so `canLogin` is not asked of it)
    db.iamCountUsers({ tenantId, status: 'active', external: true }),
  ]);
  return { members, externals };
}

/** One issuer's share of the external accounts. */
export interface IssuerSeatCount {
  issuer: string;
  count: number;
}

/** External accounts read at most this many at a time, and this many in all, when they are tallied by issuer. */
const ISSUER_PAGE = 200;
const ISSUER_MAX_PAGES = 25;

/**
 * The active external accounts by issuer (`externalIds` keys), largest first. Walks the accounts a page at a time (there is no
 * index by issuer); `truncated` says more than {@link ISSUER_PAGE} x {@link ISSUER_MAX_PAGES} exist and the tally is partial.
 * For the usage page, never for a decision.
 */
export async function externalSeatsByIssuer(tenantId: string): Promise<{ issuers: IssuerSeatCount[]; truncated: boolean }> {
  const db = await getDatabase();
  const tally = new Map<string, number>();
  let truncated = false;
  for (let page = 0; page < ISSUER_MAX_PAGES; page += 1) {
    const batch = await db.iamListUsers({ tenantId, external: true, status: 'active', limit: ISSUER_PAGE, offset: page * ISSUER_PAGE, sort: 'createdAt', dir: 'asc' });
    for (const user of batch.items) {
      // (an account holds at most one subject per issuer; one that holds none is counted under an empty issuer)
      const issuers = Object.keys(user.externalIds ?? {});
      for (const issuer of issuers.length > 0 ? issuers : ['']) tally.set(issuer, (tally.get(issuer) ?? 0) + 1);
    }
    if (!batch.hasMore) break;
    if (page === ISSUER_MAX_PAGES - 1) truncated = true;
  }
  const issuers = [...tally.entries()].map(([issuer, count]) => ({ issuer, count })).sort((a, b) => b.count - a.count || a.issuer.localeCompare(b.issuer));
  return { issuers, truncated };
}

/** Seats in use for one kind (people who can sign in, invited ones included; for portal seats also the external people). */
export async function countSeats(tenantId: string, kind: SeatKind): Promise<number> {
  if (kind === 'portal') {
    const split = await countPortalSeatSplit(tenantId);
    return split.members + split.externals;
  }
  const db = await getDatabase();
  return db.iamCountUsers({
    tenantId,
    roles: [...CONSOLE_SEAT_ROLES],
    status: 'active',
    canLogin: true,
    external: false,
  });
}

export async function checkSeats(input: {
  tenantId: string;
  kind: SeatKind;
  adding?: number;
  source?: PlanLimitSource;
}): Promise<PlanLimitDecision> {
  const { tenantId, kind } = input;
  const plan = await resolveTenantPlan(tenantId);
  const limit = plan.limits?.seats[kind];
  if (plan.mode === 'off' || limit === undefined) {
    return { allowed: true, outcome: 'allowed', kind: 'seats', dimension: kind, limit };
  }
  let used: number;
  try {
    used = await countSeats(tenantId, kind);
  } catch (error) {
    log.warn('Seats could not be counted, failing open', {
      tenantId,
      kind,
      error: error instanceof Error ? error.message : String(error),
    });
    return { allowed: true, outcome: 'allowed', kind: 'seats', dimension: kind, limit };
  }
  if (kind === 'portal') notePeak(tenantId, PORTAL_SEATS_PEAK_DIMENSION, used);
  const decision = decideLimit({
    kind: 'seats',
    dimension: kind,
    mode: plan.mode,
    limit,
    used,
    amount: input.adding ?? 1,
    soft: SOFT_SEATS[kind],
    ...(kind === 'portal' && plan.limits?.seats.portalCeiling !== undefined ? { ceiling: plan.limits.seats.portalCeiling } : {}),
  });
  if (decision.outcome !== 'allowed') {
    outcomeEventFor(decision, { tenantId, source: input.source });
  }
  if (!decision.allowed && kind === 'portal') {
    // (what a person is told when the ceiling, not the limit, is what stopped them)
    decision.limit = Math.max(limit, plan.limits?.seats.portalCeiling ?? limit);
  }
  return decision;
}

export async function assertSeats(input: {
  tenantId: string;
  kind: SeatKind;
  adding?: number;
  source?: PlanLimitSource;
}): Promise<void> {
  const decision = await checkSeats(input);
  if (decision.allowed) return;
  throw new PlanLimitError({
    code: 'seat_limit_reached',
    message: `All ${decision.limit} ${input.kind} seats are in use.`,
    kind: 'seats',
    dimension: input.kind,
    limit: decision.limit,
    used: decision.used,
  });
}

/**
 * Samples the portal pool AFTER a write that grew it (an account created or enabled) and keeps the 24 h peak. The check before the
 * write notes the pool as it was without the person being admitted; this notes what it is now, so the admission that reached the
 * highest count is in the peak. It counts what is there (never `used + 1` ahead of the write, which would count an admission that
 * then failed). Hosted deployments only; never throws, a measurement must not fail the sign-in it measures.
 */
export async function noteSeatsAfterChange(tenantId: string, kind: SeatKind): Promise<void> {
  if (kind !== 'portal') return;
  try {
    const plan = await resolveTenantPlan(tenantId);
    if (plan.mode === 'off') return;
    notePeak(tenantId, PORTAL_SEATS_PEAK_DIMENSION, await countSeats(tenantId, 'portal'));
  } catch (error) {
    log.warn('The portal seats could not be sampled after a change', { tenantId, error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Whether the portal pool holds more people than the licence's ceiling allows (the larger of the ceiling and the limit: a
 * ceiling below the limit is read as the limit). False when there is no ceiling, no limit, or limits are not measured. Throws when
 * the pool cannot be counted (the caller decides: the admission keeps its write, like the seat check fails open).
 */
export async function portalPoolOverCeiling(tenantId: string): Promise<boolean> {
  const plan = await resolveTenantPlan(tenantId);
  const limit = plan.limits?.seats.portal;
  const ceiling = plan.limits?.seats.portalCeiling;
  if (plan.mode === 'off' || limit === undefined || ceiling === undefined) return false;
  return (await countSeats(tenantId, 'portal')) > Math.max(ceiling, limit);
}

/** The seat kind an account takes: external people and portal users take a portal seat, every other role a console seat. */
export function seatKindOfAccount(user: { role?: string; kind?: string } | null | undefined): SeatKind {
  return user?.kind === 'external' || user?.role === 'portal_user' ? 'portal' : 'console';
}

/** The seat kind a role takes (portal users: portal; every other role: console). */
export function seatKindOfRole(role: string | undefined): SeatKind {
  return role === 'portal_user' ? 'portal' : 'console';
}

/** A service account: it cannot sign in and is not a person of a host application. It never takes a seat. */
export function isServiceAccount(user: Pick<IUser, 'kind' | 'canLogin'>): boolean {
  return user.kind !== 'external' && user.canLogin === false;
}

/**
 * Re-enabling a disabled account puts it back among the seats: a hard seat kind (console) refuses (on) when none is left.
 * Service accounts and accounts that are not disabled take no seat, so nothing is checked for them. A PORTAL seat is not
 * checked here: `setUserStatus` makes that check with the write, as one admission under the workspace's one admission at a
 * time (a check made apart from the write lets two people past the ceiling at once).
 */
export async function assertSeatForReEnable(input: {
  tenantId: string;
  user: { role?: string; status?: string; canLogin?: boolean; kind?: string } | null | undefined;
  source?: PlanLimitSource;
}): Promise<void> {
  const { user } = input;
  if (!user || user.status !== 'disabled' || isServiceAccount(user as Pick<IUser, 'kind' | 'canLogin'>)) return;
  const kind = seatKindOfAccount(user);
  if (kind === 'portal') return;
  await assertSeats({ tenantId: input.tenantId, kind, source: input.source });
}

/** Where a workspace stands against its portal seats. */
export type PortalSeatZone = 'within' | 'over' | 'full';

export interface PortalSeatPosition extends PortalSeatSplit {
  used: number;
  limit?: number;
  ceiling?: number;
  /** within: at or under the limit (or no limit); over: past the limit, still admitting; full: the ceiling is reached. */
  zone: PortalSeatZone;
}

/** Pure: the zone a count is in. */
export function portalSeatZone(used: number, limit: number | undefined, ceiling: number | undefined): PortalSeatZone {
  if (limit === undefined) return 'within';
  // The ceiling first: a pool that is full refuses the next person even when it is not past its limit (a ceiling at or below the
  // limit is read as the limit, so a pool that has reached the limit is then full).
  if (ceiling !== undefined && used >= Math.max(ceiling, limit)) return 'full';
  return used <= limit ? 'within' : 'over';
}
