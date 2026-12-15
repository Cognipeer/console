/**
 * The settings that decide how strict a security check is are read strictly (src/lib/core/config.ts `choice`), like
 * the ones that decide where data goes: unset keeps today's default, a recognised value is used in any case and
 * without surrounding blanks, and any other value is an error start-up refuses in every environment, with the
 * accepted values in the message. Before, an unrecognised value quietly became the default, which is the less strict
 * one for each of these: a typo of `disabled` opened signup, a typo of `error`, `enforce` or `refuse` only warned.
 *
 * Code that reads the config without the start-up check (a script) reads a refused value as the strictest one.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  configRefusesToStart,
  getConfig,
  getConfigSource,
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

type Read = (cfg: AppConfig) => string;

const SETTINGS: ReadonlyArray<{
  key: string;
  accepted: readonly string[];
  /** The default when unset, per deployment mode. */
  defaults: { onprem: string; saas: string };
  strictest: string;
  typos: readonly string[];
  read: Read;
}> = [
  {
    key: 'REGISTRATION_MODE',
    accepted: ['open', 'beta', 'disabled'],
    defaults: { onprem: 'open', saas: 'open' },
    strictest: 'disabled',
    typos: ['disable', 'closed', 'off', 'false', 'none'],
    read: (cfg) => cfg.registration.mode,
  },
  {
    key: 'DB_TENANT_SCOPE_MISMATCH',
    accepted: ['error', 'warn'],
    defaults: { onprem: 'warn', saas: 'warn' },
    strictest: 'error',
    typos: ['errors', 'eror', 'strict', 'throw', 'true'],
    read: (cfg) => cfg.database.tenantScopeMismatch,
  },
  {
    key: 'PROVIDER_RUNTIME_GUARD',
    accepted: ['enforce', 'warn'],
    defaults: { onprem: 'warn', saas: 'warn' },
    strictest: 'enforce',
    typos: ['enforced', 'enfore', 'on', 'block', 'true'],
    read: (cfg) => cfg.outboundHttp.providerRuntimeGuard,
  },
  {
    key: 'CRAWLER_RESOLVED_PRIVATE_POLICY',
    accepted: ['refuse', 'warn'],
    defaults: { onprem: 'warn', saas: 'refuse' },
    strictest: 'refuse',
    typos: ['refused', 'reject', 'block', 'deny', 'maybe'],
    read: (cfg) => cfg.outboundHttp.crawlerResolvedPrivatePolicy,
  },
];

describe.each(SETTINGS)('$key', ({ key, accepted, defaults, strictest, typos, read }) => {
  it('keeps today\'s default when unset or blank, with nothing to report', () => {
    for (const mode of ['onprem', 'saas'] as const) {
      for (const value of [undefined, '', '  ']) {
        const cfg = configWith({ DEPLOYMENT_MODE: mode, [key]: value });
        expect(read(cfg), `${mode} ${JSON.stringify(value)}`).toBe(defaults[mode]);
        expect(cfg.settings).toEqual({ errors: [], notices: [] });
      }
    }
  });

  it('takes each accepted value as written', () => {
    for (const value of accepted) {
      const cfg = configWith({ [key]: value });
      expect(read(cfg)).toBe(value);
      expect(cfg.settings).toEqual({ errors: [], notices: [] });
    }
  });

  it('reads another case or surrounding blanks, with a notice to write the canonical value', () => {
    for (const value of accepted) {
      const written = ` ${value.toUpperCase()} `;
      const cfg = configWith({ [key]: written });
      expect(read(cfg)).toBe(value);
      expect(cfg.settings.errors).toEqual([]);
      expect(cfg.settings.notices).toEqual([`${key}="${written.trim()}" is read as ${value}; set ${key}=${value}.`]);
    }
  });

  it.each(typos)('refuses %s in every environment, naming the accepted values', (typo) => {
    for (const nodeEnv of ['development', 'test', 'production']) {
      const cfg = configWith({ [key]: typo, NODE_ENV: nodeEnv, DEPLOYMENT_MODE: 'onprem' });
      const errors = validateConfig(cfg);
      expect(errors.filter((e) => e.key === key)).toEqual([{
        key,
        message: `${key}="${typo}" is not a value this build recognises. `
          + `Use one of: ${accepted.join(', ')}; or leave ${key} unset for ${defaults.onprem}.`,
        alwaysFatal: true,
      }]);
      expect(configRefusesToStart(cfg, errors), nodeEnv).toBe(true);
    }
  });

  it('reads a refused value as the strictest one, for code that skips the start-up check', () => {
    for (const mode of ['onprem', 'saas'] as const) {
      expect(read(configWith({ DEPLOYMENT_MODE: mode, [key]: typos[0] }))).toBe(strictest);
    }
  });
});
