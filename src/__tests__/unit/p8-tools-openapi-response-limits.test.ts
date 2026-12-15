/**
 * The Tools service's OpenAPI executor reads what an upstream answers with the real capped reader:
 *  - a successful body larger than the upstream limit (MCP_UPSTREAM_MAX_RESPONSE_BYTES) is refused as soon as it crosses
 *    the limit, never fully buffered; a body within it is returned as before (JSON parsed, text as text);
 *  - the text of a FAILED answer, which goes on to the model, is cut to 500 characters, holds none of the credentials the
 *    call sent (the tool's own, its owner's extra headers, the caller's runtime headers), also when one would have
 *    straddled the cut, and an error body above the read bound is not echoed at all.
 * Only the outbound request is stubbed: nothing opens a socket.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({ safeFetch: vi.fn() }));

vi.mock('@/lib/security/outboundFetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/security/outboundFetch')>()),
  safeFetch: hoisted.safeFetch,
}));
vi.mock('@/lib/services/availability/serviceAvailability', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/services/availability/serviceAvailability')>()),
  assertServiceEnabled: async () => undefined,
}));

import { getConfigSource, setConfigSource } from '@/lib/core/config';
import { __resetToolCredentialResolverForTests, registerToolCredentialResolver } from '@/enterprise/tool-credentials';
import type { ITool } from '@/lib/database';
import { executeToolAction, parseOpenApiToActions } from '@/lib/services/tools/toolService';

const originalSource = getConfigSource();
const LIMIT = 64 * 1024;
const BASE = 'https://api.example.com/v1';

function settings(values: Record<string, string>): void {
  setConfigSource({ name: 'test', get: (key) => (key in values ? values[key] : originalSource.get(key)) });
}

const SPEC = JSON.stringify({
  openapi: '3.0.0',
  info: { title: 'Upstream', version: '1.0.0' },
  servers: [{ url: BASE }],
  paths: { '/items': { get: { operationId: 'listItems' } } },
});

function buildTool(overrides: Partial<ITool> = {}): ITool {
  const parsed = parseOpenApiToActions(SPEC);
  return {
    _id: 'tool-1',
    tenantId: 'tenant-1',
    projectId: 'project-1',
    key: 'upstream',
    name: 'Upstream',
    type: 'openapi',
    status: 'active',
    actions: parsed.actions,
    openApiSpec: parsed.normalizedSpec,
    upstreamBaseUrl: BASE,
    upstreamAuth: { type: 'token', token: 'tool-bearer-token-987654' },
    createdBy: 'user-1',
    ...overrides,
  } as ITool;
}

const call = (tool: ITool, runtimeHeaders?: Record<string, string>) => executeToolAction(tool, 'listitems', {}, runtimeHeaders);

/** A response whose body is `chunks` pieces of `size` bytes, counting how many pieces were pulled. */
function streamed(chunks: number, size: number, init: ResponseInit, counter: { pulled: number }): Response {
  const piece = new TextEncoder().encode('a'.repeat(size));
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= chunks) {
        controller.close();
        return;
      }
      sent += 1;
      counter.pulled += 1;
      controller.enqueue(piece);
    },
  });
  return new Response(body, init);
}

beforeEach(() => {
  vi.clearAllMocks();
  settings({ MCP_UPSTREAM_MAX_RESPONSE_BYTES: String(LIMIT) });
});

afterAll(() => setConfigSource(originalSource));
afterEach(() => __resetToolCredentialResolverForTests());

describe('a successful answer', () => {
  it('a JSON body within the limit is returned parsed, a text body as text', async () => {
    hoisted.safeFetch.mockResolvedValueOnce(new Response(JSON.stringify({ items: [1, 2, 3] }), { headers: { 'content-type': 'application/json' } }));
    expect((await call(buildTool())).result).toEqual({ items: [1, 2, 3] });

    hoisted.safeFetch.mockResolvedValueOnce(new Response('plain words', { headers: { 'content-type': 'text/plain' } }));
    expect((await call(buildTool())).result).toBe('plain words');

    // a body of exactly the limit is still read
    hoisted.safeFetch.mockResolvedValueOnce(new Response('b'.repeat(LIMIT), { headers: { 'content-type': 'text/plain' } }));
    expect(((await call(buildTool())).result as string).length).toBe(LIMIT);
  });

  it('a body larger than the limit is refused as soon as it crosses it: the rest is never read', async () => {
    const counter = { pulled: 0 };
    // 1 MiB in 1 KiB pieces
    hoisted.safeFetch.mockResolvedValueOnce(streamed(1024, 1024, { headers: { 'content-type': 'text/plain' } }, counter));
    await expect(call(buildTool())).rejects.toThrow(`larger than the limit of ${LIMIT} bytes`);
    // the limit is 64 pieces: the reader stops right after it, far from the 1,024 pieces of the body
    expect(counter.pulled).toBeLessThan(80);
  });

  it('a JSON body larger than the limit is refused too', async () => {
    const counter = { pulled: 0 };
    hoisted.safeFetch.mockResolvedValueOnce(streamed(200, 1024, { headers: { 'content-type': 'application/json' } }, counter));
    await expect(call(buildTool())).rejects.toThrow('was not read');
  });

  it('the limit is the configured one: raised, the same body is read', async () => {
    settings({ MCP_UPSTREAM_MAX_RESPONSE_BYTES: String(4 * LIMIT) });
    const counter = { pulled: 0 };
    hoisted.safeFetch.mockResolvedValueOnce(streamed(100, 1024, { headers: { 'content-type': 'text/plain' } }, counter));
    expect(((await call(buildTool())).result as string).length).toBe(100 * 1024);
  });
});

describe('a failed answer', () => {
  const failing = (text: string, status = 500) => hoisted.safeFetch.mockResolvedValueOnce(new Response(text, { status }));
  const messageOf = async (tool: ITool, runtimeHeaders?: Record<string, string>) => {
    const error = await call(tool, runtimeHeaders).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    return (error as Error).message;
  };

  it('a short text is kept as it is, with the status', async () => {
    failing('no such item', 404);
    expect(await messageOf(buildTool())).toBe('Upstream API error (404): no such item');
  });

  it('a long text is cut to 500 characters', async () => {
    failing('x'.repeat(5000));
    const message = await messageOf(buildTool());
    const prefix = 'Upstream API error (500): ';
    expect(message.startsWith(prefix)).toBe(true);
    expect(message.length - prefix.length).toBeLessThanOrEqual(500);
    expect(message.length).toBeGreaterThan(prefix.length + 100);
  });

  it('holds none of the credentials the call sent: the tool\'s own, its owner\'s, the caller\'s', async () => {
    const owner = { type: 'header' as const, headerName: 'X-Api-Key', headerValue: 'owner-header-value-123456' };
    failing(`bad key ${owner.headerValue}`);
    const header = await messageOf(buildTool({ upstreamAuth: owner }));
    expect(header).not.toContain(owner.headerValue);
    expect(header).toContain('[REDACTED]');

    failing('echo: Bearer tool-bearer-token-987654');
    const bearer = await messageOf(buildTool());
    expect(bearer).not.toContain('tool-bearer-token-987654');

    failing('denied for hunter2-password-value');
    const basic = await messageOf(buildTool({ upstreamAuth: { type: 'basic', username: 'ada', password: 'hunter2-password-value' } }));
    expect(basic).not.toContain('hunter2-password-value');

    // the base64 pair the upstream may print instead
    const pair = Buffer.from('ada:hunter2-password-value').toString('base64');
    failing(`credentials ${pair} refused`);
    expect(await messageOf(buildTool({ upstreamAuth: { type: 'basic', username: 'ada', password: 'hunter2-password-value' } }))).not.toContain(pair);

    // a header value the caller supplied for this call
    failing('forwarded: caller-session-abcdef-123');
    const runtime = await messageOf(buildTool(), { 'X-Session': 'caller-session-abcdef-123' });
    expect(runtime).not.toContain('caller-session-abcdef-123');
  });

  it('holds none of the headers a connector adds for its owner either', async () => {
    registerToolCredentialResolver(async () => ({
      auth: { type: 'token', token: 'connector-token-abcdef-123456' },
      headers: { 'X-Owner-Scope': 'owner-scope-value-abcdef-789' },
    }));
    failing('rejected scope owner-scope-value-abcdef-789 for connector-token-abcdef-123456');
    const message = await messageOf(buildTool({ upstreamAuth: { type: 'connector', connectorId: 'con-1' } as ITool['upstreamAuth'] }));
    expect(message).not.toContain('owner-scope-value-abcdef-789');
    expect(message).not.toContain('connector-token-abcdef-123456');
    expect(message).toContain('[REDACTED]');
  });

  it('a credential that would straddle the cut is masked before the cut: no piece of it survives', async () => {
    const secret = 'straddling-secret-value-xyz-0123456789';
    // the secret starts 20 characters before the 500-character cut: cut first, 20 of its characters would be shown
    failing(`${'.'.repeat(480)}${secret}${'.'.repeat(600)}`);
    const message = await messageOf(buildTool({ upstreamAuth: { type: 'token', token: secret } }));
    expect(message).not.toContain(secret.slice(0, 10));
    expect(message).not.toContain('straddling');
    expect(message.length).toBeLessThan(26 + 501);

    // and a credential well inside the cut is replaced by the marker
    failing(`${'.'.repeat(300)}${secret}${'.'.repeat(600)}`);
    const inside = await messageOf(buildTool({ upstreamAuth: { type: 'token', token: secret } }));
    expect(inside).not.toContain('straddling');
    expect(inside).toContain('[REDACTED]');
  });

  it('an error body above the read bound is not echoed at all, whatever the configured limit is', async () => {
    settings({ MCP_UPSTREAM_MAX_RESPONSE_BYTES: String(16 * LIMIT) });
    failing('y'.repeat(70 * 1024));
    const message = await messageOf(buildTool());
    expect(message).toBe('Upstream API error (500): The error answer was too large to show');
  });
});
