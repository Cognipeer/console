/**
 * Console's own agents calling an upstream set up for workload grants (lib/oauth/workloadGrantClient.ts): the
 * authorization server is discovered (RFC 9728) when the connection is saved and remembered, its metadata (RFC 8414)
 * read at call time, a grant Console signs is exchanged for an access token, the token is reused until shortly before
 * it ends, and a refusal says what the authorization server answered.
 * The grant itself is covered by workload-grant-issuer.test.ts; here it is stubbed so the exchange can be read exactly.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  fetch: vi.fn(),
  mint: vi.fn(),
}));

vi.mock('@/lib/security/outboundFetch', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/security/outboundFetch')>()),
  safeFetch: hoisted.fetch,
}));

vi.mock('@/lib/iam/workloadGrantIssuer', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/iam/workloadGrantIssuer')>()),
  mintWorkloadGrant: hoisted.mint,
}));

import { getConfigSource, setConfigSource } from '@/lib/core/config';
import { JWT_BEARER_GRANT_TYPE } from '@/lib/iam/workloadGrant';
import {
  WorkloadGrantExchangeError,
  forgetWorkloadAccessToken,
  parseWorkloadGrantConnectionConfig,
  pinWorkloadGrantConnection,
  resetWorkloadGrantClientForTests,
  workloadAccessToken,
  workloadGrantIssuerInfo,
  workloadResourceCovers,
  type WorkloadGrantConnectionConfig,
} from '@/lib/oauth/workloadGrantClient';
import { workloadGrantSubject } from '@/lib/iam/workloadGrantIssuer';

const originalSource = getConfigSource();
const TENANT = '65f0c1d2a3b4c5d6e7f80001';
const UPSTREAM = 'https://mcp.example.org/mcp';
const AS = 'https://auth.example.org';
const TOKEN_ENDPOINT = `${AS}/oauth/token`;
/** A connection as it is stored: its authorization server chosen when it was saved. */
const PINNED: WorkloadGrantConnectionConfig = { authorizationServer: AS };

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

interface Seen { url: string; body?: URLSearchParams; options?: Record<string, unknown> }
let seen: Seen[];
let tokenResponses: Array<() => Response>;

function serve(overrides: { prm?: unknown; metadata?: unknown } = {}) {
  hoisted.fetch.mockImplementation(async (url: string, init: RequestInit = {}, options?: Record<string, unknown>) => {
    seen.push({ url, ...(typeof init.body === 'string' ? { body: new URLSearchParams(init.body) } : {}), ...(options ? { options } : {}) });
    if (url === 'https://mcp.example.org/.well-known/oauth-protected-resource/mcp') {
      return overrides.prm === null ? new Response('', { status: 404 }) : json(overrides.prm ?? { resource: UPSTREAM, authorization_servers: [AS] });
    }
    if (url.endsWith('/.well-known/oauth-protected-resource')) return new Response('', { status: 404 });
    if (url === `${AS}/.well-known/oauth-authorization-server`) {
      return json(overrides.metadata ?? { issuer: AS, token_endpoint: TOKEN_ENDPOINT, grant_types_supported: [JWT_BEARER_GRANT_TYPE] });
    }
    if (url === TOKEN_ENDPOINT) {
      const next = tokenResponses.shift();
      return next ? next() : json({ access_token: `at-${seen.length}`, token_type: 'Bearer', expires_in: 600 });
    }
    return new Response('', { status: 404 });
  });
}

const call = (extra: Partial<Parameters<typeof workloadAccessToken>[0]> = {}) =>
  workloadAccessToken({ tenantId: TENANT, upstreamUrl: UPSTREAM, config: PINNED, ...extra });

const failure = async (promise: Promise<unknown>) => {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(WorkloadGrantExchangeError);
  return error as WorkloadGrantExchangeError;
};

beforeAll(() => {
  setConfigSource({ name: 'test', get: (key) => ({ APP_URL: 'https://console.example.com', JWT_SECRET: 'workload-grant-client-test-secret-32-chars' } as Record<string, string>)[key] });
});

afterAll(() => setConfigSource(originalSource));

beforeEach(() => {
  resetWorkloadGrantClientForTests();
  hoisted.fetch.mockReset();
  hoisted.mint.mockReset();
  hoisted.mint.mockImplementation(async (input: { audience: string; agentKey?: string }) => ({
    assertion: `grant-for-${input.audience}-${input.agentKey ?? 'console'}`,
    subject: 'sub',
    jti: 'jti',
    expiresAt: new Date(Date.now() + 60_000),
  }));
  seen = [];
  tokenResponses = [];
  serve();
});

describe('saving a connection (pinWorkloadGrantConnection)', () => {
  it('finds the authorization server and the resource through the server\'s protected resource metadata, once', async () => {
    expect(await pinWorkloadGrantConnection(UPSTREAM, {})).toEqual({ authorizationServer: AS, resource: UPSTREAM });
    expect(seen.some((entry) => entry.url.includes('oauth-protected-resource'))).toBe(true);
  });

  it('keeps what the connection already names, without asking the server', async () => {
    const config = { authorizationServer: AS, scope: 'tools:call' };
    expect(await pinWorkloadGrantConnection(UPSTREAM, config)).toEqual(config);
    expect(seen).toEqual([]);
  });

  it('refuses a server without metadata, and metadata for another resource', async () => {
    serve({ prm: null });
    expect((await failure(pinWorkloadGrantConnection(UPSTREAM, {}))).code).toBe('discovery_failed');
    serve({ prm: { resource: 'https://other.example.org/mcp', authorization_servers: ['https://evil.example.org'] } });
    const elsewhere = await failure(pinWorkloadGrantConnection(UPSTREAM, {}));
    expect(elsewhere.code).toBe('discovery_failed');
    expect(elsewhere.message).toContain('another resource');
  });

  it('refuses a resource that does not cover the server, or carries a query', async () => {
    expect((await failure(pinWorkloadGrantConnection(UPSTREAM, { authorizationServer: AS, resource: 'https://other.example.org/' }))).code)
      .toBe('invalid_config');
    expect((await failure(pinWorkloadGrantConnection(UPSTREAM, { authorizationServer: AS, resource: 'https://mcp.example.org/other' }))).code)
      .toBe('invalid_config');
    expect(parseWorkloadGrantConnectionConfig({ resource: 'https://mcp.example.org/mcp?tenant=x' }).ok).toBe(false);
  });
});

describe('workloadResourceCovers', () => {
  it('covers the same origin at or above the server path', () => {
    expect(workloadResourceCovers('https://mcp.example.org/', UPSTREAM)).toBe(true);
    expect(workloadResourceCovers(UPSTREAM, UPSTREAM)).toBe(true);
    expect(workloadResourceCovers('https://mcp.example.org/mcp/', `${UPSTREAM}/sse`)).toBe(true);
    expect(workloadResourceCovers('https://mcp.example.org/mc', UPSTREAM)).toBe(false);
    expect(workloadResourceCovers('https://mcp.example.org:8443/mcp', UPSTREAM)).toBe(false);
    expect(workloadResourceCovers('http://mcp.example.org/mcp', UPSTREAM)).toBe(false);
    expect(workloadResourceCovers('https://mcp.example.org/mcp?x=1', UPSTREAM)).toBe(false);
  });
});

describe('workloadAccessToken', () => {
  it('exchanges a grant for the agent with the authorization server the connection remembers', async () => {
    const token = await call({ tenantDbName: 'tenant_db', agentKey: 'helper', projectId: 'p1' });
    expect(token).toMatch(/^at-/);
    expect(hoisted.mint).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT, audience: AS, agentKey: 'helper', projectId: 'p1' }));
    const exchange = seen.find((entry) => entry.url === TOKEN_ENDPOINT)!;
    expect(exchange.body?.get('grant_type')).toBe(JWT_BEARER_GRANT_TYPE);
    expect(exchange.body?.get('assertion')).toBe(`grant-for-${AS}-helper`);
    expect(exchange.body?.get('resource')).toBe(UPSTREAM);
    expect(exchange.body?.has('client_id')).toBe(false);
    // A token endpoint never redirects a grant elsewhere.
    expect(exchange.options).toMatchObject({ followRedirects: false });
    // The upstream is never asked at call time where to send the grant.
    expect(seen.some((entry) => entry.url.includes('oauth-protected-resource'))).toBe(false);
  });

  it('refuses a connection saved without an authorization server, before signing anything', async () => {
    const error = await failure(workloadAccessToken({ tenantId: TENANT, upstreamUrl: UPSTREAM }));
    expect(error.code).toBe('invalid_config');
    expect(hoisted.mint).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it('refuses a call to a server the remembered resource does not cover', async () => {
    const error = await failure(call({ upstreamUrl: 'https://other.example.org/mcp', config: { ...PINNED, resource: UPSTREAM } }));
    expect(error.code).toBe('invalid_config');
    expect(hoisted.mint).not.toHaveBeenCalled();
  });

  it('reuses the access token, per agent', async () => {
    const first = await call({ agentKey: 'helper' });
    const again = await call({ agentKey: 'helper' });
    expect(again).toBe(first);
    const other = await call({ agentKey: 'other' });
    expect(other).not.toBe(first);
    expect(hoisted.mint).toHaveBeenCalledTimes(2);
  });

  it('exchanges once for concurrent calls', async () => {
    const tokens = await Promise.all([1, 2, 3].map(() => call()));
    expect(new Set(tokens).size).toBe(1);
    expect(hoisted.mint).toHaveBeenCalledTimes(1);
  });

  it('exchanges a new grant once a refused token is forgotten', async () => {
    const first = await call();
    forgetWorkloadAccessToken(first);
    const second = await call();
    expect(second).not.toBe(first);
  });

  it('uses the authorization server, resource and scope the connection names', async () => {
    await call({ config: { authorizationServer: AS, resource: 'https://mcp.example.org/', scope: 'tools:call', audTenant: 'acme' } });
    const exchange = seen.find((entry) => entry.url === TOKEN_ENDPOINT)!;
    expect(exchange.body?.get('resource')).toBe('https://mcp.example.org/');
    expect(exchange.body?.get('scope')).toBe('tools:call');
    expect(hoisted.mint).toHaveBeenCalledWith(expect.objectContaining({ scope: 'tools:call', audTenant: 'acme' }));
  });

  it('says what the authorization server answered when it refuses the grant', async () => {
    tokenResponses.push(() => json({ error: 'invalid_grant', error_description: 'Unknown issuer' }, 400));
    const error = await failure(call());
    expect(error.code).toBe('exchange_refused');
    expect(error.message).toContain('invalid_grant');
    expect(error.message).toContain('Unknown issuer');
  });

  it('refuses an authorization server that takes no JWT bearer grant', async () => {
    serve({ metadata: { issuer: AS, token_endpoint: TOKEN_ENDPOINT, grant_types_supported: ['authorization_code'] } });
    expect((await failure(call())).code).toBe('discovery_failed');
    expect(hoisted.mint).not.toHaveBeenCalled();
  });

  it('refuses a token that is not a bearer token, or an answer without one', async () => {
    tokenResponses.push(() => json({ access_token: 'x', token_type: 'DPoP' }));
    expect((await failure(call())).code).toBe('exchange_failed');
    tokenResponses.push(() => json({ token_type: 'Bearer' }));
    expect((await failure(call())).code).toBe('exchange_failed');
  });
});

describe('connection settings', () => {
  it('takes the optional settings and refuses anything else', () => {
    expect(parseWorkloadGrantConnectionConfig(undefined)).toEqual({ ok: true, config: {} });
    expect(parseWorkloadGrantConnectionConfig({ authorizationServer: ` ${AS} `, scope: 'a b' })).toEqual({ ok: true, config: { authorizationServer: AS, scope: 'a b' } });
    expect(parseWorkloadGrantConnectionConfig({ authorizationServer: 'ftp://x' }).ok).toBe(false);
    expect(parseWorkloadGrantConnectionConfig({ authorizationServer: `${AS}/?x=1` }).ok).toBe(false);
    expect(parseWorkloadGrantConnectionConfig({ clientSecret: 'x' }).ok).toBe(false);
    expect(parseWorkloadGrantConnectionConfig({ scope: 'a "b"' }).ok).toBe(false);
    expect(parseWorkloadGrantConnectionConfig('x').ok).toBe(false);
  });
});

describe('the grant Console signs', () => {
  it('names the agent, or the Console workload when no agent calls', () => {
    expect(workloadGrantSubject({ tenantId: TENANT, agentKey: 'helper', projectId: 'p1' }))
      .toBe(`wimse://console.example.com/workspace/${TENANT}/project/p1/agent/helper`);
    expect(workloadGrantSubject({ tenantId: TENANT })).toBe(`wimse://console.example.com/workspace/${TENANT}/console`);
  });

  it('is issued by the workspace\'s Console identity issuer', () => {
    expect(workloadGrantIssuerInfo(TENANT)).toEqual({
      issuer: `https://console.example.com/api/public/identity/${TENANT}`,
      jwksUri: `https://console.example.com/api/public/identity/${TENANT}/.well-known/jwks.json`,
      discoveryUri: `https://console.example.com/api/public/identity/${TENANT}/.well-known/openid-configuration`,
      algorithm: 'ES256',
    });
  });
});
