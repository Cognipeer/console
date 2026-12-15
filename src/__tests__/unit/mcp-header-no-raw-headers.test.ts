/**
 * Source guard for the header credential of the MCP protocol routes.
 *
 * The credential is moved out of the custom header by deleting that header from `request.headers` (the live object).
 * Node keeps the original request line in `request.raw.rawHeaders` and `request.raw.headersDistinct`, which the delete
 * does not touch (pinned in mcp-header-credential-admit.test.ts). So the secret is gone from every place the
 * application reads headers FROM, as long as nothing reads those two. This test keeps it so: no source file under
 * `src/` mentions either name. A new use needs a decision about what it may see, not a quiet edit here.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const SRC = path.resolve(__dirname, '../..');
const RAW_HEADER_NAMES = /\b(rawHeaders|headersDistinct)\b/;

/**
 * Files that use one of the words for something that is not an HTTP request: a local variable of a flow importer
 * (the header text of a step). Keep this list short and each entry explained.
 */
const UNRELATED_USES: ReadonlyMap<string, string> = new Map([
  ['modules/flows/services/importers/studio/stepMap.ts', 'a local variable holding the header text of an imported step'],
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) return entry === '__tests__' || entry === 'node_modules' ? [] : sourceFiles(full);
    return /\.(ts|tsx|mts|js|mjs)$/.test(entry) && !/\.(test|spec)\.[tj]sx?$/.test(entry) ? [full] : [];
  });
}

/** `file:line` of every line that mentions one of the names. */
function mentions(text: string, file: string): string[] {
  return text.split('\n').flatMap((line, index) => (RAW_HEADER_NAMES.test(line) ? [`${file}:${index + 1}`] : []));
}

describe('nothing under src reads the raw request headers', () => {
  it('no source file mentions rawHeaders or headersDistinct (but the listed unrelated uses)', () => {
    const found = sourceFiles(SRC).flatMap((file) => {
      const relative = path.relative(SRC, file).split(path.sep).join('/');
      if (UNRELATED_USES.has(relative)) return [];
      return mentions(readFileSync(file, 'utf8'), relative);
    });
    expect(found, 'a source file reads rawHeaders / headersDistinct: they still hold a custom header the credential was moved out of').toEqual([]);
  });

  it('the listed unrelated uses are still there (the list does not rot)', () => {
    for (const [relative] of UNRELATED_USES) {
      // A file of a module the tree does not carry (the community edition) has nothing to keep.
      if (!existsSync(path.join(SRC, relative))) continue;
      expect(mentions(readFileSync(path.join(SRC, relative), 'utf8'), relative), relative).not.toEqual([]);
    }
  });

  it('control: the scan recognises the ways the raw headers are read', () => {
    for (const code of [
      'const raw = request.raw.rawHeaders;',
      'const { rawHeaders } = req;',
      "request.raw['headersDistinct']",
      'req.headersDistinct["x-api-key"]',
      'for (const [name, value] of pairs(req.rawHeaders)) {}',
    ]) {
      expect(mentions(code, 'sample.ts'), code).toEqual(['sample.ts:1']);
    }
    expect(mentions('const headers = request.headers;', 'sample.ts')).toEqual([]);
  });

  it('the scan covers the files that matter', () => {
    const files = sourceFiles(SRC).map((file) => path.relative(SRC, file).split(path.sep).join('/'));
    expect(files).toEqual(expect.arrayContaining([
      'server/api/plugin.ts',
      'server/api/mcpHeaderCredential.ts',
      'server/api/plugins/client-mcp.ts',
      'server/api/utils/clientApiContext.ts',
    ]));
  });
});
