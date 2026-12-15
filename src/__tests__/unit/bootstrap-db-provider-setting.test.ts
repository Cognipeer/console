/**
 * Start-up refuses a DB_PROVIDER it does not recognise in every environment, not only in production (other config
 * errors only warn outside production): the boot stops before anything else runs and the process exit is scheduled.
 * The same holds for the security settings (REGISTRATION_MODE, DB_TENANT_SCOPE_MISMATCH, PROVIDER_RUNTIME_GUARD,
 * CRAWLER_RESOLVED_PRIVATE_POLICY). The alias `mongo` is not refused. Everything bootstrap would do later is cut off at the engine self-test, the first
 * step after the config check, which these tests make fail (the process exit it schedules is replaced).
 *
 * The start-up line that names the database is checked as the logger writes it: no part of the credentials, the
 * path or the options of MONGODB_URI may reach the log, whatever shape the string has.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Writable } from 'node:stream';
import winston from 'winston';

const IMPORT_TIMEOUT_MS = 120_000;
const order = vi.hoisted(() => ({ steps: [] as string[] }));

async function freshBootstrap() {
  vi.resetModules();
  vi.doMock('@/server/env', () => ({ ensureServerEnvLoaded: () => undefined }));
  vi.doMock('@/lib/iam/selfTest', () => ({
    engineSelfTest: () => {
      order.steps.push('engine');
      return { ok: false, error: 'stopped by the test' };
    },
    engineHealth: () => ({}),
  }));
  return import('@/server/bootstrap');
}

let exit: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  order.steps.length = 0;
  vi.stubEnv('NODE_ENV', 'development');
  exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
  exit.mockRestore();
  vi.unstubAllEnvs();
  vi.doUnmock('@/lib/iam/selfTest');
  vi.doUnmock('@/server/env');
  vi.resetModules();
});

describe('the boot of the server and DB_PROVIDER', () => {
  it('refuses an unrecognised DB_PROVIDER outside production, before anything else runs', async () => {
    vi.stubEnv('DB_PROVIDER', 'mongdb');
    const bootstrap = await freshBootstrap();
    await expect(bootstrap.bootstrapApplication()).rejects.toThrow(/DB_PROVIDER.*Refusing to start — fix the reported keys/);
    expect(order.steps).toEqual([]);
    await vi.runAllTimersAsync();
    expect(exit).toHaveBeenCalledWith(1);
  }, IMPORT_TIMEOUT_MS);

  it('goes on with the alias mongo', async () => {
    vi.stubEnv('DB_PROVIDER', 'mongo');
    vi.stubEnv('MONGODB_URI', 'mongodb://localhost:1');
    const bootstrap = await freshBootstrap();
    await expect(bootstrap.bootstrapApplication()).rejects.toThrow();
    expect(order.steps).toEqual(['engine']);
  }, IMPORT_TIMEOUT_MS);
});

/** Everything the logger writes while the bootstrap of a fresh module graph runs, as written. */
async function bootLog(): Promise<string> {
  const bootstrap = await freshBootstrap();
  const { logger } = await import('@/lib/core/logger');
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(String(chunk));
      done();
    },
  });
  logger.add(new winston.transports.Stream({ stream }));
  await bootstrap.bootstrapApplication().catch(() => undefined);
  await new Promise((resolve) => setImmediate(resolve));
  return chunks.join('');
}

describe('the boot of the server and the security settings', () => {
  it.each([
    ['REGISTRATION_MODE', 'disable'],
    ['DB_TENANT_SCOPE_MISMATCH', 'errors'],
    ['PROVIDER_RUNTIME_GUARD', 'enforced'],
    ['CRAWLER_RESOLVED_PRIVATE_POLICY', 'refused'],
  ])('refuses %s=%s outside production, before anything else runs', async (key, value) => {
    vi.stubEnv(key, value);
    const bootstrap = await freshBootstrap();
    await expect(bootstrap.bootstrapApplication()).rejects.toThrow(new RegExp(`${key}.*Refusing to start — fix the reported keys`));
    expect(order.steps).toEqual([]);
    await vi.runAllTimersAsync();
    expect(exit).toHaveBeenCalledWith(1);
  }, IMPORT_TIMEOUT_MS);

  it('goes on with an accepted value written in another case', async () => {
    vi.stubEnv('REGISTRATION_MODE', ' Disabled ');
    vi.stubEnv('PROVIDER_RUNTIME_GUARD', 'ENFORCE');
    const bootstrap = await freshBootstrap();
    await expect(bootstrap.bootstrapApplication()).rejects.toThrow('stopped by the test');
    expect(order.steps).toEqual(['engine']);
  }, IMPORT_TIMEOUT_MS);
});

describe('the start-up database line as logged', () => {
  beforeEach(() => {
    vi.stubEnv('LOG_LEVEL', 'info');
    vi.stubEnv('LOG_FORMAT', 'json');
    vi.stubEnv('DB_PROVIDER', 'mongodb');
    vi.stubEnv('MAIN_DB_NAME', 'console_main');
  });

  it.each([
    // [the case, MONGODB_URI, what the line shows, fragments that must not appear anywhere in the log]
    ['the @ after the password is missing', 'mongodb://appuser:Kq7vZ9x/console',
      'hosts not shown (the URI has no user part to tell them apart from)', ['appuser', 'Kq7vZ9x']],
    ['the @ is missing and the password is a number', 'mongodb://appuser:4242/console',
      'hosts not shown (the URI has no user part to tell them apart from)', ['appuser', '4242']],
    ['the @ is missing and the password has a comma', 'mongodb://appuser:12,Kq7vZ9x/console',
      'hosts not shown (the URI has no user part to tell them apart from)', ['appuser', 'Kq7vZ9x']],
    ['an @ in the password, percent-encoded', 'mongodb://appuser:Kq7%40vZ9x@db-0.example.net:27017/console',
      'mongodb://db-0.example.net:27017', ['appuser', 'Kq7', 'vZ9x']],
    ['an @ in the password, not encoded', 'mongodb://appuser:Kq7@vZ9x@db-0.example.net:27017/console',
      'target not shown (URI could not be parsed)', ['appuser', 'Kq7', 'vZ9x', 'db-0']],
    ['mongodb+srv', 'mongodb+srv://appuser:Kq7vZ9x@cluster0.example.net/console?retryWrites=true',
      'mongodb+srv://cluster0.example.net', ['appuser', 'Kq7vZ9x', 'retryWrites']],
    ['several hosts', 'mongodb://appuser:Kq7vZ9x@db-0.example.net:27017,db-1.example.net:27017,[fd00::1]:27018/console?replicaSet=rs0',
      'mongodb://db-0.example.net:27017,db-1.example.net:27017,[fd00::1]:27018', ['appuser', 'Kq7vZ9x', 'rs0']],
    ['authentication options in the query',
      'mongodb://appuser:Kq7vZ9x@db-0.example.net/console?authSource=admin&authMechanism=SCRAM-SHA-256&tlsCertificateKeyFilePassword=Zr8pW2',
      'mongodb://db-0.example.net', ['appuser', 'Kq7vZ9x', 'authSource', 'SCRAM', 'Zr8pW2']],
  ])('%s', async (_case, uri, shown, secrets) => {
    vi.stubEnv('MONGODB_URI', uri);
    const log = await bootLog();
    expect(log).toContain(`Database: mongodb, ${shown}, main database console_main, one database per tenant`);
    for (const secret of secrets) expect(log, secret).not.toContain(secret);
  }, IMPORT_TIMEOUT_MS);

  it('sqlite: a data directory or database name that is not plain is not repeated', async () => {
    vi.stubEnv('DB_PROVIDER', 'sqlite');
    vi.stubEnv('SQLITE_DATA_DIR', 'file://ops:Zr8pW2@nas/console');
    vi.stubEnv('MAIN_DB_NAME', 'main?password=Kq7vZ9x');
    const log = await bootLog();
    expect(log).toContain('Database: sqlite, data directory (path not shown), main database (name not shown)');
    for (const secret of ['Zr8pW2', 'Kq7vZ9x', 'ops:']) expect(log, secret).not.toContain(secret);
  }, IMPORT_TIMEOUT_MS);
});
