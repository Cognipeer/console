/**
 * The settings put on the process of a stdio MCP server whatever the gateway's environment or the server's own `env`
 * says, shared by the two places that start one: the host runner (`stdioRunner.ts`) and the in-sandbox bridge of the
 * Sandbox module (Enterprise), which embeds the same rule in the program it runs. One list, so the two cannot drift
 * apart; a test of the Sandbox module runs both against the same environments.
 *
 * The first two are the install guards (OWASP MCP04, supply chain): installing the package runs no install scripts
 * (npm) and builds no source distribution (uv), so only the server's own entry point runs. A Python package that can
 * only be installed by building it from source therefore fails to start, in a sandbox as on the host.
 */
export const CHILD_ENV_FORCED = {
  // MCP servers must not inherit interactive npm prompts.
  npm_config_yes: 'true',
  npm_config_ignore_scripts: 'true',
  UV_NO_BUILD: '1',
  NO_COLOR: '1',
} as const;

/**
 * npm reads every `npm_config_*` variable whatever the case of its name (and `-` for `_`), and when several spell the
 * same setting the last one in the environment wins; on Windows names are case-insensitive altogether. A copy of a
 * forced name under another spelling would therefore sit beside the forced value and could win over it, so every other
 * spelling is dropped: two names are the same setting when this returns the same key.
 */
export function envNameKey(name: string): string {
  return name.toLowerCase().replace(/-/g, '_');
}

/**
 * The package sources an operator can lock (`MCP_STDIO_NPM_REGISTRY`, `MCP_STDIO_PYTHON_INDEX_URL`). When one is set it
 * is forced on every stdio process, and every environment name that could point the package manager somewhere else is
 * dropped from what the process would otherwise inherit and from the server's own `env`, so neither can name another
 * source. The patterns are tested against `envNameKey(name)` and are kept as strings so the in-sandbox bridge, which
 * receives them in its launch config, applies the very same rule.
 *
 *  - npm: the registry setting, and a scoped one (`npm_config_@scope:registry`), which would send one scope elsewhere;
 *  - Python: uv's index settings (`UV_INDEX_URL`, `UV_EXTRA_INDEX_URL`, `UV_INDEX`, `UV_DEFAULT_INDEX`, `UV_FIND_LINKS`)
 *    and pip's (`PIP_*INDEX*`, `PIP_FIND_LINKS`).
 *
 * Proxy settings are not package sources and stay as configured.
 */
export const NPM_REGISTRY_NAME_PATTERN = '^npm_config_(?:@[^:]*:)?registry$';
export const PYTHON_INDEX_NAME_PATTERN =
  '^(?:uv_(?:index_url|extra_index_url|index|default_index|find_links)|pip_.*(?:index|find_links).*)$';

/** What a locked package source puts on a stdio process (and what it removes from the environment it would inherit). */
export interface PackageSourceLock {
  /** Names and values set on the process, last. */
  forced: Record<string, string>;
  /** Patterns (RegExp sources) of the names to drop, tested against `envNameKey(name)`. */
  dropPatterns: string[];
}

/**
 * The lock for the configured sources. A source that is not set ('') adds nothing: its names stay as they are. Both
 * empty gives an inactive lock (`dropPatterns` empty), which changes nothing.
 */
export function packageSourceLock(npmRegistry: string, pythonIndexUrl: string): PackageSourceLock {
  const lock: PackageSourceLock = { forced: {}, dropPatterns: [] };
  if (npmRegistry) {
    lock.forced.NPM_CONFIG_REGISTRY = npmRegistry;
    lock.dropPatterns.push(NPM_REGISTRY_NAME_PATTERN);
  }
  if (pythonIndexUrl) {
    lock.forced.UV_INDEX_URL = pythonIndexUrl;
    lock.forced.PIP_INDEX_URL = pythonIndexUrl;
    lock.dropPatterns.push(PYTHON_INDEX_NAME_PATTERN);
  }
  return lock;
}

/**
 * Remove from `env` every name that `forced` or the lock replaces (any spelling of it), then add the forced values and
 * the lock's. They go in last, so nothing the process would inherit and nothing in the server's own `env` overrides
 * them.
 */
export function applyForcedEnv(
  env: Record<string, string | undefined>,
  forced: Readonly<Record<string, string>>,
  lock: PackageSourceLock,
): Record<string, string | undefined> {
  const all: Record<string, string> = { ...forced, ...lock.forced };
  const forcedKeys = new Set(Object.keys(all).map(envNameKey));
  const drop = lock.dropPatterns.map((pattern) => new RegExp(pattern));
  const kept: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(env)) {
    const key = envNameKey(name);
    if (!forcedKeys.has(key) && !drop.some((pattern) => pattern.test(key))) kept[name] = value;
  }
  return { ...kept, ...all };
}
