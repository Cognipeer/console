/**
 * Drift guard for the MCP server serializers: every place in the application that turns a stored server into an answer
 * (`serializeMcpServer`, `serializeMcpServerFull`) says how its locators are shown, and this file lists them all.
 *
 * A server's URL and launch arguments can carry a credential. A caller who may only READ shows them masked; a caller who
 * may WRITE (the level that may edit them) shows what is stored. The serializer's default is masked, so a caller that is
 * missed fails safe; this test is what makes a NEW caller visible: it reads the source of the application and fails when a
 * call is not in the list below, states no mode, uses a mode that is not one of the three below, or passes the function
 * on as a value (`servers.map(serializeMcpServer)`, which carries no mode).
 *
 * The three modes a call site may state:
 *  - READER_AWARE: a route whose gate asks for read decides from the caller (`requestHasMcpWrite`);
 *  - FULL: a route whose own gate already asks for MCP write (every POST, PATCH and DELETE of the `mcp` service). The
 *    routes are listed, and this test checks, through the path map the gate uses, that each one is write-gated;
 *  - MASKED: nothing to show in full (the monitor, a hub's member row, an internal server).
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getPermissionServiceForPath, getRequiredPermissionLevel } from '@/lib/security/rbac';

const SRC = path.resolve(__dirname, '..', '..');

const READER_AWARE = "{ locators: canEdit ? 'full' : 'masked' }";
const FULL = "{ locators: 'full' }";
const MASKED = "{ locators: 'masked' }";
const MODES = [READER_AWARE, FULL, MASKED];

/** `function|options` of every call, per file (relative to `src/`), in any order. */
const EXPECTED: Record<string, string[]> = {
  // Dashboard: list and detail (read), create, update and refresh-tools (write).
  'server/api/plugins/mcp.ts': [
    `serializeMcpServer|${READER_AWARE}`,
    `serializeMcpServer|${FULL}`,
    `serializeMcpServerFull|${READER_AWARE}`,
    `serializeMcpServerFull|${FULL}`,
    `serializeMcpServerFull|${FULL}`,
  ],
  // Token surface: the tool list of a server (read), create, update and refresh-tools (write).
  'server/api/plugins/client-mcp.ts': [
    `serializeMcpServer|${READER_AWARE}`,
    `serializeMcpServer|${FULL}`,
    `serializeMcpServer|${FULL}`,
    `serializeMcpServer|${FULL}`,
  ],
  // Hubs: a member row (id and source type only) and the internal server a hub attach returns.
  'modules/mcp-hub/api/mcp-hubs.ts': [`serializeMcpServer|${MASKED}`, `serializeMcpServer|${MASKED}`],
  // The monitor: always masked, no way to ask for more.
  'lib/services/mcp/monitor.ts': [`serializeMcpServer|${MASKED}`],
};
// A file of a module the tree does not carry (the community edition has no MCP Hub) has no call to classify.
for (const file of Object.keys(EXPECTED)) if (!existsSync(path.join(SRC, file))) delete EXPECTED[file];

/** The routes whose answer is shown in FULL because their own gate asks for MCP write. */
const WRITE_GATED_ROUTES: Array<[method: string, path: string]> = [
  ['POST', '/api/mcp'],
  ['PATCH', '/api/mcp/:id'],
  ['POST', '/api/mcp/:id/refresh-tools'],
  ['POST', '/api/client/v1/mcp'],
  ['PATCH', '/api/client/v1/mcp/:serverKey'],
  ['POST', '/api/client/v1/mcp/:serverKey/refresh-tools'],
];
/** The routes that decide from the caller: read-gated. */
const READER_AWARE_ROUTES: Array<[method: string, path: string]> = [
  ['GET', '/api/mcp'],
  ['GET', '/api/mcp/:id'],
  ['GET', '/api/client/v1/mcp/:serverKey/execute'],
];

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === '__tests__' || name === 'node_modules' || name.startsWith('.')) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name)) out.push(full);
  }
  return out;
}

/** Comments out of the way (a `//` after a colon is a URL, not a comment), and import / export lists too. */
function code(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/\b(?:import|export)\s+(?:type\s+)?\{[^}]*\}\s*from\s*['"][^'"]+['"]/g, ' ');
}

/** The top-level arguments of the call whose `(` is at `open`, or null when it never closes. */
function argumentsOf(text: string, open: number): string[] | null {
  const args: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = '';
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      current += ch;
      if (ch === '\\') { current += text[i + 1] ?? ''; i += 1; } else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; current += ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      if (depth > 1) current += ch;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) {
        if (current.trim()) args.push(current.trim().replace(/\s+/g, ' '));
        return args;
      }
      current += ch;
      continue;
    }
    if (ch === ',' && depth === 1) { args.push(current.trim().replace(/\s+/g, ' ')); current = ''; continue; }
    current += ch;
  }
  return null;
}

interface Found { file: string; fn: string; args: string[] | 'value' }

function callSites(): Found[] {
  const found: Found[] = [];
  for (const file of sourceFiles(SRC)) {
    const rel = path.relative(SRC, file).split(path.sep).join('/');
    // The definitions themselves.
    if (rel === 'lib/services/mcp/serialize.ts') continue;
    const raw = readFileSync(file, 'utf8');
    if (!raw.includes('serializeMcpServer')) continue;
    const text = code(raw);
    for (const match of text.matchAll(/\bserializeMcpServer(?:Full)?\b/g)) {
      const end = match.index + match[0].length;
      const next = text.slice(end).match(/^\s*(.)/)?.[1];
      if (next !== '(') { found.push({ file: rel, fn: match[0], args: 'value' }); continue; }
      found.push({ file: rel, fn: match[0], args: argumentsOf(text, text.indexOf('(', end)) ?? [] });
    }
  }
  return found;
}

describe('every caller of the MCP server serializers states how locators are shown', () => {
  const sites = callSites();
  // Re-exports of the barrel carry no call; they are not in `sites`.

  it('finds the callers this guard was written for', () => {
    expect(new Set(sites.map((s) => s.file))).toEqual(new Set(Object.keys(EXPECTED)));
  });

  it('has no caller that passes the serializer on as a value (it would carry no mode)', () => {
    expect(sites.filter((s) => s.args === 'value')).toEqual([]);
  });

  it('has no call without a mode, and no mode but the three that are classified', () => {
    for (const site of sites) {
      if (site.args === 'value') continue;
      expect(site.args.length, `${site.file}: ${site.fn} states no options`).toBe(2);
      expect(MODES, `${site.file}: ${site.fn}(${site.args.join(', ')})`).toContain(site.args[1]);
    }
  });

  it('lists every call site: a new caller, or a changed mode, is classified here', () => {
    const byFile = new Map<string, string[]>();
    for (const site of sites) {
      if (site.args === 'value') continue;
      byFile.set(site.file, [...(byFile.get(site.file) ?? []), `${site.fn}|${site.args[1]}`]);
    }
    const actual = Object.fromEntries([...byFile.entries()].map(([file, list]) => [file, [...list].sort()]));
    const expected = Object.fromEntries(Object.entries(EXPECTED).map(([file, list]) => [file, [...list].sort()]));
    expect(actual).toEqual(expected);
  });

  it('shows locators in full only on routes whose gate asks for MCP write, one route per call site', () => {
    const fullSites = sites.filter((s) => s.args !== 'value' && s.args[1] === FULL);
    expect(fullSites).toHaveLength(WRITE_GATED_ROUTES.length);
    for (const [method, route] of WRITE_GATED_ROUTES) {
      const concrete = route.replace(/:\w+/g, 'x');
      expect(getPermissionServiceForPath(concrete), `${method} ${route}`).toBe('mcp');
      expect(getRequiredPermissionLevel(method, 'mcp'), `${method} ${route}`).toBe('write');
    }
  });

  it('decides from the caller on routes whose gate asks for read, one route per call site', () => {
    const decided = sites.filter((s) => s.args !== 'value' && s.args[1] === READER_AWARE);
    expect(decided).toHaveLength(READER_AWARE_ROUTES.length);
    for (const [method, route] of READER_AWARE_ROUTES) {
      const concrete = route.replace(/:\w+/g, 'x');
      expect(getPermissionServiceForPath(concrete), `${method} ${route}`).toBe('mcp');
      expect(getRequiredPermissionLevel(method, 'mcp'), `${method} ${route}`).toBe('read');
    }
  });

  it('asks the engine before it shows anything in full on a read route', () => {
    for (const file of ['server/api/plugins/mcp.ts', 'server/api/plugins/client-mcp.ts']) {
      const text = code(readFileSync(path.join(SRC, file), 'utf8'));
      expect(text, file).toMatch(/const canEdit = await requestHasMcpWrite\(request, /);
    }
  });
});
