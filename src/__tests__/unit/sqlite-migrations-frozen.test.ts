import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { MAIN_SCHEMA_SQL, TENANT_SCHEMA_SQL } from '@/lib/database/sqlite/schema';

/**
 * Baseline migrations are recorded once per file and never rerun. If one of
 * these pieces changes, existing databases will not get the change. Add a new
 * numbered migration instead. Update a hash here only for a pure refactor
 * that does not change the resulting schema.
 */
const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);

function methodBody(src: string, name: string): string {
  const start = src.indexOf(`private ${name}(`);
  if (start < 0) throw new Error(`method ${name} not found`);
  const open = src.indexOf('{', src.indexOf(')', start));
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`method ${name} not closed`);
}

const baseSrc = fs.readFileSync(
  path.resolve(__dirname, '../../lib/database/sqlite/base.ts'),
  'utf8',
);

const FROZEN: Record<string, string> = {
  MAIN_SCHEMA_SQL: '96295e795c75b9bf',
  TENANT_SCHEMA_SQL: 'd559fb71ab7c8a31',
  applyMainMigrations: '4912d74e0f4ed93b',
  applyTenantMigrations: '13f722ac608d8773',
  applyTenantIndexes: '9b4668c5287b3209',
};

const actual: Record<string, string> = {
  MAIN_SCHEMA_SQL: sha(MAIN_SCHEMA_SQL),
  TENANT_SCHEMA_SQL: sha(TENANT_SCHEMA_SQL),
  applyMainMigrations: sha(methodBody(baseSrc, 'applyMainMigrations')),
  applyTenantMigrations: sha(methodBody(baseSrc, 'applyTenantMigrations')),
  applyTenantIndexes: sha(methodBody(baseSrc, 'applyTenantIndexes')),
};

describe('frozen baseline migrations', () => {
  for (const key of Object.keys(FROZEN)) {
    it(`${key} is unchanged (add a new numbered migration instead)`, () => {
      expect(actual[key]).toBe(FROZEN[key]);
    });
  }
});
