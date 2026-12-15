/**
 * The access list of an MCP server (`mcp-server.use`) where a composite server reaches it as a member, with the REAL
 * policy engine, the real `createMcpServer` / `updateMcpServer` / `executeMcpTool` and people stored in the tenant
 * database, on SQLite and MongoDB (PostgreSQL when PARITY_POSTGRES_URL is set). Only the internal provider behind the
 * members is a stub (nothing opens a socket); its `execute` is a spy.
 *
 *  - save time: whoever saves a composite (create, or a new member list) must be allowed to use every member; a person
 *    off a member's list (an administrator and the workspace owner included: the list is a boundary) cannot save it,
 *    nothing is stored; a missing answer refuses every member (fails closed); an edit that sends no member list asks
 *    nothing; the background rebuild after a member changes needs no person and keeps working;
 *  - call time: a call made for an identified person is checked against the member's list before the member runs;
 *    off the list = refused (the member is not run, the composite's last error is not touched), on the list = runs, an
 *    open member runs for anyone but a person a custom rule forbids, an engine that cannot decide = refused;
 *  - a call made for nobody (public endpoint, connector, `system:` caller, an anonymous reader) is NOT checked: the
 *    composite's own exposure decides.
 */
import { afterAll, beforeEach, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  engineDown: { actions: new Set<string>() },
  /** How many times a person-level question was put to the engine (`authorizeResourceForPerson`). */
  asked: { count: 0 },
  executed: [] as Array<{ instanceKey: string; tool: string; userId?: string }>,
  /** An upstream that fails with this text (the member's own provider throws it). */
  failWith: { text: null as string | null },
  /**
   * How a call to a composite reaches `executeMcpToolLocal`: 'local' (this node), 'worker-data' (another node runs it
   * and the outcome comes back through the queue as JSON), 'worker-text' (another node runs it and a failure comes
   * back as text only, as a queue failure does).
   */
  route: { mode: 'local' as 'local' | 'worker-data' | 'worker-text' },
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

vi.mock('@/lib/services/availability/serviceAvailability', async () => (await import('../helpers/serviceAvailabilityOpen')).openServiceAvailability());

// The provider behind the members: one tool per instance, and a spy on what runs.
vi.mock('@/lib/services/mcp/internal/registry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/mcp/internal/registry')>();
  const provider = {
    id: 'agent-observability',
    label: 'stub',
    description: 'stub',
    configFields: [],
    tokenOnly: false,
    listInstances: async () => [],
    validateInstance: async () => undefined,
    buildTools: async (_ctx: unknown, instanceKey: string) => ({
      tools: [{ name: `read_${instanceKey}`, description: `read ${instanceKey}`, inputSchema: { type: 'object', properties: {} } }],
      suggestedName: instanceKey,
    }),
    execute: async (ctx: { identity?: { userId?: string } }, instanceKey: string, _config: unknown, toolName: string) => {
      if (hoisted.failWith.text) throw new Error(hoisted.failWith.text);
      hoisted.executed.push({ instanceKey, tool: toolName, userId: ctx.identity?.userId });
      return { ok: true, instanceKey };
    },
  };
  return { ...actual, requireInternalMcpProvider: (id: string) => (id === provider.id ? provider : actual.requireInternalMcpProvider(id)) };
});

// A call to a composite either runs here or is "routed to another node": the worker runs the same handler and what
// travels back is JSON (the outcome) or text only (a failure), as through the queue.
vi.mock('@/lib/core/cluster/serviceRouter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/cluster/serviceRouter')>();
  return {
    ...actual,
    routeInstanceCall: async (...args: Parameters<typeof actual.routeInstanceCall>) => {
      const [, , localHandler] = args;
      if (hoisted.route.mode === 'worker-data') return JSON.parse(JSON.stringify(await localHandler()));
      if (hoisted.route.mode === 'worker-text') {
        try {
          return JSON.parse(JSON.stringify(await localHandler()));
        } catch (error) {
          throw new Error(error instanceof Error ? error.message : String(error));
        }
      }
      return actual.routeInstanceCall(...args);
    },
  };
});

// The engine is real; `engineDown` makes it fail to decide the listed actions only.
vi.mock('@/lib/iam/engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/iam/engine')>();
  const down = (): Awaited<ReturnType<typeof actual.authorize>> => ({
    allowed: false, reasons: [], errors: ['the engine is down'], obligations: {}, durationUs: 0, failed: true,
  } as unknown as Awaited<ReturnType<typeof actual.authorize>>);
  return {
    ...actual,
    authorize: (input: Parameters<typeof actual.authorize>[0]) => (hoisted.engineDown.actions.has(String(input.action))
      ? Promise.resolve(down())
      : actual.authorize(input)),
  };
});

// Counts the questions put to the engine for a person: a call without a workspace must not put one.
vi.mock('@/lib/iam/resourceAuthz', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/iam/resourceAuthz')>();
  return {
    ...actual,
    authorizeResourceForPerson: (input: Parameters<typeof actual.authorizeResourceForPerson>[0]) => {
      hoisted.asked.count += 1;
      return actual.authorizeResourceForPerson(input);
    },
  };
});

import type { DatabaseProvider, IMcpServer, IUser } from '@/lib/database';
import { configureIamEngine, resetIamEngineForTests } from '@/lib/iam/engine';
import type { ConsoleIdentityCaller } from '@/lib/iam/consoleIdentity';
import { invalidateTenantPolicies } from '@/lib/iam/events';
import { resetPrincipalCacheForTests } from '@/lib/iam/principalCache';
import { resetResourceAuthzThrottleForTests } from '@/lib/iam/resourceAuthz';
import { createMcpServer, executeMcpTool, updateMcpServer } from '@/lib/services/mcp';
import { executeMcpToolLocal } from '@/lib/services/mcp/mcpService';
import { reconcileCompositesForMember } from '@/lib/services/mcp/compositeReconcile';
import { isMcpServerConfigError } from '@/lib/services/mcp/errors';
import {
  decideMcpServerUse,
  isMcpMemberAccessDenial,
  isMcpMemberAccessError,
  isMcpMemberAccessRefusal,
  McpMemberAccessError,
  memberAccessData,
  readMemberAccessData,
  type McpMemberUseCheck,
} from '@/lib/services/mcp/serverAccess';
import { describeForEachProvider } from './db-parity.helper';

/** owner: workspace owner. admin: workspace administrator. listed: on the restricted member's list. other: not on it. */
type Who = 'owner' | 'admin' | 'listed' | 'other';
const WHO: Who[] = ['owner', 'admin', 'listed', 'other'];

interface World {
  dbName: string;
  tenantId: string;
  project: string;
  ids: Record<Who, string>;
  /** Open to everyone. Its tool is `read_open`. */
  open: IMcpServer;
  /** Restricted to `listed`. Its tool is `read_restricted`. */
  restricted: IMcpServer;
}

const PROJECT_USER = 'creator';

describeForEachProvider('composite members and the access list (mcp-server.use)', (getDb) => {
  let db: DatabaseProvider;
  let seq = 0;

  const inTenant = <T>(w: Pick<World, 'dbName'>, fn: () => Promise<T>) => db.runWithTenant!(w.dbName, fn);

  async function build(label: string): Promise<World> {
    db = getDb();
    const slug = `cmpacc-${label}-${Date.now()}-${seq++}-${Math.random().toString(36).slice(2, 6)}`;
    const dbName = `tenant_${slug}`;
    const row = await db.createTenant({ companyName: `Composite ${label}`, slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
    const tenantId = String(row._id);
    return db.runWithTenant!(dbName, async () => {
      const mk = (name: string, role: 'owner' | 'admin' | 'user') => db.createUser({
        tenantId, email: `${name}@${slug}.example`, name, password: '$2b$10$x', role, licenseId: 'FREE', features: [],
      } as never) as Promise<IUser>;
      const project = String((await db.createProject({ tenantId, key: 'pj1', name: 'Project One', createdBy: 'x' }))._id);
      const users: Record<Who, IUser> = {
        owner: await mk('owner', 'owner'),
        admin: await mk('admin', 'admin'),
        listed: await mk('listed', 'user'),
        other: await mk('other', 'user'),
      };
      const ids = Object.fromEntries(WHO.map((who) => [who, String(users[who]._id)])) as Record<Who, string>;
      const member = (key: string, access?: { mode: 'all' | 'selected'; userIds: string[]; groupIds: string[] }) => createMcpServer(
        dbName, tenantId, PROJECT_USER, project,
        {
          name: key, key, sourceType: 'internal', upstreamAuth: { type: 'none' },
          internalConfig: { provider: 'agent-observability', instanceKey: key.replace('member-', '') },
          ...(access ? { access } : {}),
        } as never,
      );
      const open = await member('member-open');
      const restricted = await member('member-restricted', { mode: 'selected', userIds: [ids.listed], groupIds: [] });
      return { dbName, tenantId, project, ids, open, restricted };
    });
  }

  /** What the dashboard route hands the service for a person saving a composite: the real engine decides. */
  const mayUse = (w: World, who: Who): McpMemberUseCheck => async (member) => {
    const decision = await decideMcpServerUse(
      { tenantDbName: w.dbName, tenantId: w.tenantId, caller: { userId: w.ids[who], source: 'console' } },
      member,
    );
    if (decision.unavailable) throw Object.assign(new Error('authorization_unavailable'), { status: 503 });
    return decision.allowed;
  };

  const members = (...servers: IMcpServer[]) => ({ members: servers.map((s) => ({ serverId: String(s._id) })) });

  const compose = (w: World, servers: IMcpServer[], check?: McpMemberUseCheck, name = 'Composite') => createMcpServer(
    w.dbName, w.tenantId, PROJECT_USER, w.project,
    { name, sourceType: 'composite', upstreamAuth: { type: 'none' }, compositeConfig: members(...servers) } as never,
    undefined,
    check ? { canUseCompositeMember: check } : undefined,
  );

  const edit = (w: World, composite: IMcpServer, input: Record<string, unknown>, check?: McpMemberUseCheck) => updateMcpServer(
    w.dbName, String(composite._id), PROJECT_USER, input as never, undefined, check ? { canUseCompositeMember: check } : undefined,
  );

  const rows = (w: World) => inTenant(w, () => db.listMcpServers({ projectId: w.project }));
  const stored = (w: World, server: IMcpServer) => inTenant(w, () => db.findMcpServerById(String(server._id)));
  const toolNames = (server: IMcpServer | null) => (server?.tools ?? []).map((t) => t.name).sort();

  const person = (w: World, who: Who, extra: Partial<ConsoleIdentityCaller> = {}): ConsoleIdentityCaller =>
    ({ userId: w.ids[who], source: 'api', ...extra });

  const call = (w: World, composite: IMcpServer, tool: string, identity?: ConsoleIdentityCaller, caller?: { clientIp?: string }) =>
    inTenant(w, () => executeMcpTool(composite, tool, {}, undefined, identity, caller));

  /** A custom rule in force, written the way the policy store does. */
  async function putPolicy(w: World, policyId: string, cedar: string): Promise<void> {
    const now = new Date().toISOString();
    await inTenant(w, async () => {
      await db.iamDocPut('iam_policies', policyId, {
        _id: policyId, policyId, name: policyId, cedar, spec: null, enabled: true,
        createdBy: 'tester', updatedBy: 'tester', createdAt: now, updatedAt: now,
      });
      await db.iamDocIncrement('iam_meta', 'policy_version', 'value', 1);
    });
    invalidateTenantPolicies(w.dbName);
    resetPrincipalCacheForTests();
  }

  beforeEach(() => {
    hoisted.getDatabase.mockImplementation(async () => getDb());
    hoisted.engineDown.actions = new Set();
    hoisted.executed.length = 0;
    hoisted.failWith.text = null;
    hoisted.route.mode = 'local';
    resetPrincipalCacheForTests();
    resetIamEngineForTests();
    configureIamEngine({ validateRequests: false });
    resetResourceAuthzThrottleForTests();
  });

  afterAll(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  // ── the decision itself ──────────────────────────────────────────────────

  it('decideMcpServerUse: a person is decided by the engine; nobody sees the servers open to everyone only and nobody is asked', async () => {
    const w = await build('decide');
    const run = (caller?: ConsoleIdentityCaller) => ({ tenantDbName: w.dbName, tenantId: w.tenantId, ...(caller ? { caller } : {}) });
    expect(await decideMcpServerUse(run(person(w, 'listed')), w.restricted)).toEqual({ allowed: true, unavailable: false });
    expect(await decideMcpServerUse(run(person(w, 'owner')), w.restricted)).toMatchObject({ allowed: false, unavailable: false });
    expect(await decideMcpServerUse(run(person(w, 'other')), w.open)).toEqual({ allowed: true, unavailable: false });
    // Nobody: the engine is not asked (it is down here), open servers only.
    hoisted.engineDown.actions = new Set(['mcp-server.use']);
    expect(await decideMcpServerUse(run(), w.open)).toEqual({ allowed: true, unavailable: false });
    expect(await decideMcpServerUse(run(), w.restricted)).toEqual({ allowed: false, unavailable: false });
    expect(await decideMcpServerUse(run({ userId: 'system:job', source: 'trigger' }), w.restricted)).toEqual({ allowed: false, unavailable: false });
    // A person: the same outage is "unavailable", not "refused on merit".
    expect(await decideMcpServerUse(run(person(w, 'listed')), w.restricted)).toMatchObject({ allowed: false, unavailable: true });
  });

  // ── save time ────────────────────────────────────────────────────────────

  it('create: a person on the restricted member\'s list saves the composite', async () => {
    const w = await build('create-allow');
    const composite = await compose(w, [w.open, w.restricted], mayUse(w, 'listed'));
    expect(toolNames(composite)).toEqual(['read_open', 'read_restricted']);
    expect(await rows(w)).toHaveLength(3);
  });

  /** What a refusal says for a member id: no key, no name, nothing but the id the caller sent. */
  const NOT_AVAILABLE = (id: string) => `Member server "${id}" does not exist, or you may not use it.`;

  it('create: everyone else is refused, the administrator and the owner too, nothing is stored, and the refusal reads exactly like one for an id that does not exist', async () => {
    const w = await build('create-deny');
    const missing = await compose(w, [{ ...w.open, _id: 'no-such-server' } as IMcpServer], mayUse(w, 'other')).catch((e: unknown) => e);
    for (const who of ['other', 'admin', 'owner'] as const) {
      const error = await compose(w, [w.open, w.restricted], mayUse(w, who)).catch((e: unknown) => e);
      // The same kind of error and the same words, with the id the caller sent in them: nothing says that the server exists.
      expect(isMcpServerConfigError(error), who).toBe(true);
      expect(error, who).not.toBeInstanceOf(McpMemberAccessError);
      expect((error as Error).message, who).toBe(NOT_AVAILABLE(String(w.restricted._id)));
      expect((error as Error).message, who).toBe((missing as Error).message.replace('no-such-server', String(w.restricted._id)));
      expect((error as Error).message, who).not.toContain('member-restricted');
    }
    expect(await rows(w)).toHaveLength(2);
  });

  it('create: a member the saver may not use leaks nothing about itself, whatever else is wrong with it (a composite, another project); a saver who may use it is told precisely', async () => {
    const w = await build('create-leak');
    const onlyListed = { mode: 'selected' as const, userIds: [w.ids.listed], groupIds: [] };
    // A restricted composite: nested composites are not supported, which the editor of the OUTER one learns only if they may use it.
    const inner = await createMcpServer(
      w.dbName, w.tenantId, PROJECT_USER, w.project,
      { name: 'Inner secret name', sourceType: 'composite', upstreamAuth: { type: 'none' }, compositeConfig: members(w.open), access: onlyListed } as never,
      undefined,
      { canUseCompositeMember: async () => true },
    );
    // A restricted server of another project.
    const other = await inTenant(w, async () => {
      const second = String((await db.createProject({ tenantId: w.tenantId, key: 'pj2', name: 'Project Two', createdBy: 'x' }))._id);
      return createMcpServer(
        w.dbName, w.tenantId, PROJECT_USER, second,
        {
          name: 'Elsewhere secret name', key: 'elsewhere', sourceType: 'internal', upstreamAuth: { type: 'none' },
          internalConfig: { provider: 'agent-observability', instanceKey: 'elsewhere' }, access: onlyListed,
        } as never,
      );
    });
    for (const member of [inner, other]) {
      const refused = await compose(w, [member], mayUse(w, 'other')).catch((e: unknown) => e);
      expect((refused as Error).message).toBe(NOT_AVAILABLE(String(member._id)));
      const told = await compose(w, [member], mayUse(w, 'listed')).catch((e: unknown) => e);
      expect((told as Error).message).not.toBe(NOT_AVAILABLE(String(member._id)));
    }
    expect(((await compose(w, [inner], mayUse(w, 'listed')).catch((e: unknown) => e)) as Error).message).toMatch(/nested composites are not supported/);
    expect(((await compose(w, [other], mayUse(w, 'listed')).catch((e: unknown) => e)) as Error).message).toMatch(/different project/);
  });

  it('create: a composite of open members is saved by anyone', async () => {
    const w = await build('create-open');
    const composite = await compose(w, [w.open], mayUse(w, 'other'));
    expect(toolNames(composite)).toEqual(['read_open']);
  });

  it('create: no answer at all refuses every member (fails closed), whoever calls', async () => {
    const w = await build('create-absent');
    const error = await compose(w, [w.open]).catch((e: unknown) => e);
    expect(isMcpServerConfigError(error)).toBe(true);
    expect((error as Error).message).toBe(NOT_AVAILABLE(String(w.open._id)));
    expect(await rows(w)).toHaveLength(2);
  });

  it('create: an answer that cannot be given (the engine is down) propagates and nothing is stored', async () => {
    const w = await build('create-down');
    hoisted.engineDown.actions = new Set(['mcp-server.use']);
    await expect(compose(w, [w.open], mayUse(w, 'listed'))).rejects.toThrow('authorization_unavailable');
    expect(await rows(w)).toHaveLength(2);
    hoisted.engineDown.actions = new Set();
    expect(toolNames(await compose(w, [w.open], mayUse(w, 'listed')))).toEqual(['read_open']);
  });

  it('create: a member id that names no server is refused in the same words, and no question is put for it', async () => {
    const w = await build('create-missing');
    const asked = vi.fn(async () => false);
    await expect(compose(w, [{ ...w.open, _id: 'no-such-server' } as IMcpServer], asked)).rejects.toThrow(NOT_AVAILABLE('no-such-server'));
    expect(asked).not.toHaveBeenCalled();
  });

  it('update: a new member list with the restricted member is saved by a person on the list, refused for the others, and the composite stays as it was', async () => {
    const w = await build('update');
    const composite = await compose(w, [w.open], mayUse(w, 'other'));
    for (const who of ['other', 'admin', 'owner'] as const) {
      const error = await edit(w, composite, { compositeConfig: members(w.open, w.restricted) }, mayUse(w, who)).catch((e: unknown) => e);
      expect(isMcpServerConfigError(error), who).toBe(true);
      expect((error as Error).message, who).toBe(NOT_AVAILABLE(String(w.restricted._id)));
    }
    expect(toolNames(await stored(w, composite))).toEqual(['read_open']);

    const saved = await edit(w, composite, { compositeConfig: members(w.open, w.restricted) }, mayUse(w, 'listed'));
    expect(toolNames(saved)).toEqual(['read_open', 'read_restricted']);
    expect(toolNames(await stored(w, composite))).toEqual(['read_open', 'read_restricted']);
  });

  it('update: an edit that sends no member list asks nothing, whoever saves it', async () => {
    const w = await build('update-rename');
    const composite = await compose(w, [w.open, w.restricted], mayUse(w, 'listed'));
    const asked = vi.fn(async () => false);
    const renamed = await edit(w, composite, { name: 'Renamed' }, asked);
    expect(renamed?.name).toBe('Renamed');
    expect(asked).not.toHaveBeenCalled();
    // No answer at all is fine here too: only a member list needs one.
    expect((await edit(w, composite, { description: 'again' }))?.description).toBe('again');
  });

  it('update: no answer at all refuses a new member list (fails closed); an engine that is down propagates', async () => {
    const w = await build('update-absent');
    const composite = await compose(w, [w.open], mayUse(w, 'other'));
    const refused = await edit(w, composite, { compositeConfig: members(w.open) }).catch((e: unknown) => e);
    expect((refused as Error).message).toBe(NOT_AVAILABLE(String(w.open._id)));
    hoisted.engineDown.actions = new Set(['mcp-server.use']);
    await expect(edit(w, composite, { compositeConfig: members(w.open) }, mayUse(w, 'listed'))).rejects.toThrow('authorization_unavailable');
    expect(toolNames(await stored(w, composite))).toEqual(['read_open']);
  });

  it('the background rebuild after a member changes needs no person and keeps republishing', async () => {
    const w = await build('reconcile');
    const composite = await compose(w, [w.open, w.restricted], mayUse(w, 'listed'));
    expect(toolNames(composite)).toEqual(['read_open', 'read_restricted']);
    // A member's own edit rebuilds every composite that includes it, with nobody to ask.
    await updateMcpServer(w.dbName, String(w.open._id), PROJECT_USER, { disabledTools: ['read_open'] } as never);
    expect(toolNames(await stored(w, composite))).toEqual(['read_restricted']);
    await updateMcpServer(w.dbName, String(w.open._id), PROJECT_USER, { disabledTools: [] } as never);
    await reconcileCompositesForMember(w.dbName, String(w.restricted._id));
    expect(toolNames(await stored(w, composite))).toEqual(['read_open', 'read_restricted']);
  });

  // ── call time ────────────────────────────────────────────────────────────

  it('a person on the restricted member\'s list calls its tool through the composite', async () => {
    const w = await build('call-allow');
    const composite = await compose(w, [w.open, w.restricted], mayUse(w, 'listed'));
    const { result } = await call(w, composite, 'read_restricted', person(w, 'listed'));
    expect(result).toMatchObject({ ok: true, instanceKey: 'restricted' });
    expect(hoisted.executed).toEqual([{ instanceKey: 'restricted', tool: 'read_restricted', userId: w.ids.listed }]);
  });

  it('a person off the list is refused (the administrator and the owner too): the member is not run and the composite is not marked failing', async () => {
    const w = await build('call-deny');
    const composite = await compose(w, [w.open, w.restricted], mayUse(w, 'listed'));
    for (const who of ['other', 'admin', 'owner'] as const) {
      for (const source of ['api', 'playground', 'mcp'] as const) {
        const error = await call(w, composite, 'read_restricted', person(w, who, { source })).catch((e: unknown) => e);
        expect(error, `${who} ${source}`).toBeInstanceOf(McpMemberAccessError);
        expect(error, `${who} ${source}`).toMatchObject({ failure: 'call_denied', memberKey: 'member-restricted' });
        expect(isMcpMemberAccessRefusal(error), `${who} ${source}`).toBe(true);
        expect(isMcpMemberAccessDenial(error), `${who} ${source}`).toBe(true);
        // Text alone is not a refusal: an upstream's own error can say anything.
        expect(isMcpMemberAccessRefusal(new Error((error as Error).message)), `${who} ${source}`).toBe(false);
        expect(isMcpMemberAccessDenial(new Error((error as Error).message)), `${who} ${source}`).toBe(false);
      }
    }
    expect(hoisted.executed).toEqual([]);
    // A refusal on merit is the person's, not the server's: no last error is written for it (it would be, in the background).
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect((await stored(w, composite))?.lastError ?? null).toBeNull();
  });

  it('the same person still calls the member that is open to everyone, through the same composite', async () => {
    const w = await build('call-open');
    const composite = await compose(w, [w.open, w.restricted], mayUse(w, 'listed'));
    for (const who of WHO) {
      const { result } = await call(w, composite, 'read_open', person(w, who));
      expect(result, who).toMatchObject({ ok: true, instanceKey: 'open' });
    }
    expect(hoisted.executed.map((e) => e.userId).sort()).toEqual(WHO.map((who) => w.ids[who]).sort());
  });

  it('a custom rule that forbids a person from using servers takes the open member away from that person too', async () => {
    const w = await build('call-forbid');
    const composite = await compose(w, [w.open, w.restricted], mayUse(w, 'listed'));
    await putPolicy(w, 'no-use-for-listed', `forbid (principal == User::"${w.ids.listed}", action == Action::"mcp-server.use", resource);`);
    for (const tool of ['read_open', 'read_restricted']) {
      const error = await call(w, composite, tool, person(w, 'listed')).catch((e: unknown) => e);
      expect(error, tool).toMatchObject({ failure: 'call_denied' });
    }
    expect(hoisted.executed).toEqual([]);
    // Somebody the rule does not name is unaffected.
    expect((await call(w, composite, 'read_open', person(w, 'other'))).result).toMatchObject({ ok: true });
  });

  it('a call made for a person the engine cannot decide for is refused (fails closed), and runs again once it can', async () => {
    const w = await build('call-down');
    const composite = await compose(w, [w.open, w.restricted], mayUse(w, 'listed'));
    hoisted.engineDown.actions = new Set(['mcp-server.use']);
    for (const tool of ['read_open', 'read_restricted']) {
      const error = await call(w, composite, tool, person(w, 'listed')).catch((e: unknown) => e);
      expect(error, tool).toMatchObject({ failure: 'call_unavailable' });
      expect((error as Error).message).toMatch(/^Member server access could not be checked/);
      expect(isMcpMemberAccessRefusal(error)).toBe(true);
      // Nobody could decide: refused, but not "on merit".
      expect(isMcpMemberAccessDenial(error)).toBe(false);
    }
    expect(hoisted.executed).toEqual([]);
    hoisted.engineDown.actions = new Set();
    resetPrincipalCacheForTests();
    expect((await call(w, composite, 'read_restricted', person(w, 'listed'))).result).toMatchObject({ ok: true });
  });

  it('a person who is not an account of the workspace is refused: nobody can say what they may use', async () => {
    const w = await build('call-unknown');
    const composite = await compose(w, [w.open], mayUse(w, 'listed'));
    const error = await call(w, composite, 'read_open', { userId: 'not-an-account', source: 'api' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpMemberAccessError);
    expect(hoisted.executed).toEqual([]);
  });

  it('a call made for a person is refused (fails closed) when the workspace of the composite cannot be found to ask in', async () => {
    const w = await build('call-no-workspace');
    const composite = await compose(w, [w.open], mayUse(w, 'listed'));
    // The workspace record is not found (every read of it answers nothing).
    const lookup = vi.spyOn(db, 'findTenantById').mockResolvedValue(null);
    try {
      hoisted.asked.count = 0;
      const error = await call(w, composite, 'read_open', person(w, 'listed')).catch((e: unknown) => e);
      expect(error).toMatchObject({ failure: 'call_unavailable' });
      expect(hoisted.executed).toEqual([]);
      // Refused without putting a question to the engine (there is no workspace to ask it in).
      expect(hoisted.asked.count).toBe(0);
      // A call made for nobody asks nothing: the access check is not what stops it. (The member's own internal
      // provider needs the workspace, so the call ends there, with its own error and not an access refusal.)
      const nobody = await call(w, composite, 'read_open', undefined).catch((e: unknown) => e);
      expect(nobody).not.toBeInstanceOf(McpMemberAccessError);
      expect((nobody as Error).message).toMatch(/Could not resolve tenant database/);
    } finally {
      lookup.mockRestore();
    }
  });

  it('the refusal comes before anything is said about a disabled member', async () => {
    const w = await build('call-disabled');
    const composite = await compose(w, [w.open, w.restricted], mayUse(w, 'listed'));
    await inTenant(w, () => db.updateMcpServer(String(w.restricted._id), { status: 'disabled' } as never));
    const refused = await call(w, composite, 'read_restricted', person(w, 'other')).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(McpMemberAccessError);
    const disabled = await call(w, composite, 'read_restricted', person(w, 'listed')).catch((e: unknown) => e);
    expect((disabled as Error).message).toMatch(/is disabled/);
  });

  // ── a refusal is recognised by what it is, not by what it says ─────────────

  it('a call routed to another node: the worker returns the refusal as data and the caller throws it again, typed', async () => {
    const w = await build('call-routed');
    const composite = await compose(w, [w.open, w.restricted], mayUse(w, 'listed'));
    // What the worker runs: no throw, the refusal travels as plain data.
    const outcome = await inTenant(w, () => executeMcpToolLocal(composite, 'read_restricted', {}, undefined, person(w, 'other')));
    expect(outcome.memberAccessRefusal).toMatchObject({ failure: 'call_denied', memberKey: 'member-restricted' });
    expect(outcome.result).toBeUndefined();

    hoisted.route.mode = 'worker-data';
    const error = await call(w, composite, 'read_restricted', person(w, 'other')).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(McpMemberAccessError);
    expect(isMcpMemberAccessDenial(error)).toBe(true);
    expect(error).toMatchObject({ failure: 'call_denied', memberKey: 'member-restricted' });
    // The member did not run, and the composite is not marked failing.
    expect(hoisted.executed).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect((await stored(w, composite))?.lastError ?? null).toBeNull();
    // A person on the list still gets the answer through the same route.
    expect((await call(w, composite, 'read_restricted', person(w, 'listed'))).result).toMatchObject({ ok: true, instanceKey: 'restricted' });
    // And so does an outage: refused, not on merit.
    hoisted.engineDown.actions = new Set(['mcp-server.use']);
    const unavailable = await call(w, composite, 'read_open', person(w, 'listed')).catch((e: unknown) => e);
    expect(unavailable).toMatchObject({ failure: 'call_unavailable' });
    expect(isMcpMemberAccessDenial(unavailable)).toBe(false);
  });

  it('the data of a refusal is read back only when it is one', () => {
    const refusal = new McpMemberAccessError({ failure: 'call_denied', memberKey: 'member-restricted', decisionId: 'dec-1' });
    expect(isMcpMemberAccessError(refusal)).toBe(true);
    expect(readMemberAccessData(JSON.parse(JSON.stringify(memberAccessData(refusal))))).toEqual({
      failure: 'call_denied', memberKey: 'member-restricted', decisionId: 'dec-1',
    });
    for (const value of [undefined, null, 'Member server access refused', 7, {}, { failure: 'save_denied', memberKey: 'k' }, { failure: 'call_denied' }, { failure: 'call_denied', memberKey: 3 }]) {
      expect(readMemberAccessData(value), JSON.stringify(value)).toBeNull();
    }
  });

  it('an upstream error that only reads like a refusal is an ordinary failure: it is recorded against the server and is not a 403', async () => {
    for (const mode of ['local', 'worker-text'] as const) {
      const w = await build(`call-forged-${mode}`);
      hoisted.route.mode = mode;
      hoisted.failWith.text = 'Member server access refused: the person this call is made for may not use "x", a member of this composite server.';
      const error = await call(w, w.open, 'read_open', person(w, 'listed')).catch((e: unknown) => e);
      expect((error as Error).message, mode).toMatch(/^Member server access refused/);
      expect(error, mode).not.toBeInstanceOf(McpMemberAccessError);
      expect(isMcpMemberAccessRefusal(error), mode).toBe(false);
      expect(isMcpMemberAccessDenial(error), mode).toBe(false);
      // A policy outcome would stay out of the health record; a server's failure is written to it.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect((await stored(w, w.open))?.lastError?.message ?? '', mode).toMatch(/Member server access refused/);
    }
  });

  // ── no person: the composite's own exposure decides ───────────────────────

  it('a call made for nobody is not checked against the member\'s list: the connector and the public endpoint reach it', async () => {
    const w = await build('call-nobody');
    const composite = await compose(w, [w.open, w.restricted], mayUse(w, 'listed'));
    // What the connector route and the public route pass: no identity, only the caller's address.
    const viaConnector = await call(w, composite, 'read_restricted', undefined, { clientIp: '203.0.113.9' });
    expect(viaConnector.result).toMatchObject({ ok: true, instanceKey: 'restricted' });
    // A synthetic actor of the system and a reader that reads as no one are not persons either.
    expect((await call(w, composite, 'read_restricted', { userId: 'system:scheduler', source: 'trigger' })).result).toMatchObject({ ok: true });
    expect((await call(w, composite, 'read_restricted', { userId: w.ids.other, source: 'api', kbReader: 'anonymous' })).result).toMatchObject({ ok: true });
    expect(hoisted.executed.map((e) => e.userId)).toEqual([undefined, 'system:scheduler', w.ids.other]);
    // Even with the engine down: nobody is asked, so nothing can be unavailable.
    hoisted.engineDown.actions = new Set(['mcp-server.use']);
    expect((await call(w, composite, 'read_restricted', undefined)).result).toMatchObject({ ok: true });
  });

  it('a token\'s own server limit is not applied to the members: a call made for its owner is decided by the owner\'s access only', async () => {
    const w = await build('call-token');
    const composite = await compose(w, [w.open, w.restricted], mayUse(w, 'listed'));
    // The token (limited, at the route, to exactly this composite) names itself in the caller; the member is outside any such limit.
    const { result } = await call(w, composite, 'read_restricted', person(w, 'listed', { tokenId: 'tok-limited-to-the-composite' }));
    expect(result).toMatchObject({ ok: true });
    const refused = await call(w, composite, 'read_restricted', person(w, 'other', { tokenId: 'tok-limited-to-the-composite' })).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(McpMemberAccessError);
  });
});
