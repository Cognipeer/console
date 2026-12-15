/**
 * The settings that decide where data goes are read strictly (src/lib/core/config.ts `choice`): unset keeps the
 * default, a recognised value (any case, trimmed, or an alias) is used, and any other value is an error start-up
 * refuses in every environment. Before, an unrecognised value quietly became the default: `DB_PROVIDER=mongo` ran
 * the deployment on an empty SQLite database inside the container.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { MongoClient } from 'mongodb';
import {
  configRefusesToStart,
  DATABASE_PROVIDER_ALIASES,
  DATABASE_PROVIDERS,
  describeDatabaseTarget,
  getConfig,
  getConfigSource,
  mongoTargetForLog,
  setConfigSource,
  validateConfig,
  type AppConfig,
  type ConfigSource,
} from '@/lib/core/config';

const originalSource = getConfigSource();

function configWith(values: Record<string, string | undefined>): AppConfig {
  const source: ConfigSource = { name: 'test', get: (key) => values[key] };
  setConfigSource(source);
  return getConfig();
}

afterEach(() => {
  setConfigSource(originalSource);
});

describe('DB_PROVIDER', () => {
  it('is sqlite when unset or blank, with nothing to report', () => {
    for (const value of [undefined, '', '   ']) {
      const cfg = configWith({ DB_PROVIDER: value });
      expect(cfg.database.provider).toBe('sqlite');
      expect(cfg.settings).toEqual({ errors: [], notices: [] });
    }
  });

  it('takes a recognised value as written', () => {
    for (const value of ['mongodb', 'sqlite'] as const) {
      const cfg = configWith({ DB_PROVIDER: value });
      expect(cfg.database.provider).toBe(value);
      expect(cfg.settings).toEqual({ errors: [], notices: [] });
    }
  });

  it('reads the alias mongo as mongodb, with a notice to write the canonical value', () => {
    const cfg = configWith({ DB_PROVIDER: 'mongo' });
    expect(cfg.database.provider).toBe('mongodb');
    expect(cfg.settings.errors).toEqual([]);
    expect(cfg.settings.notices).toEqual(['DB_PROVIDER="mongo" is read as mongodb; set DB_PROVIDER=mongodb.']);
  });

  it('reads another case or surrounding blanks, with a notice', () => {
    const cfg = configWith({ DB_PROVIDER: ' MongoDB ' });
    expect(cfg.database.provider).toBe('mongodb');
    expect(cfg.settings.errors).toEqual([]);
    expect(cfg.settings.notices).toHaveLength(1);
  });

  it.each(['mongdb', 'postgress', 'mysql', 'constructor', 'true'])(
    'refuses %s: an error validateConfig reports and start-up refuses outside production too',
    (value) => {
      const cfg = configWith({ DB_PROVIDER: value, NODE_ENV: 'development' });
      const errors = validateConfig(cfg);
      const error = errors.find((e) => e.key === 'DB_PROVIDER');
      expect(error).toMatchObject({ key: 'DB_PROVIDER', alwaysFatal: true });
      expect(error?.message).toContain(`DB_PROVIDER="${value}" is not a value this build recognises`);
      // The providers of this build (an edition may add one: enterprise adds postgres), then the aliases.
      expect(error?.message).toContain(`Use one of: ${[...DATABASE_PROVIDERS, ...Object.keys(DATABASE_PROVIDER_ALIASES)].join(', ')}`);
      expect(DATABASE_PROVIDERS).toEqual(expect.arrayContaining(['mongodb', 'sqlite']));
      expect(configRefusesToStart(cfg, errors)).toBe(true);
    },
  );

  it('never repeats a value that looks like a connection string or a secret', () => {
    const cfg = configWith({ DB_PROVIDER: 'mongodb://admin:s3cret@db.internal:27017/console' });
    const [error] = cfg.settings.errors;
    expect(error.message).toContain('DB_PROVIDER=(value not shown)');
    expect(error.message).not.toContain('s3cret');
    expect(error.message).not.toContain('admin');
  });
});

describe.each([
  // key, the default when unset, a recognised value, an unrecognised one
  ['DEPLOYMENT_MODE', 'onprem', 'saas', 'on-prem', (cfg: AppConfig) => cfg.deployment.mode],
  ['QUEUE_PROVIDER', 'auto', 'bullmq', 'redis', (cfg: AppConfig) => cfg.queue.provider],
  ['CACHE_PROVIDER', 'memory', 'redis', 'redis-cluster', (cfg: AppConfig) => cfg.cache.provider],
  ['RATE_LIMIT_PROVIDER', 'mongodb', 'memory', 'mongo', (cfg: AppConfig) => cfg.rateLimit.provider],
] as const)('%s', (key, fallback, valid, invalid, read) => {
  it(`is ${fallback} when unset`, () => {
    const cfg = configWith({});
    expect(read(cfg)).toBe(fallback);
    expect(cfg.settings.errors).toEqual([]);
  });

  it(`takes ${valid}`, () => {
    const cfg = configWith({ [key]: valid, REDIS_URL: 'redis://cache:6379', QUEUE_REDIS_URL: 'redis://queue:6379' });
    expect(read(cfg)).toBe(valid);
    expect(cfg.settings.errors).toEqual([]);
  });

  it(`refuses ${invalid} in every environment`, () => {
    const cfg = configWith({ [key]: invalid, NODE_ENV: 'development' });
    const errors = validateConfig(cfg);
    expect(errors.filter((e) => e.key === key)).toEqual([expect.objectContaining({ alwaysFatal: true })]);
    expect(configRefusesToStart(cfg, errors)).toBe(true);
  });
});

describe('DEPLOYMENT_MODE default', () => {
  it('follows the database provider when unset', () => {
    expect(configWith({}).deployment.mode).toBe('onprem');
    expect(configWith({ DB_PROVIDER: 'mongodb' }).deployment.mode).toBe('saas');
  });
});

describe('configRefusesToStart', () => {
  it('refuses any error in production, only an alwaysFatal one elsewhere', () => {
    const plain = [{ key: 'REDIS_URL', message: 'missing' }];
    expect(configRefusesToStart(configWith({ NODE_ENV: 'production' }), plain)).toBe(true);
    expect(configRefusesToStart(configWith({ NODE_ENV: 'development' }), plain)).toBe(false);
    expect(configRefusesToStart(configWith({ NODE_ENV: 'development' }), [])).toBe(false);
    expect(configRefusesToStart(configWith({ NODE_ENV: 'development' }), [{ ...plain[0], alwaysFatal: true }])).toBe(true);
  });
});

describe('the start-up database line', () => {
  const NOT_PARSED = 'target not shown (URI could not be parsed)';
  const NO_USER_PART = 'hosts not shown (the URI has no user part to tell them apart from)';

  /** Where the driver itself would connect, `host:port`, or the error it refuses the string with. */
  function driverHosts(uri: string): string[] | 'refused' {
    try {
      return new MongoClient(uri).options.hosts.map((host) => host.toString());
    } catch {
      return 'refused';
    }
  }

  it('names sqlite, its data directory and the main database when they are plain', () => {
    const cfg = configWith({ SQLITE_DATA_DIR: '/var/lib/console', MAIN_DB_NAME: 'console_main' });
    expect(describeDatabaseTarget(cfg)).toBe('Database: sqlite, data directory /var/lib/console, main database console_main');
  });

  it('does not repeat a sqlite directory or a database name that is not a plain path or name', () => {
    const cfg = configWith({ SQLITE_DATA_DIR: 'file://ops:Zr8pW2@nas/console', MAIN_DB_NAME: 'main?password=Zr8pW2' });
    const line = describeDatabaseTarget(cfg);
    expect(line).toBe('Database: sqlite, data directory (path not shown), main database (name not shown)');
    expect(line).not.toMatch(/Zr8pW2|ops|nas/);
  });

  it('names mongodb, its hosts and the database layout, never the credentials', () => {
    const cfg = configWith({
      DB_PROVIDER: 'mongodb',
      MONGODB_URI: 'mongodb://app:p%40ss@db-0.internal:27017,db-1.internal:27017/console?replicaSet=rs0&authSource=admin',
      MAIN_DB_NAME: 'console_main',
    });
    const line = describeDatabaseTarget(cfg);
    expect(line).toBe('Database: mongodb, mongodb://db-0.internal:27017,db-1.internal:27017, main database console_main, one database per tenant');
    expect(line).not.toMatch(/app|p%40ss|authSource/);
    expect(describeDatabaseTarget(configWith({ DB_PROVIDER: 'mongodb', DEPLOYMENT_MODE: 'onprem', MONGODB_URI: 'mongodb://u:p@h' })))
      .toContain('one database for every tenant');
  });

  it.each([
    ['mongodb+srv://user:secret@cluster0.example.net/db?retryWrites=true', 'mongodb+srv://cluster0.example.net'],
    ['mongodb://user:secret@localhost:27017', 'mongodb://localhost:27017'],
    ['mongodb://user@db.example.net/?authMechanism=MONGODB-X509', 'mongodb://db.example.net'],
    ['mongodb://u:p%2F%3F%23%5B%5D%40%3A@a.example.net,b.example.net:27018,10.0.0.7:1,[fd00::1]:27019/db', 'mongodb://a.example.net,b.example.net:27018,10.0.0.7:1,[fd00::1]:27019'],
  ])('shows the hosts of %s, the ones the driver connects to', (uri, shown) => {
    expect(mongoTargetForLog(uri)).toBe(shown);
    if (!uri.startsWith('mongodb+srv:')) {
      const hosts = shown.replace(/^mongodb:\/\//, '').split(',').map((h) => (/:\d+$/.test(h) ? h : `${h}:27017`));
      expect(driverHosts(uri)).toEqual(hosts);
    }
  });

  it.each([
    // the @ that ends the user part is missing: the driver would read the user (and a numeric password) as a host
    ['mongodb://appuser:Kq7vZ9x/console', ['appuser', 'Kq7vZ9x']],
    ['mongodb://appuser:4242/console', ['appuser', '4242']],
    ['mongodb://appuser:12,Kq7vZ9x/console', ['appuser', 'Kq7vZ9x']],
    ['mongodb://localhost:27017', []],
  ])('does not show the hosts of %s, which has no user part', (uri, secrets) => {
    const shown = mongoTargetForLog(uri);
    expect(shown).toBe(NO_USER_PART);
    for (const secret of secrets) expect(shown).not.toContain(secret);
  });

  it('a string without a user part the driver accepts may name a user and password as host and port', () => {
    expect(driverHosts('mongodb://appuser:4242/console')).toEqual(['appuser:4242']);
  });

  it.each([
    'mongodb://appuser:Kq7@vZ9x@db.example.net/console',
    'mongodb://appuser:Kq7/vZ9x@db.example.net/console',
    'mongodb://appuser:Kq7?vZ9x@db.example.net/console',
    'mongodb://appuser:Kq7#vZ9x@db.example.net/console',
    'mongodb://appuser:Kq7:vZ9x@db.example.net/console',
    'mongodb://appuser:Kq7%vZ9x@db.example.net/console',
    'mongodb://appuser:Kq7vZ9x@db.example.net/console?tlsCertificateKeyFilePassword=a@b',
    'mongodb://appuser:Kq7vZ9x@/console',
    'mongodb://appuser:Kq7vZ9x@db.example.net:Kq7vZ9x/console',
    'mongodb://appuser:Kq7vZ9x@db.example.net:70000/console',
    'mongodb://appuser:Kq7vZ9x@db example.net/console',
    'mongodb://:Kq7vZ9x@db.example.net/console',
    'mongodb+srv://appuser:Kq7vZ9x@a.example.net,b.example.net/console',
    'mongodb+srv://appuser:Kq7vZ9x@cluster0.example.net:27017/console',
    'MONGODB://appuser:Kq7vZ9x@db.example.net',
    'postgres://appuser:Kq7vZ9x@db.example.net/console',
    '',
  ])('shows a fixed text, no part of %s, when it does not parse cleanly', (uri) => {
    expect(mongoTargetForLog(uri)).toBe(NOT_PARSED);
  });
});
