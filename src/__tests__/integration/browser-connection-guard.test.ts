/**
 * The browser connects to the address its name was checked against, against a real Chromium.
 *
 * The policy's own lookup (the early check) answers a public IP for every name
 * here and keeps answering it; what the connection guard resolves is what the
 * test changes. 0.0.0.0 stands for "a public address that is this host", so
 * the fixture server on 127.0.0.1 is reachable through a name the rule
 * accepts; 127.0.0.1 itself stays private.
 */

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

// Read when the manager first loads its config, so set before any session opens.
process.env.BROWSER_BLOCK_PRIVATE_NETWORK = 'true';

const guardDns = vi.hoisted(() => ({ answers: new Map<string, string[]>() }));

vi.mock('node:dns/promises', () => ({
  lookup: vi.fn(async (host: string) => {
    if (host.endsWith('.guard-e2e.test')) return [{ address: '93.184.216.34', family: 4 }];
    throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
  }),
}));

vi.mock('@/lib/services/browser/connectionGuard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/browser/connectionGuard')>();
  return {
    ...actual,
    ConnectionGuard: class extends actual.ConnectionGuard {
      constructor(options: ConnectionGuardOptions) {
        super({
          ...options,
          resolve: async (host) => {
            const found = guardDns.answers.get(host);
            if (!found) throw new Error(`ENOTFOUND ${host}`);
            return found;
          },
          isPrivate: (address) => address !== '0.0.0.0' && actual.isPrivateIpAddress(address),
        });
      }
    },
  };
});

import { browserManager } from '@/lib/services/browser/browserManager';
import type { ConnectionGuardOptions } from '@/lib/services/browser/connectionGuard';
import { getBrowserErrorStatus } from '@/lib/services/browser/errors';
import type { IBrowserSessionConfig } from '@/lib/database';
import { chromiumAvailable } from '../helpers/browserAvailability';

const SITE_LOGIN = `Basic ${Buffer.from('fixture-user:fixture-pass').toString('base64')}`;

let server: Server;
let port = 0;
let hits: string[] = [];
/** The Authorization header of every request to /login, '' when it had none. */
let logins: string[] = [];
let openSessions: string[] = [];

async function open(config: IBrowserSessionConfig = {}): Promise<string> {
  const { sessionKey } = await browserManager.openSession({
    tenantId: 'test-tenant',
    config: { headless: true, actionTimeoutMs: 8_000, navigationTimeoutMs: 15_000, ...config },
  });
  openSessions.push(sessionKey);
  return sessionKey;
}

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push(req.url ?? '');
    if (req.url === '/login') {
      logins.push(req.headers.authorization ?? '');
      if (req.headers.authorization !== SITE_LOGIN) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="site"', 'content-type': 'text/html' });
        res.end('<!doctype html><html><body><h1 id="h">login-needed</h1></body></html>');
        return;
      }
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><html><head><title>fixture</title></head><body><h1 id="h">fixture-page</h1></body></html>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
}, 60_000);

afterEach(async () => {
  const keys = openSessions;
  openSessions = [];
  hits = [];
  logins = [];
  guardDns.answers.clear();
  await Promise.all(keys.map((key) => browserManager.closeSession(key, 'test').catch(() => undefined)));
});

afterAll(async () => {
  await browserManager.shutdown().catch(() => undefined);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe.skipIf(!chromiumAvailable())('browser connection guard', () => {
  it('connects to the address the name was checked against', async () => {
    const key = await open();
    guardDns.answers.set('site.guard-e2e.test', ['0.0.0.0']);
    const result = await browserManager.runAction(key, { type: 'goto', url: `http://site.guard-e2e.test:${port}/page` });
    expect(result.ok).toBe(true);
    expect(hits).toEqual(['/page']);
    const read = await browserManager.extract(key, { selector: '#h' });
    expect(read.values).toEqual(['fixture-page']);
  }, 60_000);

  it('leaves the HTTP login of a session to the site that asks for it', async () => {
    guardDns.answers.set('login.guard-e2e.test', ['0.0.0.0']);
    const url = `http://login.guard-e2e.test:${port}/login`;

    const withLogin = await open({ httpCredentials: { username: 'fixture-user', password: 'fixture-pass' } });
    await browserManager.runAction(withLogin, { type: 'goto', url });
    expect((await browserManager.extract(withLogin, { selector: '#h' })).values).toEqual(['fixture-page']);
    expect(logins).toEqual(['', SITE_LOGIN]);

    // A session without a login offers the site nothing.
    logins = [];
    const without = await open();
    await browserManager.runAction(without, { type: 'goto', url });
    expect(logins).toEqual(['']);
  }, 60_000);

  it('refuses a name whose connection answer is private although the early check passed it', async () => {
    const key = await open();
    guardDns.answers.set('rebind.guard-e2e.test', ['127.0.0.1']);

    for (const scheme of ['http', 'https']) {
      const result = await browserManager.runAction(key, { type: 'goto', url: `${scheme}://rebind.guard-e2e.test:${port}/secret` });
      expect(result.ok).toBe(false);
      expect(result.errorMessage).toMatch(/private-network egress is blocked/);
      expect(result.errorMessage).not.toMatch(/ERR_TUNNEL/);
      expect(getBrowserErrorStatus(new Error(result.errorMessage))).toBe(403);
    }
    expect(hits).toEqual([]);
  }, 60_000);

  it('follows a name that was public when it was first connected to and is private afterwards', async () => {
    const key = await open();
    guardDns.answers.set('flip.guard-e2e.test', ['0.0.0.0']);
    const first = await browserManager.runAction(key, { type: 'goto', url: `http://flip.guard-e2e.test:${port}/one` });
    expect(first.ok).toBe(true);

    guardDns.answers.set('flip.guard-e2e.test', ['127.0.0.1']);
    const second = await browserManager.runAction(key, { type: 'goto', url: `http://flip.guard-e2e.test:${port}/two` });
    expect(second.ok).toBe(false);
    expect(second.errorMessage).toMatch(/private-network egress is blocked/);
    expect(hits).not.toContain('/two');
  }, 60_000);

  it('refuses loopback names and addresses a page asks for', async () => {
    const key = await open();
    guardDns.answers.set('loop.guard-e2e.test', ['127.0.0.1']);
    for (const url of [`http://localhost:${port}/`, `http://127.0.0.1:${port}/`, `http://[::1]:${port}/`, `http://loop.guard-e2e.test:${port}/`]) {
      const result = await browserManager.runAction(key, { type: 'goto', url });
      expect(result.ok).toBe(false);
      expect(result.errorMessage).toMatch(/private-network egress is blocked/);
    }
    expect(hits).toEqual([]);
  }, 60_000);
});
