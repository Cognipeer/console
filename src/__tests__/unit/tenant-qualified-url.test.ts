/**
 * The workspace-qualified client API (`/api/t/<tenantId>/client/v1/...`, server/tenantQualifiedUrl.ts) and the root
 * discovery routes (server/wellKnown.ts): the URL is routed as the client API route, the workspace it named is
 * remembered for the request, a 401 there names the URL's protected resource metadata, and the metadata names the
 * workspace's authorization server.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const hoisted = vi.hoisted(() => ({ tenantDbName: vi.fn() }));

vi.mock('@/server/bootstrap', () => ({ isApplicationReady: () => true }));
vi.mock('@/lib/iam/consoleIdentity', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/iam/consoleIdentity')>()),
  consoleIdentityTenantDbName: hoisted.tenantDbName,
}));

import { ConsoleIdentityError } from '@/lib/iam/consoleIdentity';
import { workloadAuthorizationServerIssuer } from '@/lib/iam/workloadAuthorizationServer';
import { resetRateLimitStore } from '@/lib/services/auth/rateLimiter';
import { stampWorkloadChallenge } from '@/server/api/plugin';
import { rewriteTenantQualifiedUrl, tenantHintOf, tenantQualifiedPathOf } from '@/server/tenantQualifiedUrl';
import { registerWellKnownRoutes } from '@/server/wellKnown';

const TENANT = '65f0c1d2a3b4c5d6e7f80001';

let app: FastifyInstance;

beforeAll(async () => {
  app = Fastify({ logger: false, rewriteUrl: rewriteTenantQualifiedUrl });
  app.get('/api/client/v1/mcp/:key/message', async (request, reply) => {
    if (!request.headers.authorization || request.headers.authorization === 'Bearer bad') {
      return reply.code(401).send({ error: 'Missing API token' });
    }
    return { url: request.url, hint: tenantHintOf(request.raw) ?? null, original: tenantQualifiedPathOf(request.raw) ?? null, query: request.query };
  });
  app.addHook('onSend', async (request, reply, payload) => {
    stampWorkloadChallenge(request, reply);
    return payload;
  });
  await app.register(async (scope) => registerWellKnownRoutes(scope));
  await app.ready();
});

afterAll(async () => app.close());

beforeEach(() => {
  resetRateLimitStore();
  hoisted.tenantDbName.mockImplementation(async (id: string) => {
    if (id === TENANT) return 'tenant_db';
    throw new ConsoleIdentityError('unknown_workspace');
  });
});

describe('the workspace-qualified client API', () => {
  it('is routed as the client API, and remembers the workspace it named', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/t/${TENANT}/client/v1/mcp/crm/message?x=1`, headers: { authorization: 'Bearer ok' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      url: '/api/client/v1/mcp/crm/message?x=1',
      hint: TENANT,
      original: `/api/t/${TENANT}/client/v1/mcp/crm/message`,
      query: { x: '1' },
    });
  });

  it('leaves every other URL alone', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/client/v1/mcp/crm/message', headers: { authorization: 'Bearer ok' } });
    expect(res.json()).toMatchObject({ hint: null, original: null });
    expect((await app.inject({ method: 'GET', url: `/api/t/${TENANT}/tokens` })).statusCode).toBe(404);
  });

  it('answers a request without a usable token with a challenge that names its metadata', async () => {
    const missing = await app.inject({ method: 'GET', url: `/api/t/${TENANT}/client/v1/mcp/crm/message` });
    expect(missing.statusCode).toBe(401);
    expect(missing.headers['www-authenticate']).toMatch(
      new RegExp(`^Bearer resource_metadata="https?://[^/]+/\\.well-known/oauth-protected-resource/api/t/${TENANT}/client/v1/mcp/crm/message"$`),
    );
    const bad = await app.inject({ method: 'GET', url: `/api/t/${TENANT}/client/v1/mcp/crm/message`, headers: { authorization: 'Bearer bad' } });
    expect(bad.headers['www-authenticate']).toContain('error="invalid_token"');
    // The plain client API keeps its answers as they were.
    const plain = await app.inject({ method: 'GET', url: '/api/client/v1/mcp/crm/message' });
    expect(plain.headers['www-authenticate']).toBeUndefined();
  });
});

describe('root discovery routes', () => {
  it('serve the protected resource metadata of a workspace-qualified URL', async () => {
    const res = await app.inject({ method: 'GET', url: `/.well-known/oauth-protected-resource/api/t/${TENANT}/client/v1/mcp/crm` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      authorization_servers: [workloadAuthorizationServerIssuer(TENANT)],
      bearer_methods_supported: ['header'],
    });
    expect(res.json().resource).toMatch(new RegExp(`/api/t/${TENANT}/client/v1/mcp/crm$`));
  });

  it('serve the authorization server metadata at the RFC 8414 address', async () => {
    const res = await app.inject({ method: 'GET', url: `/.well-known/oauth-authorization-server/api/public/oauth/${TENANT}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().issuer).toBe(workloadAuthorizationServerIssuer(TENANT));
  });

  it('answer 404 for anything that is not a workspace-qualified client API URL of a workspace', async () => {
    for (const url of [
      '/.well-known/oauth-protected-resource/api/client/v1/mcp/crm',
      '/.well-known/oauth-protected-resource/api/t/0123456789abcdef01234567/client/v1/mcp/crm',
      '/.well-known/oauth-authorization-server/api/public/oauth/0123456789abcdef01234567',
    ]) {
      expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(404);
    }
  });
});
