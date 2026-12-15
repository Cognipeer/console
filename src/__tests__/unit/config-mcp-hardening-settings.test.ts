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

/**
 * The settings behind the MCP hardening work: what a tool list may bring in, the default call rate, the stdio package
 * controls, the shared-resource decision during an access-engine outage and the previous provider secrets. Each is
 * read through `getConfig()` by the code that enforces it; these tests pin the names, the defaults, the floors and
 * what a blank or unreadable value does.
 */

const originalSource = getConfigSource();

function load(values: Record<string, string | undefined>): AppConfig {
  const source: ConfigSource = { name: 'test', get: (key) => values[key] };
  setConfigSource(source);
  return getConfig();
}

afterEach(() => {
  setConfigSource(originalSource);
});

/** Values that are not a usable positive number: each must take the default, never 0, NaN or a misread number. */
const UNUSABLE_NUMBERS = ['', '   ', 'abc', '0', '-5', '1e5', '64k', '12.5', '1,200', '+5', '99999999999999999999'];

describe('what a tool list may bring in (MCP_MAX_TOOLS_PER_SERVER, MCP_MAX_DISCOVERY_BYTES, MCP_MAX_TOOL_SCHEMA_BYTES)', () => {
  const discovery = (values: Record<string, string | undefined>) => load(values).mcp.discovery;

  it('defaults to 500 tools, 8 MiB for the list and 64 KiB for one schema', () => {
    expect(discovery({})).toEqual({ maxTools: 500, maxBytes: 8_388_608, maxSchemaBytes: 65_536 });
  });

  it('reads each bound from its own variable, spaces around the number ignored', () => {
    expect(discovery({
      MCP_MAX_TOOLS_PER_SERVER: '1200',
      MCP_MAX_DISCOVERY_BYTES: '16777216',
      MCP_MAX_TOOL_SCHEMA_BYTES: ' 131072 ',
    })).toEqual({ maxTools: 1200, maxBytes: 16_777_216, maxSchemaBytes: 131_072 });
    expect(discovery({ MCP_MAX_TOOLS_PER_SERVER: '50' })).toEqual({ maxTools: 50, maxBytes: 8_388_608, maxSchemaBytes: 65_536 });
    expect(discovery({ MCP_MAX_TOOL_SCHEMA_BYTES: '4096' })).toEqual({ maxTools: 500, maxBytes: 8_388_608, maxSchemaBytes: 4096 });
  });

  it('keeps a value on the floor and raises one under it (1 tool, 64 KiB of list, 1 KiB of schema)', () => {
    expect(discovery({ MCP_MAX_TOOLS_PER_SERVER: '1' }).maxTools).toBe(1);
    expect(discovery({ MCP_MAX_DISCOVERY_BYTES: '65536' }).maxBytes).toBe(65_536);
    expect(discovery({ MCP_MAX_DISCOVERY_BYTES: '65535' }).maxBytes).toBe(65_536);
    expect(discovery({ MCP_MAX_DISCOVERY_BYTES: '65537' }).maxBytes).toBe(65_537);
    expect(discovery({ MCP_MAX_DISCOVERY_BYTES: '10' }).maxBytes).toBe(65_536);
    expect(discovery({ MCP_MAX_TOOL_SCHEMA_BYTES: '1024' }).maxSchemaBytes).toBe(1024);
    expect(discovery({ MCP_MAX_TOOL_SCHEMA_BYTES: '1023' }).maxSchemaBytes).toBe(1024);
    expect(discovery({ MCP_MAX_TOOL_SCHEMA_BYTES: '1025' }).maxSchemaBytes).toBe(1025);
    expect(discovery({ MCP_MAX_TOOL_SCHEMA_BYTES: '7' }).maxSchemaBytes).toBe(1024);
  });

  // A bound of 0 or NaN would refuse every tool (or, read the other way, remove the bound): all of these are unset.
  it.each(UNUSABLE_NUMBERS)('takes every default for %j', (value) => {
    expect(discovery({
      MCP_MAX_TOOLS_PER_SERVER: value,
      MCP_MAX_DISCOVERY_BYTES: value,
      MCP_MAX_TOOL_SCHEMA_BYTES: value,
    })).toEqual({ maxTools: 500, maxBytes: 8_388_608, maxSchemaBytes: 65_536 });
  });

  it('does not read a value the way parseInt would', () => {
    // parseInt reads '1e5' as 1 and '64k' as 64: a bound of one tool, or of 64 bytes.
    expect(parseInt('1e5', 10)).toBe(1);
    expect(parseInt('64k', 10)).toBe(64);
    expect(discovery({ MCP_MAX_TOOLS_PER_SERVER: '1e5' }).maxTools).toBe(500);
    expect(discovery({ MCP_MAX_TOOL_SCHEMA_BYTES: '64k' }).maxSchemaBytes).toBe(65_536);
  });

  it('is set independently of the other bounds', () => {
    expect(discovery({ MCP_MAX_TOOLS_PER_SERVER: 'many', MCP_MAX_DISCOVERY_BYTES: '2097152' }))
      .toEqual({ maxTools: 500, maxBytes: 2_097_152, maxSchemaBytes: 65_536 });
  });
});

describe('the default call rate (MCP_DEFAULT_CALL_RATE_LIMIT_PER_MINUTE)', () => {
  const rate = (value: string | undefined) => load({ MCP_DEFAULT_CALL_RATE_LIMIT_PER_MINUTE: value }).mcp.defaultCallRateLimitPerMinute;

  it('is 1200 calls per minute when unset', () => {
    expect(load({}).mcp.defaultCallRateLimitPerMinute).toBe(1200);
  });

  it('reads a whole number, spaces ignored', () => {
    expect(rate('60')).toBe(60);
    expect(rate(' 30 ')).toBe(30);
    expect(rate('1')).toBe(1);
    expect(rate('5000')).toBe(5000);
  });

  it('is switched off by 0 and by nothing else', () => {
    expect(rate('0')).toBe(0);
    expect(rate('00')).toBe(0);
    // Not by a blank, a negative number or text: a protection is not removed by a slip.
    for (const value of ['', '   ', '-1', '-0', 'off', 'false', 'none']) {
      expect(rate(value), JSON.stringify(value)).toBe(1200);
    }
  });

  it('stops at 1,000,000, the most a rule of a server may allow', () => {
    expect(rate('999999')).toBe(999_999);
    expect(rate('1000000')).toBe(1_000_000);
    expect(rate('1000001')).toBe(1_000_000);
    expect(rate('90000000000')).toBe(1_000_000);
  });

  it.each(['1e3', '12.5', '1,200', '+5', '60/min', '60s', '99999999999999999999'])('takes the default for %j', (value) => {
    expect(rate(value)).toBe(1200);
  });

  it('does not read a value the way parseInt would', () => {
    // parseInt reads '1e3' as 1: one call a minute for every caller.
    expect(parseInt('1e3', 10)).toBe(1);
    expect(rate('1e3')).toBe(1200);
  });

  it('is its own setting, apart from the public endpoint rates', () => {
    const cfg = load({ MCP_PUBLIC_RATE_LIMIT_PER_MINUTE: '10', MCP_DEFAULT_CALL_RATE_LIMIT_PER_MINUTE: '77' });
    expect(cfg.mcp.defaultCallRateLimitPerMinute).toBe(77);
    expect(cfg.mcp.public.rateLimitPerMinute).toBe(10);
    expect(load({ MCP_PUBLIC_RATE_LIMIT_PER_MINUTE: '0' }).mcp.defaultCallRateLimitPerMinute).toBe(1200);
  });
});

describe('the stdio package controls', () => {
  const stdio = (values: Record<string, string | undefined>) => load(values).mcp.stdio;

  describe('the package allow-list (MCP_STDIO_PACKAGE_ALLOWLIST)', () => {
    const allowlist = (value: string | undefined) => stdio({ MCP_STDIO_PACKAGE_ALLOWLIST: value }).packageAllowlist;

    it('is empty, which restricts nothing, when unset', () => {
      expect(allowlist(undefined)).toEqual([]);
    });

    it('reads names and patterns as written, trimmed', () => {
      expect(allowlist('@modelcontextprotocol/*, mcp-server-fetch ,@acme/tools,mcp-*'))
        .toEqual(['@modelcontextprotocol/*', 'mcp-server-fetch', '@acme/tools', 'mcp-*']);
      expect(allowlist('mcp-server-fetch')).toEqual(['mcp-server-fetch']);
    });

    it('keeps the case it is given and the order, and drops blank entries and repeats', () => {
      expect(allowlist(' ,@Scope/*,, b-pkg , @Scope/*,,')).toEqual(['@Scope/*', 'b-pkg']);
    });

    it.each(['', '   ', ',', ' , ,, '])('is empty for %j', (value) => {
      expect(allowlist(value)).toEqual([]);
    });

    it('never drops an entry for its shape, so a mistyped list still restricts', () => {
      // An entry that matches nothing is harmless; a dropped one could leave the list empty, which allows everything.
      expect(allowlist('@@bad/**, Not A Package')).toEqual(['@@bad/**', 'Not A Package']);
    });

    it('does not depend on whether the runner is on', () => {
      expect(stdio({ MCP_STDIO_ENABLED: 'false', MCP_STDIO_PACKAGE_ALLOWLIST: 'a' }).packageAllowlist).toEqual(['a']);
      expect(stdio({ DEPLOYMENT_MODE: 'saas', MCP_STDIO_PACKAGE_ALLOWLIST: 'a' }).packageAllowlist).toEqual(['a']);
    });
  });

  describe('the forced package sources (MCP_STDIO_NPM_REGISTRY, MCP_STDIO_PYTHON_INDEX_URL)', () => {
    it('are empty, which locks nothing, when unset or blank, with no error', () => {
      for (const value of [undefined, '', '   ']) {
        const cfg = load({ MCP_STDIO_NPM_REGISTRY: value, MCP_STDIO_PYTHON_INDEX_URL: value });
        expect(cfg.mcp.stdio, JSON.stringify(value)).toMatchObject({ npmRegistry: '', pythonIndexUrl: '' });
        expect(cfg.settings.errors, JSON.stringify(value)).toEqual([]);
      }
    });

    it('keep an http(s) address as written, trimmed', () => {
      const cfg = load({
        MCP_STDIO_NPM_REGISTRY: ' https://registry.example.com/npm/ ',
        MCP_STDIO_PYTHON_INDEX_URL: 'http://mirror.internal:8080/simple',
      });
      expect(cfg.mcp.stdio).toMatchObject({
        npmRegistry: 'https://registry.example.com/npm/',
        pythonIndexUrl: 'http://mirror.internal:8080/simple',
      });
      expect(cfg.settings.errors).toEqual([]);
    });

    it('keep an address with credentials as written (the operator chose it) and never repeat it in a message', () => {
      const secretUrl = 'https://build-user:s3cr3t-token@registry.example.com/simple';
      const cfg = load({ MCP_STDIO_PYTHON_INDEX_URL: secretUrl, MCP_STDIO_NPM_REGISTRY: 'ftp://s3cr3t-token@host/' });
      expect(cfg.mcp.stdio.pythonIndexUrl).toBe(secretUrl);
      expect(JSON.stringify(cfg.settings)).not.toContain('s3cr3t-token');
    });

    it.each([
      'registry.example.com',
      'ftp://registry.example.com/',
      'file:///srv/registry',
      'javascript:alert(1)',
      'https://',
      'not a url',
      '/srv/registry',
    ])('do not lock to %j: they stay empty and are reported', (value) => {
      const cfg = load({ MCP_STDIO_NPM_REGISTRY: value, MCP_STDIO_PYTHON_INDEX_URL: value });
      expect(cfg.mcp.stdio).toMatchObject({ npmRegistry: '', pythonIndexUrl: '' });
      expect(cfg.settings.errors.map((error) => error.key).sort()).toEqual(['MCP_STDIO_NPM_REGISTRY', 'MCP_STDIO_PYTHON_INDEX_URL']);
      for (const error of cfg.settings.errors) {
        expect(error.message).toContain('not an http or https address');
        expect(error.alwaysFatal).toBeUndefined();
      }
      // The report reaches validateConfig, and a production start-up refuses it; other environments only report it.
      expect(validateConfig(cfg).map((error) => error.key)).toEqual(expect.arrayContaining(['MCP_STDIO_NPM_REGISTRY', 'MCP_STDIO_PYTHON_INDEX_URL']));
      expect(configRefusesToStart({ ...cfg, nodeEnv: 'production' }, cfg.settings.errors)).toBe(true);
      expect(configRefusesToStart({ ...cfg, nodeEnv: 'development' }, cfg.settings.errors)).toBe(false);
    });

    it('are read independently of each other', () => {
      const cfg = load({ MCP_STDIO_NPM_REGISTRY: 'https://registry.example.com/', MCP_STDIO_PYTHON_INDEX_URL: 'nonsense' });
      expect(cfg.mcp.stdio).toMatchObject({ npmRegistry: 'https://registry.example.com/', pythonIndexUrl: '' });
      expect(cfg.settings.errors.map((error) => error.key)).toEqual(['MCP_STDIO_PYTHON_INDEX_URL']);
    });
  });

  describe.each([
    ['MCP_STDIO_ENFORCE_PIN_AT_RUN', 'enforcePinAtRun'],
    ['MCP_STDIO_ISOLATE_HOME', 'isolateHome'],
  ] as const)('the switch %s', (name, field) => {
    const value = (raw: string | undefined) => stdio({ [name]: raw })[field];

    it('is on when unset or blank', () => {
      for (const raw of [undefined, '', '   ']) expect(value(raw), JSON.stringify(raw)).toBe(true);
    });

    it('is off for false, 0, no and off, in any case, spaces ignored', () => {
      for (const raw of ['false', '0', 'no', 'off', 'FALSE', 'Off', ' no ', 'NO']) expect(value(raw), raw).toBe(false);
    });

    it('stays on for any other value, so a slip never turns a protection off', () => {
      for (const raw of ['true', '1', 'yes', 'on', 'TRUE', 'enabled', 'maybe', 'offf', 'nope']) expect(value(raw), raw).toBe(true);
    });

    it('does not depend on the runner switch or the deployment mode', () => {
      expect(stdio({ DEPLOYMENT_MODE: 'saas' })[field]).toBe(true);
      expect(stdio({ MCP_STDIO_ENABLED: 'false' })[field]).toBe(true);
      expect(stdio({ MCP_STDIO_ENABLED: 'true', [name]: 'off' })[field]).toBe(false);
    });
  });

  it('keeps the two switches apart from each other', () => {
    expect(stdio({ MCP_STDIO_ENFORCE_PIN_AT_RUN: 'false' })).toMatchObject({ enforcePinAtRun: false, isolateHome: true });
    expect(stdio({ MCP_STDIO_ISOLATE_HOME: 'false' })).toMatchObject({ enforcePinAtRun: true, isolateHome: false });
  });
});

describe('the shared-resource decision during an access-engine outage (AUTHZ_SHARED_RESOURCE_ON_OUTAGE)', () => {
  const outage = (value: string | undefined) => load({ AUTHZ_SHARED_RESOURCE_ON_OUTAGE: value });

  it('keeps open resources open, as before, when unset or blank', () => {
    for (const value of [undefined, '', '   ']) {
      const cfg = outage(value);
      expect(cfg.iam.sharedResourceOnOutage, JSON.stringify(value)).toBe('open');
      expect(cfg.settings.errors, JSON.stringify(value)).toEqual([]);
      expect(cfg.settings.notices, JSON.stringify(value)).toEqual([]);
    }
  });

  it('reads open and closed', () => {
    expect(outage('open').iam.sharedResourceOnOutage).toBe('open');
    expect(outage('closed').iam.sharedResourceOnOutage).toBe('closed');
    expect(outage('closed').settings).toEqual({ errors: [], notices: [] });
  });

  it('reads another spelling of a valid value and says so in a notice', () => {
    for (const value of ['CLOSED', ' Closed ', 'Closed']) {
      const cfg = outage(value);
      expect(cfg.iam.sharedResourceOnOutage, value).toBe('closed');
      expect(cfg.settings.errors, value).toEqual([]);
      expect(cfg.settings.notices.join(' '), value).toContain('AUTHZ_SHARED_RESOURCE_ON_OUTAGE');
    }
    expect(outage('OPEN').iam.sharedResourceOnOutage).toBe('open');
  });

  // A check that gets stricter or looser must not do it by typo: a value that is neither is refused at start-up in
  // every environment, and code that skips the start-up check reads the strict one.
  it.each(['close', 'deny', 'allow', 'true', '1', 'false', 'open,closed', 'fail-closed'])('refuses %j and reads closed', (value) => {
    const cfg = outage(value);
    expect(cfg.iam.sharedResourceOnOutage).toBe('closed');
    expect(cfg.settings.errors).toHaveLength(1);
    expect(cfg.settings.errors[0]).toMatchObject({ key: 'AUTHZ_SHARED_RESOURCE_ON_OUTAGE', alwaysFatal: true });
    expect(cfg.settings.errors[0].message).toContain('open, closed');
    expect(configRefusesToStart({ ...cfg, nodeEnv: 'development' }, validateConfig(cfg))).toBe(true);
  });

  it('is its own setting, apart from the other iam switches', () => {
    const cfg = load({ AUTHZ_SHARED_RESOURCE_ON_OUTAGE: 'closed', AUTHZ_STRICT_REGISTRATION: '1' });
    expect(cfg.iam).toEqual({ validateRequests: false, strictRegistration: true, sharedResourceOnOutage: 'closed' });
    expect(load({ AUTHZ_STRICT_REGISTRATION: '1' }).iam.sharedResourceOnOutage).toBe('open');
  });
});

describe('the previous provider encryption secrets (PROVIDER_ENCRYPTION_SECRET_PREVIOUS)', () => {
  const OLD_A = 'old-provider-secret-aaaaaaaaaaaaaaaaaaaa';
  const OLD_B = 'old-provider-secret-bbbbbbbbbbbbbbbbbbbb';
  const previous = (value: string | undefined) => load({ PROVIDER_ENCRYPTION_SECRET_PREVIOUS: value }).auth.providerEncryptionSecretPrevious;

  it('is an empty list when unset or blank', () => {
    for (const value of [undefined, '', '   ', ' , ,, ']) expect(previous(value), JSON.stringify(value)).toEqual([]);
  });

  it('reads one secret or a comma separated list, trimmed, in the order given', () => {
    expect(previous(OLD_A)).toEqual([OLD_A]);
    expect(previous(` ${OLD_A} , ${OLD_B} `)).toEqual([OLD_A, OLD_B]);
    expect(previous(`${OLD_B},${OLD_A}`)).toEqual([OLD_B, OLD_A]);
  });

  it('drops blank entries and repeats, keeps case and inner spaces', () => {
    expect(previous(`${OLD_A},,${OLD_B},${OLD_A}, `)).toEqual([OLD_A, OLD_B]);
    expect(previous('Mixed Case Secret With Spaces 1234567')).toEqual(['Mixed Case Secret With Spaces 1234567']);
  });

  it('leaves the current secret alone and is not subject to its rules', () => {
    const current = 'current-provider-secret-cccccccccccccc';
    const cfg = load({
      JWT_SECRET: 'j'.repeat(40),
      PROVIDER_ENCRYPTION_SECRET: current,
      PROVIDER_ENCRYPTION_SECRET_PREVIOUS: 'short-old-secret',
    });
    expect(cfg.auth.providerEncryptionSecret).toBe(current);
    expect(cfg.auth.providerEncryptionSecretPrevious).toEqual(['short-old-secret']);
    // A previous secret only opens old data, so its length and its likeness to another secret are not checked.
    expect(validateConfig(cfg).map((error) => error.key)).not.toContain('PROVIDER_ENCRYPTION_SECRET_PREVIOUS');
    expect(validateConfig(cfg).map((error) => error.key)).not.toContain('PROVIDER_ENCRYPTION_SECRET');
  });

  it('never ends up in a configuration error or notice', () => {
    const cfg = load({ PROVIDER_ENCRYPTION_SECRET_PREVIOUS: OLD_A, MCP_STDIO_NPM_REGISTRY: 'nonsense' });
    expect(cfg.settings.errors.length).toBeGreaterThan(0);
    expect(JSON.stringify(cfg.settings)).not.toContain(OLD_A);
    expect(JSON.stringify(validateConfig(cfg))).not.toContain(OLD_A);
  });
});
