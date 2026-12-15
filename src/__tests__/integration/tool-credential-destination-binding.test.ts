/**
 * A tool's stored credential stays bound to the destination it was stored for, on SQLite and MongoDB with the real
 * tool service, secret vault and executor, including when updates of the tool interleave: a call to another
 * destination is refused with nothing sent, a later update does not rebind it, and a credential entered again for
 * the current destination is used there.
 * The outbound request is stubbed: nothing opens a socket.
 */
import { beforeAll, beforeEach, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  getDatabase: vi.fn(),
  safeFetch: vi.fn(),
  hold: { current: null as null | { reached: () => void; release: Promise<void> } },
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
vi.mock('@/lib/security/outboundFetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/security/outboundFetch')>()),
  safeFetch: hoisted.safeFetch,
}));

import type { DatabaseProvider, ITool } from '@/lib/database';
import { createTool, executeToolAction, updateTool } from '@/lib/services/tools/toolService';
import { openAuthConfig, ToolCredentialDestinationError, TOOL_SECRET_MASK } from '@/lib/services/tools/secretVault';
import { describeForEachProvider } from './db-parity.helper';

const STORED_URL = 'https://api.billing.example.com/v1';
const OTHER_URL = 'https://other.example.net/v1';
const SPEC = JSON.stringify({
  openapi: '3.0.0',
  info: { title: 'Billing', version: '1' },
  paths: { '/ping': { get: { operationId: 'ping', responses: { 200: { description: 'ok' } } } } },
});

/** Every call goes to the real provider, except one `updateTool` that waits for `hold` when it is set. */
function withHeldWrite(db: DatabaseProvider): DatabaseProvider {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'updateTool') {
        return async (...args: Parameters<DatabaseProvider['updateTool']>) => {
          const hold = hoisted.hold.current;
          if (hold) {
            hoisted.hold.current = null;
            hold.reached();
            await hold.release;
          }
          return target.updateTool(...args);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

const sentAuthorization = () => hoisted.safeFetch.mock.calls.map(([url, init]) => ({
  url: String(url),
  authorization: (init?.headers as Record<string, string> | undefined)?.Authorization,
}));

describeForEachProvider('a stored tool credential keeps its destination', (getDb) => {
  let db: DatabaseProvider;
  let seq = 0;

  beforeAll(() => {
    hoisted.getDatabase.mockImplementation(async () => withHeldWrite(getDb()));
    db = getDb();
  });

  beforeEach(() => {
    hoisted.hold.current = null;
    hoisted.safeFetch.mockReset();
    hoisted.safeFetch.mockImplementation(async () => new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));
  });

  it('the credential is only used with the destination it was stored for', async () => {
    const dbName = `tenant_toolcred_${Date.now()}_${seq++}`;
    const reload = async (id: string) => (await db.runWithTenant!(dbName, () => db.findToolById(id))) as ITool;

    const created = await createTool(dbName, 'tenant-1', 'user-1', 'project-1', {
      name: 'Billing',
      type: 'openapi',
      openApiSpec: SPEC,
      upstreamBaseUrl: STORED_URL,
      upstreamAuth: { type: 'token', token: 'stored-token' },
    });
    const id = String(created._id);
    const actionKey = created.actions[0].key;

    // Control: the stored credential goes to the address it was entered for.
    await executeToolAction(await reload(id), actionKey, {});
    expect(sentAuthorization()).toEqual([{ url: `${STORED_URL}/ping`, authorization: 'Bearer stored-token' }]);
    hoisted.safeFetch.mockClear();

    // Two updates interleave: one keeps the credential, the other changes the address.
    let reached!: () => void;
    const reachedWrite = new Promise<void>((resolve) => { reached = resolve; });
    let release!: () => void;
    hoisted.hold.current = { reached, release: new Promise<void>((resolve) => { release = resolve; }) };
    const keeping = updateTool(dbName, id, 'user-1', { name: 'Concurrent edit', upstreamAuth: { type: 'token', token: TOOL_SECRET_MASK } });
    await reachedWrite;
    await updateTool(dbName, id, 'user-1', { upstreamBaseUrl: OTHER_URL });
    expect(openAuthConfig((await reload(id)).upstreamAuth).token).toBeUndefined();
    release();
    await keeping;

    const updated = await reload(id);
    expect(updated.name).toBe('Concurrent edit');
    expect(updated.upstreamBaseUrl).toBe(OTHER_URL);
    expect(openAuthConfig(updated.upstreamAuth).token).toBe('stored-token');

    // The credential keeps its original destination: it is not used with the current address.
    await expect(executeToolAction(updated, actionKey, {})).rejects.toBeInstanceOf(ToolCredentialDestinationError);
    expect(hoisted.safeFetch).not.toHaveBeenCalled();

    // A later update that keeps it does not rebind it.
    await updateTool(dbName, id, 'user-1', { name: 'Later edit', upstreamAuth: { type: 'token', token: TOOL_SECRET_MASK } });
    await expect(executeToolAction(await reload(id), actionKey, {})).rejects.toBeInstanceOf(ToolCredentialDestinationError);
    expect(hoisted.safeFetch).not.toHaveBeenCalled();

    // Entered again for the current address, it is used there.
    await updateTool(dbName, id, 'user-1', { upstreamAuth: { type: 'token', token: 'new-token' } });
    await executeToolAction(await reload(id), actionKey, {});
    expect(sentAuthorization()).toEqual([{ url: `${OTHER_URL}/ping`, authorization: 'Bearer new-token' }]);
  });
});
