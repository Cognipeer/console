/**
 * A request path with a dot segment or a backslash is refused before routing, and the path every gate reads is the
 * one the router matched (dot segments are not resolved).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonicalizeRequestPathname, hasAmbiguousPathSegment } from '@/lib/security/requestPath';
import { ambiguousPathGuard } from '@/server/app';

describe('hasAmbiguousPathSegment', () => {
  it.each([
    '/api/a/../b',
    '/api/a/./b',
    '/api/a/%2e%2e/b',
    '/api/a/%2E%2e/b',
    '/api/a/.%2e/b',
    '/api/a/%2e/b',
    '/api/a/..',
    '/api/a\\b',
    '/api/a%5cb',
    'http://host.example/api/a/../b',
  ])('is true for %s', (url) => {
    expect(hasAmbiguousPathSegment(url)).toBe(true);
  });

  it.each([
    '/api/tools',
    '/api/files/objects/report..final.pdf',
    '/.well-known/openid-configuration',
    '/api/files/a.b/c',
    '/api/tools?path=../x',
    '/api/to%6Fls',
    undefined,
  ])('is false for %s', (url) => {
    expect(hasAmbiguousPathSegment(url)).toBe(false);
  });
});

describe('canonicalizeRequestPathname', () => {
  it('leaves dot segments as the router does, and still decodes and collapses', () => {
    expect(canonicalizeRequestPathname('/api/a/../b')).toBe('/api/a/../b');
    expect(canonicalizeRequestPathname('/api/a/%2e%2e/b')).toBe('/api/a/../b');
    expect(canonicalizeRequestPathname('/api/to%6Fls?x=1#f')).toBe('/api/tools');
    expect(canonicalizeRequestPathname('http://host.example/api//tools?x=1')).toBe('/api/tools');
  });
});

// Over a real socket: `inject` resolves dot segments itself, a client on the wire does not have to.
function rawGet(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET' }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('ambiguousPathGuard', () => {
  let app: FastifyInstance;
  let port: number;

  beforeAll(async () => {
    app = Fastify();
    app.addHook('onRequest', ambiguousPathGuard);
    app.all('/api/wild/*', async () => ({ reached: true }));
    await app.listen({ port: 0, host: '127.0.0.1' });
    port = (app.server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await app.close();
  });

  it.each(['/api/wild/x/../../other', '/api/wild/x/%2e%2e/%2e%2e/other', '/api/wild/x%5c..%5cother', '/api/wild/./x'])(
    'answers 400 before the route for %s',
    async (path) => {
      const res = await rawGet(port, path);
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body)).toMatchObject({ code: 'invalid_request_path' });
    },
  );

  it('lets an ordinary path through', async () => {
    const res = await rawGet(port, '/api/wild/x/y.z');
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ reached: true });
  });
});
