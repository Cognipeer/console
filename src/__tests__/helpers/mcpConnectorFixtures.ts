/**
 * Seeding for the tests of the MCP connector secret: a workspace with a project, MCP servers in the shapes the
 * connector URLs treat differently, and the server's header secret, all on a REAL provider (SQLite, MongoDB).
 * Not a mock: what these helpers write is what the routes read.
 */

import type { DatabaseProvider, IMcpServer } from '@/lib/database';
import { setHeaderSecret, type HeaderSecretInput, type HeaderSecretTarget } from '@/lib/services/mcp/headerSecret';

export interface ConnectorTenant {
  id: string;
  dbName: string;
  projectId: string;
}

let sequence = 0;
const uniqueSuffix = () => `${Date.now().toString(36)}-${(sequence += 1)}-${Math.random().toString(36).slice(2, 6)}`;

/** A workspace and one project, with a name no other test uses. */
export async function seedConnectorTenant(db: DatabaseProvider, label: string): Promise<ConnectorTenant> {
  const slug = `conn-${label}-${uniqueSuffix()}`;
  const dbName = `tenant_${slug}`;
  const row = await db.createTenant({ companyName: `Connector ${label}`, slug, dbName, licenseType: 'FREE', ownerId: 'pending' });
  const id = String(row._id);
  const projectId = await db.runWithTenant!(dbName, async () =>
    String((await db.createProject({ tenantId: id, key: 'pj1', name: 'Project One', createdBy: 'seed' }))._id));
  return { id, dbName, projectId };
}

export interface ConnectorServerOptions {
  /** The setting as stored; `undefined` leaves the server without one. */
  headerAuth?: { enabled: boolean; headerName: string };
  accessMode?: 'token' | 'public';
  status?: 'active' | 'disabled';
  protocols?: Array<'streamable-http' | 'sse'>;
  owner?: { kind: 'agent'; agentId: string };
  /** `browser`: a token-only internal server. */
  browser?: boolean;
  /** A composite of these member server ids. */
  compositeOf?: string[];
  tools?: string[];
  /** Server fields overriding the defaults (a name, an upstream). */
  extra?: Record<string, unknown>;
}

const tool = (name: string) => ({
  name,
  description: name,
  inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
});

/** A server of the tenant's project, in the shape `options` asks for. */
export async function seedConnectorServer(
  db: DatabaseProvider,
  tenant: ConnectorTenant,
  key: string,
  options: ConnectorServerOptions = {},
): Promise<IMcpServer> {
  const exposure = {
    protocols: options.protocols ?? ['streamable-http', 'sse'],
    accessMode: options.accessMode ?? 'token',
    ...(options.headerAuth ? { headerAuth: options.headerAuth } : {}),
  };
  const internal = options.browser
    ? { sourceType: 'internal', metadata: { internal: { provider: 'browser', instanceKey: 'back-office', config: {} } } }
    : options.compositeOf
      ? { sourceType: 'composite', metadata: { composite: { members: options.compositeOf.map((serverId) => ({ serverId, toolPrefix: '', alwaysPrefix: false })) } } }
      : { sourceType: 'remote', remoteConfig: { url: 'https://mcp.example.test/mcp', transport: 'streamable-http' }, upstreamAuth: { type: 'none' } };
  return db.runWithTenant!(tenant.dbName, () => db.createMcpServer({
    tenantId: tenant.id,
    projectId: tenant.projectId,
    key,
    name: `Server ${key}`,
    ...internal,
    exposure,
    status: options.status ?? 'active',
    endpointSlug: `slug-${tenant.dbName}-${key}`.slice(0, 60),
    totalRequests: 0,
    createdBy: 'seed',
    tools: (options.tools ?? ['lookup']).map(tool),
    ...(options.owner ? { owner: options.owner } : {}),
    ...options.extra,
  } as never));
}

/** The target a server's secret is stored and audited under. */
export function connectorTarget(tenant: ConnectorTenant, server: IMcpServer): HeaderSecretTarget {
  return {
    tenantId: tenant.id,
    serverId: String(server._id),
    tenantDbName: tenant.dbName,
    serverKey: server.key,
    projectId: tenant.projectId,
  };
}

/** Sets (or replaces) the server's secret in the tenant's store; `value` is the typed value, absent = generate. */
export async function seedConnectorSecret(
  db: DatabaseProvider,
  tenant: ConnectorTenant,
  server: IMcpServer,
  value?: string,
  options: { graceSeconds?: number; now?: Date } = {},
) {
  const input: HeaderSecretInput = value === undefined ? { mode: 'generate' } : { mode: 'custom', value };
  return db.runWithTenant!(tenant.dbName, () => setHeaderSecret(db, connectorTarget(tenant, server), input, {
    setBy: 'seed-admin',
    ...options,
  }));
}
