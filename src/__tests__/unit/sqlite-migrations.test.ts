/**
 * Versioned SQLite schema migrations: runner semantics and the provider's
 * main/tenant files (new file, file created before versioning, re-open).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runMigrations, type SqliteMigration } from '@/lib/database/sqlite/migrations';
import { MAIN_SCHEMA_SQL, TENANT_SCHEMA_SQL } from '@/lib/database/sqlite/schema';
import { SQLiteProvider } from '@/lib/database/sqlite.provider';

let dir = '';
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'sqlite-mig-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const versions = (db: Database.Database) =>
  (db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as Array<{ version: number }>).map((r) => r.version);
const tableExists = (db: Database.Database, name: string) =>
  !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name);

describe('runMigrations', () => {
  it('applies in order, records each, and is a no-op the second time', () => {
    const db = new Database(':memory:');
    const order: number[] = [];
    const list: SqliteMigration[] = [
      { version: 2, name: 'b', up: (d) => { order.push(2); d.exec('CREATE TABLE b (x)'); } },
      { version: 1, name: 'a', up: (d) => { order.push(1); d.exec('CREATE TABLE a (x)'); } },
    ];
    expect(runMigrations(db, list)).toEqual([1, 2]);
    expect(runMigrations(db, list)).toEqual([]);
    expect(order).toEqual([1, 2]);
    expect(versions(db)).toEqual([1, 2]);
  });

  it('rolls back a failing migration and does not record it', () => {
    const db = new Database(':memory:');
    const list: SqliteMigration[] = [
      { version: 1, name: 'ok', up: (d) => d.exec('CREATE TABLE a (x)') },
      { version: 2, name: 'bad', up: (d) => { d.exec('CREATE TABLE b (x)'); throw new Error('boom'); } },
    ];
    expect(() => runMigrations(db, list)).toThrow('boom');
    expect(versions(db)).toEqual([1]);
    expect(tableExists(db, 'b')).toBe(false);
    // Retried once fixed.
    list[1] = { version: 2, name: 'fixed', up: (d) => d.exec('CREATE TABLE b (x)') };
    expect(runMigrations(db, list)).toEqual([2]);
  });

  it('rejects duplicate versions', () => {
    const db = new Database(':memory:');
    expect(() => runMigrations(db, [
      { version: 1, name: 'a', up: () => {} },
      { version: 1, name: 'b', up: () => {} },
    ])).toThrow(/Duplicate/);
  });
});

describe('SQLiteProvider files', () => {
  it('records migrations in a new main and tenant file, and re-open is a no-op', async () => {
    const p = new SQLiteProvider(dir, 'mig_main');
    await p.connect();
    await p.switchToTenant('mig_tenant');
    await p.disconnect();

    const main = new Database(path.join(dir, 'mig_main.db'));
    const tenant = new Database(path.join(dir, 'mig_tenant.db'));
    expect(versions(main).slice(0, 2)).toEqual([1, 2]);
    expect(versions(tenant).slice(0, 3)).toEqual([1, 2, 3]);
    const before = main.prepare('SELECT appliedAt FROM schema_migrations').all();
    main.close(); tenant.close();

    const again = new SQLiteProvider(dir, 'mig_main');
    await again.connect();
    await again.switchToTenant('mig_tenant');
    await again.disconnect();
    const main2 = new Database(path.join(dir, 'mig_main.db'));
    expect(main2.prepare('SELECT appliedAt FROM schema_migrations').all()).toEqual(before);
    main2.close();
  });

  it('upgrades files created before versioning and keeps their rows', async () => {
    const main = new Database(path.join(dir, 'old_main.db'));
    main.exec(MAIN_SCHEMA_SQL);
    main.prepare(`INSERT INTO tenants (id, companyName, slug, dbName, createdAt, updatedAt) VALUES ('t1','Acme','acme','old_tenant','x','x')`).run();
    expect(tableExists(main, 'schema_migrations')).toBe(false);
    main.close();
    const tenant = new Database(path.join(dir, 'old_tenant.db'));
    tenant.exec(TENANT_SCHEMA_SQL);
    tenant.prepare(`INSERT INTO users (id, email, emailLower, password, name, tenantId, createdAt, updatedAt) VALUES ('u1','a@b.c','a@b.c','pw','A','t1','x','x')`).run();
    tenant.close();

    const p = new SQLiteProvider(dir, 'old_main');
    await p.connect();
    await p.switchToTenant('old_tenant');
    await p.disconnect();

    const m = new Database(path.join(dir, 'old_main.db'));
    const t = new Database(path.join(dir, 'old_tenant.db'));
    expect(versions(m).slice(0, 2)).toEqual([1, 2]);
    expect(versions(t).slice(0, 3)).toEqual([1, 2, 3]);
    expect((m.prepare('SELECT slug FROM tenants').all() as Array<{ slug: string }>)[0].slug).toBe('acme');
    expect((t.prepare('SELECT email FROM users').all() as Array<{ email: string }>)[0].email).toBe('a@b.c');
    m.close(); t.close();
  });

  it('adds the session scope columns (migration 4) to a tenant file recorded before it, keeping its rows', async () => {
    const cols = (db: Database.Database, table: string) =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
    const scopeColumns = ['scopeKind', 'scopeSubject', 'ownerUserId', 'rotatedFrom', 'closedAt'];
    const p = new SQLiteProvider(dir, 'mig_main');
    await p.connect();
    await p.switchToTenant('mig_tenant');
    await p.disconnect();

    // Make the tenant file look like one versioned by code from before migration 4.
    const old = new Database(path.join(dir, 'mig_tenant.db'));
    old.exec('ALTER TABLE agent_triggers DROP COLUMN session');
    for (const c of scopeColumns) old.exec(`ALTER TABLE agent_conversations DROP COLUMN ${c}`);
    old.exec('DELETE FROM schema_migrations WHERE version = 4');
    old.prepare(`INSERT INTO agent_conversations (id, tenantId, agentKey, createdBy, createdAt, updatedAt) VALUES ('c1','t1','a1','u1','x','x')`).run();
    old.close();

    const again = new SQLiteProvider(dir, 'mig_main');
    await again.connect();
    await again.switchToTenant('mig_tenant');
    await again.disconnect();

    const t = new Database(path.join(dir, 'mig_tenant.db'));
    expect(versions(t)).toContain(4);
    expect(cols(t, 'agent_triggers')).toContain('session');
    expect(cols(t, 'agent_conversations')).toEqual(expect.arrayContaining(scopeColumns));
    expect(t.prepare('SELECT id, scopeKind, closedAt FROM agent_conversations').all()).toEqual([{ id: 'c1', scopeKind: null, closedAt: null }]);
    t.close();
  });

  it('adds blockChatDownload (migration 5) to a tenant file recorded before it; old modules read it as unset and new writes work', async () => {
    const ragModule = (key: string, extra: Record<string, unknown> = {}) => ({
      tenantId: 't1', projectId: 'p1', key, name: key, embeddingModelKey: 'e', vectorProviderKey: 'v', vectorIndexKey: 'i',
      chunkConfig: { strategy: 'recursive_character' as const, chunkSize: 400, chunkOverlap: 40 }, status: 'active' as const,
      createdBy: 'u1', ...extra,
    });
    const p = new SQLiteProvider(dir, 'mig_main');
    await p.connect();
    await p.switchToTenant('mig_tenant');
    await p.createRagModule(ragModule('km-old'));
    await p.disconnect();

    // Make the tenant file look like one versioned by code from before migration 5: versions 1-4 recorded, no column.
    const old = new Database(path.join(dir, 'mig_tenant.db'));
    old.exec('ALTER TABLE rag_modules DROP COLUMN blockChatDownload');
    old.exec('DELETE FROM schema_migrations WHERE version = 5');
    old.close();

    const again = new SQLiteProvider(dir, 'mig_main');
    await again.connect();
    await again.switchToTenant('mig_tenant');
    expect((await again.findRagModuleByKey('km-old', 'p1'))?.blockChatDownload).toBeUndefined();
    await again.createRagModule(ragModule('km-new', { blockChatDownload: true }));
    expect((await again.findRagModuleByKey('km-new', 'p1'))?.blockChatDownload).toBe(true);
    await again.disconnect();

    const t = new Database(path.join(dir, 'mig_tenant.db'));
    expect(versions(t)).toContain(5);
    expect(t.prepare("SELECT key, blockChatDownload FROM rag_modules WHERE key = 'km-old'").all()).toEqual([{ key: 'km-old', blockChatDownload: null }]);
    t.close();
  });

  it('adds safety (migration 15) to a tenant file recorded before it; old modules screen nothing, writes and clears round-trip', async () => {
    const ragModule = (key: string, extra: Record<string, unknown> = {}) => ({
      tenantId: 't1', projectId: 'p1', key, name: key, embeddingModelKey: 'e', vectorProviderKey: 'v', vectorIndexKey: 'i',
      chunkConfig: { strategy: 'recursive_character' as const, chunkSize: 400, chunkOverlap: 40 }, status: 'active' as const,
      createdBy: 'u1', ...extra,
    });
    const p = new SQLiteProvider(dir, 'mig_main');
    await p.connect();
    await p.switchToTenant('mig_tenant');
    await p.createRagModule(ragModule('km-old'));
    await p.disconnect();

    const old = new Database(path.join(dir, 'mig_tenant.db'));
    old.exec('ALTER TABLE rag_modules DROP COLUMN safety');
    old.exec('DELETE FROM schema_migrations WHERE version = 15');
    old.close();

    const again = new SQLiteProvider(dir, 'mig_main');
    await again.connect();
    await again.switchToTenant('mig_tenant');
    expect((await again.findRagModuleByKey('km-old', 'p1'))?.safety).toBeUndefined();
    const safety = { ingest: { piiPolicyKey: 'kvkk', piiAction: 'mask' as const }, retrieval: { guardrailKey: 'shield', onViolation: 'fail' as const } };
    const created = await again.createRagModule(ragModule('km-new', { safety }));
    expect((await again.findRagModuleByKey('km-new', 'p1'))?.safety).toEqual(safety);
    // An explicit `undefined` clears it (the service's spelling of the API's `null`).
    await again.updateRagModule(String(created._id), { safety: undefined });
    expect((await again.findRagModuleByKey('km-new', 'p1'))?.safety).toBeUndefined();
    await again.disconnect();

    const t = new Database(path.join(dir, 'mig_tenant.db'));
    expect(versions(t)).toContain(15);
    expect(t.prepare("SELECT key, safety FROM rag_modules ORDER BY key").all()).toEqual([
      { key: 'km-new', safety: null },
      { key: 'km-old', safety: null },
    ]);
    t.close();
  });

  it('adds table documents (migration 16) to a tenant file recorded before it; schema and field guide round-trip, records page in order', async () => {
    const p = new SQLiteProvider(dir, 'mig_main');
    await p.connect();
    await p.switchToTenant('mig_tenant');
    await p.createRagModule({
      tenantId: 't1', projectId: 'p1', key: 'km-old', name: 'km-old', embeddingModelKey: 'e', vectorProviderKey: 'v', vectorIndexKey: 'i',
      chunkConfig: { strategy: 'recursive_character', chunkSize: 400, chunkOverlap: 40 }, status: 'active', createdBy: 'u1',
    });
    await p.disconnect();

    const old = new Database(path.join(dir, 'mig_tenant.db'));
    old.exec('ALTER TABLE rag_documents DROP COLUMN tableSchema');
    old.exec('ALTER TABLE rag_modules DROP COLUMN fieldGuide');
    old.exec('DELETE FROM schema_migrations WHERE version = 16');
    old.close();

    const again = new SQLiteProvider(dir, 'mig_main');
    await again.connect();
    await again.switchToTenant('mig_tenant');
    const ragModule = (await again.findRagModuleByKey('km-old', 'p1'))!;
    expect(ragModule.fieldGuide).toBeUndefined();
    const fieldGuide = { kategori: { label: 'Kategori', type: 'enum' as const, values: ['Kablo', 'Ses'] } };
    await again.updateRagModule(String(ragModule._id), { fieldGuide });
    expect((await again.findRagModuleByKey('km-old', 'p1'))?.fieldGuide).toEqual(fieldGuide);
    await again.updateRagModule(String(ragModule._id), { fieldGuide: undefined });
    expect((await again.findRagModuleByKey('km-old', 'p1'))?.fieldGuide).toBeUndefined();

    const tableSchema = {
      version: 1 as const,
      title: 'Katalog',
      sheet: 'Sayfa1',
      headerRow: 1,
      columns: [{ name: 'SKU', field: 'sku', type: 'text' as const, role: 'key' as const }],
      lastImport: { at: '2026-12-03T00:00:00.000Z', fileName: 'k.csv', rows: 3, added: 3, updated: 0, unchanged: 0, removed: 0, failed: 0 },
    };
    const doc = await again.createRagDocument({
      tenantId: 't1', projectId: 'p1', ragModuleKey: 'km-old', fileName: 'k.csv', size: 10, status: 'pending', tableSchema, createdBy: 'u1',
    });
    const id = String(doc._id);
    expect((await again.findRagDocumentById(id))?.tableSchema).toEqual(tableSchema);
    expect((await again.listRagDocuments('km-old', { projectId: 'p1' }))[0]?.tableSchema).toEqual(tableSchema);

    await again.bulkInsertRagChunks([402, 200, 301].map((chunkIndex) => ({
      tenantId: 't1', projectId: 'p1', ragModuleKey: 'km-old', documentId: id, chunkIndex, vectorId: `v${chunkIndex}`, content: `c${chunkIndex}`,
    })) as never);
    const first = await again.findRagChunksPageByDocumentId(id, { limit: 2, offset: 0 });
    expect(first.total).toBe(3);
    expect(first.chunks.map((chunk) => chunk.chunkIndex)).toEqual([200, 301]);
    expect((await again.findRagChunksPageByDocumentId(id, { limit: 2, offset: 2 })).chunks.map((chunk) => chunk.chunkIndex)).toEqual([402]);
    await again.disconnect();

    const t = new Database(path.join(dir, 'mig_tenant.db'));
    expect(versions(t)).toContain(16);
    t.close();
  });
});
