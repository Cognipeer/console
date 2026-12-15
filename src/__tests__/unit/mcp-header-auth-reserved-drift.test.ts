/**
 * The list of header names an admin may not choose for MCP header authentication
 * (`@/lib/services/mcp/headerAuth`) must follow "every other header this application reads".
 *
 * This reads the source: every request header the API layer, the IAM layer, the runtime-context helper and the UI
 * middleware read (`request.headers['x']`, `request.headers.x`, `getHeaderValue(request, 'x')`, a `*_HEADER = 'x'`
 * constant, `headers.get('x')`) must be reserved, or be on the short, commented waiver list below. A new read of a
 * header that nobody reserved fails here, so the list cannot fall behind the code.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isReservedMcpHeaderName } from '@/lib/services/mcp/headerAuth';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Folders scanned (recursively) and single files; test files are never scanned. */
const SCAN_DIRS = ['server/api', 'lib/iam'];
const SCAN_FILES = ['lib/services/runtimeContext.ts', 'middleware.ts'];
/** The `api` folder of every module under `src/modules` (enterprise routes); the community edition has none, which is fine. */
const MODULE_API_DIRS = (() => {
  try {
    return readdirSync(path.join(SRC, 'modules'))
      .map((name) => path.join('modules', name, 'api'))
      .filter((dir) => {
        try {
          return statSync(path.join(SRC, dir)).isDirectory();
        } catch {
          return false;
        }
      });
  } catch {
    return [];
  }
})();

/**
 * Names read by route families the MCP protocol routes can never reach (the routes that take the credential
 * channel only exist for `/client/v1/mcp/:serverKey/message|sse`). A custom MCP header with one of these names
 * cannot collide with the read, so they need no reservation. Each entry says where it is read.
 */
const WAIVED: Record<string, { file: string; reason: string }> = {
  'x-twilio-signature': { file: 'modules/realtime/api/realtime-telephony.ts', reason: 'realtime telephony webhook (signature of the vendor call)' },
};

const NOT_HEADERS = new Set(['get', 'has', 'set', 'entries', 'keys', 'values', 'append', 'delete', 'foreach', 'tostring', 'hasownproperty']);

/** Lower-case names of the request headers a source text reads. */
function extractHeaderReads(source: string): string[] {
  const names = new Set<string>();
  const add = (name: string | undefined) => {
    if (name) names.add(name.trim().toLowerCase());
  };
  const QUOTED = '([\'"`])([^\'"`]+)\\1';
  // request.headers['x'] / req.headers["x"] / request.raw.headers['x']
  for (const m of source.matchAll(new RegExp(`\\b(?:request|req)(?:\\.raw)?\\.headers\\[\\s*${QUOTED}\\s*\\]`, 'g'))) add(m[2]);
  // A bare headers['x'] (the injected header bag): lower-case names only, as a read of an incoming header is, so a
  // response header being assembled ('Cache-Control') is not taken for a read.
  for (const m of source.matchAll(/(?<![.\w])headers\[\s*(['"`])([a-z0-9-]+)\1\s*\]/g)) add(m[2]);
  // request.headers.authorization
  for (const m of source.matchAll(/\b(?:request|req)(?:\.raw)?\.headers\.([A-Za-z_][A-Za-z0-9_]*)\b(?!\s*\()/g)) {
    if (!NOT_HEADERS.has(m[1].toLowerCase())) add(m[1]);
  }
  // getHeaderValue(request, 'x') / headerOf(request, 'x') / headerValue(request.headers, 'x')
  for (const m of source.matchAll(new RegExp(`\\b(?:getHeaderValue|headerOf|headerValue|readHeader)\\(\\s*[A-Za-z_.]+\\s*,\\s*${QUOTED}`, 'g'))) add(m[2]);
  // headers.get('x') on a Web Headers object
  for (const m of source.matchAll(new RegExp(`\\bheaders\\.get\\(\\s*${QUOTED}\\s*\\)`, 'g'))) add(m[2]);
  // export const USER_TOKEN_HEADER = 'x-cognipeer-user-token'
  for (const m of source.matchAll(new RegExp(`\\b[A-Z][A-Z0-9_]*_HEADER(?:_NAME)?\\s*(?::[^=]+)?=\\s*${QUOTED}`, 'g'))) add(m[2]);
  return [...names];
}

/** The names of `names` that are neither reserved nor waived. */
function unclassifiedHeaderReads(names: string[]): string[] {
  return names.filter((name) => !isReservedMcpHeaderName(name) && !(name in WAIVED));
}

function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(path.join(SRC, dir))) {
      const rel = path.join(dir, entry);
      const stat = statSync(path.join(SRC, rel));
      if (stat.isDirectory()) {
        if (entry === '__tests__' || entry === 'node_modules') continue;
        walk(rel);
      } else if (/\.(ts|tsx|mts)$/.test(entry) && !/\.(test|spec)\.[a-z]+$/.test(entry)) {
        out.push(rel);
      }
    }
  };
  for (const dir of [...SCAN_DIRS, ...MODULE_API_DIRS]) walk(dir);
  for (const file of SCAN_FILES) out.push(file);
  return out;
}

describe('the reserved MCP header names cover every request header the app reads', () => {
  const reads = new Map<string, string[]>();
  for (const file of sourceFiles()) {
    for (const name of extractHeaderReads(readFileSync(path.join(SRC, file), 'utf8'))) {
      reads.set(name, [...(reads.get(name) ?? []), file]);
    }
  }

  it('finds the reads it is meant to find (the scan itself has not gone blind)', () => {
    const found = [...reads.keys()];
    for (const expected of [
      'authorization', 'user-agent', 'origin', 'host', 'content-type', 'x-forwarded-proto', 'x-cognipeer-user-token',
      'x-cognipeer-session-id', 'idempotency-key', 'prefer', 'last-event-id', 'x-user-id', 'x-tenant-db-name',
    ]) {
      expect(found, expected).toContain(expected);
    }
    expect(sourceFiles().length).toBeGreaterThan(100);
    expect(found.length).toBeGreaterThan(20);
  });

  it('every header the app reads is reserved or waived', () => {
    const missing = unclassifiedHeaderReads([...reads.keys()]).map((name) => `${name}  (read in ${reads.get(name)!.slice(0, 3).join(', ')})`);
    expect(missing, 'reserve these in src/lib/services/mcp/headerAuth.ts, or waive them here with the reason').toEqual([]);
  });

  it('every waiver is still read where it says, and is not reserved (the waiver list does not rot)', () => {
    for (const [name, { file }] of Object.entries(WAIVED)) {
      // The community edition does not ship the enterprise module, so there is nothing to check there.
      if (!existsSync(path.join(SRC, file))) continue;
      expect(reads.get(name) ?? [], `${name} is no longer read in ${file}: drop its waiver`).toContain(file);
      expect(isReservedMcpHeaderName(name), `${name} is reserved: drop its waiver`).toBe(false);
    }
  });

  describe('the scan itself', () => {
    it('reads every form the app uses', () => {
      const source = `
        const a = request.headers['X-Custom-One'];
        const b = req.headers["x-custom-two"];
        const c = request.headers.referer;
        const d = getHeaderValue(request, 'x-custom-three');
        const e = headerOf(request, 'x-custom-four');
        const f = res.headers.get('x-custom-five');
        export const FOO_HEADER = 'x-custom-six';
        export const BAR_HEADER_NAME: string = 'X-Custom-Seven';
        const g = headers['x-custom-eight'];
        const h = request.raw.headers['x-custom-nine'];
        const ignored = request.headers.get;
        const alsoIgnored = result.headers['x-not-a-request-read'];
        const response = reply.header('x-custom-written', '1');
      `;
      expect(extractHeaderReads(source).sort()).toEqual([
        'referer', 'x-custom-eight', 'x-custom-five', 'x-custom-four', 'x-custom-nine', 'x-custom-one', 'x-custom-seven', 'x-custom-six',
        'x-custom-three', 'x-custom-two',
      ]);
    });

    it('flags a new read of a header nobody reserved, and not a reserved or waived one (negative control)', () => {
      const added = extractHeaderReads(`
        const key = request.headers['x-api-key'];
        const sig = request.headers['x-twilio-signature'];
        const fwd = request.headers['x-forwarded-for'];
        const tok = getHeaderValue(request, 'x-new-customer-token');
      `);
      expect(unclassifiedHeaderReads(added).sort()).toEqual(['x-api-key', 'x-new-customer-token']);
    });
  });
});
