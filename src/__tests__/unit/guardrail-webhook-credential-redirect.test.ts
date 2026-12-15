/**
 * The approval of a guardrail webhook policy's stored credentials covers its URL, not wherever that URL points next:
 * a policy that sends a stored credential (bearer or signing secret) gets a redirect back as a non-200 answer and
 * sends nothing to the redirect target, on the same origin included. A policy without one follows redirects as before.
 *
 * The real `safeFetch` (and its redirect loop) against a loopback server; the only stand-in is the step from the
 * policy's https:// URL to that plain loopback server.
 */
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  port: { value: 0 },
  loadProviderRuntimeData: vi.fn(async () => ({ record: {}, credentials: { apiKey: 'sk-provider' } })),
}));

vi.mock('@/lib/services/providers/providerService', () => ({ loadProviderRuntimeData: hoisted.loadProviderRuntimeData }));
vi.mock('@/lib/security/outboundFetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/security/outboundFetch')>();
  return {
    ...actual,
    safeFetch: (url: string, init?: RequestInit, options?: Parameters<typeof actual.safeFetch>[2]) =>
      actual.safeFetch(url.replace(/^https:\/\/[^/]+/, `http://127.0.0.1:${hoisted.port.value}`), init, { ...options, allowPrivate: true }),
  };
});

import { GUARDRAIL_CONTRACT_VERSION } from '@/lib/services/guardrail/hooks/contract';
import { runWebhookPolicy, sealWebhookCredentialBinding, WEBHOOK_CODES } from '@/lib/services/guardrail/families/webhook';

const TENANT = 'tenant-redirect';
const ALLOW = JSON.stringify({ contractVersion: GUARDRAIL_CONTRACT_VERSION, decision: 'allow', findings: [] });

let server: Server;
const hits: Array<{ path: string; headers: IncomingHttpHeaders }> = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push({ path: req.url ?? '', headers: req.headers });
    req.resume();
    if (req.url === '/approved' || req.url === '/moved') {
      res.writeHead(307, { location: req.url === '/approved' ? '/elsewhere' : '/final' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(ALLOW);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  hoisted.port.value = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  hits.length = 0;
});

let hostSeq = 0;
const run = (fields: Record<string, unknown>) => {
  const text = 'subject text';
  return runWebhookPolicy({
    policy: {
      id: 'wh', family: 'webhook', enabled: true, hooks: ['input.pre'], send: 'text',
      schedule: { timing: 'sync', onFail: 'block' }, retries: 0, budgetMs: 5_000, ...fields,
    },
    subject: { kind: 'text', text, segments: [{ path: '/text', text }] },
    hook: 'input.pre',
    scope: {
      tenantId: TENANT,
      tenantDbName: 't_tenant_redirect',
      actor: { id: 'u1', kind: 'user', roles: ['developer'] },
      surface: 'api',
      source: 'unit-test',
      traceId: 'trace-credential-redirect',
    },
    action: 'block',
    failMode: 'closed',
    guardrailKey: 'redirect',
  } as unknown as Parameters<typeof runWebhookPolicy>[0]);
};

const sealed = (fields: Record<string, unknown>) => ({ ...fields, credentialSeal: sealWebhookCredentialBinding(fields, TENANT) });

describe('a webhook policy that sends a stored credential', () => {
  it.each([
    ['a bearer token', { credentialProviderKey: 'openai' }],
    ['a signing secret', { signingSecretRef: 'signing' }],
  ])('with %s is not redirected, on the same origin included', async (_label, credential) => {
    const url = `https://hook-${++hostSeq}.example.test/approved`;
    const result = await run(sealed({ url, ...credential }));

    expect(hits.map((hit) => hit.path)).toEqual(['/approved']);
    const first = hits[0].headers;
    expect(Boolean(first.authorization) || Boolean(first['x-cognipeer-signature'])).toBe(true);
    const text = JSON.stringify(result);
    expect(text).toContain(WEBHOOK_CODES.status);
    expect(text).toContain('redirect (HTTP 307)');
  });
});

describe('a webhook policy without a stored credential', () => {
  it('follows a redirect as before', async () => {
    const result = await run({ url: `https://hook-${++hostSeq}.example.test/moved` });
    expect(hits.map((hit) => hit.path)).toEqual(['/moved', '/final']);
    expect(JSON.stringify(result)).not.toContain(WEBHOOK_CODES.status);
  });
});
