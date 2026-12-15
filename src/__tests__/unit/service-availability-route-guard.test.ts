/**
 * CI guard: a route that the gate cannot check for a switched-off service
 * states which service its handler checks.
 *
 * The gate (enforceServiceAvailability) only looks at routes that resolve to a
 * permission service. A `public` or `self` route authenticates itself, so the
 * gate never sees which tenant or which service it serves: its handler has to
 * ask `isServiceEnabled` / `assertServiceEnabled` itself. Every such route must
 * appear below with the service it checks, or with the reason it is exempt, so
 * a new public route forces that decision in review. An enterprise build tree
 * adds the map for its own routes (ENTERPRISE_ROUTE_MAP).
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { collectApiRoutes } from '../helpers/routeDeclarations';

/** Route pattern (any method) -> the service id its handler checks, or `exempt: <reason>`. */
const PUBLIC_ROUTE_SERVICES: Record<string, string> = {
  '/api/public/mcp/:tenantId/:endpointSlug/message': 'mcp',
  '/api/public/mcp/:tenantId/:endpointSlug/sse': 'mcp',
  // The connector URLs of a header-authenticated server: the same service, asked in the admission hook
  // (server/api/mcpConnectorAdmission.ts) before anything else of the server is read.
  '/api/public/mcp/connect/:tenantId/:serverId/message': 'mcp',
  '/api/public/mcp/connect/:tenantId/:serverId/sse': 'mcp',
  '/api/public/a2a/:tenantId/:endpointSlug': 'agents',
  '/api/public/a2a/:tenantId/:endpointSlug/.well-known/agent-card.json': 'agents',
  '/api/public/hooks/:tenantId/:hookId': 'agents',
  '/api/public/identity/:tenantId/.well-known/jwks.json': 'exempt: public signing keys only; tokens already issued must stay verifiable',
  '/api/public/identity/:tenantId/.well-known/openid-configuration': 'exempt: public signing keys only; tokens already issued must stay verifiable',
  // Workload authorization grants: the token endpoint only exchanges a grant for an API token's access; every call made
  // with the access token goes through the client API, whose gate checks the service it uses.
  '/api/public/oauth/:tenantId/token': 'exempt: issues access to the client API only; each call made with it passes the service gate there',
  '/api/public/oauth/:tenantId/.well-known/oauth-authorization-server': 'exempt: public authorization server metadata only',
  '/api/public/oauth/:tenantId/.well-known/openid-configuration': 'exempt: public authorization server metadata only',
  '/api/auth/login': 'exempt: sign-in is administration, never switched off',
  '/api/auth/register': 'exempt: sign-up is administration, never switched off',
  '/api/auth/register/options': 'exempt: sign-up is administration, never switched off',
  '/api/auth/forgot-password': 'exempt: account recovery is administration, never switched off',
  '/api/auth/reset-password': 'exempt: account recovery is administration, never switched off',
  '/api/health/live': 'exempt: process liveness, no tenant',
  '/api/health/ready': 'exempt: process readiness, no tenant',
  '/api/mcp/oauth/done': 'exempt: a fixed page that shows the outcome of a sign-in; it reads no account and grants nothing',
  // A sign-in for an MCP server (from MCP Hub, a person's own connections or a portal, which has no Console session
  // here) checks MCP before anything is stored: plugins/mcp-oauth.ts `mcpOAuthCallback.gate`.
  '/api/oauth/callback': 'exempt: OAuth apps are always on (ALWAYS_ON_SERVICES); a sign-in for an MCP server checks the mcp service in its consumer gate',
};

/** The plugin file that serves a checked route, so the claim "its handler checks" is verified, not only written. */
const HANDLER_FILES: Array<{ prefix: string; file: string }> = [
  { prefix: '/api/public/mcp/', file: 'src/server/api/plugins/public-mcp.ts' },
  { prefix: '/api/public/a2a/', file: 'src/server/api/plugins/public-a2a.ts' },
  { prefix: '/api/public/hooks/', file: 'src/server/api/plugins/public-hooks.ts' },
];

/** Present only in an enterprise build tree (the overlay ships it): the same two maps for its routes. */
const ENTERPRISE_ROUTE_MAP = 'src/__tests__/helpers/publicRouteServices.enterprise.ts';

async function routeServiceMap(): Promise<{ services: Record<string, string>; handlers: typeof HANDLER_FILES }> {
  const path = resolve(process.cwd(), ENTERPRISE_ROUTE_MAP);
  if (!existsSync(path)) return { services: PUBLIC_ROUTE_SERVICES, handlers: HANDLER_FILES };
  const enterprise = await import(path) as {
    ENTERPRISE_PUBLIC_ROUTE_SERVICES: Record<string, string>;
    ENTERPRISE_HANDLER_FILES: typeof HANDLER_FILES;
  };
  return {
    services: { ...PUBLIC_ROUTE_SERVICES, ...enterprise.ENTERPRISE_PUBLIC_ROUTE_SERVICES },
    // Enterprise entries first: they may name a more specific prefix than a community one.
    handlers: [...enterprise.ENTERPRISE_HANDLER_FILES, ...HANDLER_FILES],
  };
}

describe('public and self-authenticated routes name the service they check', () => {
  it('every public / self route is in the map, and the map has no stale entry', async () => {
    const { services } = await routeServiceMap();
    const routes = await collectApiRoutes();
    const declared = new Set(routes.filter((r) => r.kind === 'public' || r.kind === 'self').map((r) => r.url));
    const missing = [...declared].filter((url) => !(url in services)).sort();
    expect(
      missing,
      `These public / self routes are not in PUBLIC_ROUTE_SERVICES. Decide which service id their handler checks `
        + `(isServiceEnabled / assertServiceEnabled) or mark them 'exempt: <reason>':\n${missing.join('\n')}`,
    ).toEqual([]);
    const stale = Object.keys(services).filter((url) => !declared.has(url)).sort();
    expect(stale, `Entries for routes that are no longer public / self:\n${stale.join('\n')}`).toEqual([]);
  }, 60_000);

  it('a route that checks a service names a known one, and its handler really asks', async () => {
    const { services, handlers } = await routeServiceMap();
    for (const [url, entry] of Object.entries(services)) {
      if (entry.startsWith('exempt:')) {
        expect(entry.slice('exempt:'.length).trim().length, `${url}: an exemption needs a reason`).toBeGreaterThan(8);
        continue;
      }
      const owner = handlers.find((h) => url.startsWith(h.prefix));
      expect(owner, `${url}: no handler file is known for this checked route`).toBeDefined();
      const source = readFileSync(resolve(process.cwd(), owner!.file), 'utf8');
      expect(source, `${url}: ${owner!.file} does not ask whether "${entry}" is enabled`).toMatch(
        new RegExp(`(isServiceEnabled|assertServiceEnabled|serviceOffReason)\\([^;]{0,160}?,\\s*'${entry}'\\)`),
      );
    }
  });
});
