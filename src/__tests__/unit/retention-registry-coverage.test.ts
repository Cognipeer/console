/**
 * Every collection the console creates is accounted for: a retention target or a legacy entry with its default
 * (src/lib/retention/targets.ts), or listed with the reason it is not a record of activity
 * (../helpers/retentionCollections.ts). A new collection that is neither fails here, whatever its name: that is how a
 * table grows without bound. Enterprise modules are checked by their own registry test.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';

import { describe, expect, it } from 'vitest';

import { SQLiteProvider } from '@/lib/database/sqlite.provider';
import { RETENTION_AGE_INDEXES, TENANT_DB_INDEXES } from '@/lib/database/mongodb/indexManifest';
import { RETENTION_CLASSES } from '@/lib/retention/classes';
import { getRetentionTargets } from '@/lib/retention/targets';
import {
  CORE_NOT_ACTIVITY,
  ENTERPRISE_OWNED,
  mongoCollectionNames,
  registeredCollections,
  scanCreatedTables,
  sourceFiles,
} from '../helpers/retentionCollections';

const ROOT = path.resolve(__dirname, '../../lib/database');

/** The SQLite tenant/main schemas and the MongoDB collection list (literal names; `enterprise*` files are not ours). */
function collectionNames(): Set<string> {
  const { names } = scanCreatedTables(sourceFiles(path.join(ROOT, 'sqlite'), { skip: /^enterprise/ }), { resolve: false });
  for (const name of mongoCollectionNames(path.join(ROOT, 'mongodb', 'base.ts'))) names.add(name);
  return names;
}

describe('retention registry coverage', () => {
  it('finds the collections (sanity)', () => {
    const names = collectionNames();
    expect(names.has('model_usage_logs')).toBe(true);
    expect(names.has('agent_tracing_events')).toBe(true);
    expect(names.has('users')).toBe(true);
  });

  it('every collection is registered or listed with the reason it is not a record of activity', () => {
    const covered = registeredCollections();
    const missing = [...collectionNames()]
      .filter((name) => !covered.has(name) && !(name in CORE_NOT_ACTIVITY) && !ENTERPRISE_OWNED.has(name))
      .sort();
    expect(
      missing,
      'register these in src/lib/retention/targets.ts, or list them with a reason in src/__tests__/helpers/retentionCollections.ts: '
        + missing.join(', '),
    ).toEqual([]);
  });

  it('a collection listed as not a record of activity is not also registered', () => {
    const covered = registeredCollections();
    expect(Object.keys(CORE_NOT_ACTIVITY).filter((name) => covered.has(name))).toEqual([]);
  });

  it('every engine target has a MongoDB index leading on its age field', () => {
    const listed = new Set(RETENTION_AGE_INDEXES.map(([collection, field]) => `${collection}.${field}`));
    // A few rows per alert; incidents are left out of RETENTION_AGE_INDEXES.
    for (const target of getRetentionTargets().filter((t) => t.edition === 'core' && t.collection !== 'incidents')) {
      expect(listed.has(`${target.collection}.${target.timeField}`), `${target.collection}.${target.timeField}`).toBe(true);
      const leads = (TENANT_DB_INDEXES[target.collection] ?? []).some((def) => Object.keys(def.key as object)[0] === target.timeField);
      expect(leads, target.collection).toBe(true);
    }
  });

  it('every field a core target names is a column of its SQLite table', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'cognipeer-retention-fields-'));
    const db = new SQLiteProvider(dir, 'retention_fields_main');
    try {
      await db.connect();
      await db.switchToTenant('retention_fields_tenant');
      const raw = (db as unknown as { getTenantDb(): Database.Database }).getTenantDb();
      const columnsOf = (table: string) => new Set((raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
      const problems: string[] = [];
      // Thread rollups exist on MongoDB only.
      for (const target of getRetentionTargets().filter((t) => t.edition === 'core' && t.collection !== 'agent_tracing_threads')) {
        const columns = columnsOf(target.collection);
        const fields = [
          target.timeField,
          target.projectField,
          target.cascade?.parentField,
          ...(target.guard ?? []).map((g) => g.field),
          ...target.phases.flatMap((p) => (p.fields ?? []).flatMap((f) => [f.field, f.keepAs?.field])),
          target.files?.field,
          ...(target.files?.rowFields ?? []),
        ].filter((f): f is string => Boolean(f));
        for (const field of fields) if (!columns.has(field)) problems.push(`${target.collection}.${field}`);
        for (const child of target.cascade?.children ?? []) {
          if (!columnsOf(child.collection).has(child.field)) problems.push(`${child.collection}.${child.field}`);
        }
      }
      expect(problems).toEqual([]);
    } finally {
      await db.disconnect();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('target ids are unique and every phase names a class with a default', () => {
    const ids = getRetentionTargets().map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const target of getRetentionTargets()) {
      expect(target.phases.length, target.id).toBeGreaterThan(0);
      for (const phase of target.phases) {
        expect(RETENTION_CLASSES[phase.class], `${target.id}: ${phase.class}`).toBeDefined();
        // A redact phase clears content fields, or (only) removes the target's files.
        if (phase.action === 'redact' && target.files?.clearWith !== phase.class) {
          expect(phase.fields?.length, target.id).toBeGreaterThan(0);
        }
        if (target.files?.clearWith) {
          expect(target.phases.some((p) => p.action === 'redact' && p.class === target.files?.clearWith), target.id).toBe(true);
        }
      }
    }
  });
});
