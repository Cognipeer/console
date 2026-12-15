/**
 * Admission of the API token from a custom header on the MCP protocol routes (`admitMcpHeaderCredential`), without
 * the rest of the API:
 *  - which header is taken (one, not reserved, a whole value of token shape) and which never is;
 *  - when the hook acts at all (the route flag, no `Authorization` value);
 *  - what a request looks like afterwards (the value under `authorization` only, the original header gone, the live
 *    headers object kept, the marker holds a NAME);
 *  - facts about the transport this relies on, pinned over a real socket: Node trims header values, a repeated custom
 *    header arrives as one value joined with ", " (so it is never taken), names are case-insensitive, and the in-place
 *    delete leaves `rawHeaders` untouched (see mcp-header-no-raw-headers.test.ts).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import net from 'node:net';
import { createHash } from 'node:crypto';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';

const hoisted = vi.hoisted(() => ({
  requireApiTokenFromHeader: vi.fn(),
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/core/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/logger')>()),
  createLogger: () => hoisted.log,
  logger: hoisted.log,
}));

vi.mock('@/lib/services/apiTokenAuth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/apiTokenAuth')>()),
  requireApiTokenFromHeader: hoisted.requireApiTokenFromHeader,
}));

import {
  MCP_HEADER_TOKEN_NOT_SCOPED_CODE,
  MCP_HEADER_TOKEN_NOT_SCOPED_MESSAGE,
  admitMcpHeaderCredential,
  findHeaderCredential,
  isMcpOnlyScope,
  mcpHeaderAuditMetadata,
  mcpHeaderAuthRouteConfig,
  mcpHeaderLogCredential,
  noteMcpHeaderRefusal,
  resetMcpHeaderRefusalThrottleForTests,
} from '@/server/api/mcpHeaderCredential';
import { refreshRequestPrincipal } from '@/server/api/utils/rbac';
import { MCP_RESERVED_HEADER_NAMES, MCP_RESERVED_HEADER_PREFIXES, headerAuthAccepts } from '@/lib/services/mcp/headerAuth';
import { RBAC_SERVICE_DEFINITIONS, type UserServicePermissions } from '@/lib/security/rbac';

const secretOf = (label: string) => `cpeer_${createHash('sha256').update(`admit:${label}`).digest('hex')}`;
const SECRET = secretOf('main');

type Headers = Record<string, string | string[] | undefined>;

/** The part of a Fastify request the hook touches. */
function fakeRequest(headers: Headers, config: unknown = mcpHeaderAuthRouteConfig()) {
  // `raw.url`: token authentication reads the path (a workload access token is held to its resource and scope).
  return { headers, routeOptions: { config }, raw: { url: '/api/client/v1/mcp/srv/message', headers } } as unknown as FastifyRequest;
}

/** Every header that carries `secret` (anywhere in its value). */
const carriersOf = (headers: Headers, secret: string) =>
  Object.entries(headers).filter(([, value]) => JSON.stringify(value ?? '').includes(secret)).map(([name]) => name);

describe('findHeaderCredential: which header is the credential', () => {
  it('takes a header whose whole value has the shape of an API token, by its lower-case name', () => {
    expect(findHeaderCredential({ 'x-api-key': SECRET })).toEqual({ name: 'x-api-key', token: SECRET });
    expect(findHeaderCredential({ 'X-API-Key': SECRET })).toEqual({ name: 'x-api-key', token: SECRET });
    // a name that does not start with x- is as good as any
    expect(findHeaderCredential({ 'api-key': SECRET })).toEqual({ name: 'api-key', token: SECRET });
  });

  it('trims the value (the transport has already done it; a plain object has not)', () => {
    expect(findHeaderCredential({ 'x-api-key': `  ${SECRET}\t ` })).toEqual({ name: 'x-api-key', token: SECRET });
  });

  it.each([
    ['empty', ''],
    ['no prefix', SECRET.slice('cpeer_'.length)],
    ['another prefix', SECRET.replace('cpeer_', 'cgw_')],
    ['a Bearer prefix', `Bearer ${SECRET}`],
    ['a user token appended', `${SECRET}~eyJhbGciOiJIUzI1NiJ9.e30.sig`],
    ['text around it', `token=${SECRET}`],
    ['a space inside', `${SECRET.slice(0, 20)} ${SECRET.slice(20)}`],
    ['one character short of the minimum', `cpeer_${'a'.repeat(15)}`],
    ['one character over the maximum', `cpeer_${'a'.repeat(201)}`],
    ['a character outside the alphabet', `cpeer_${'a'.repeat(15)}!`],
    ['a comma-joined pair (a repeated header)', `${SECRET}, ${SECRET}`],
    ['a line break inside', `${SECRET}\nx`],
  ])('does not take a value that is %s', (_label, value) => {
    expect(findHeaderCredential({ 'x-api-key': value })).toBeNull();
  });

  it('takes the bounds of the shape: 16 and 200 characters after the prefix', () => {
    expect(findHeaderCredential({ 'x-api-key': `cpeer_${'a'.repeat(16)}` })).not.toBeNull();
    expect(findHeaderCredential({ 'x-api-key': `cpeer_${'a_-'.repeat(66)}${'b'.repeat(2)}` })).not.toBeNull(); // 200
  });

  it('never takes an array value (a repeated header), nor an undefined one', () => {
    expect(findHeaderCredential({ 'x-api-key': [SECRET, SECRET] })).toBeNull();
    expect(findHeaderCredential({ 'x-api-key': [SECRET] })).toBeNull();
    expect(findHeaderCredential({ 'x-api-key': undefined })).toBeNull();
  });

  it('never takes a header with a reserved name: every reserved name and every reserved family', () => {
    for (const name of MCP_RESERVED_HEADER_NAMES) {
      expect(findHeaderCredential({ [name]: SECRET }), name).toBeNull();
      expect(findHeaderCredential({ [name.toUpperCase()]: SECRET }), name.toUpperCase()).toBeNull();
    }
    for (const prefix of MCP_RESERVED_HEADER_PREFIXES) {
      expect(findHeaderCredential({ [`${prefix}anything`]: SECRET }), prefix).toBeNull();
    }
    expect(MCP_RESERVED_HEADER_NAMES).toEqual(expect.arrayContaining(['authorization', 'cookie', 'host']));
  });

  it('exactly one candidate: two headers that each carry a token mean no credential, whichever they are', () => {
    expect(findHeaderCredential({ 'x-api-key': SECRET, 'x-other': SECRET })).toBeNull();
    expect(findHeaderCredential({ 'x-api-key': SECRET, 'x-other': secretOf('other') })).toBeNull();
    expect(findHeaderCredential({ a: SECRET, b: secretOf('b'), c: secretOf('c') })).toBeNull();
  });

  it('a candidate next to headers that are not candidates is still the one', () => {
    expect(findHeaderCredential({
      'x-api-key': SECRET,
      'content-type': 'application/json',
      'x-cognipeer-user-token': SECRET, // reserved: never a candidate, so it does not make a second one
      'x-short': 'cpeer_short',
      'user-agent': 'claude',
    })).toEqual({ name: 'x-api-key', token: SECRET });
  });
});

describe('admitMcpHeaderCredential: when the hook acts', () => {
  it.each([
    ['a null config', null],
    ['an empty config', {}],
    ['the flag false', { mcpHeaderAuth: false }],
    ['the flag as a string', { mcpHeaderAuth: 'true' }],
    ['the flag truthy but not true', { mcpHeaderAuth: 1 }],
    ['another flag', { authz: { service: 'mcp' } }],
  ])('a route without the flag is never touched (%s)', (_label, config) => {
    const headers: Headers = { 'x-api-key': SECRET, 'content-type': 'application/json' };
    const before = { ...headers };
    const request = fakeRequest(headers, config);
    admitMcpHeaderCredential(request);
    expect(request.headers).toEqual(before);
    expect(request.mcpHeaderAuth).toBeUndefined();
  });

  it.each([
    ['no route options at all', {}],
    ['route options without a config', { routeOptions: {} }],
  ])('%s: never touched', (_label, extra) => {
    const headers: Headers = { 'x-api-key': SECRET };
    const request = { headers, ...extra } as unknown as FastifyRequest;
    admitMcpHeaderCredential(request);
    expect(headers).toEqual({ 'x-api-key': SECRET });
  });

  it.each([
    ['a valid Bearer value', `Bearer ${secretOf('other')}`],
    ['an invalid Bearer value', 'Bearer nope'],
    ['a Bearer value with the same token', `Bearer ${SECRET}`],
    ['a non-Bearer scheme', 'Basic dXNlcjpwYXNz'],
    ['a bare token', SECRET],
    ['a lower-case scheme', `bearer ${secretOf('other')}`],
    ['a combined value', `Bearer ${secretOf('other')}~jwt`],
  ])('an Authorization value wins and the custom header is not looked at (%s)', (_label, authorization) => {
    const headers: Headers = { authorization, 'x-api-key': SECRET };
    const request = fakeRequest(headers);
    admitMcpHeaderCredential(request);
    expect(request.headers).toEqual({ authorization, 'x-api-key': SECRET });
    expect(request.mcpHeaderAuth).toBeUndefined();
  });

  it('an empty Authorization counts as absent', () => {
    const request = fakeRequest({ authorization: '', 'x-api-key': SECRET });
    admitMcpHeaderCredential(request);
    expect(request.headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(request.mcpHeaderAuth).toEqual({ headerName: 'x-api-key' });
  });

  it('without a candidate nothing changes: no Authorization is made up', () => {
    const headers: Headers = { 'content-type': 'application/json', 'x-short': 'cpeer_short', 'x-api-key': secretOf('a'), 'x-other': secretOf('b') };
    const before = { ...headers };
    const request = fakeRequest(headers);
    admitMcpHeaderCredential(request);
    expect(request.headers).toEqual(before);
    expect(request.headers.authorization).toBeUndefined();
    expect(request.mcpHeaderAuth).toBeUndefined();
  });
});

describe('admitMcpHeaderCredential: what the request looks like afterwards', () => {
  it('the value is under authorization, the original header is gone, the rest is untouched', () => {
    const headers: Headers = { 'x-api-key': SECRET, 'content-type': 'application/json', 'user-agent': 'claude', 'x-cognipeer-user-token': 'jwt' };
    const request = fakeRequest(headers);
    admitMcpHeaderCredential(request);
    expect(request.headers).toEqual({
      authorization: `Bearer ${SECRET}`,
      'content-type': 'application/json',
      'user-agent': 'claude',
      'x-cognipeer-user-token': 'jwt',
    });
    expect(request.headers).not.toHaveProperty('x-api-key');
    // the secret exists in the request headers under authorization and nowhere else
    expect(carriersOf(request.headers as Headers, SECRET)).toEqual(['authorization']);
  });

  it('mutates the live headers object in place: it is never replaced (a replaced object would bring the original back)', () => {
    const headers: Headers = { 'x-api-key': SECRET };
    const request = fakeRequest(headers);
    const before = request.headers;
    admitMcpHeaderCredential(request);
    expect(request.headers).toBe(before);
    expect(headers).toEqual({ authorization: `Bearer ${SECRET}` });
  });

  it('the marker holds the lower-case NAME and nothing else: no value, nothing derived from it', () => {
    const request = fakeRequest({ 'X-API-Key': SECRET });
    admitMcpHeaderCredential(request);
    expect(request.mcpHeaderAuth).toEqual({ headerName: 'x-api-key' });
    expect(Object.keys(request.mcpHeaderAuth ?? {})).toEqual(['headerName']);
    expect(JSON.stringify(request.mcpHeaderAuth)).not.toContain(SECRET.slice(6, 20));
  });

  it('calling it again changes nothing (Authorization is present by then)', () => {
    const request = fakeRequest({ 'x-api-key': SECRET });
    admitMcpHeaderCredential(request);
    const once = { headers: { ...request.headers }, marker: { ...request.mcpHeaderAuth } };
    admitMcpHeaderCredential(request);
    expect({ headers: request.headers, marker: request.mcpHeaderAuth }).toEqual(once);
  });

  it('the audit metadata and the request-log marker name the channel and the header, never the value', () => {
    const request = fakeRequest({ 'x-api-key': SECRET });
    admitMcpHeaderCredential(request);
    expect(mcpHeaderAuditMetadata(request)).toEqual({ authChannel: 'header', authHeader: 'x-api-key' });
    expect(mcpHeaderLogCredential(request)).toEqual({ channel: 'header', header: 'x-api-key' });
    resetMcpHeaderRefusalThrottleForTests();
    hoisted.log.warn.mockClear();
    noteMcpHeaderRefusal(request, 'name_mismatch', { tenantId: 't-1', serverKey: 'crm' });
    expect(mcpHeaderAuditMetadata(request)).toEqual({ authChannel: 'header', authHeader: 'x-api-key', authRefusal: 'name_mismatch' });
    expect(JSON.stringify([mcpHeaderAuditMetadata(request), mcpHeaderLogCredential(request)])).not.toContain(SECRET);
    // one warning with the reason, the header NAME and nothing of the value
    expect(hoisted.log.warn.mock.calls).toEqual([['MCP header credential refused', { tenantId: 't-1', serverKey: 'crm', headerName: 'x-api-key', reason: 'name_mismatch' }]]);
    expect(JSON.stringify(hoisted.log.warn.mock.calls)).not.toContain(SECRET);
  });

  it.each(['server_not_found', 'not_enabled', 'name_mismatch', 'server_not_reachable', 'token_not_scoped', 'route_not_gated'] as const)(
    'the refusal "%s" is on the request, in the audit metadata and in one warning',
    (reason) => {
      resetMcpHeaderRefusalThrottleForTests();
      hoisted.log.warn.mockClear();
      const request = fakeRequest({ 'x-api-key': SECRET });
      admitMcpHeaderCredential(request);
      noteMcpHeaderRefusal(request, reason, { tenantId: 't-1', serverKey: 'crm' });
      expect(request.mcpHeaderAuth?.refusal).toBe(reason);
      expect(mcpHeaderAuditMetadata(request)).toMatchObject({ authRefusal: reason });
      expect(hoisted.log.warn.mock.calls).toEqual([['MCP header credential refused', { tenantId: 't-1', serverKey: 'crm', headerName: 'x-api-key', reason }]]);
    },
  );

  it('refusal warnings are throttled per tenant, server and reason, and the table is bounded', () => {
    resetMcpHeaderRefusalThrottleForTests();
    hoisted.log.warn.mockClear();
    const request = () => fakeRequest({ 'x-api-key': SECRET });
    const refuse = (reason: 'not_enabled' | 'name_mismatch', tenantId = 't-1', serverKey = 'crm') => {
      const req = request();
      admitMcpHeaderCredential(req);
      noteMcpHeaderRefusal(req, reason, { tenantId, serverKey });
      return req;
    };
    refuse('not_enabled'); refuse('not_enabled'); refuse('not_enabled');
    expect(hoisted.log.warn).toHaveBeenCalledTimes(1);
    refuse('name_mismatch'); refuse('not_enabled', 't-2'); refuse('not_enabled', 't-1', 'other');
    expect(hoisted.log.warn).toHaveBeenCalledTimes(4);
    // a flood of distinct keys cannot grow the table without bound, and still logs
    for (let i = 0; i < 1_500; i++) refuse('not_enabled', 't-flood', `key-${i}`);
    expect(hoisted.log.warn.mock.calls.length).toBeGreaterThan(1_000);
    // the reason is on the request even when the line is throttled
    expect(refuse('not_enabled').mcpHeaderAuth?.refusal).toBe('not_enabled');
  });

  it('a request that did not use the channel has no audit metadata and no log marker', () => {
    const request = fakeRequest({ authorization: `Bearer ${SECRET}` });
    admitMcpHeaderCredential(request);
    expect(mcpHeaderAuditMetadata(request)).toEqual({});
    expect(mcpHeaderLogCredential(request)).toBeUndefined();
  });

  it('a header name that is absurdly long is cut before it reaches an audit row or a log marker', () => {
    const request = { headers: {}, mcpHeaderAuth: { headerName: 'x'.repeat(500) } } as unknown as FastifyRequest;
    expect(String(mcpHeaderAuditMetadata(request).authHeader)).toHaveLength(64);
    expect(mcpHeaderLogCredential(request)?.header).toHaveLength(64);
  });
});

describe('the rewritten Authorization is what a long stream re-authenticates with', () => {
  beforeEach(() => hoisted.requireApiTokenFromHeader.mockReset());

  it('refreshRequestPrincipal reads Authorization: Bearer <token>, with no trace of the original header', async () => {
    hoisted.requireApiTokenFromHeader.mockResolvedValue({ token: SECRET, tokenRecord: { _id: 'tok-1' }, tenantId: 't-1' });
    const headers: Headers = { 'x-api-key': SECRET };
    const request = fakeRequest(headers) as FastifyRequest & { ip: string };
    (request as { ip: string }).ip = '127.0.0.1';
    admitMcpHeaderCredential(request);
    request.apiTokenContext = { token: 'stale' } as never;
    await refreshRequestPrincipal(request);
    expect(hoisted.requireApiTokenFromHeader).toHaveBeenCalledTimes(1);
    expect(hoisted.requireApiTokenFromHeader.mock.calls[0][0]).toBe(`Bearer ${SECRET}`);
    expect(request.apiTokenContext).toMatchObject({ tenantId: 't-1' });
  });
});

// ── facts about the transport the design rests on, over a real socket ────────

describe('the transport facts the hook relies on (real Fastify, real socket, exact bytes)', () => {
  let app: FastifyInstance;
  let port: number;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => { admitMcpHeaderCredential(request); });
    const echo = async (request: FastifyRequest) => ({
      authorization: request.headers.authorization ?? null,
      xApiKey: request.headers['x-api-key'] ?? null,
      headerNames: Object.keys(request.headers),
      marker: request.mcpHeaderAuth ?? null,
      sameObject: request.headers === request.raw.headers,
      rawHeaders: request.raw.rawHeaders,
    });
    app.post('/flagged', { config: mcpHeaderAuthRouteConfig() }, echo);
    app.post('/plain', echo);
    await app.listen({ port: 0, host: '127.0.0.1' });
    port = (app.server.address() as net.AddressInfo).port;
  });

  afterAll(async () => { await app.close(); });

  /** One HTTP/1.1 request with exactly these header lines; resolves with the status and the parsed JSON body. */
  function send(path: string, headerLines: string[]): Promise<{ status: number; body: Record<string, unknown> }> {
    return new Promise((resolve, reject) => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write([`POST ${path} HTTP/1.1`, 'Host: localhost', 'Content-Length: 0', 'Connection: close', ...headerLines, '', ''].join('\r\n'));
      });
      let text = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => { text += chunk; });
      socket.on('error', reject);
      socket.on('close', () => {
        const [head, ...rest] = text.split('\r\n\r\n');
        const status = Number(/^HTTP\/1\.1 (\d{3})/.exec(head)?.[1]);
        // the body may be chunked: take what is between the first "{" and the last "}"
        const json = rest.join('\r\n\r\n');
        resolve({ status, body: JSON.parse(json.slice(json.indexOf('{'), json.lastIndexOf('}') + 1)) });
      });
    });
  }

  it('Node trims the whitespace around a header value: padding does not stop admission, and the token is stored trimmed', async () => {
    const padded = await send('/flagged', [`X-Api-Key:    ${SECRET}   `]);
    expect(padded.status).toBe(200);
    expect(padded.body).toMatchObject({ authorization: `Bearer ${SECRET}`, marker: { headerName: 'x-api-key' }, xApiKey: null });
    // (the trimming is the transport's: on a route that does not admit anything the value is already trimmed)
    const plain = await send('/plain', [`X-Api-Key:    ${SECRET}   `]);
    expect(plain.body.xApiKey).toBe(SECRET);
  });

  it('a repeated custom header arrives as ONE value joined with ", ": it is not a token, and is never admitted', async () => {
    const twice = await send('/flagged', [`X-Api-Key: ${SECRET}`, `X-Api-Key: ${SECRET}`]);
    expect(twice.body.authorization).toBeNull();
    expect(twice.body.marker).toBeNull();
    const plain = await send('/plain', [`X-Api-Key: ${SECRET}`, `X-Api-Key: ${SECRET}`]);
    expect(plain.body.xApiKey).toBe(`${SECRET}, ${SECRET}`);
    // two different values, the same
    const other = secretOf('second');
    const mixed = await send('/flagged', [`X-Api-Key: ${SECRET}`, `X-Api-Key: ${other}`]);
    expect(mixed.body.authorization).toBeNull();
    expect((await send('/plain', [`X-Api-Key: ${SECRET}`, `X-Api-Key: ${other}`])).body.xApiKey).toBe(`${SECRET}, ${other}`);
  });

  it('header names are case-insensitive: every spelling is one lower-case key and is admitted', async () => {
    for (const spelling of ['X-API-KEY', 'x-api-key', 'X-Api-Key', 'x-API-key']) {
      const response = await send('/flagged', [`${spelling}: ${SECRET}`]);
      expect(response.body, spelling).toMatchObject({ authorization: `Bearer ${SECRET}`, marker: { headerName: 'x-api-key' } });
      expect(response.body.headerNames, spelling).not.toContain('x-api-key');
    }
    // the stored name keeps the admin's spelling and still matches
    expect(headerAuthAccepts({ exposure: { headerAuth: { enabled: true, headerName: 'X-Api-Key' } } }, 'x-api-key')).toBe(true);
  });

  it('a request that carries Authorization is left exactly as it is, the custom header included', async () => {
    const response = await send('/flagged', [`Authorization: Bearer ${secretOf('bearer')}`, `X-Api-Key: ${SECRET}`]);
    expect(response.body).toMatchObject({ authorization: `Bearer ${secretOf('bearer')}`, xApiKey: SECRET, marker: null });
  });

  it('request.headers is the live headers object of the request (Fastify): the in-place delete is what removes the header', async () => {
    const response = await send('/flagged', [`X-Api-Key: ${SECRET}`]);
    expect(response.body.sameObject).toBe(true);
    expect(response.body.xApiKey).toBeNull();
    expect(response.body.headerNames).not.toContain('x-api-key');
  });

  it('LIMIT, pinned: the delete does not scrub rawHeaders, which keeps the original; nothing in src may read it', async () => {
    const response = await send('/flagged', [`X-Api-Key: ${SECRET}`]);
    const raw = response.body.rawHeaders as string[];
    expect(raw).toContain('X-Api-Key');
    expect(raw).toContain(SECRET);
    // (mcp-header-no-raw-headers.test.ts keeps `rawHeaders` and `headersDistinct` out of the sources)
  });
});

describe('isMcpOnlyScope: a token scope that grants nothing on any service but mcp', () => {
  it.each([
    ['mcp write', { mcp: 'write' }],
    ['mcp read', { mcp: 'read' }],
    ['mcp admin', { mcp: 'admin' }],
    ['mcp named none (it grants nothing)', { mcp: 'none' }],
    ['an empty scope (it grants nothing)', {}],
    ['mcp next to services named none', { mcp: 'write', models: 'none', agents: 'none' }],
  ] as Array<[string, UserServicePermissions]>)('%s: MCP-only', (_label, scope) => {
    expect(isMcpOnlyScope(scope)).toBe(true);
  });

  it.each([
    ['null (unscoped: inherits every permission of the owner)', null],
    ['undefined (unscoped)', undefined],
    ['mcp and models read', { mcp: 'write', models: 'read' }],
    ['another service alone', { models: 'read' }],
    ['mcp and an admin service', { mcp: 'admin', agents: 'admin' }],
    ['mcp none and another service', { mcp: 'none', models: 'write' }],
  ] as Array<[string, UserServicePermissions | null | undefined]>)('%s: not MCP-only', (_label, scope) => {
    expect(isMcpOnlyScope(scope)).toBe(false);
  });

  it('every other service counts, one by one: granting read on any single other service is not MCP-only', () => {
    const others = RBAC_SERVICE_DEFINITIONS.map((definition) => definition.id).filter((service) => service !== 'mcp');
    expect(others.length).toBeGreaterThan(10);
    for (const service of others) {
      expect(isMcpOnlyScope({ mcp: 'write', [service]: 'read' } as UserServicePermissions), service).toBe(false);
      expect(isMcpOnlyScope({ mcp: 'write', [service]: 'none' } as UserServicePermissions), service).toBe(true);
    }
  });

  it('reads a scope the way the engine does: an entry that is not a known service or level grants nothing', () => {
    expect(isMcpOnlyScope({ mcp: 'write', 'not-a-service': 'admin' } as unknown as UserServicePermissions)).toBe(true);
    expect(isMcpOnlyScope({ mcp: 'write', models: 'superuser' } as unknown as UserServicePermissions)).toBe(true);
    expect(isMcpOnlyScope('mcp' as unknown as UserServicePermissions)).toBe(true); // not an object: normalised to {}
  });
});

describe('the answer of a token that is broader than the header channel allows', () => {
  it('has a stable code and a message that names both limits (this server, the MCP service)', () => {
    expect(MCP_HEADER_TOKEN_NOT_SCOPED_CODE).toBe('mcp_header_token_not_scoped');
    expect(MCP_HEADER_TOKEN_NOT_SCOPED_MESSAGE).toBe(
      'This server accepts a custom-header credential only from an API token limited to this MCP server and to the MCP service',
    );
  });
});
