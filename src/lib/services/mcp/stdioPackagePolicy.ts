/**
 * Which packages a stdio MCP server may run (OWASP MCP04, supply chain). One place for the three rules, used when a
 * server's package is saved (`pinnedPackageSpecError`, create and edit) and when it runs (`assertStdioPackageRunnable`,
 * by the host runner and by the sandbox runner):
 *
 *  - the spec is a plain npm/PyPI identifier: it can never be read as an npx/uvx option;
 *  - the spec pins an exact version (`MCP_STDIO_ENFORCE_PIN_AT_RUN` decides whether a server saved before that rule
 *    keeps running; a save always requires it);
 *  - the package is on `MCP_STDIO_PACKAGE_ALLOWLIST` when that list is not empty.
 *
 * What these rules cover is the package the server names. Its dependencies are resolved by npm or uv at install time
 * and are neither pinned nor verified here: that is what a curated registry mirror, locked with
 * `MCP_STDIO_NPM_REGISTRY` / `MCP_STDIO_PYTHON_INDEX_URL`, is for.
 */

import { getConfig } from '@/lib/core/config';

export type StdioRuntime = 'npx' | 'uvx';

// A package spec is the npm/PyPI package identifier `buildCommand` hands to
// npx/uvx, optionally followed by a version/extras suffix (e.g.
// "@scope/name@1.2.3", "black==23.1.0"). It must never be able to look like a
// CLI flag: npx and uvx both scan their argv for recognized flags (npx's own
// `-c`/`--call` runs an arbitrary shell string; a bare-looking token can be
// misread as an option), so a leading '-' is rejected outright, and only a
// tight, known-safe character set is allowed — no whitespace, quotes, `$`,
// backticks, `;`, `|`, `&`, parens, etc.
const SAFE_PACKAGE_SPEC_RE = /^[A-Za-z0-9@][A-Za-z0-9@/_.~+!=<>,[\]-]{0,213}$/;

const NPM_PINNED_SPEC_RE =
  /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*@\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?(?:\+[0-9a-z.-]+)?$/i;
const PYPI_PINNED_SPEC_RE =
  /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?:\[[a-z0-9._,-]+\])?(?:==|@)\d+(?:\.\d+)*(?:(?:a|b|rc|\.?post|\.?dev)\d+)*(?:\+[a-z0-9.]+)?$/i;

const PIN_EXAMPLE: Record<StdioRuntime, string> = {
  npx: '@scope/mcp-server@1.2.3',
  uvx: 'mcp-server-fetch==2025.4.7',
};

/** The trimmed package spec, or an error when it is not a plain npm/PyPI package identifier. */
export function assertSafePackageSpec(packageName: string, runtime: StdioRuntime): string {
  const spec = packageName.trim();
  if (!SAFE_PACKAGE_SPEC_RE.test(spec)) {
    throw new Error(
      `Refusing to launch ${runtime}: stdio packageName "${packageName}" is not a valid `
      + 'npm/PyPI package identifier (leading "-" or unsafe characters are not allowed)',
    );
  }
  return spec;
}

/** Whether the spec names an exact version (a range, a tag such as `latest`, or no version would run whatever is newest). */
function isPinned(spec: string, runtime: StdioRuntime): boolean {
  return runtime === 'uvx' ? PYPI_PINNED_SPEC_RE.test(spec) : NPM_PINNED_SPEC_RE.test(spec);
}

/**
 * The name of the package a spec asks for, without version, tag, range or extras. npm: `@scope/name@1.2.3` and
 * `name@1.2.3` give the part before the version's `@`. PyPI: the leading name, before an extras list, a comparison
 * operator or `@`.
 */
export function packageNameOfSpec(spec: string, runtime: StdioRuntime): string {
  if (runtime === 'uvx') {
    return /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?/.exec(spec)?.[0] ?? spec;
  }
  const at = spec.indexOf('@', spec.startsWith('@') ? 1 : 0);
  return at === -1 ? spec : spec.slice(0, at);
}

/**
 * Names compare without regard to case; PyPI also treats `-`, `_` and `.` as one character (PEP 503), so
 * `Mcp_Server.Fetch` and `mcp-server-fetch` are the same package there. An allow-list entry is normalised the same way
 * as the name it is compared with.
 */
function normalizedName(name: string, runtime: StdioRuntime): string {
  const lower = name.toLowerCase();
  return runtime === 'uvx' ? lower.replace(/[-_.]+/g, '-') : lower;
}

/**
 * Whether `MCP_STDIO_PACKAGE_ALLOWLIST` lets this package through. An empty list allows everything. An entry is an
 * exact package name, or ends in `*` for a prefix (`@scope/*`, `mcp-server-*`; a bare `*` allows everything). A `*`
 * anywhere else, or a version in an entry, matches nothing: an entry that is not understood restricts, it never
 * widens the list.
 */
export function isPackageAllowed(spec: string, runtime: StdioRuntime, allowlist: readonly string[]): boolean {
  if (allowlist.length === 0) return true;
  const name = normalizedName(packageNameOfSpec(spec, runtime), runtime);
  return allowlist.some((entry) => {
    if (entry.endsWith('*')) {
      const prefix = entry.slice(0, -1);
      return !prefix.includes('*') && name.startsWith(normalizedName(prefix, runtime));
    }
    return !entry.includes('*') && name === normalizedName(entry, runtime);
  });
}

const NOT_ALLOWED = 'is not on this installation\'s list of allowed stdio packages (MCP_STDIO_PACKAGE_ALLOWLIST)';

/**
 * Why a package may not be saved on a server (create, edit), or undefined when it may: not a valid identifier, not an
 * exact version, or not on the allow-list. A server saved before the pin rule keeps running until its package is
 * edited; choosing another package or runtime needs all three.
 */
export function pinnedPackageSpecError(packageName: string, runtime: StdioRuntime): string | undefined {
  const spec = packageName.trim();
  if (!SAFE_PACKAGE_SPEC_RE.test(spec)) {
    return 'stdioConfig.packageName is not a valid npm/PyPI package identifier';
  }
  if (!isPinned(spec, runtime)) {
    return `stdioConfig.packageName must pin an exact version, e.g. "${PIN_EXAMPLE[runtime]}"`;
  }
  if (!isPackageAllowed(spec, runtime, getConfig().mcp.stdio.packageAllowlist)) {
    return `stdioConfig.packageName ${NOT_ALLOWED}`;
  }
  return undefined;
}

/**
 * What the runners check before they start (or call into) a stdio server's package: the identifier, the exact version
 * (unless `MCP_STDIO_ENFORCE_PIN_AT_RUN` is off) and the allow-list. Returns the trimmed spec; throws an error that says
 * which rule stopped it and, for the pin, the edit that fixes it.
 */
export function assertStdioPackageRunnable(packageName: string, runtime: StdioRuntime): string {
  const spec = assertSafePackageSpec(packageName, runtime);
  const { enforcePinAtRun, packageAllowlist } = getConfig().mcp.stdio;
  if (enforcePinAtRun && !isPinned(spec, runtime)) {
    throw new Error(
      `Stdio MCP server not started: package "${spec}" is not an exact version. Edit the server and set the package to `
      + `an exact version, e.g. "${PIN_EXAMPLE[runtime]}" (MCP_STDIO_ENFORCE_PIN_AT_RUN).`,
    );
  }
  if (!isPackageAllowed(spec, runtime, packageAllowlist)) {
    throw new Error(`Stdio MCP server not started: package "${spec}" ${NOT_ALLOWED}.`);
  }
  return spec;
}
