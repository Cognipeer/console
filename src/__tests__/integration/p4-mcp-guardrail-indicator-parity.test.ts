/**
 * A server with no guardrail, or bound to one that is gone (OWASP MCP06), on the REAL providers (SQLite and
 * MongoDB) with real guardrail rows and the real guardrail engine:
 *  - the MCP monitor says per server whether it is `bound` and whether the bound key `resolved`:
 *    unbound, bound to a stored guardrail (own project or tenant-wide), bound to a key that does not resolve
 *    (nothing under that key, or only in another project), and a binding that names no key (the tenant default);
 *  - the hook logs ONE warning per tenant, server and key for a bound key that does not resolve, where the engine
 *    logs one per call; a rebind logs again; a key that resolves logs nothing;
 *  - the call itself is decided as before: a missing guardrail is still a vacuous allow (not made fail-closed).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  warnings: [] as Array<{ scope: string; message: string; meta: Record<string, unknown> }>,
}));

vi.mock('@/lib/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/database')>();
  return {
    ...actual,
    getDatabase: hoisted.getDatabase,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    runWithTenantScope: async (tenantDbName: string, fn: (db: any) => unknown) => {
      const db = await hoisted.getDatabase();
      return db.runWithTenant(tenantDbName, () => fn(db));
    },
  };
});

// The real logger, with every warning also written down.
vi.mock('@/lib/core/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/logger')>();
  return {
    ...actual,
    createLogger: (scope: string) => {
      const real = actual.createLogger(scope);
      return new Proxy(real, {
        get(target, prop) {
          if (prop === 'warn') {
            return (message: string, meta?: Record<string, unknown>) => {
              hoisted.warnings.push({ scope, message, meta: meta ?? {} });
              return (target as unknown as { warn: (...args: unknown[]) => unknown }).warn(message, meta);
            };
          }
          const value = (target as unknown as Record<string | symbol, unknown>)[prop];
          return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      });
    },
  };
});

import type { McpGuardrailContext } from '@/enterprise/registry';
import type { DatabaseProvider, IMcpServer } from '@/lib/database';
import { invalidateGuardrailCache } from '@/lib/services/guardrail/hooks/recordCache';
import { consoleMcpGuardrailHook, invalidateMcpGuardrailBinding } from '@/lib/services/guardrail/hooks/mcpHook';
import { getMcpMonitorSnapshot } from '@/lib/services/mcp/monitor';
import { describeForEachProvider } from './db-parity.helper';

const PROJECT = 'proj-1';
const OTHER_PROJECT = 'proj-2';
const MISSING_MESSAGE = 'MCP server is bound to a guardrail that does not exist: its calls are not checked';
const ENGINE_MESSAGE = 'Guardrail not found for hook';

describeForEachProvider('MCP guardrail indicator and unresolved binding warning', (getDb) => {
  let db: DatabaseProvider;
  let dbName: string;
  let tenantId: string;
  let n = 0;

  const inTenant = <T>(fn: () => Promise<T>) => db.runWithTenant!(dbName, fn);

  beforeEach(async () => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    hoisted.warnings.length = 0;
    invalidateMcpGuardrailBinding();
    db = getDb();
    const slug = `p4gr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    dbName = `tenant_${slug}`;
    const tenant = await db.createTenant({ companyName: 'P4 Guardrail', slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    tenantId = String(tenant._id);
  });

  async function server(key: string, guardrail?: Record<string, unknown> | null, projectId: string | undefined = PROJECT): Promise<IMcpServer> {
    n += 1;
    return inTenant(() => db.createMcpServer({
      tenantId,
      ...(projectId ? { projectId } : {}),
      key,
      name: key,
      sourceType: 'openapi',
      tools: [],
      upstreamAuth: { type: 'none' },
      status: 'active',
      endpointSlug: `slug-${key}-${n}-${Math.random().toString(36).slice(2, 7)}`,
      createdBy: 'u1',
      ...(guardrail !== undefined ? { guardrail } : {}),
    } as never));
  }

  async function guardrail(key: string, projectId: string | undefined = PROJECT, enabled = false) {
    return inTenant(() => db.createGuardrail({
      tenantId,
      projectId,
      key,
      name: `Guardrail ${key}`,
      type: 'preset',
      target: 'input',
      action: 'block',
      enabled,
      createdBy: 'u1',
    }));
  }

  async function status(key: string, projectId: string | undefined = PROJECT) {
    const { servers } = await getMcpMonitorSnapshot(dbName, projectId);
    const entry = servers.find((candidate) => candidate.server.key === key);
    if (!entry) throw new Error(`no monitor entry for ${key}`);
    return entry.guardrail;
  }

  describe('the monitor says what checks a server', () => {
    it('a server with no binding is not bound', async () => {
      await server('plain');
      expect(await status('plain')).toEqual({ bound: false, mode: 'off', resolved: false });
    });

    it('a binding that is off is not bound either, whatever key it keeps', async () => {
      await guardrail('kept-key');
      await server('switched-off', { mode: 'off', guardrailKey: 'kept-key' });
      expect(await status('switched-off')).toEqual({ bound: false, mode: 'off', resolved: false });
    });

    it('a server bound to a guardrail of its own project is bound and resolved', async () => {
      await guardrail('mine');
      await server('guarded', { mode: 'enforce', guardrailKey: 'mine' });
      expect(await status('guarded')).toEqual({ bound: true, mode: 'enforce', key: 'mine', resolved: true });
    });

    it('a tenant-wide guardrail resolves for a server of a project', async () => {
      await guardrail('everywhere', undefined);
      await server('guarded-wide', { mode: 'enforce', guardrailKey: 'everywhere' });
      expect(await status('guarded-wide')).toEqual({ bound: true, mode: 'enforce', key: 'everywhere', resolved: true });
    });

    it('a server bound to a key that no guardrail holds is bound and NOT resolved', async () => {
      await server('stale', { mode: 'enforce', guardrailKey: 'deleted-long-ago' });
      expect(await status('stale')).toEqual({ bound: true, mode: 'enforce', key: 'deleted-long-ago', resolved: false });
    });

    it('a key that exists only in ANOTHER project does not resolve (keys are unique per project)', async () => {
      await guardrail('elsewhere', OTHER_PROJECT);
      await server('mine-bound', { mode: 'enforce', guardrailKey: 'elsewhere' });
      expect(await status('mine-bound')).toMatchObject({ bound: true, key: 'elsewhere', resolved: false });
      // the same key in the server's own project does
      await guardrail('elsewhere', PROJECT);
      invalidateGuardrailCache(dbName);
      expect(await status('mine-bound')).toMatchObject({ resolved: true });
    });

    it('a guardrail created afterwards is seen once the cache is told', async () => {
      await server('waiting', { mode: 'enforce', guardrailKey: 'comes-later' });
      expect(await status('waiting')).toMatchObject({ resolved: false });
      await guardrail('comes-later');
      invalidateGuardrailCache(dbName, 'comes-later');
      expect(await status('waiting')).toMatchObject({ bound: true, resolved: true });
    });

    it('a binding that names no key uses the tenant default, which counts as resolved before it exists', async () => {
      await server('default-bound', { mode: 'enforce' });
      expect(await status('default-bound')).toEqual({ bound: true, mode: 'enforce', key: 'tool-safety-default', resolved: true });
    });

    it('a binding saved before a guardrail could be selected is bound and says it only monitors', async () => {
      await server('legacy', { mode: 'monitor' });
      expect(await status('legacy')).toEqual({ bound: true, mode: 'monitor', key: 'tool-safety-default', resolved: true });
    });

    it('reads a binding stored as null (MongoDB spells an absent binding that way) as not bound', async () => {
      await server('nulled', null);
      expect((await status('nulled')).bound).toBe(false);
    });

    it('answers for every server of the page in one snapshot', async () => {
      await guardrail('shared');
      await server('one', { mode: 'enforce', guardrailKey: 'shared' });
      await server('two', { mode: 'enforce', guardrailKey: 'shared' });
      await server('three', { mode: 'enforce', guardrailKey: 'gone' });
      await server('four');
      const { servers } = await getMcpMonitorSnapshot(dbName, PROJECT);
      const byKey = Object.fromEntries(servers.map((entry) => [entry.server.key, entry.guardrail]));
      expect(byKey.one.resolved).toBe(true);
      expect(byKey.two.resolved).toBe(true);
      expect(byKey.three).toMatchObject({ bound: true, resolved: false });
      expect(byKey.four.bound).toBe(false);
    });
  });

  describe('the hook says it once', () => {
    const ctxFor = (serverKey: string): McpGuardrailContext => ({
      tenantId,
      projectId: PROJECT,
      serverKey,
      toolName: 'echo',
      mode: 'enforce',
    });
    const missingWarnings = () => hoisted.warnings.filter((entry) => entry.message === MISSING_MESSAGE);
    const engineWarnings = () => hoisted.warnings.filter((entry) => entry.message === ENGINE_MESSAGE);

    async function callOnce(serverKey: string): Promise<void> {
      const ctx = ctxFor(serverKey);
      const before = await consoleMcpGuardrailHook.beforeToolCall(ctx, { q: 'hello' });
      // The call is decided as before: a guardrail that is not there is a vacuous allow, not a refusal.
      expect(before).toMatchObject({ allowed: true });
      expect(await consoleMcpGuardrailHook.afterToolCall(ctx, { ok: true })).toMatchObject({ allowed: true });
    }

    it('logs one warning per server and key for a key that does not resolve, however many calls', async () => {
      await server('stale-hook', { mode: 'enforce', guardrailKey: 'ghost' });
      await callOnce('stale-hook');
      await callOnce('stale-hook');
      await callOnce('stale-hook');
      expect(missingWarnings()).toHaveLength(1);
      expect(missingWarnings()[0].meta).toMatchObject({ tenantId, serverKey: 'stale-hook', guardrailKey: 'ghost', mode: 'enforce' });
      // The engine says it on every hook of every call; this is the line that says it once.
      expect(engineWarnings().length).toBeGreaterThanOrEqual(6);
    });

    it('logs again for another server bound to the same missing key', async () => {
      await server('stale-a', { mode: 'enforce', guardrailKey: 'ghost' });
      await server('stale-b', { mode: 'enforce', guardrailKey: 'ghost' });
      await callOnce('stale-a');
      await callOnce('stale-b');
      await callOnce('stale-a');
      expect(missingWarnings().map((entry) => entry.meta.serverKey).sort()).toEqual(['stale-a', 'stale-b']);
    });

    it('logs again after the server is rebound (a save invalidates the binding)', async () => {
      await server('rebound', { mode: 'enforce', guardrailKey: 'ghost' });
      await callOnce('rebound');
      expect(missingWarnings()).toHaveLength(1);
      invalidateMcpGuardrailBinding(dbName, 'rebound');
      await callOnce('rebound');
      expect(missingWarnings()).toHaveLength(2);
    });

    it('logs nothing for a key that resolves, even if that guardrail checks nothing', async () => {
      await guardrail('present', PROJECT, false);
      await server('fine', { mode: 'enforce', guardrailKey: 'present' });
      await callOnce('fine');
      await callOnce('fine');
      expect(missingWarnings()).toHaveLength(0);
      expect(engineWarnings()).toHaveLength(0);
    });

    it('logs nothing for a binding with no key (the tenant default is created on first use)', async () => {
      await server('default-hook', { mode: 'enforce' });
      await callOnce('default-hook');
      expect(missingWarnings()).toHaveLength(0);
    });

    it('reports again when a guardrail that was there is deleted, and not while it is back', async () => {
      await server('flapping', { mode: 'enforce', guardrailKey: 'flip' });
      await callOnce('flapping');
      expect(missingWarnings()).toHaveLength(1);

      const created = await guardrail('flip');
      invalidateGuardrailCache(dbName, 'flip');
      await callOnce('flapping');
      expect(missingWarnings()).toHaveLength(1);

      await inTenant(() => db.deleteGuardrail(String(created._id)));
      invalidateGuardrailCache(dbName, 'flip');
      await callOnce('flapping');
      expect(missingWarnings()).toHaveLength(2);
    });
  });
});
