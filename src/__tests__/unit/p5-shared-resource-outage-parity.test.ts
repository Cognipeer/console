/**
 * What an agent run does with a shared resource (an MCP server's tools, a skill) while the access engine cannot answer
 * (`AUTHZ_SHARED_RESOURCE_ON_OUTAGE`), through the REAL `mayUseSharedResource`, the real engine and people stored in a
 * real database, on BOTH SQLite and MongoDB.
 *
 *   an outage     a person whose record cannot be loaded: the engine has nobody to decide for, which the helper reports
 *                 as "unavailable" (never as a no)
 *   open          the default: an unrestricted resource stays in the run, a restricted one stays out
 *   closed        an unrestricted resource is left out as well; a restricted one stays out in both
 *   no outage     the setting changes nothing while the engine answers, and nothing for a run made for no person
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const hoisted = vi.hoisted(() => ({ getDatabase: vi.fn(), warn: vi.fn() }));
vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    runWithTenantScope: async (tenantDbName: string, fn: (db: unknown) => unknown) => {
      const db = await hoisted.getDatabase();
      return db.runWithTenant(tenantDbName, () => fn(db));
    },
  };
});
// Only the log sink of the module under test is replaced, to read what it says.
vi.mock('@/lib/core/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/logger')>();
  return {
    ...actual,
    createLogger: (scope: string) => (scope === 'agent:shared-resource-access'
      ? ({ warn: hoisted.warn, info: () => undefined, error: () => undefined, debug: () => undefined } as never)
      : actual.createLogger(scope)),
  };
});

import { drainPendingTasks } from '@/lib/core/asyncTask';
import { reloadConfig } from '@/lib/core/config';
import type { DatabaseProvider, IResourceAccessList, IUser } from '@/lib/database';
import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import { resetEnforceStatsForTests } from '@/lib/iam/enforce';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { resetResourceAuthzThrottleForTests } from '@/lib/iam/resourceAuthz';
import { resetResourceAuthzStatsForTests } from '@/lib/iam/resourceAuthzStats';
import { mayUseSharedResource } from '@/lib/services/agents/sharedResourceAccess';
import { describeForEachProvider } from '../integration/db-parity.helper';

const SETTING = 'AUTHZ_SHARED_RESOURCE_ON_OUTAGE';
/** A well-formed id of a person nobody stored (24 hex characters: valid on MongoDB too). */
const MISSING_PERSON = 'f'.repeat(24);

describeForEachProvider('shared resource decision during an access-engine outage', (getDb) => {
  let db: DatabaseProvider;
  let dbName: string;
  let tenantId: string;
  const people: Record<string, IUser> = {};

  const OPEN: IResourceAccessList = { mode: 'all', userIds: [], groupIds: [] };
  const run = (userId: string | undefined, source = 'dashboard') => ({
    tenantDbName: dbName,
    tenantId,
    caller: userId === undefined ? undefined : ({ userId } as never),
    source,
  });
  const idOf = (key: string) => String(people[key]!._id);
  const openServer = () => ({ type: 'mcp-server' as const, id: 'srv-open', key: 'crm', projectId: 'proj-1', access: OPEN });
  const restrictedServer = () => ({
    type: 'mcp-server' as const, id: 'srv-closed', key: 'hr', projectId: 'proj-1',
    access: { mode: 'selected', userIds: [idOf('listed')], groupIds: [] } satisfies IResourceAccessList,
  });
  const skill = () => ({ type: 'skill' as const, id: 'sk-1', key: 'triage', projectId: 'proj-1', access: OPEN });

  const setting = (value: string | undefined) => {
    if (value === undefined) vi.unstubAllEnvs();
    else vi.stubEnv(SETTING, value);
    reloadConfig();
  };

  beforeAll(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    db = getDb();
    const slug = `outage-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'Outage Co', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
    await db.runWithTenant!(dbName, async () => {
      for (const key of ['listed', 'stranger']) {
        people[key] = await db.createUser({ tenantId, email: `${key}@outage.example`, name: key, password: '$2b$10$x', role: 'user', licenseId: 'FREE', features: [] });
      }
    });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    reloadConfig();
    configureIamEngine({ validateRequests: false });
    await drainPendingTasks();
  });
  beforeEach(() => {
    vi.unstubAllEnvs();
    reloadConfig();
    hoisted.warn.mockClear();
    configureIamEngine({ validateRequests: true, versionCheckMs: 5_000 });
    resetIamEngineForTests();
    resetPrincipalCacheForTests();
    resetEnforceStatsForTests();
    resetResourceAuthzThrottleForTests();
    resetResourceAuthzStatsForTests();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    reloadConfig();
    await drainPendingTasks();
  });

  describe('while the engine answers, the setting changes nothing', () => {
    it.each([undefined, 'open', 'closed'])('with %s: a listed person gets a restricted resource, a stranger does not, everybody gets an open one', async (value) => {
      setting(value);
      expect(await mayUseSharedResource(run(idOf('listed')), restrictedServer())).toBe(true);
      expect(await mayUseSharedResource(run(idOf('stranger')), restrictedServer())).toBe(false);
      expect(await mayUseSharedResource(run(idOf('stranger')), openServer())).toBe(true);
      expect(await mayUseSharedResource(run(idOf('stranger')), skill())).toBe(true);
      expect(hoisted.warn).not.toHaveBeenCalled();
    });

    it.each([undefined, 'closed'])('with %s: a run made for no person keeps open resources and never gets a restricted one (the engine is not asked)', async (value) => {
      setting(value);
      for (const caller of [undefined, 'system:flow']) {
        expect(await mayUseSharedResource(run(caller), openServer())).toBe(true);
        expect(await mayUseSharedResource(run(caller), restrictedServer())).toBe(false);
      }
    });
  });

  describe('during an outage (the person cannot be loaded)', () => {
    it('by default an open resource stays in the run and a restricted one stays out, and the warning says which reading applied', async () => {
      expect(await mayUseSharedResource(run(MISSING_PERSON), openServer())).toBe(true);
      expect(await mayUseSharedResource(run(MISSING_PERSON), skill())).toBe(true);
      expect(await mayUseSharedResource(run(MISSING_PERSON), restrictedServer())).toBe(false);
      expect(hoisted.warn).toHaveBeenCalledTimes(3);
      expect(hoisted.warn.mock.calls[0]![0]).toMatch(/open resources stay in the run/);
      expect(hoisted.warn.mock.calls[0]![1]).toMatchObject({ type: 'mcp-server', key: 'crm', open: true, onOutage: 'open' });
    });

    it('with open spelled out it is the same', async () => {
      setting('open');
      expect(await mayUseSharedResource(run(MISSING_PERSON), openServer())).toBe(true);
      expect(await mayUseSharedResource(run(MISSING_PERSON), restrictedServer())).toBe(false);
    });

    it('with closed an open resource is left out as well, and so is a restricted one', async () => {
      setting('closed');
      expect(await mayUseSharedResource(run(MISSING_PERSON), openServer())).toBe(false);
      expect(await mayUseSharedResource(run(MISSING_PERSON), skill())).toBe(false);
      expect(await mayUseSharedResource(run(MISSING_PERSON), restrictedServer())).toBe(false);
      expect(hoisted.warn).toHaveBeenCalledTimes(3);
      expect(hoisted.warn.mock.calls[0]![0]).toMatch(/left out of the run/);
      expect(hoisted.warn.mock.calls[0]![1]).toMatchObject({ type: 'mcp-server', key: 'crm', open: true, onOutage: 'closed' });
    });

    it('with a value that is neither, the stricter reading applies (a typo never keeps open resources open)', async () => {
      setting('clsoed');
      expect(await mayUseSharedResource(run(MISSING_PERSON), openServer())).toBe(false);
      expect(await mayUseSharedResource(run(MISSING_PERSON), restrictedServer())).toBe(false);
    });

    it('is read when it is asked: the switch applies to the next decision', async () => {
      setting('closed');
      expect(await mayUseSharedResource(run(MISSING_PERSON), openServer())).toBe(false);
      setting('open');
      expect(await mayUseSharedResource(run(MISSING_PERSON), openServer())).toBe(true);
    });

    it('never says anything about the person, the list or the setting value of a secret: the warning names the resource only', async () => {
      setting('closed');
      await mayUseSharedResource(run(MISSING_PERSON), restrictedServer());
      const fields = hoisted.warn.mock.calls[0]![1] as Record<string, unknown>;
      expect(Object.keys(fields).sort()).toEqual(['decisionId', 'key', 'onOutage', 'open', 'type']);
      expect(JSON.stringify(fields)).not.toContain(idOf('listed'));
    });
  });
});
