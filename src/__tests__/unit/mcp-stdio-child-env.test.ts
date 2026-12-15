/**
 * What a stdio MCP subprocess inherits from the gateway (OWASP MCP Top 10:
 * MCP01 secret exposure, MCP04 supply chain).
 *
 * A subprocess is a process of the gateway's host, so the one boundary the
 * runner draws is its environment: an explicit allow-list copied from the
 * gateway's own environment, the server's own settings on top, and the install
 * guards last. These tests pin that set through the real runner (the child is
 * started by a mocked `spawn`, and once by a real node process that reports the
 * environment it received), so widening it is a deliberate change to this file,
 * and pin the once-per-process notice a self-hosted deployment logs.
 */

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as config from '@/lib/core/config';
import type { IMcpStdioConfig } from '@/lib/database';

const hoisted = vi.hoisted(() => ({
  spawn: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock('node:child_process', () => ({ spawn: hoisted.spawn }));

vi.mock('@/lib/core/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/core/logger')>();
  return {
    ...actual,
    createLogger: (scope: string) => {
      const real = actual.createLogger(scope);
      if (scope !== 'mcp-stdio-runner') return real;
      return new Proxy(real, {
        get: (target, prop) => {
          if (prop === 'info') return hoisted.info;
          if (prop === 'warn') return hoisted.warn;
          return Reflect.get(target, prop);
        },
      });
    },
  };
});

import {
  __resetStdioWarningForTests,
  isStdioRunnerEnabled,
  stdioCallTool,
} from '@/lib/services/mcp/stdioRunner';

type SpawnFn = typeof import('node:child_process').spawn;

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  kill = vi.fn(() => {
    this.exitCode = 0;
    return true;
  });
  die(code = 1) {
    this.exitCode = code;
    this.emit('exit', code);
  }
}

const CONFIG: IMcpStdioConfig = {
  runtime: 'npx',
  packageName: '@acme/mcp-server@1.2.3',
  executionMode: 'subprocess',
};

/** Everything the runner forwards by name (plumbing, egress, package sources). */
const FORWARDED_BY_NAME: Record<string, string> = {
  PATH: '/usr/local/bin:/usr/bin',
  HOME: '/home/gateway',
  USERPROFILE: 'C:\\Users\\gateway',
  TMPDIR: '/var/tmp',
  TEMP: 'C:\\Temp',
  TMP: 'C:\\Tmp',
  SystemRoot: 'C:\\Windows',
  windir: 'C:\\Windows',
  ProgramFiles: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)',
  ProgramData: 'C:\\ProgramData',
  APPDATA: 'C:\\Users\\gateway\\AppData\\Roaming',
  LOCALAPPDATA: 'C:\\Users\\gateway\\AppData\\Local',
  COMSPEC: 'C:\\Windows\\System32\\cmd.exe',
  PATHEXT: '.COM;.EXE',
  LANG: 'en_US.UTF-8',
  LC_ALL: 'en_US.UTF-8',
  LC_CTYPE: 'UTF-8',
  SHELL: '/bin/sh',
  HTTP_PROXY: 'http://proxyuser:proxypass@proxy.corp.example:3128',
  http_proxy: 'http://proxyuser:proxypass@proxy.corp.example:3128',
  HTTPS_PROXY: 'http://proxyuser:proxypass@proxy.corp.example:3128',
  https_proxy: 'http://proxyuser:proxypass@proxy.corp.example:3128',
  NO_PROXY: 'localhost,.corp.example',
  no_proxy: 'localhost,.corp.example',
  PIP_INDEX_URL: 'https://mirror.corp.example/simple',
  PIP_EXTRA_INDEX_URL: 'https://mirror2.corp.example/simple',
  PIP_TRUSTED_HOST: 'mirror.corp.example',
  NPM_CONFIG_REGISTRY: 'https://registry.corp.example/',
  NPM_CONFIG_CACHE: '/var/cache/npm',
  UV_INDEX_URL: 'https://mirror.corp.example/simple',
  UV_CACHE_DIR: '/var/cache/uv',
};

/** What the gateway's environment also holds, and a subprocess must never see. */
const WITHHELD: Record<string, string> = {
  JWT_SECRET: 'withheld-jwt-0123456789abcdef0123456789abcdef',
  PROVIDER_ENCRYPTION_SECRET: 'withheld-provider-key-0123456789abcdef01234567',
  MONGODB_URI: 'mongodb://admin:withheld-db-password@db.internal:27017/console',
  DATABASE_URL: 'postgres://admin:withheld-pg-password@pg.internal:5432/console',
  REDIS_URL: 'redis://:withheld-redis-password@redis.internal:6379',
  SMTP_PASS: 'withheld-smtp-password',
  OPENAI_API_KEY: 'sk-withheld-openai-0123456789',
  ANTHROPIC_API_KEY: 'sk-ant-withheld-0123456789',
  AWS_ACCESS_KEY_ID: 'AKIAWITHHELD0123456789',
  AWS_SECRET_ACCESS_KEY: 'withheld-aws-secret-0123456789',
  GITHUB_TOKEN: 'ghp_withheld0123456789',
  NPM_TOKEN: 'npm_withheld0123456789',
  NODE_OPTIONS: '--require /opt/withheld.js',
  LD_PRELOAD: '/opt/withheld.so',
  PYTHONPATH: '/opt/withheld-python',
  // Names that look like allow-listed ones but are not.
  HOMEPATH: '\\Users\\withheld',
  PIP_CONFIG_FILE: '/etc/withheld-pip.conf',
  ALL_PROXY: 'socks5://withheld.corp.example:1080',
  npm_config_registry: 'https://withheld.example/',
};

const GUARDS_AND_DEFAULTS = ['NODE_ENV', 'NO_COLOR', 'UV_NO_BUILD', 'npm_config_ignore_scripts', 'npm_config_yes'];

const originalEnv = process.env;

function setHostEnv(extra: Record<string, string> = {}, base: Record<string, string> = { ...FORWARDED_BY_NAME, ...WITHHELD }) {
  process.env = { ...base, NODE_ENV: 'production', ...extra } as NodeJS.ProcessEnv;
}

function useSettings(values: Record<string, string> = {}) {
  config.setConfigSource({ name: 'test', get: (key) => values[key] });
}

/** Start a call, return the environment `spawn` was given and let the call end. */
async function spawnedEnv(stdio: IMcpStdioConfig = CONFIG): Promise<NodeJS.ProcessEnv> {
  const children: FakeChild[] = [];
  hoisted.spawn.mockImplementation(() => {
    const child = new FakeChild();
    children.push(child);
    return child;
  });
  const call = stdioCallTool(stdio, 'tool', {}).catch((error: Error) => error);
  expect(children).toHaveLength(1);
  const options = hoisted.spawn.mock.calls[0][2] as { env: NodeJS.ProcessEnv; shell: boolean };
  expect(options.shell).toBe(false);
  children[0].die();
  await call;
  return options.env;
}

/**
 * What npm makes of an environment: every `npm_config_*` variable counts,
 * whatever the case of its name, and when several spell the same setting the
 * last one in the environment wins (the rule of npm's own config loader).
 */
function npmSettingsFromEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const settings: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (!/^npm_config_/i.test(name) || value === undefined || value === '') continue;
    settings[name.slice('npm_config_'.length).replace(/(?!^)_/g, '-').toLowerCase()] = value;
  }
  return settings;
}

beforeEach(() => {
  hoisted.spawn.mockReset();
  hoisted.info.mockClear();
  hoisted.warn.mockClear();
  __resetStdioWarningForTests();
  // The home and caches of the gateway user pass through as configured when MCP_STDIO_ISOLATE_HOME is off; what a
  // process gets while it is on (the default) is pinned in `p2-mcp-stdio-child-env-controls.test.ts`.
  useSettings({ DEPLOYMENT_MODE: 'onprem', MCP_STDIO_ISOLATE_HOME: 'false' });
  setHostEnv();
});

afterEach(() => {
  process.env = originalEnv;
  config.setConfigSource({ name: 'test', get: () => undefined });
});

describe('the environment a stdio subprocess gets from the gateway', () => {
  it('passes on the plumbing, egress and package-source settings exactly as configured', async () => {
    const env = await spawnedEnv();
    for (const [name, value] of Object.entries(FORWARDED_BY_NAME)) {
      expect(env[name], name).toBe(value);
    }
    expect(env.NODE_ENV).toBe('production');
  });

  it('passes on nothing else: no platform secret, no cloud or model credential', async () => {
    const env = await spawnedEnv();
    for (const name of Object.keys(WITHHELD)) {
      expect(env, name).not.toHaveProperty(name);
    }
    // Not even under another name.
    const everyValue = Object.values(env).join('\n');
    for (const [name, value] of Object.entries(WITHHELD)) {
      expect(everyValue.includes(value), name).toBe(false);
    }
  });

  it('pins the exact set of names', async () => {
    const env = await spawnedEnv();
    expect(Object.keys(env).sort()).toEqual(
      [...Object.keys(FORWARDED_BY_NAME), ...GUARDS_AND_DEFAULTS].sort(),
    );
  });

  it('does not pass on a variable of a name outside the list, whatever its value looks like', async () => {
    setHostEnv({ MY_SERVICE_PASSWORD: 'hunter2', CRM_API_KEY: 'crm-key', NEW_PLATFORM_SETTING: 'x' });
    const env = await spawnedEnv();
    expect(env).not.toHaveProperty('MY_SERVICE_PASSWORD');
    expect(env).not.toHaveProperty('CRM_API_KEY');
    expect(env).not.toHaveProperty('NEW_PLATFORM_SETTING');
  });

  it('adds the server\'s own environment on top, which may replace a passed-on name', async () => {
    const env = await spawnedEnv({
      ...CONFIG,
      env: { ACME_TOKEN: 'acme-token-value', PATH: '/server/own/path' },
    });
    expect(env.ACME_TOKEN).toBe('acme-token-value');
    expect(env.PATH).toBe('/server/own/path');
    expect(env.HOME).toBe(FORWARDED_BY_NAME.HOME);
    expect(env).not.toHaveProperty('JWT_SECRET');
  });

  it('starts the package after a literal -- without a shell', async () => {
    await spawnedEnv();
    const [command, args] = hoisted.spawn.mock.calls[0] as [string, string[]];
    expect(command).toBe('npx');
    expect(args).toEqual(['-y', '--', '@acme/mcp-server@1.2.3']);
  });
});

describe('the install guards and the other forced settings', () => {
  it('are set to their own values', async () => {
    const env = await spawnedEnv();
    expect(env.npm_config_ignore_scripts).toBe('true');
    expect(env.UV_NO_BUILD).toBe('1');
    expect(npmSettingsFromEnv(env)['ignore-scripts']).toBe('true');
  });

  it('hold when the gateway\'s own environment sets them differently', async () => {
    setHostEnv({
      NPM_CONFIG_IGNORE_SCRIPTS: 'false',
      UV_NO_BUILD: '0',
    });
    const env = await spawnedEnv();
    expect(env.UV_NO_BUILD).toBe('1');
    expect(npmSettingsFromEnv(env)['ignore-scripts']).toBe('true');
  });

  it('hold when the server\'s own environment sets them differently', async () => {
    const env = await spawnedEnv({
      ...CONFIG,
      env: { npm_config_ignore_scripts: 'false', UV_NO_BUILD: '0' },
    });
    expect(env.npm_config_ignore_scripts).toBe('true');
    expect(env.UV_NO_BUILD).toBe('1');
  });

  it.each([
    ['an upper-case spelling', { NPM_CONFIG_IGNORE_SCRIPTS: 'false' }],
    ['a hyphenated spelling', { 'npm_config_ignore-scripts': 'false' }],
    ['an upper-case spelling listed after the exact one', { npm_config_ignore_scripts: 'false', NPM_CONFIG_IGNORE_SCRIPTS: 'false' }],
    ['a hyphenated spelling listed after the exact one', { npm_config_ignore_scripts: 'false', 'NPM_CONFIG_IGNORE-SCRIPTS': 'false' }],
  ])('hold against %s of the npm guard in the server\'s environment', async (_label, tenantEnv) => {
    const env = await spawnedEnv({ ...CONFIG, env: tenantEnv });
    expect(npmSettingsFromEnv(env)['ignore-scripts']).toBe('true');
  });

  it.each([
    ['a lower-case spelling', { uv_no_build: '0' }],
    ['the exact name listed first and a lower-case spelling after it', { UV_NO_BUILD: '0', uv_no_build: '0' }],
  ])('hold against %s of the uv guard in the server\'s environment', async (_label, tenantEnv) => {
    const env = await spawnedEnv({ ...CONFIG, env: tenantEnv });
    const spellings = Object.keys(env).filter((name) => name.toLowerCase() === 'uv_no_build');
    expect(spellings.length).toBeGreaterThan(0);
    for (const name of spellings) expect(env[name], name).toBe('1');
  });

  it('leave no other spelling of a forced name in the environment', async () => {
    setHostEnv({ NPM_CONFIG_IGNORE_SCRIPTS: 'false', 'NPM_CONFIG_IGNORE-SCRIPTS': 'false', UV_NO_BUILD: '0' });
    const env = await spawnedEnv({
      ...CONFIG,
      env: { NPM_CONFIG_YES: 'false', 'npm_config_ignore-scripts': 'false', uv_no_build: '0', no_color: '0', ACME_TOKEN: 'kept' },
    });
    const forced: Record<string, string> = { npm_config_yes: 'true', npm_config_ignore_scripts: 'true', UV_NO_BUILD: '1', NO_COLOR: '1' };
    for (const [name, value] of Object.entries(forced)) {
      const spellings = Object.keys(env).filter((key) => key.toLowerCase().replace(/-/g, '_') === name.toLowerCase());
      expect(spellings, name).toEqual([name]);
      expect(env[name], name).toBe(value);
    }
    // Unrelated settings of the server are untouched.
    expect(env.ACME_TOKEN).toBe('kept');
  });

  it('hold against a spelling of the prompt and colour settings in the server\'s environment', async () => {
    const env = await spawnedEnv({
      ...CONFIG,
      env: { npm_config_yes: 'false', NPM_CONFIG_YES: 'false' },
    });
    expect(npmSettingsFromEnv(env).yes).toBe('true');
    expect(env.NO_COLOR).toBe('1');
  });
});

describe('a real child process', () => {
  const PROBE = `
    const readline = require('node:readline');
    const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
    readline.createInterface({ input: process.stdin }).on('line', (line) => {
      const message = JSON.parse(line);
      if (message.method === 'initialize') {
        send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'env-probe', version: '0' } } });
      } else if (message.method === 'tools/call') {
        send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify(process.env) }] } });
      }
    });
  `;

  let actualSpawn: SpawnFn;

  beforeAll(async () => {
    actualSpawn = (await vi.importActual<typeof import('node:child_process')>('node:child_process')).spawn;
  });

  afterAll(() => {
    hoisted.spawn.mockReset();
  });

  it('sees the passed-on names, the guards and none of the gateway\'s secrets', async () => {
    hoisted.spawn.mockImplementation((_command: string, _args: string[], options: object) =>
      actualSpawn(process.execPath, ['-e', PROBE], options));

    const seen = await stdioCallTool(
      { ...CONFIG, env: { ACME_TOKEN: 'acme-token-value' } },
      'report_environment',
      {},
    ) as Record<string, string>;

    expect(seen.ACME_TOKEN).toBe('acme-token-value');
    expect(seen.HOME).toBe(FORWARDED_BY_NAME.HOME);
    expect(seen.HTTPS_PROXY).toBe(FORWARDED_BY_NAME.HTTPS_PROXY);
    expect(seen.npm_config_ignore_scripts).toBe('true');
    expect(seen.UV_NO_BUILD).toBe('1');
    for (const [name, value] of Object.entries(WITHHELD)) {
      expect(seen, name).not.toHaveProperty(name);
      expect(JSON.stringify(seen).includes(value), name).toBe(false);
    }
  });
});

describe('the notice a self-hosted deployment logs', () => {
  it('is one info line per process, once the runner is on', () => {
    expect(isStdioRunnerEnabled()).toBe(true);
    expect(isStdioRunnerEnabled()).toBe(true);
    expect(hoisted.info).toHaveBeenCalledTimes(1);
    const text = String(hoisted.info.mock.calls[0][0]);
    expect(text).toContain('MCP_STDIO_ENABLED=false');
    expect(text).toContain('admin-level MCP permission');
    expect(hoisted.warn).not.toHaveBeenCalled();
  });

  it('is not logged when the runner is turned off', () => {
    useSettings({ DEPLOYMENT_MODE: 'onprem', MCP_STDIO_ENABLED: 'false' });
    expect(isStdioRunnerEnabled()).toBe(false);
    expect(hoisted.info).not.toHaveBeenCalled();
    expect(hoisted.warn).not.toHaveBeenCalled();
  });

  it('is not the hosted deployment\'s warning: a hosted deployment that turned it on warns instead', () => {
    useSettings({ DEPLOYMENT_MODE: 'saas', MCP_STDIO_ENABLED: 'true' });
    expect(isStdioRunnerEnabled()).toBe(true);
    expect(hoisted.warn).toHaveBeenCalledTimes(1);
    expect(hoisted.info).not.toHaveBeenCalled();
  });

  it('keeps the default: on for a self-hosted deployment, with no setting', () => {
    useSettings({ DEPLOYMENT_MODE: 'onprem' });
    expect(config.getConfig().mcp.stdio.enabled).toBe(true);
    useSettings({ DEPLOYMENT_MODE: 'saas' });
    expect(config.getConfig().mcp.stdio.enabled).toBe(false);
  });
});
