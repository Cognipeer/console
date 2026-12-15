/**
 * Session settings of browser profiles and flows (`httpCredentials.password`,
 * `proxy.password`, `extraHTTPHeaders`) on a REAL SQLite provider: stored
 * encrypted, returned masked, the placeholder keeps the stored value, an empty
 * value clears it, rows stored in plain text keep working, and the real values
 * reach the browser when a session opens.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

process.env.PROVIDER_ENCRYPTION_SECRET = 'browser-session-config-secrets-test-key';

const mocks = vi.hoisted(() => ({
  db: undefined as unknown as import('@/lib/database/sqlite.provider').SQLiteProvider,
  manager: { setUploadResolver: vi.fn(), openSession: vi.fn() },
  guard: { checkConcurrency: vi.fn(), checkRateLimit: vi.fn() },
}));

vi.mock('@/lib/database', async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  getDatabase: vi.fn(async () => mocks.db),
  runWithTenantScope: async (_db: string, fn: (db: unknown) => unknown) => fn(mocks.db),
}));
vi.mock('../../lib/services/browser/browserManager', () => ({ browserManager: mocks.manager }));
vi.mock('@/lib/core/cluster', () => ({ getThisNodeName: () => 'node-1', routeInstanceCall: vi.fn() }));
vi.mock('@/lib/services/files', () => ({ downloadFile: vi.fn(), uploadFile: vi.fn() }));
vi.mock('@/lib/services/availability/serviceAvailability', () => ({ assertServiceEnabled: vi.fn() }));
vi.mock('@/lib/quota/quotaGuard', () => mocks.guard);

import { SQLiteProvider } from '@/lib/database/sqlite.provider';
import { createBrowser, getBrowser, listBrowsers, updateBrowser } from '@/lib/services/browser/browserProfileService';
import { createBrowserFlow, getBrowserFlow, listBrowserFlows, updateBrowserFlow } from '@/lib/services/browser/browserFlowService';
import { createBrowserSession } from '@/lib/services/browser/browserSessionService';
import { getBrowserErrorStatus } from '@/lib/services/browser/errors';
import { createBrowserInputSchema } from '@/lib/services/browser/validation';

const MASK = '••••••';
const CTX = { tenantDbName: 'tenant_db', tenantId: 't1' };
const SECRET_SETTINGS = {
  proxy: { server: 'http://proxy.corp:8080', username: 'svc', password: 'proxy-pw-1' },
  httpCredentials: { username: 'intranet', password: 'basic-pw-1' },
  extraHTTPHeaders: { 'X-Api-Key': 'key-value-1', 'X-Trace': 'trace-1' },
};

let tmpDir = '';

beforeAll(async () => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'cognipeer-browser-secrets-'));
  mocks.db = new SQLiteProvider(tmpDir, 'browser_secrets_main');
  await mocks.db.connect();
  await mocks.db.switchToTenant('browser_secrets_tenant');
});

afterAll(async () => {
  await mocks.db.disconnect();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  mocks.guard.checkConcurrency.mockResolvedValue({ allowed: true });
  mocks.guard.checkRateLimit.mockResolvedValue({ allowed: true });
});

async function newBrowser(name: string, defaultSessionConfig?: Record<string, unknown>) {
  return createBrowser(CTX, { name, defaultSessionConfig, createdBy: 'u1' } as never);
}

describe('browser profile session settings', () => {
  it('stores the secret parts encrypted and returns them masked on every read', async () => {
    const view = await newBrowser('Sealed profile', { headless: true, ...SECRET_SETTINGS });

    const stored = JSON.stringify(await mocks.db.findBrowserById(view.id));
    for (const secret of ['proxy-pw-1', 'basic-pw-1', 'key-value-1', 'trace-1']) {
      expect(stored).not.toContain(secret);
    }
    // Names, usernames and the proxy server stay readable.
    expect(stored).toContain('X-Api-Key');
    expect(stored).toContain('proxy.corp');

    const expected = {
      headless: true,
      proxy: { server: 'http://proxy.corp:8080', username: 'svc', password: MASK },
      httpCredentials: { username: 'intranet', password: MASK },
      extraHTTPHeaders: { 'X-Api-Key': MASK, 'X-Trace': MASK },
    };
    expect(view.defaultSessionConfig).toEqual(expected);
    expect((await getBrowser(CTX, view.id))?.defaultSessionConfig).toEqual(expected);
    const listed = (await listBrowsers(CTX)).find((b) => b.id === view.id);
    expect(listed?.defaultSessionConfig).toEqual(expected);
    expect(JSON.stringify(listed)).not.toContain('pw-1');
  });

  it('keeps the stored values when the placeholder is sent back, and changes only what is new', async () => {
    const view = await newBrowser('Keep profile', SECRET_SETTINGS);
    const read = (await getBrowser(CTX, view.id))!.defaultSessionConfig!;

    // The form sends the whole read config back, unchanged apart from one setting.
    await updateBrowser(CTX, view.id, { defaultSessionConfig: { ...read, locale: 'tr-TR' } } as never);
    // And a second edit that replaces one header and the proxy password.
    const afterFirst = (await getBrowser(CTX, view.id))!.defaultSessionConfig!;
    await updateBrowser(CTX, view.id, {
      defaultSessionConfig: {
        ...afterFirst,
        proxy: { ...read.proxy!, password: 'proxy-pw-2' },
        extraHTTPHeaders: { 'X-Api-Key': 'key-value-2', 'X-Trace': MASK },
      },
    } as never);

    mocks.manager.openSession.mockClear();
    mocks.manager.openSession.mockImplementation(async () => undefined);
    await createBrowserSession(CTX, { browserId: view.id, createdBy: 'u1' } as never);
    const opened = mocks.manager.openSession.mock.calls[0][0].config;
    expect(opened.locale).toBe('tr-TR');
    expect(opened.proxy).toEqual({ server: 'http://proxy.corp:8080', username: 'svc', password: 'proxy-pw-2' });
    expect(opened.httpCredentials).toEqual({ username: 'intranet', password: 'basic-pw-1' });
    expect(opened.extraHTTPHeaders).toEqual({ 'X-Api-Key': 'key-value-2', 'X-Trace': 'trace-1' });
  });

  it('clears a secret that is sent empty, and drops an emptied header', async () => {
    const view = await newBrowser('Clear profile', SECRET_SETTINGS);
    const read = (await getBrowser(CTX, view.id))!.defaultSessionConfig!;

    await updateBrowser(CTX, view.id, {
      defaultSessionConfig: {
        ...read,
        proxy: { ...read.proxy!, password: '' },
        extraHTTPHeaders: { 'X-Api-Key': '', 'X-Trace': MASK },
      },
    } as never);

    const after = (await getBrowser(CTX, view.id))!.defaultSessionConfig!;
    expect(after.proxy).toEqual({ server: 'http://proxy.corp:8080', username: 'svc' });
    expect(after.extraHTTPHeaders).toEqual({ 'X-Trace': MASK });
    expect(after.httpCredentials).toEqual({ username: 'intranet', password: MASK });
  });

  it('keeps a proxy password for its own server only: another server needs it entered again', async () => {
    const view = await newBrowser('Proxy profile', SECRET_SETTINGS);
    const read = (await getBrowser(CTX, view.id))!.defaultSessionConfig!;
    const elsewhere = { ...read, proxy: { ...read.proxy!, server: 'http://other.example:8080' } };

    const refused = await updateBrowser(CTX, view.id, { defaultSessionConfig: elsewhere } as never).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(Error);
    expect(getBrowserErrorStatus(refused)).toBe(400);
    mocks.manager.openSession.mockClear();
    await expect(createBrowserSession(CTX, { browserId: view.id, config: elsewhere, createdBy: 'u1' } as never)).rejects.toThrow('proxy password again');
    expect(mocks.manager.openSession).not.toHaveBeenCalled();

    // Nothing was changed, and the same edit with a password is accepted.
    expect((await getBrowser(CTX, view.id))!.defaultSessionConfig!.proxy!.server).toBe('http://proxy.corp:8080');
    await updateBrowser(CTX, view.id, {
      defaultSessionConfig: { ...elsewhere, proxy: { ...elsewhere.proxy, password: 'proxy-pw-3' } },
    } as never);
    expect((await getBrowser(CTX, view.id))!.defaultSessionConfig!.proxy!.server).toBe('http://other.example:8080');
  });

  it('still runs, and returns masked, a row that was stored in plain text; the next save seals it', async () => {
    const created = await mocks.db.createBrowser({
      tenantId: 't1',
      key: 'legacy',
      name: 'Legacy plain',
      status: 'active',
      defaultSessionConfig: { ...SECRET_SETTINGS, locale: 'en-US' },
      createdBy: 'u1',
    } as never);
    const id = String(created._id);

    const read = (await getBrowser(CTX, id))!.defaultSessionConfig!;
    expect(JSON.stringify(read)).not.toContain('pw-1');
    expect(read.httpCredentials).toEqual({ username: 'intranet', password: MASK });

    mocks.manager.openSession.mockClear();
    mocks.manager.openSession.mockImplementation(async () => undefined);
    await createBrowserSession(CTX, { browserId: id, createdBy: 'u1' } as never);
    expect(mocks.manager.openSession.mock.calls[0][0].config.httpCredentials)
      .toEqual({ username: 'intranet', password: 'basic-pw-1' });

    await updateBrowser(CTX, id, { defaultSessionConfig: read } as never);
    const stored = JSON.stringify(await mocks.db.findBrowserById(id));
    expect(stored).not.toContain('basic-pw-1');
    expect(stored).not.toContain('key-value-1');
    mocks.manager.openSession.mockClear();
    await createBrowserSession(CTX, { browserId: id, createdBy: 'u1' } as never);
    expect(mocks.manager.openSession.mock.calls[0][0].config.extraHTTPHeaders['X-Api-Key']).toBe('key-value-1');
  });

  it('refuses a storageState in the profile defaults', () => {
    const parsed = createBrowserInputSchema.safeParse({
      name: 'With state',
      defaultSessionConfig: { storageState: { cookies: [] } },
    });
    expect(parsed.success).toBe(false);
  });

  it('keeps secrets out of the session row and its response; a placeholder in the request means the profile value', async () => {
    const view = await newBrowser('Session profile', SECRET_SETTINGS);
    const read = (await getBrowser(CTX, view.id))!.defaultSessionConfig!;

    mocks.manager.openSession.mockClear();
    mocks.manager.openSession.mockImplementation(async () => undefined);
    const session = await createBrowserSession(CTX, { browserId: view.id, config: read, createdBy: 'u1' } as never);

    const opened = mocks.manager.openSession.mock.calls[0][0].config;
    expect(opened.proxy.password).toBe('proxy-pw-1');
    expect(opened.extraHTTPHeaders['X-Trace']).toBe('trace-1');

    const row = JSON.stringify(await mocks.db.findBrowserSessionById(session.id));
    expect(row).not.toContain('pw-1');
    expect(row).not.toContain('key-value-1');
    expect(row).not.toContain('trace-1');
    expect(JSON.stringify(session)).not.toContain('pw-1');
  });

  it('masks a session row that was stored with plain header values', async () => {
    const view = await newBrowser('Old session profile');
    const row = await mocks.db.createBrowserSession({
      tenantId: 't1',
      browserId: view.id,
      sessionKey: 'bs_legacy',
      status: 'closed',
      config: { extraHTTPHeaders: { Authorization: 'Bearer abc' } },
      eventCount: 0,
      createdBy: 'u1',
    } as never);
    const { getBrowserSessionByKey } = await import('@/lib/services/browser/browserSessionService');
    const read = await getBrowserSessionByKey(CTX, 'bs_legacy');
    expect(JSON.stringify(read)).not.toContain('Bearer abc');
    expect(read?.config.extraHTTPHeaders).toEqual({ Authorization: MASK });
    expect(row).toBeTruthy();
  });
});

describe('browser flow session settings', () => {
  it('stores them encrypted, returns them masked, keeps them on a placeholder and runs with the real values', async () => {
    const browser = await newBrowser('Flow profile');
    const flow = await createBrowserFlow(CTX, {
      name: 'Sealed flow',
      browserId: browser.id,
      steps: [{ action: { type: 'goto', url: 'https://example.com' } }],
      sessionConfig: SECRET_SETTINGS,
      createdBy: 'u1',
    } as never);

    const stored = JSON.stringify(await mocks.db.findBrowserFlowById(flow.id));
    expect(stored).not.toContain('pw-1');
    expect(stored).not.toContain('key-value-1');

    const masked = {
      proxy: { server: 'http://proxy.corp:8080', username: 'svc', password: MASK },
      httpCredentials: { username: 'intranet', password: MASK },
      extraHTTPHeaders: { 'X-Api-Key': MASK, 'X-Trace': MASK },
    };
    expect(flow.sessionConfig).toEqual(masked);
    expect((await getBrowserFlow(CTX, flow.id))?.sessionConfig).toEqual(masked);
    expect(JSON.stringify(await listBrowserFlows(CTX))).not.toContain('pw-1');

    // Editing without changes keeps them; a name-only update leaves them alone.
    await updateBrowserFlow(CTX, flow.id, { sessionConfig: flow.sessionConfig } as never);
    await updateBrowserFlow(CTX, flow.id, { name: 'Renamed flow' } as never);

    const { runBrowserFlow } = await import('@/lib/services/browser/browserFlowService');
    mocks.manager.openSession.mockClear();
    mocks.manager.openSession.mockImplementation(async () => undefined);
    await runBrowserFlow(CTX, flow.id, { createdBy: 'u1' } as never).catch(() => undefined);
    const opened = mocks.manager.openSession.mock.calls[0][0].config;
    expect(opened.proxy.password).toBe('proxy-pw-1');
    expect(opened.httpCredentials.password).toBe('basic-pw-1');
    expect(opened.extraHTTPHeaders).toEqual({ 'X-Api-Key': 'key-value-1', 'X-Trace': 'trace-1' });
  });
});
