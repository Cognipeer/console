/**
 * Stdio MCP runner — launches npx / uvx MCP server packages as short-lived
 * subprocesses and speaks the MCP stdio transport (newline-delimited JSON-RPC)
 * with them.
 *
 * Execution model is STATELESS per call: every listTools/callTool spawns a
 * fresh process, runs the initialize handshake, performs the request, and
 * tears the process down. Package installs are served from the npm/uv cache,
 * so after the first spawn subsequent launches are fast and offline-safe.
 *
 * Safety rails:
 * - runtime allowlist (npx / uvx only), no shell interpolation (execFile-style
 *   spawn with an args array)
 * - packageName is validated against a strict npm/PyPI identifier grammar and
 *   the package spec is always passed after a literal `--`, so it can never
 *   be reinterpreted as an npx/uvx flag (e.g. npx's own `-c`/`--call`)
 * - the package must be an exact version (MCP_STDIO_ENFORCE_PIN_AT_RUN) and on
 *   the operator's package allow-list when there is one
 *   (MCP_STDIO_PACKAGE_ALLOWLIST); both in `stdioPackagePolicy.ts`
 * - npm registry and Python index can be locked by the operator
 *   (MCP_STDIO_NPM_REGISTRY, MCP_STDIO_PYTHON_INDEX_URL): forced on every
 *   process, and no environment value can name another source
 * - each workspace's processes get a home directory and package caches of
 *   their own (MCP_STDIO_ISOLATE_HOME, `stdioIsolation.ts`)
 * - per-call timeout and stdout buffer cap; the process and everything it
 *   started (npx starts the server as a child) is stopped as a group
 * - global concurrency cap so a burst cannot fork-bomb the gateway, and a
 *   per-tenant share of it so one tenant cannot hold every slot
 * - can be disabled entirely with MCP_STDIO_ENABLED=false
 *
 * Execution boundary: these rails limit how a process is started and what it
 * inherits; they do not isolate it. The child is a process of this host under
 * the gateway's own operating-system user, with that user's file access and
 * network reach, and it runs code from a package registry. That is why a
 * server that runs this way is created and edited only with admin-level MCP
 * permission, why the runner defaults to off on a hosted deployment, and why
 * a deployment that does not want it turns it off or uses sandbox execution
 * (see docs/guide/configuration.md, "Stdio (subprocess) servers").
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { getConfig } from '@/lib/core/config';
import { createLogger } from '@/lib/core/logger';
import type { IMcpStdioConfig, IMcpTool } from '@/lib/database';
import { maskSecretValues } from '@/lib/services/logRedaction';
import {
  MAX_TOOL_LIST_PAGES,
  createDiscoveryBudget,
  readInitializeInstructions,
  readToolListPage,
  type McpDiscovery,
} from './discovery';
import { CHILD_ENV_FORCED, applyForcedEnv, packageSourceLock } from './childEnvGuards';
import { isolatedHomeEnv, prepareStdioHome } from './stdioIsolation';
import { assertStdioPackageRunnable, pinnedPackageSpecError } from './stdioPackagePolicy';
import { openStdioEnv, stdioEnvSecretValues } from './secretVault';
import { upstreamErrorMessage } from './upstreamError';
import { contentHasMedia, mcpResultToToolOutput } from '@/lib/services/tools/toolOutput';

const logger = createLogger('mcp-stdio-runner');

const JSONRPC_VERSION = '2.0';
const MCP_PROTOCOL_VERSION = '2025-03-26';

/** Which tenant a run is for, so the pool can be shared fairly. */
export interface StdioRunOptions {
  tenantId?: string;
}

let activeProcesses = 0;
const activeByTenant = new Map<string, number>();

/**
 * Take a slot of the pool (and of the tenant's share of it). Returns the
 * function that gives it back; throws when either limit is reached, with a
 * message that says which.
 */
function acquireSlot(tenantId: string | undefined): () => void {
  // MCP_STDIO_MAX_CONCURRENT and MCP_STDIO_MAX_CONCURRENT_PER_TENANT.
  const { maxConcurrent, maxConcurrentPerTenant } = getConfig().mcp.stdio;
  if (activeProcesses >= maxConcurrent) {
    throw new Error('Too many concurrent stdio MCP executions; try again shortly');
  }
  const held = tenantId ? (activeByTenant.get(tenantId) ?? 0) : 0;
  if (tenantId && maxConcurrentPerTenant > 0 && held >= maxConcurrentPerTenant) {
    throw new Error(
      `This workspace has reached its limit of ${maxConcurrentPerTenant} concurrent stdio MCP executions; try again shortly`,
    );
  }

  activeProcesses += 1;
  if (tenantId) activeByTenant.set(tenantId, held + 1);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeProcesses = Math.max(0, activeProcesses - 1);
    if (tenantId) {
      const left = (activeByTenant.get(tenantId) ?? 1) - 1;
      if (left > 0) activeByTenant.set(tenantId, left);
      else activeByTenant.delete(tenantId);
    }
  };
}

/**
 * The gateway process environment carries platform-wide secrets (JWT signing
 * key, provider credential encryption key, database connection strings,
 * SMTP/CRM/system-model credentials, etc. — see `src/lib/core/config.ts`).
 * Tenant-configured stdio MCP servers run tenant-selected npx/uvx packages,
 * so they must NOT inherit that environment wholesale (CWE-526).
 *
 * Instead the child only gets:
 *  - a small, explicit allowlist of platform/runtime plumbing vars needed for
 *    npx/uvx (and the interpreters they shell out to) to locate binaries,
 *    caches, and — for on-prem deployments behind a corporate proxy or a
 *    private package mirror — the standard proxy/mirror vars those tools
 *    read directly from the environment;
 *  - the tenant-supplied stdio env map for this MCP server (`config.env` /
 *    `config.envSealed`), layered on top so it can still override any of the
 *    above.
 * Nothing else from `process.env` reaches the child.
 *
 * The allowlist is a filter, not a claim that every forwarded value is
 * harmless. Some forwarded settings can hold credentials: `HOME` is where the
 * user's own package-manager and tool configuration files live (an npm user
 * config can hold a registry token), a proxy variable can embed
 * `user:password@` in its URL, and registry/index settings (`NPM_CONFIG_*`,
 * `UV_*`, `PIP_INDEX_URL`, `PIP_EXTRA_INDEX_URL`) can carry tokens or
 * credentialed URLs. They are forwarded on purpose: installations behind a
 * corporate proxy or a private registry need them to install anything.
 * `HOME` and the package caches are the exception while MCP_STDIO_ISOLATE_HOME
 * is on (the default): they are replaced by directories of the server's own
 * workspace, so the gateway user's home is not shared with the packages.
 * A deployment that keeps credentials in the other places should not run this
 * runner (MCP_STDIO_ENABLED=false, or sandbox execution). The set is pinned
 * by `src/__tests__/unit/mcp-stdio-child-env.test.ts`: widening it is a
 * deliberate change to that test, never a side effect.
 */
const SAFE_ENV_VAR_NAMES = new Set([
  // Binary resolution / OS plumbing needed for npx and uvx to run at all.
  'PATH',
  // The package cache (npm, uv) and the user's tool configuration files sit
  // under HOME by default. See the note above on credentials.
  'HOME',
  'USERPROFILE',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SystemRoot',
  'windir',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramData',
  'APPDATA',
  'LOCALAPPDATA',
  'COMSPEC',
  'PATHEXT',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'SHELL',
  // Corporate-proxy egress. npm/npx, uvx and the interpreters they invoke
  // read these directly from the environment (independent of the
  // NPM_CONFIG_*/UV_* prefixes below) — required for on-prem deployments
  // that egress through a proxy. A proxy URL may embed credentials
  // (`user:password@host`); it is forwarded exactly as configured.
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
  // Private PyPI mirror configuration read directly by pip/uv on on-prem
  // deployments. These are index URLs and a trusted-host name; an index URL
  // may embed credentials and is forwarded exactly as configured.
  'PIP_INDEX_URL',
  'PIP_EXTRA_INDEX_URL',
  'PIP_TRUSTED_HOST',
]);

// Registry, cache and index settings of npm and uv (for example
// NPM_CONFIG_REGISTRY, UV_INDEX_URL). Forwarded as configured, and for the same
// reason as the proxy variables; a value here may carry a token.
const SAFE_ENV_VAR_PREFIXES = ['NPM_CONFIG_', 'UV_'];

function isSafeEnvVarName(name: string): boolean {
  if (SAFE_ENV_VAR_NAMES.has(name)) return true;
  return SAFE_ENV_VAR_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * Build the child process environment: an explicit allowlist copied from the
 * gateway's own environment, plus the tenant-supplied stdio env for this MCP
 * server, plus the forced settings last: the install guards, the locked
 * package sources (when the operator set them; the registry and index names
 * of the gateway's and the server's environment are dropped) and, with
 * MCP_STDIO_ISOLATE_HOME on, the workspace's home and package caches. The
 * full `process.env` is never spread into the child.
 */
function buildChildEnv(tenantEnv: Record<string, string>, isolated: Record<string, string> = {}): NodeJS.ProcessEnv {
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && isSafeEnvVarName(key)) {
      safe[key] = value;
    }
  }
  const env: NodeJS.ProcessEnv = {
    // NODE_ENV is not a secret and is unconditionally required by the
    // NodeJS.ProcessEnv type (see next/types/global.d.ts); it does not
    // widen exposure beyond the allowlist above.
    NODE_ENV: process.env.NODE_ENV,
    ...safe,
    ...tenantEnv,
  };
  const { npmRegistry, pythonIndexUrl } = getConfig().mcp.stdio;
  return applyForcedEnv(
    env,
    { ...CHILD_ENV_FORCED, ...isolated },
    packageSourceLock(npmRegistry, pythonIndexUrl),
  ) as NodeJS.ProcessEnv;
}

let warnedStdioOnSaas = false;
let notedStdioOnHost = false;

/** Test hook: lets the once-per-process notices fire again. */
export function __resetStdioWarningForTests(): void {
  warnedStdioOnSaas = false;
  notedStdioOnHost = false;
}

/**
 * Whether stdio servers may run as subprocesses here. The first time it
 * answers yes, the process logs one notice (once per process): a warning on a
 * hosted deployment, where the runner is off unless an operator turned it on,
 * and an info line on a self-hosted one, where it is on by default, so the
 * operator can see in the log what that default means.
 */
export function isStdioRunnerEnabled(): boolean {
  const cfg = getConfig();
  const enabled = cfg.mcp.stdio.enabled;
  if (enabled && !cfg.deployment.isOnPrem && !warnedStdioOnSaas) {
    warnedStdioOnSaas = true;
    logger.warn(
      'This hosted deployment runs stdio MCP servers as subprocesses of this process because '
      + 'MCP_STDIO_ENABLED is set; hosted deployments default to off.',
    );
  }
  if (enabled && cfg.deployment.isOnPrem && !notedStdioOnHost) {
    notedStdioOnHost = true;
    logger.info(
      'Stdio MCP servers run as processes of this host under the gateway user, without file or '
      + 'network isolation. Creating or editing one needs admin-level MCP permission. '
      + 'Set MCP_STDIO_ENABLED=false to turn this off, or use sandbox execution.',
    );
  }
  return enabled;
}

interface JsonRpcResponse {
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string };
}

// The package rules (identifier, exact version, allow-list) live in `stdioPackagePolicy.ts`; `serverCrud.ts` and the
// validation of a new server reach `pinnedPackageSpecError` through here.
export { pinnedPackageSpecError };

function buildCommand(config: IMcpStdioConfig): { command: string; args: string[] } {
  const extraArgs = (config.args ?? []).map((a) => String(a));
  if (config.runtime === 'npx') {
    const packageSpec = assertStdioPackageRunnable(config.packageName, 'npx');
    // -y: run without an install prompt; the npm cache keeps this fast.
    // `--` marks the end of npx's own flags: everything after it is always
    // treated as the package spec + its args, never re-parsed as an npx
    // option (e.g. a malicious packageName can no longer masquerade as
    // npx's `-c`/`--call` and hijack the invocation).
    return { command: 'npx', args: ['-y', '--', packageSpec, ...extraArgs] };
  }
  if (config.runtime === 'uvx') {
    const packageSpec = assertStdioPackageRunnable(config.packageName, 'uvx');
    return { command: 'uvx', args: ['--', packageSpec, ...extraArgs] };
  }
  throw new Error(`Unsupported stdio runtime: ${String(config.runtime)}`);
}

interface StdioRequest {
  method: string;
  params?: Record<string, unknown>;
  notification?: boolean;
}

/**
 * Builds the errors this runner throws for what the server reported (a JSON-RPC error, a failed tool call): the text
 * is the server's own, so every env value of the config is masked in it (`maskSecretValues`: values under six
 * characters are left alone, the longest value goes first) and the message starts with `Upstream error: `
 * (`upstreamError.ts`), never with the server's words. The stderr tail is masked the same way, in `runStdioSession`.
 */
function envMaskedError(config: IMcpStdioConfig): (text: string) => Error {
  const secrets = stdioEnvSecretValues(config);
  return (text) => new Error(upstreamErrorMessage(maskSecretValues(text, secrets)));
}

/**
 * The workspace's own home and package caches (created now), as the settings that point a process at them; nothing
 * when MCP_STDIO_ISOLATE_HOME is off. A run whose directories cannot be prepared does not start: falling back to the
 * shared home would undo the isolation without anyone noticing.
 */
function isolatedEnvFor(workspaceId: string | undefined): Record<string, string> {
  if (!getConfig().mcp.stdio.isolateHome) return {};
  try {
    return isolatedHomeEnv(prepareStdioHome(workspaceId));
  } catch (error) {
    logger.warn('Could not prepare the home directory of a stdio MCP workspace', { tenantId: workspaceId, error });
    throw new Error('Stdio MCP server not started: the home directory for its package cache could not be prepared');
  }
}

/** What `runStdioSession` is told besides the workspace: where its failures are shown. */
interface StdioSessionOptions extends StdioRunOptions {
  /**
   * Whether the tail of the process's stderr is part of the error a failed run throws. Discovery (what a person who
   * saves, refreshes or tests a server is shown) says yes; a tool call says no, because its error reaches whoever
   * called the tool and what a package writes to stderr is not meant for them. The tail is logged, masked, either way.
   */
  stderrInErrors?: boolean;
}

/**
 * Processes whose whole group is stopped when this process exits: the children run in a group of their own (so a stop
 * reaches what npx started as well), which also takes them out of the terminal's signals. Held on `globalThis` so a
 * module that is loaded more than once (hot reload, tests) still installs one exit hook.
 */
const LIVE_GROUPS_KEY = Symbol.for('cognipeer.mcp.stdioRunner.liveGroups');
function liveGroups(): Set<number> {
  const holder = globalThis as unknown as Record<symbol, Set<number> | undefined>;
  let groups = holder[LIVE_GROUPS_KEY];
  if (!groups) {
    groups = new Set<number>();
    holder[LIVE_GROUPS_KEY] = groups;
    const live = groups;
    process.once('exit', () => {
      for (const pid of live) {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ }
      }
    });
  }
  return groups;
}

/** Stop the process and what it started: its whole process group on POSIX, its whole tree on Windows (`taskkill /T`). */
function stopProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid !== undefined && process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => undefined);
    } catch { /* fall through to the process itself */ }
  } else if (pid !== undefined) {
    try {
      process.kill(-pid, signal);
      return;
    } catch { /* the group is gone, or never was one: the process alone below */ }
  }
  try { child.kill(signal); } catch { /* already gone */ }
}

/** Whether anything of the process's group (or, with no pid, the process itself) is still running. */
function processTreeAlive(child: ChildProcess): boolean {
  if (child.pid !== undefined && process.platform !== 'win32') {
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch {
      return false;
    }
  }
  return child.exitCode === null;
}

/**
 * Spawn the configured MCP server, run `requests` sequentially over stdio and
 * resolve with the matching responses. The process is always terminated, and
 * so is everything it started.
 *
 * `followUp` sees the response to the last request sent and may return one
 * more request to send in the same process (a `tools/list` page cursor);
 * its responses are appended in order.
 */
async function runStdioSession(
  config: IMcpStdioConfig,
  requests: StdioRequest[],
  // MCP_STDIO_TIMEOUT_MS: bounded, with its default, in `getConfig()`.
  timeoutMs: number = getConfig().mcp.stdio.timeoutMs,
  options: StdioSessionOptions = {},
  followUp?: (response: JsonRpcResponse) => StdioRequest | null,
): Promise<JsonRpcResponse[]> {
  if (!isStdioRunnerEnabled()) {
    throw new Error('Stdio MCP execution is disabled on this deployment (see MCP_STDIO_ENABLED)');
  }

  // MCP_STDIO_MAX_OUTPUT_BYTES: bounded, with its default, in `getConfig()`.
  const maxStdoutBytes = getConfig().mcp.stdio.maxOutputBytes;
  const { command, args } = buildCommand(config);
  const tenantEnv = openStdioEnv(config);
  const env = buildChildEnv(tenantEnv, isolatedEnvFor(options.tenantId));
  // What the process writes to stderr is masked (the values it was given) before it is cut, then logged and, for a
  // discovery run, part of the error.
  const stderrSecrets = Object.values(tenantEnv);
  const stderrExcerpt = (tail: string) => maskSecretValues(tail, stderrSecrets).slice(-400);
  const stderrNote = (tail: string) => (options.stderrInErrors && tail ? ` — stderr: ${stderrExcerpt(tail)}` : '');
  const logFailure = (reason: string, tail: string) => {
    logger.warn('Stdio MCP server run failed', {
      reason,
      package: config.packageName,
      runtime: config.runtime,
      tenantId: options.tenantId,
      ...(tail ? { stderr: stderrExcerpt(tail) } : {}),
    });
  };

  const releaseSlot = acquireSlot(options.tenantId);
  const child = (() => {
    try {
      return spawn(command, args, {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        // No shell: the package name and args are passed verbatim, never parsed.
        shell: false,
        // Its own process group (POSIX), so stopping the run reaches the server npx starts as well.
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (error) {
      releaseSlot();
      throw error;
    }
  })();
  const groupId = process.platform !== 'win32' ? child.pid : undefined;
  if (groupId !== undefined) liveGroups().add(groupId);

  const responses = new Map<number, JsonRpcResponse>();
  const expectedIds: number[] = [];
  let stdoutBuffer = '';
  let stderrTail = '';
  let stdoutBytes = 0;
  let settled = false;

  return await new Promise<JsonRpcResponse[]>((resolve, reject) => {
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      releaseSlot();
      try {
        stopProcessTree(child, 'SIGTERM');
        // Escalate if the process, or anything it started, ignores SIGTERM.
        setTimeout(() => {
          try {
            if (processTreeAlive(child)) stopProcessTree(child, 'SIGKILL');
          } catch { /* already gone */ }
          if (groupId !== undefined) liveGroups().delete(groupId);
        }, 2_000).unref();
      } catch { /* already gone */ }

      if (error) {
        reject(error);
        return;
      }
      resolve(expectedIds.map((id) => responses.get(id) ?? { id, error: { message: 'No response received' } }));
    };

    const timer = setTimeout(() => {
      logFailure('timeout', stderrTail);
      finish(new Error(`Stdio MCP server timed out after ${timeoutMs}ms${stderrNote(stderrTail)}`));
    }, timeoutMs);

    child.on('error', (err) => {
      finish(new Error(`Failed to launch ${command}: ${err.message}`));
    });

    // A server that exits mid-write must surface as "exited before
    // responding", not as an uncaught EPIPE on stdin.
    child.stdin.on('error', () => { /* handled by the exit listener */ });

    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-4_000);
    });

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxStdoutBytes) {
        finish(new Error('Stdio MCP server exceeded the output size limit'));
        return;
      }
      stdoutBuffer += chunk.toString('utf8');

      let newlineIdx = stdoutBuffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = stdoutBuffer.slice(0, newlineIdx).trim();
        stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
        newlineIdx = stdoutBuffer.indexOf('\n');
        if (!line) continue;
        try {
          const message = JSON.parse(line) as JsonRpcResponse;
          // Some servers echo numeric ids back as strings — normalize.
          const id = typeof message.id === 'string' && /^\d+$/.test(message.id)
            ? Number(message.id)
            : message.id;
          if (typeof id === 'number' && (message.result !== undefined || message.error !== undefined)) {
            responses.set(id, message);
          }
        } catch {
          // Some servers log human text to stdout; ignore non-JSON lines.
        }
        // Pump first: a follow-up request it queues keeps the session open.
        pump();
        if (expectedIds.every((id) => responses.has(id))) {
          finish();
          return;
        }
      }
    });

    child.on('exit', (code) => {
      // The run is over already (timeout, size limit, launch error): stopping the process is what ends it here, and the
      // failure was logged where it was found.
      if (settled) return;
      if (expectedIds.every((id) => responses.has(id))) {
        finish();
      } else {
        logFailure(`exited (code ${code ?? 'null'}) before responding`, stderrTail);
        finish(new Error(`Stdio MCP server exited (code ${code ?? 'null'}) before responding${stderrNote(stderrTail)}`));
      }
    });

    // Send frames respecting the MCP lifecycle: after each request, wait for
    // its response before sending the next frame. Strict servers reject (or
    // drop) requests that arrive before `initialize` has completed.
    let nextId = 1;
    const frames: Array<{ payload: string; id?: number }> = [];
    const enqueue = (req: StdioRequest) => {
      if (req.notification) {
        frames.push({
          payload: JSON.stringify({ jsonrpc: JSONRPC_VERSION, method: req.method, ...(req.params ? { params: req.params } : {}) }),
        });
      } else {
        const id = nextId++;
        expectedIds.push(id);
        frames.push({
          payload: JSON.stringify({ jsonrpc: JSONRPC_VERSION, id, method: req.method, ...(req.params ? { params: req.params } : {}) }),
          id,
        });
      }
    };
    for (const req of requests) enqueue(req);

    let cursor = 0;
    let awaitingId: number | null = null;
    function pump(): void {
      if (settled) return;
      if (awaitingId !== null && !responses.has(awaitingId)) return;
      if (awaitingId !== null && cursor >= frames.length && followUp) {
        const next = followUp(responses.get(awaitingId)!);
        if (next) enqueue(next);
      }
      awaitingId = null;
      while (cursor < frames.length) {
        const frame = frames[cursor];
        cursor += 1;
        try {
          child.stdin.write(`${frame.payload}\n`);
        } catch { /* exit handler reports the failure */ }
        if (frame.id !== undefined) {
          awaitingId = frame.id;
          return;
        }
      }
    }
    pump();
  });
}

const INITIALIZE_REQUEST = {
  method: 'initialize',
  params: {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'cognipeer-mcp-gateway', version: '1.0.0' },
  },
};
const INITIALIZED_NOTIFICATION = { method: 'notifications/initialized', notification: true };

/**
 * Discover a stdio server by spawning it once: its `instructions` (from the
 * initialize result) and every `tools/list` page, followed in the same process.
 * The list is held to `MCP_MAX_TOOLS_PER_SERVER` tools and `MCP_MAX_DISCOVERY_BYTES` bytes (and each tool to its own
 * limits) as the pages arrive: once a limit is reached no further page is asked for, and `discoveryTruncated` says so.
 */
export async function stdioDiscover(
  config: IMcpStdioConfig,
  options: StdioRunOptions = {},
): Promise<McpDiscovery> {
  const seenCursors = new Set<string>();
  const budget = createDiscoveryBudget();
  const [initRes, ...listResponses] = await runStdioSession(config, [
    INITIALIZE_REQUEST,
    INITIALIZED_NOTIFICATION,
    { method: 'tools/list', params: {} },
  ], getConfig().mcp.stdio.timeoutMs, { ...options, stderrInErrors: true }, (response) => {
    const { tools: pageTools, nextCursor } = readToolListPage(response.result);
    budget.add(pageTools);
    if (budget.truncation || nextCursor === undefined || seenCursors.has(nextCursor) || seenCursors.size + 1 >= MAX_TOOL_LIST_PAGES) {
      return null;
    }
    seenCursors.add(nextCursor);
    return { method: 'tools/list', params: { cursor: nextCursor } };
  });

  // What the server says in an error is its own text: the env values it was given are masked, as in the stderr tail.
  const refuse = envMaskedError(config);
  if (initRes.error) {
    throw refuse(`initialize failed: ${initRes.error.message ?? 'unknown error'}`);
  }
  const listError = listResponses.find((res) => res.error)?.error;
  if (listError) {
    throw refuse(`tools/list failed: ${listError.message ?? 'unknown error'}`);
  }

  const { tools, truncation } = budget;
  if (truncation) {
    // Counts only: what the server listed beyond the limit is not logged.
    logger.warn('A stdio MCP server listed more tools than this installation keeps; the rest were dropped', {
      package: config.packageName,
      runtime: config.runtime,
      tenantId: options.tenantId,
      reason: truncation.reason,
      limit: truncation.limit,
      kept: truncation.kept,
    });
  }

  logger.info('Discovered stdio MCP tools', {
    package: config.packageName,
    runtime: config.runtime,
    toolCount: tools.length,
    pages: listResponses.length,
  });

  return {
    tools,
    instructions: readInitializeInstructions(initRes.result),
    ...(truncation ? { discoveryTruncated: truncation } : {}),
  };
}

/** Discover tools by spawning the stdio server once. */
export async function stdioListTools(
  config: IMcpStdioConfig,
  options: StdioRunOptions = {},
): Promise<IMcpTool[]> {
  return (await stdioDiscover(config, options)).tools;
}

/** Execute one tool call by spawning the stdio server once. */
export async function stdioCallTool(
  config: IMcpStdioConfig,
  toolName: string,
  args: Record<string, unknown>,
  options: StdioRunOptions = {},
): Promise<unknown> {
  const [initRes, callRes] = await runStdioSession(config, [
    INITIALIZE_REQUEST,
    INITIALIZED_NOTIFICATION,
    { method: 'tools/call', params: { name: toolName, arguments: args } },
  ], getConfig().mcp.stdio.timeoutMs, options);

  const refuse = envMaskedError(config);
  if (initRes.error) {
    throw refuse(`initialize failed: ${initRes.error.message ?? 'unknown error'}`);
  }
  if (callRes.error) {
    throw refuse(callRes.error.message ?? 'unknown error');
  }

  const result = callRes.result as {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
    structuredContent?: unknown;
  } | undefined;

  if (result?.isError) {
    const text = (result.content ?? [])
      .filter((c) => c.type === 'text')
      .map((c) => c.text)
      .join('\n');
    throw text ? refuse(text) : new Error('MCP tool call failed');
  }

  // Images/audio/resources survive as a ToolOutput; text-only results keep the legacy unwrap.
  if (contentHasMedia(result?.content)) return mcpResultToToolOutput(result);

  if (result?.structuredContent !== undefined) return result.structuredContent;

  const content = result?.content;
  if (Array.isArray(content)) {
    const textParts = content.filter((c) => c.type === 'text');
    if (textParts.length === 1) {
      const text = textParts[0].text ?? '';
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }
    return textParts.map((c) => c.text).join('\n');
  }
  return result;
}

/** Quick availability probe for the create-screen preflight. */
export async function stdioRuntimeAvailable(runtime: 'npx' | 'uvx'): Promise<boolean> {
  return await new Promise<boolean>((resolve) => {
    const child = spawn(runtime, ['--version'], { stdio: ['ignore', 'ignore', 'ignore'], shell: false });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      resolve(false);
    }, 5_000);
    child.on('error', () => { clearTimeout(timer); resolve(false); });
    child.on('exit', (code) => { clearTimeout(timer); resolve(code === 0); });
  });
}
