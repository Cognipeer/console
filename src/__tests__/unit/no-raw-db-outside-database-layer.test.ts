/**
 * Nothing outside src/lib/database reads a tenant database through a raw handle: every read is a named
 * provider method, implemented once per provider. This fails when getRawDb (or a module named rawDb) comes back.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = path.resolve(__dirname, '../..');
const DATABASE_LAYER = path.join(SRC, 'lib', 'database');
const SELF = path.resolve(__filename);

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name !== 'node_modules') yield* sources(full);
    } else if (/\.(ts|tsx|mts)$/.test(name)) {
      yield full;
    }
  }
}

describe('raw database handles', () => {
  it('getRawDb is not used outside lib/database', () => {
    const offenders = [...sources(SRC)]
      .filter((file) => !file.startsWith(DATABASE_LAYER + path.sep) && file !== SELF)
      .filter((file) => /\bgetRawDb\b|database\/rawDb['"]|alerts\/metrics\/dbHelper['"]/.test(readFileSync(file, 'utf8')))
      .map((file) => path.relative(SRC, file));
    expect(offenders).toEqual([]);
  });
});
