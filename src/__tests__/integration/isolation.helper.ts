/**
 * Cross-tenant isolation probes, provider-neutral (SQLite, MongoDB and PostgreSQL).
 *
 * Each probe gets two fresh tenants, A and B, on the same provider handle. It writes data in A, usually the same data
 * again in B ("twins": same keys, same project ids, same names - the harshest case for a single shared schema), then
 * attacks A from B through every path the domain has: find by A's id, list, count, search, aggregate, report, update,
 * delete, and calls that take a tenant id with A's id while B is bound (a confused deputy). Finally it checks from A
 * that nothing of A changed.
 *
 * With a database (or schema) per tenant these probes pass by construction; with one shared schema they are what keeps
 * a missing `tenantId` filter, a report query or a retention sweep from crossing tenants (row-level security is the
 * second line, tested on its own in the PostgreSQL RLS suite).
 */

import { it } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import { describeForEachProvider, parityKindOf, type ProviderKind } from './db-parity.helper';

export interface IsolationTenant {
  tenantId: string;
  dbName: string;
  slug: string;
}

export interface IsolationContext {
  db: DatabaseProvider;
  kind: ProviderKind;
  a: IsolationTenant;
  b: IsolationTenant;
  /** Runs `fn` with tenant A bound (`runWithTenant` when the provider has it, else `switchToTenant`). */
  inA<T>(fn: () => Promise<T>): Promise<T>;
  /** Runs `fn` with tenant B bound. */
  inB<T>(fn: () => Promise<T>): Promise<T>;
  /** Runs the same seed in A and in B (twin data), A first. */
  twins<T>(seed: (tenant: IsolationTenant) => Promise<T>): Promise<{ a: T; b: T }>;
}

export type IsolationProbe = (ctx: IsolationContext) => Promise<void>;
export type DefineProbe = (name: string, run: IsolationProbe, options?: { timeout?: number }) => void;

type TenantRunner = DatabaseProvider & {
  runWithTenant?: <T>(dbName: string, fn: () => Promise<T>) => Promise<T>;
};

/** The id of a stored row, whatever the provider calls it. */
export const idOf = (row: { _id?: unknown; id?: unknown } | null | undefined): string => String(row?._id ?? row?.id ?? '');

/** What a call answers, or 'threw' (refusing is as good as answering nothing for an isolation probe). */
export async function attempt<T>(fn: () => Promise<T>): Promise<T | 'threw'> {
  try {
    return await fn();
  } catch {
    return 'threw';
  }
}

/** True when an answer exposes nothing: null, undefined, false, 0, an empty list/object, or a refusal. */
export function exposesNothing(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === 'threw') return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') {
    const v = value as Record<string, unknown>;
    if (Array.isArray(v.items)) return v.items.length === 0;
    if (Array.isArray(v.rows)) return v.rows.length === 0;
    return Object.keys(v).length === 0;
  }
  return false;
}

let tenantSeq = 0;

async function makeTenant(db: DatabaseProvider, tag: string): Promise<IsolationTenant> {
  tenantSeq += 1;
  const slug = `iso-${tag}-${tenantSeq}-${Math.random().toString(36).slice(2, 8)}`;
  const dbName = `tenant_${slug.replace(/-/g, '_')}`;
  const tenant = await db.createTenant({ companyName: `Isolation ${tag.toUpperCase()}`, slug, dbName, licenseType: 'FREE', ownerId: `owner-${tag}` });
  return { tenantId: String(tenant._id), dbName, slug };
}

/** Declares isolation probes, run once per enabled provider (each probe with two tenants of its own). */
export function describeIsolation(label: string, body: (probe: DefineProbe) => void): void {
  describeForEachProvider(`${label} (cross-tenant isolation)`, (getDb) => {
    const probe: DefineProbe = (name, run, options = {}) => {
      it(name, async () => {
        const db = getDb() as TenantRunner;
        const a = await makeTenant(db, 'a');
        const b = await makeTenant(db, 'b');
        const inTenant = (tenant: IsolationTenant) => async <T>(fn: () => Promise<T>): Promise<T> => {
          if (typeof db.runWithTenant === 'function') return db.runWithTenant(tenant.dbName, fn);
          await db.switchToTenant(tenant.dbName);
          return fn();
        };
        const inA = inTenant(a);
        const inB = inTenant(b);
        await run({
          db,
          kind: parityKindOf(db) ?? 'sqlite',
          a,
          b,
          inA,
          inB,
          twins: async (seed) => ({ a: await inA(() => seed(a)), b: await inB(() => seed(b)) }),
        });
      }, options.timeout ?? 30_000);
    };
    body(probe);
  });
}
