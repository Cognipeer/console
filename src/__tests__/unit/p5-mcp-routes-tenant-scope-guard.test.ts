/**
 * A guard for the MCP route files: none of them reaches tenant data through the process-global database handle.
 *
 * Token authentication still binds the tenant with `switchToTenant`, which is process-wide: a concurrent request for
 * another tenant can overwrite it. A route that read tenant data through `getDatabase()` outside an explicit
 * `runWithTenantScope` would then be exposed to that race. The MCP route and plugin files (dashboard, token, public,
 * hub) read the tenant only inside `runWithTenantScope`; the `getDatabase()` handle is used for the control plane
 * (finding the tenant a request names). This test keeps it that way:
 *
 *  - the scanner (`helpers/tenantScopeScan.ts`) is checked against small sources that must and must not be flagged;
 *  - then it reads every real MCP route file, and a deliberate regression added to a real file's text is flagged.
 *
 * Reading source text keeps the check cheap and independent of how a route is mounted; it follows names and scopes,
 * not types, so it is a guard against drift, not a proof. The authentication layer's own `switchToTenant` call is a
 * separate change (it touches every token route) and is not part of this test.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONTROL_PLANE_METHODS, findUnscopedTenantAccess } from '../helpers/tenantScopeScan';

const SRC = path.resolve(__dirname, '../..');
const PLUGINS = path.join(SRC, 'server/api/plugins');
const HUB_API = path.join(SRC, 'modules/mcp-hub/api');

/** The MCP route files: every plugin whose name says mcp, and every file of the hub module's API folder where there is one. */
function mcpRouteFiles(): string[] {
  const own = readdirSync(PLUGINS).filter((name) => name.endsWith('.ts') && /mcp/i.test(name)).map((name) => path.join(PLUGINS, name));
  // The hub module is an enterprise one: a community tree has no such folder.
  const hub = existsSync(HUB_API) ? readdirSync(HUB_API).filter((name) => name.endsWith('.ts')).map((name) => path.join(HUB_API, name)) : [];
  return [...own, ...hub].sort();
}

const violations = (source: string) => findUnscopedTenantAccess(source).violations;

describe('the scanner', () => {
  it('flags a data call made on the handle from getDatabase()', () => {
    const found = violations(`
      import { getDatabase } from '@/lib/database';
      export async function load(id: string) {
        const db = await getDatabase();
        return db.findMcpServerById(id);
      }`);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/db\.findMcpServerById\(\) reads tenant data through the process-global handle/);
  });

  it('flags a data call made straight on the result of getDatabase()', () => {
    expect(violations(`async function load() { return (await getDatabase()).listMcpServers(); }`)).toHaveLength(1);
    expect(violations(`async function load() { return getDatabase().then((db) => db.listMcpServers()); }`)).toHaveLength(1);
  });

  it('flags the handle passed to a helper, which could read tenant data with it', () => {
    const found = violations(`
      async function load(server: unknown) {
        const db = await getDatabase();
        return reachesTokenOnlyServer(db, server);
      }`);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/db \(from getDatabase\(\)\) is used outside a control-plane call/);
  });

  it('flags switchToTenant, however the handle was named', () => {
    expect(violations(`async function bind(name: string) { const store = await getDatabase(); await store.switchToTenant(name); }`).length).toBeGreaterThan(0);
    expect(violations(`async function bind(name: string, anything: any) { await anything.switchToTenant(name); }`)).toHaveLength(1);
  });

  it('follows an import under another name', () => {
    expect(violations(`
      import { getDatabase as database } from '@/lib/database';
      async function load() { const db = await database(); return db.listMcpServers(); }`)).toHaveLength(1);
  });

  it('flags the handle used in a closure that is written before the declaration', () => {
    expect(violations(`
      async function run() {
        const later = () => db.listMcpServers();
        const db = await getDatabase();
        return later();
      }`)).toHaveLength(1);
  });

  it('lets the control plane be asked: the tenant a request names', () => {
    const scan = findUnscopedTenantAccess(`
      async function resolve(tenantId: string) {
        const db = await getDatabase();
        const tenant = await db.findTenantById(tenantId).catch(() => null);
        const bySlug = await (await getDatabase()).findTenantBySlug('x');
        return [tenant, bySlug];
      }`);
    expect(scan.violations).toEqual([]);
    expect(scan.controlPlaneCalls).toEqual(['db.findTenantById', 'getDatabase().findTenantBySlug']);
  });

  it('lets tenant data be read inside runWithTenantScope, also when the callback names its parameter like the handle', () => {
    expect(violations(`
      async function resolve(tenantId: string, slug: string) {
        const db = await getDatabase();
        const tenant = await db.findTenantById(tenantId);
        return runWithTenantScope(tenant!.dbName, (db) => db.findMcpServerByEndpointSlug(slug));
      }`)).toEqual([]);
    expect(violations(`
      async function resolve(tenantDbName: string) {
        return runWithTenantScope(tenantDbName, async (scoped) => scoped.listMcpServers());
      }`)).toEqual([]);
    expect(violations(`
      async function resolve(tenantDbName: string) {
        const db = await getDatabase();
        void db.findTenantById('t');
        { const db = await openScope(tenantDbName); await db.listMcpServers(); }
      }`)).toEqual([]);
  });

  it('keeps the allow-list to calls that do not read tenant data', () => {
    for (const method of CONTROL_PLANE_METHODS) expect(method, method).not.toMatch(/^(find|list|get)(Mcp|User|Agent|Project|Group|Token)/);
    expect(CONTROL_PLANE_METHODS.has('findMcpServerById')).toBe(false);
    expect(CONTROL_PLANE_METHODS.has('switchToTenant')).toBe(false);
  });
});

describe('the MCP route files', () => {
  const files = mcpRouteFiles();

  it('are found: the plugins of the dashboard, token and public routes, and the hub module where there is one', () => {
    const names = files.map((file) => path.basename(file));
    for (const expected of ['mcp.ts', 'client-mcp.ts', 'client-mcp-console.ts', 'mcp-shared.ts', 'public-mcp.ts']) expect(names, expected).toContain(expected);
    if (existsSync(HUB_API)) for (const expected of ['mcp-hubs.ts', 'client-mcp-hubs.ts', 'public-mcp-hubs.ts']) expect(names, expected).toContain(expected);
    expect(files.length).toBeGreaterThanOrEqual(5);
  });

  it.each(files.map((file) => [path.relative(SRC, file), file] as const))('%s reads tenant data only inside runWithTenantScope', (_name, file) => {
    expect(findUnscopedTenantAccess(readFileSync(file, 'utf8'), file).violations).toEqual([]);
  });

  it('use the handle from getDatabase() for the control plane only, and the scanner sees those calls', () => {
    const publicRoute = findUnscopedTenantAccess(readFileSync(path.join(PLUGINS, 'public-mcp.ts'), 'utf8'), 'public-mcp.ts');
    expect(publicRoute.controlPlaneCalls).toContain('db.findTenantById');
    expect(publicRoute.violations).toEqual([]);
  });

  it('would flag a regression added to a real file: a data call on the global handle, or a process-wide tenant switch', () => {
    const source = readFileSync(path.join(PLUGINS, 'public-mcp.ts'), 'utf8');
    expect(findUnscopedTenantAccess(source).violations).toEqual([]);
    const leaky = `${source}\nexport async function leak(id: string) { const db = await getDatabase(); return db.findMcpServerById(id); }\n`;
    expect(findUnscopedTenantAccess(leaky).violations).toHaveLength(1);
    const switching = `${source}\nexport async function bind(name: string) { const db = await getDatabase(); await db.switchToTenant(name); }\n`;
    expect(findUnscopedTenantAccess(switching).violations.length).toBeGreaterThan(0);
  });
});
