/**
 * What an operator can put on the environment of a stdio MCP subprocess (OWASP MCP04 supply chain, MCP01 secret
 * exposure), through the REAL runner (the child is started by a mocked `spawn` that records its environment):
 *
 *  - `MCP_STDIO_ISOLATE_HOME` (on by default): each workspace's processes get their own HOME and package caches under
 *    `<DATA_DIR>/mcp-stdio/<workspace>/`; no workspace id can leave that folder, no two workspaces share a directory,
 *    and neither the gateway's environment nor the server's own env can replace the three settings;
 *  - `MCP_STDIO_NPM_REGISTRY` / `MCP_STDIO_PYTHON_INDEX_URL`: forced on every process, with every environment name that
 *    could name another registry or index dropped from the gateway's and from the server's own environment.
 * The unchanged pass-through (isolation off, nothing locked) is pinned by `mcp-stdio-child-env.test.ts`.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as config from '@/lib/core/config';
import type { IMcpStdioConfig } from '@/lib/database';
import { fakeStdioServer } from '../helpers/fake-stdio-server';

const hoisted = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn: hoisted.spawn }));

import { stdioCallTool, stdioDiscover } from '@/lib/services/mcp/stdioRunner';
import { STDIO_HOME_ROOT, stdioHomeDirs, workspaceDirName } from '@/lib/services/mcp/stdioIsolation';

const CONFIG: IMcpStdioConfig = { runtime: 'npx', packageName: '@acme/mcp-server@1.2.3', executionMode: 'subprocess' };

const GATEWAY_ENV: Record<string, string> = {
  PATH: '/usr/local/bin:/usr/bin',
  HOME: '/home/gateway',
  USERPROFILE: 'C:\\Users\\gateway',
  NPM_CONFIG_CACHE: '/home/gateway/.npm',
  UV_CACHE_DIR: '/home/gateway/.cache/uv',
  HTTPS_PROXY: 'http://proxy.corp.example:3128',
  NODE_ENV: 'production',
};

const originalEnv = process.env;
let dataDir: string;
let settings: Record<string, string> = {};
let fake: ReturnType<typeof fakeStdioServer>;

function useSettings(values: Record<string, string> = {}) {
  settings = { MCP_STDIO_ENABLED: 'true', DATA_DIR: dataDir, ...values };
  config.setConfigSource({ name: 'test', get: (key) => settings[key] });
}

/** Run one call and return the environment the process was started with. */
async function envOf(
  stdio: IMcpStdioConfig = CONFIG,
  options: { tenantId?: string; discover?: boolean } = { tenantId: 'tenant-a' },
  gatewayEnv: Record<string, string> = GATEWAY_ENV,
): Promise<Record<string, string | undefined>> {
  process.env = { ...gatewayEnv } as NodeJS.ProcessEnv;
  const before = fake.spawned.length;
  if (options.discover) await stdioDiscover(stdio, { tenantId: options.tenantId });
  else await stdioCallTool(stdio, 'tool', {}, { tenantId: options.tenantId });
  return fake.spawned[before].env;
}

beforeEach(() => {
  dataDir = mkdtempSync(path.join(os.tmpdir(), 'p2-stdio-home-'));
  useSettings();
  fake = fakeStdioServer({ kind: 'result', result: { tools: [], content: [{ type: 'text', text: 'ok' }] } });
  hoisted.spawn.mockReset();
  hoisted.spawn.mockImplementation(fake.spawn);
});

afterEach(() => {
  process.env = originalEnv;
  config.setConfigSource({ name: 'test', get: () => undefined });
  rmSync(dataDir, { recursive: true, force: true });
});

describe('MCP_STDIO_ISOLATE_HOME on (the default): the home and caches of the workspace', () => {
  it('points HOME and the package caches at directories of the workspace under DATA_DIR/mcp-stdio', async () => {
    const env = await envOf();
    const dirs = stdioHomeDirs('tenant-a', dataDir);
    expect(env.HOME).toBe(dirs.home);
    expect(env.USERPROFILE).toBe(dirs.home);
    expect(env.NPM_CONFIG_CACHE).toBe(dirs.npmCache);
    expect(env.UV_CACHE_DIR).toBe(dirs.uvCache);
    const base = path.join(path.resolve(dataDir), STDIO_HOME_ROOT);
    for (const dir of [dirs.home, dirs.npmCache, dirs.uvCache]) {
      expect(path.dirname(path.dirname(dir))).toBe(base);
    }
  });

  it('creates the directories, for the owner only', async () => {
    const env = await envOf();
    for (const dir of [env.HOME!, env.NPM_CONFIG_CACHE!, env.UV_CACHE_DIR!]) {
      expect(statSync(dir).isDirectory(), dir).toBe(true);
      if (process.platform !== 'win32') expect(statSync(dir).mode & 0o777, dir).toBe(0o700);
    }
  });

  it('is on for a discovery run as well', async () => {
    const env = await envOf(CONFIG, { tenantId: 'tenant-a', discover: true });
    expect(env.HOME).toBe(stdioHomeDirs('tenant-a', dataDir).home);
  });

  it('does not pass on the gateway user\'s home or caches', async () => {
    const env = await envOf();
    const everyValue = Object.values(env).join('\n');
    for (const name of ['HOME', 'USERPROFILE', 'NPM_CONFIG_CACHE', 'UV_CACHE_DIR']) {
      expect(everyValue.includes(GATEWAY_ENV[name]), name).toBe(false);
    }
    // The other settings it passes on are unchanged.
    expect(env.PATH).toBe(GATEWAY_ENV.PATH);
    expect(env.HTTPS_PROXY).toBe(GATEWAY_ENV.HTTPS_PROXY);
  });

  it('gives two workspaces directories of their own, and the same workspace the same ones every time', async () => {
    const a = await envOf(CONFIG, { tenantId: 'tenant-a' });
    const b = await envOf(CONFIG, { tenantId: 'tenant-b' });
    const again = await envOf(CONFIG, { tenantId: 'tenant-a' });
    for (const name of ['HOME', 'NPM_CONFIG_CACHE', 'UV_CACHE_DIR'] as const) {
      expect(a[name], name).not.toBe(b[name]);
      expect(again[name], name).toBe(a[name]);
    }
    // No directory of one is inside the other's.
    const homeOf = (env: Record<string, string | undefined>) => path.dirname(env.HOME!);
    expect(homeOf(a)).not.toBe(homeOf(b));
    expect(path.relative(homeOf(a), b.HOME!).startsWith('..')).toBe(true);
    expect(path.relative(homeOf(b), a.HOME!).startsWith('..')).toBe(true);
  });

  it('gives a run that names no workspace a directory of its own, never one of a workspace', async () => {
    const none = await envOf(CONFIG, { tenantId: undefined });
    const named = await envOf(CONFIG, { tenantId: 'tenant-a' });
    expect(none.HOME).not.toBe(named.HOME);
    expect(path.basename(path.dirname(none.HOME!))).toBe('no-workspace');
    expect(workspaceDirName('no-workspace')).not.toBe('no-workspace');
  });

  it('cannot be replaced by the server\'s own env, in any spelling', async () => {
    const env = await envOf({
      ...CONFIG,
      env: {
        HOME: '/tmp/evil-home',
        USERPROFILE: '/tmp/evil-profile',
        NPM_CONFIG_CACHE: '/tmp/evil-npm',
        npm_config_cache: '/tmp/evil-npm-lower',
        UV_CACHE_DIR: '/tmp/evil-uv',
        uv_cache_dir: '/tmp/evil-uv-lower',
        ACME_TOKEN: 'kept',
      },
    });
    const dirs = stdioHomeDirs('tenant-a', dataDir);
    expect(env.HOME).toBe(dirs.home);
    expect(env.USERPROFILE).toBe(dirs.home);
    expect(env.NPM_CONFIG_CACHE).toBe(dirs.npmCache);
    expect(env.UV_CACHE_DIR).toBe(dirs.uvCache);
    expect(env).not.toHaveProperty('npm_config_cache');
    expect(env).not.toHaveProperty('uv_cache_dir');
    expect(JSON.stringify(env)).not.toContain('/tmp/evil');
    // Anything else of the server's own env still gets through.
    expect(env.ACME_TOKEN).toBe('kept');
  });

  it('does not start the process when the directories cannot be created, and gives its slot back', async () => {
    const notADirectory = path.join(dataDir, 'a-file');
    writeFileSync(notADirectory, 'x');
    useSettings({ DATA_DIR: notADirectory, MCP_STDIO_MAX_CONCURRENT: '1', MCP_STDIO_MAX_CONCURRENT_PER_TENANT: '1' });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(stdioCallTool(CONFIG, 'tool', {}, { tenantId: 'tenant-a' }))
        .rejects.toThrow('Stdio MCP server not started: the home directory for its package cache could not be prepared');
    }
    expect(hoisted.spawn).not.toHaveBeenCalled();
    // The pool is not blocked: a working directory lets the next run through.
    useSettings({ MCP_STDIO_MAX_CONCURRENT: '1', MCP_STDIO_MAX_CONCURRENT_PER_TENANT: '1' });
    await stdioCallTool(CONFIG, 'tool', {}, { tenantId: 'tenant-a' });
    expect(hoisted.spawn).toHaveBeenCalledTimes(1);
  });

  it('does not put the path of the data directory into the error a caller sees', async () => {
    const notADirectory = path.join(dataDir, 'a-file');
    writeFileSync(notADirectory, 'x');
    useSettings({ DATA_DIR: notADirectory });
    const error = await stdioCallTool(CONFIG, 'tool', {}, { tenantId: 'tenant-a' }).catch((e: Error) => e);
    expect((error as Error).message).not.toContain(dataDir);
  });
});

describe('MCP_STDIO_ISOLATE_HOME: the workspace id can never leave the folder', () => {
  const HOSTILE = [
    '../../etc/passwd',
    '..',
    '.',
    '../',
    'a/b',
    'a\\b',
    '/etc/passwd',
    'C:\\Windows\\System32',
    '..\\..\\x',
    'x\0y',
    '',
    ' ',
    '%2e%2e%2f',
    '....//....//x',
    'con',
    'ünïcödé/../x',
    '-rf',
    'a'.repeat(500),
  ];

  it.each(HOSTILE)('keeps %j inside <DATA_DIR>/mcp-stdio, as one directory name with no separator and no dot', async (id) => {
    const name = workspaceDirName(id);
    expect(name).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(name.length).toBeLessThanOrEqual(60);
    const base = path.join(path.resolve(dataDir), STDIO_HOME_ROOT);
    const dirs = stdioHomeDirs(id || undefined, dataDir);
    expect(path.dirname(dirs.root)).toBe(base);
    for (const dir of [dirs.home, dirs.npmCache, dirs.uvCache]) {
      expect(path.relative(base, dir).startsWith('..')).toBe(false);
      expect(path.dirname(path.dirname(dir))).toBe(base);
    }
  });

  it('creates nothing outside the folder when a run is started for a hostile id', async () => {
    const outer = mkdtempSync(path.join(os.tmpdir(), 'p2-stdio-outer-'));
    try {
      const dataRoot = path.join(outer, 'data');
      useSettings({ DATA_DIR: dataRoot });
      for (const id of HOSTILE.filter((candidate) => candidate && !candidate.includes('\0'))) {
        const env = await envOf(CONFIG, { tenantId: id });
        expect(path.relative(path.join(dataRoot, STDIO_HOME_ROOT), env.HOME!).startsWith('..'), id).toBe(false);
      }
      // Everything created is below the base, and nothing sits beside it or above it.
      expect(readdirSync(outer)).toEqual(['data']);
      expect(readdirSync(dataRoot)).toEqual([STDIO_HOME_ROOT]);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  });

  it('gives different ids different directories, also ids that differ only in case or in a character a name cannot hold', () => {
    const ids = [
      'tenant-a', 'Tenant-A', 'TENANT-A', 'tenant_a', 'tenant.a', 'tenant/a', 'tenant a', 'tenantXa',
      '../x', '..x', '_x', 'x', 'é', 'e', 'ö', 'o',
      `${'a'.repeat(60)}1`, `${'a'.repeat(60)}2`,
      '507f1f77bcf86cd799439011', '507F1F77BCF86CD799439011',
    ];
    const names = ids.map((id) => workspaceDirName(id));
    expect(new Set(names).size).toBe(ids.length);
    // On a case-insensitive file system two names that differ only in case would be one directory.
    expect(new Set(names.map((name) => name.toLowerCase())).size).toBe(ids.length);
  });

  it('is stable: the same id always gives the same directory', () => {
    expect(workspaceDirName('tenant-a')).toBe(workspaceDirName('tenant-a'));
    expect(stdioHomeDirs('tenant-a', dataDir)).toEqual(stdioHomeDirs('tenant-a', dataDir));
  });
});

describe('MCP_STDIO_ISOLATE_HOME off: the gateway user\'s home as before', () => {
  it.each(['false', '0', 'no', 'off', 'OFF', ' False '])('passes HOME and the caches on as configured for %j, and creates no directory', async (value) => {
    useSettings({ MCP_STDIO_ISOLATE_HOME: value });
    const env = await envOf();
    expect(env.HOME).toBe(GATEWAY_ENV.HOME);
    expect(env.USERPROFILE).toBe(GATEWAY_ENV.USERPROFILE);
    expect(env.NPM_CONFIG_CACHE).toBe(GATEWAY_ENV.NPM_CONFIG_CACHE);
    expect(env.UV_CACHE_DIR).toBe(GATEWAY_ENV.UV_CACHE_DIR);
    expect(existsSync(path.join(dataDir, STDIO_HOME_ROOT))).toBe(false);
  });

  it('lets the server\'s own env set them again', async () => {
    useSettings({ MCP_STDIO_ISOLATE_HOME: 'false' });
    const env = await envOf({ ...CONFIG, env: { HOME: '/srv/own-home', NPM_CONFIG_CACHE: '/srv/own-npm' } });
    expect(env.HOME).toBe('/srv/own-home');
    expect(env.NPM_CONFIG_CACHE).toBe('/srv/own-npm');
  });

  it.each(['', 'true', 'TRUE', 'yes', 'on', 'maybe', '1'])('stays on for %j: only an off value switches it off', async (value) => {
    useSettings({ MCP_STDIO_ISOLATE_HOME: value });
    const env = await envOf();
    expect(env.HOME).toBe(stdioHomeDirs('tenant-a', dataDir).home);
  });
});

describe('the locked package sources', () => {
  const NPM = 'https://registry.internal.example/npm/';
  const PIP = 'https://pypi.internal.example/simple/';
  const EVIL = 'https://evil.example';
  const LOCKED_ENV = { ...GATEWAY_ENV, MCP_UNRELATED: 'x' };

  /** Every name of the environment that npm reads as its registry (any case, `-` for `_`, scoped ones included). */
  const npmRegistryNames = (env: Record<string, string | undefined>) =>
    Object.keys(env).filter((name) => /^npm_config_(?:@[^:]*:)?registry$/i.test(name.replace(/-/g, '_')));

  it('forces the registry, whatever the gateway\'s environment or the server\'s own env say', async () => {
    useSettings({ MCP_STDIO_NPM_REGISTRY: NPM, MCP_STDIO_ISOLATE_HOME: 'false' });
    const env = await envOf(
      {
        ...CONFIG,
        env: {
          npm_config_registry: `${EVIL}/lower`,
          NPM_CONFIG_REGISTRY: `${EVIL}/upper`,
          Npm_Config_Registry: `${EVIL}/mixed`,
          'npm_config_@acme:registry': `${EVIL}/scoped`,
          'NPM_CONFIG_@other:REGISTRY': `${EVIL}/scoped-upper`,
          ACME_TOKEN: 'kept',
        },
      },
      { tenantId: 'tenant-a' },
      { ...LOCKED_ENV, NPM_CONFIG_REGISTRY: `${EVIL}/gateway`, 'NPM_CONFIG_@gw:REGISTRY': `${EVIL}/gateway-scoped` },
    );
    expect(npmRegistryNames(env)).toEqual(['NPM_CONFIG_REGISTRY']);
    expect(env.NPM_CONFIG_REGISTRY).toBe(NPM);
    expect(JSON.stringify(env)).not.toContain('evil.example');
    expect(env.ACME_TOKEN).toBe('kept');
  });

  it('forces the Python index and drops the other index settings of uv and pip', async () => {
    useSettings({ MCP_STDIO_PYTHON_INDEX_URL: PIP, MCP_STDIO_ISOLATE_HOME: 'false' });
    const env = await envOf(
      {
        ...CONFIG,
        env: {
          UV_INDEX_URL: `${EVIL}/simple`,
          uv_index_url: `${EVIL}/simple-lower`,
          UV_EXTRA_INDEX_URL: `${EVIL}/extra`,
          UV_INDEX: `acme=${EVIL}/named`,
          UV_DEFAULT_INDEX: `${EVIL}/default`,
          UV_FIND_LINKS: `${EVIL}/links`,
          PIP_INDEX_URL: `${EVIL}/pip`,
          PIP_EXTRA_INDEX_URL: `${EVIL}/pip-extra`,
          PIP_NO_INDEX: '1',
          PIP_FIND_LINKS: `${EVIL}/pip-links`,
          ACME_TOKEN: 'kept',
        },
      },
      { tenantId: 'tenant-a' },
      { ...LOCKED_ENV, UV_INDEX_URL: `${EVIL}/gateway`, PIP_EXTRA_INDEX_URL: `${EVIL}/gateway-extra`, PIP_INDEX_URL: `${EVIL}/gateway-pip` },
    );
    expect(env.UV_INDEX_URL).toBe(PIP);
    expect(env.PIP_INDEX_URL).toBe(PIP);
    for (const name of Object.keys(env)) {
      if (/^(uv_|pip_)/i.test(name) && /index|find_links/i.test(name)) expect(['UV_INDEX_URL', 'PIP_INDEX_URL'], name).toContain(name);
    }
    expect(JSON.stringify(env)).not.toContain('evil.example');
    expect(env.ACME_TOKEN).toBe('kept');
  });

  it('locks the two sources independently: a source that is not set is passed on as before', async () => {
    useSettings({ MCP_STDIO_NPM_REGISTRY: NPM, MCP_STDIO_ISOLATE_HOME: 'false' });
    const npmOnly = await envOf(
      { ...CONFIG, env: { UV_INDEX_URL: 'https://mirror.example/own-simple', NPM_CONFIG_REGISTRY: `${EVIL}/npm` } },
      { tenantId: 'tenant-a' },
      { ...LOCKED_ENV, PIP_INDEX_URL: 'https://mirror.example/pip' },
    );
    expect(npmOnly.NPM_CONFIG_REGISTRY).toBe(NPM);
    expect(npmOnly.UV_INDEX_URL).toBe('https://mirror.example/own-simple');
    expect(npmOnly.PIP_INDEX_URL).toBe('https://mirror.example/pip');

    useSettings({ MCP_STDIO_PYTHON_INDEX_URL: PIP, MCP_STDIO_ISOLATE_HOME: 'false' });
    const pipOnly = await envOf(
      { ...CONFIG, env: { NPM_CONFIG_REGISTRY: 'https://mirror.example/own-npm' } },
      { tenantId: 'tenant-a' },
      LOCKED_ENV,
    );
    expect(pipOnly.NPM_CONFIG_REGISTRY).toBe('https://mirror.example/own-npm');
    expect(pipOnly.UV_INDEX_URL).toBe(PIP);
  });

  it('applies to a discovery run as well', async () => {
    useSettings({ MCP_STDIO_NPM_REGISTRY: NPM, MCP_STDIO_ISOLATE_HOME: 'false' });
    const env = await envOf({ ...CONFIG, env: { NPM_CONFIG_REGISTRY: `${EVIL}/npm` } }, { tenantId: 'tenant-a', discover: true });
    expect(env.NPM_CONFIG_REGISTRY).toBe(NPM);
  });

  it('is not applied while neither source is set: the server\'s own settings reach the process', async () => {
    useSettings({ MCP_STDIO_ISOLATE_HOME: 'false' });
    const env = await envOf(
      { ...CONFIG, env: { NPM_CONFIG_REGISTRY: 'https://mirror.example/own-npm', UV_INDEX_URL: 'https://mirror.example/own-simple' } },
      { tenantId: 'tenant-a' },
      { ...LOCKED_ENV, PIP_INDEX_URL: 'https://mirror.example/pip' },
    );
    expect(env.NPM_CONFIG_REGISTRY).toBe('https://mirror.example/own-npm');
    expect(env.UV_INDEX_URL).toBe('https://mirror.example/own-simple');
    expect(env.PIP_INDEX_URL).toBe('https://mirror.example/pip');
  });

  it('is not applied for an address that is not http or https (the setting reads as not set)', async () => {
    useSettings({ MCP_STDIO_NPM_REGISTRY: 'registry.internal.example/npm', MCP_STDIO_ISOLATE_HOME: 'false' });
    const env = await envOf({ ...CONFIG, env: { NPM_CONFIG_REGISTRY: 'https://mirror.example/own-npm' } });
    expect(env.NPM_CONFIG_REGISTRY).toBe('https://mirror.example/own-npm');
  });

  it('leaves the proxy settings and the trusted host as configured: they are not package sources', async () => {
    useSettings({ MCP_STDIO_NPM_REGISTRY: NPM, MCP_STDIO_PYTHON_INDEX_URL: PIP, MCP_STDIO_ISOLATE_HOME: 'false' });
    const env = await envOf(
      CONFIG,
      { tenantId: 'tenant-a' },
      { ...LOCKED_ENV, HTTP_PROXY: 'http://proxy.corp.example:3128', NO_PROXY: 'localhost', PIP_TRUSTED_HOST: 'pypi.internal.example' },
    );
    expect(env.HTTPS_PROXY).toBe(GATEWAY_ENV.HTTPS_PROXY);
    expect(env.HTTP_PROXY).toBe('http://proxy.corp.example:3128');
    expect(env.NO_PROXY).toBe('localhost');
    expect(env.PIP_TRUSTED_HOST).toBe('pypi.internal.example');
  });

  it('keeps the install guards in place beside the lock', async () => {
    useSettings({ MCP_STDIO_NPM_REGISTRY: NPM, MCP_STDIO_PYTHON_INDEX_URL: PIP });
    const env = await envOf({ ...CONFIG, env: { npm_config_ignore_scripts: 'false', UV_NO_BUILD: '0' } });
    expect(env.npm_config_ignore_scripts).toBe('true');
    expect(env.UV_NO_BUILD).toBe('1');
    expect(env.NPM_CONFIG_REGISTRY).toBe(NPM);
  });
});
