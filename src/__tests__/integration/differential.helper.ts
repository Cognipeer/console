/**
 * Differential parity: run ONE scenario on every provider and compare each answer with MongoDB's.
 *
 * `describeForEachProvider` asserts the contract a test author wrote down; this helper asserts that a provider answers
 * exactly like the MongoDB provider (the production reference) for the same calls, including the details nobody writes
 * an expectation for: the type of a count, the order of ties, null versus a missing key, a Date versus a string.
 *
 *   describeDifferential('Projects', (scenario) => {
 *     scenario('lists by name', async (db) => {
 *       await db.createProject({ ... });
 *       return db.listProjects(...);
 *     });
 *   });
 *
 * Each scenario runs in a tenant of its own on every provider (MongoDB first). The answers are normalized before the
 * comparison (see `normalizeForDiff`): ids become `<id:n>` in order of first appearance, Dates `<date>`, ISO strings
 * `<iso>`, and keys holding null/undefined are dropped unless the scenario asks for `strictNull`.
 *
 * A difference that is known and accepted on one provider is declared with `knownDiff: { sqlite: 'why' }`: the test of
 * that provider then expects the difference (it fails once the providers agree, so the declaration gets removed).
 * A difference accepted only in some probes of a scenario is declared with `acceptedKeys` instead: the rest of the
 * answer is still compared strictly.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import { makeProviderHandle, parityProviderKinds, type ProviderHandle, type ProviderKind } from './db-parity.helper';

export interface ScenarioContext {
  /** The tenant the scenario runs in (already bound on the provider). */
  tenantId: string;
  tenantDbName: string;
  tenantSlug: string;
  kind: ProviderKind;
}

export interface ScenarioOptions {
  /** Keep keys whose value is null (a null and a missing key then differ). Default: both are dropped. */
  strictNull?: boolean;
  /** Compare arrays as multisets at every level (order ignored). Default: order matters. */
  unordered?: boolean;
  /** Keys removed everywhere before the comparison (provider-internal fields). */
  ignoreKeys?: string[];
  /** Keep Date values (as ISO strings) instead of `<date>`: for scenarios that pass every date in. */
  keepDates?: boolean;
  /** Accepted differences: the provider's test expects the answers to differ, with the reason. */
  knownDiff?: Partial<Record<ProviderKind, string>>;
  /**
   * Accepted differences confined to some top-level keys of the answer (probes of a scenario that returns an object):
   * for that provider those keys are compared apart and must still differ, the rest of the answer must be equal.
   * Narrower than `knownDiff`, which accepts any difference anywhere in the answer.
   */
  acceptedKeys?: Partial<Record<ProviderKind, { keys: string[]; why: string }>>;
  timeout?: number;
}

/** Splits a normalized `{ ok: {...} }` answer into the accepted probes and the rest. */
function splitAccepted(answer: unknown, keys: readonly string[]): { rest: unknown; accepted: unknown } {
  const ok = (answer as { ok?: unknown } | null)?.ok;
  if (!ok || typeof ok !== 'object' || Array.isArray(ok)) return { rest: answer, accepted: undefined };
  const rest: Record<string, unknown> = {};
  const accepted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(ok as Record<string, unknown>)) {
    (keys.includes(key) ? accepted : rest)[key] = value;
  }
  return { rest: { ok: rest }, accepted };
}

export type ScenarioFn = (db: DatabaseProvider, ctx: ScenarioContext) => Promise<unknown>;
export type DefineScenario = (name: string, run: ScenarioFn, options?: ScenarioOptions) => void;

const ID_RE = /^(?:[0-9a-f]{24}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const PREFIXED_ID_RE = /^([a-z]{2,6})_[0-9a-f]{24}$/;
const ISO_RE =/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;

/** Replaces every occurrence of each `[from, to]` pair, in order. */
function maskAll(text: string, masks: ReadonlyArray<readonly [string, string]>): string {
  let out = text;
  for (const [from, to] of masks) if (from && out.includes(from)) out = out.split(from).join(to);
  return out;
}

/** Turns a provider answer into a comparable plain value (see the file comment). */
export function normalizeForDiff(
  value: unknown,
  options: ScenarioOptions = {},
  ids = new Map<string, string>(),
  masks: ReadonlyArray<readonly [string, string]> = [],
): unknown {
  const ignore = new Set(options.ignoreKeys ?? []);
  const walk = (node: unknown): unknown => {
    if (node === undefined) return undefined;
    if (node === null) return null;
    if (node instanceof Date) return options.keepDates ? `<date ${node.toISOString()}>` : '<date>';
    if (typeof node === 'bigint') return `<bigint ${node.toString()}>`;
    if (typeof node === 'number') return Number.isFinite(node) ? Number(node.toPrecision(12)) : String(node);
    if (typeof node === 'string') {
      const text = maskAll(node, masks);
      if (ID_RE.test(text)) {
        if (!ids.has(text)) ids.set(text, `<id:${ids.size + 1}>`);
        return ids.get(text);
      }
      // Prefixed ids the providers mint themselves (`whk_…`, `sevt_…`, `act_…`): the prefix is part of the contract.
      const prefixed = PREFIXED_ID_RE.exec(text);
      if (prefixed) {
        if (!ids.has(text)) ids.set(text, `<${prefixed[1]}_id:${ids.size + 1}>`);
        return ids.get(text);
      }
      if (ISO_RE.test(text)) return options.keepDates ? text : '<iso>';
      return text;
    }
    if (typeof node !== 'object') return node;
    if (Buffer.isBuffer(node)) return `<buffer ${node.length}>`;
    // ObjectId (or anything else with a hex string form) is an id.
    const ctorName = (node as { constructor?: { name?: string } }).constructor?.name;
    if (ctorName === 'ObjectId') return `<ObjectId>${walk(String(node))}`;
    if (node instanceof Map) return walk(Object.fromEntries(node));
    if (node instanceof Set) return walk([...node]);
    if (Array.isArray(node)) {
      const items = node.map(walk);
      return options.unordered ? items.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) : items;
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(node as Record<string, unknown>).sort()) {
      if (ignore.has(key)) continue;
      const child = walk((node as Record<string, unknown>)[key]);
      if (child === undefined) continue;
      if (child === null && !options.strictNull) continue;
      out[key] = child;
    }
    return out;
  };
  return walk(value);
}

/** Runs `scenario` once per provider with a fresh tenant and keeps the normalized answer (or the thrown error). */
async function runScenario(
  db: DatabaseProvider,
  kind: ProviderKind,
  name: string,
  scenario: ScenarioFn,
  options: ScenarioOptions,
): Promise<unknown> {
  const slug = `diff-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 24)}-${Math.random().toString(36).slice(2, 8)}`;
  const dbName = `tenant_${slug.replace(/-/g, '_')}`;
  const tenant = await db.createTenant({ companyName: `Diff ${name}`, slug, dbName, licenseType: 'FREE', ownerId: 'owner-diff' });
  await db.switchToTenant(dbName);
  // Each provider run gets its own random tenant: its database name and slug are not part of any answer.
  const masks = [[dbName, '<tenantDb>'], [slug, '<tenantSlug>']] as const;
  try {
    const answer = await scenario(db, { tenantId: String(tenant._id), tenantDbName: dbName, tenantSlug: slug, kind });
    return { ok: normalizeForDiff(answer, options, new Map(), masks) };
  } catch (error) {
    const err = error as Error;
    return { threw: { name: err?.name ?? typeof error, message: maskAll(err?.message ?? String(error), masks) } };
  }
}

/**
 * Declares the scenarios of `body` and runs each on MongoDB (the reference) and every other enabled provider.
 * Without MongoDB the block is skipped: there is nothing to compare with.
 */
export function describeDifferential(label: string, body: (scenario: DefineScenario) => void): void {
  const kinds = parityProviderKinds();
  const targets = kinds.filter((kind) => kind !== 'mongodb');
  if (!kinds.includes('mongodb') || targets.length === 0) {
    describe.skip(`${label} [differential: needs mongodb + another provider]`, () => {
      it('skipped', () => undefined);
    });
    return;
  }

  describe(`${label} [differential vs mongodb]`, () => {
    const handles = new Map<ProviderKind, ProviderHandle | null>();

    beforeAll(async () => {
      for (const kind of ['mongodb', ...targets] as ProviderKind[]) {
        const handle = await makeProviderHandle(kind);
        if (handle) await handle.setup();
        handles.set(kind, handle);
      }
    }, 180_000);

    afterAll(async () => {
      for (const handle of handles.values()) await handle?.teardown();
    });

    const reference = new Map<string, Promise<unknown>>();
    const referenceOf = (name: string, run: ScenarioFn, options: ScenarioOptions): Promise<unknown> => {
      if (!reference.has(name)) {
        const handle = handles.get('mongodb');
        if (!handle) throw new Error('[mongodb] provider unavailable');
        reference.set(name, runScenario(handle.getDb(), 'mongodb', name, run, options));
      }
      return reference.get(name)!;
    };

    const scenario: DefineScenario = (name, run, options = {}) => {
      for (const kind of targets) {
        const known = options.knownDiff?.[kind];
        const accepted = known ? undefined : options.acceptedKeys?.[kind];
        const title = known
          ? `${name} [${kind}] (known difference: ${known})`
          : accepted
            ? `${name} [${kind}] (accepted difference in ${accepted.keys.join(', ')}: ${accepted.why})`
            : `${name} [${kind}]`;
        it(title, async () => {
          const handle = handles.get(kind);
          if (!handle) throw new Error(`[${kind}] provider unavailable - setup failed or package missing.`);
          const expected = await referenceOf(name, run, options);
          const actual = await runScenario(handle.getDb(), kind, name, run, options);
          if (known) {
            expect(actual).not.toEqual(expected);
          } else if (accepted) {
            const mine = splitAccepted(actual, accepted.keys);
            const theirs = splitAccepted(expected, accepted.keys);
            expect(mine.rest).toEqual(theirs.rest);
            // The declaration retires itself: once the probes agree, the acceptance must be removed.
            expect(mine.accepted).not.toEqual(theirs.accepted);
          } else {
            expect(actual).toEqual(expected);
          }
        }, options.timeout ?? 30_000);
      }
    };

    body(scenario);
  });
}
