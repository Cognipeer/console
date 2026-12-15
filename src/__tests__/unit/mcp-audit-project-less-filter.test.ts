/**
 * `listMcpAuditLogs({ projectId: null })` reads only the rows written without a project (tenant-wide servers):
 * SQLite runs it for real, MongoDB gets a null match (null or missing field).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { SQLiteProvider } from '@/lib/database/sqlite.provider';
import { McpServerMixin as MongoMcpMixin } from '@/lib/database/mongodb/mcp-server.mixin';

let tmpDir = '';
let db: SQLiteProvider;

beforeAll(async () => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'cognipeer-mcp-audit-'));
  db = new SQLiteProvider(tmpDir, 'mcp_audit_main');
  await db.connect();
  await db.switchToTenant('mcp_audit_tenant');
  await db.createMcpAuditLog({ tenantId: 't1', serverKey: 'k', action: 'update', performedBy: 'wide' });
  await db.createMcpAuditLog({ tenantId: 't1', projectId: 'p1', serverKey: 'k', action: 'update', performedBy: 'p1' });
});

afterAll(async () => {
  await db.disconnect();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe('listMcpAuditLogs project filter', () => {
  it('sqlite: null reads only the project-less rows, a project id only its own', async () => {
    expect((await db.listMcpAuditLogs({ serverKey: 'k', projectId: null })).map((r) => r.performedBy)).toEqual(['wide']);
    expect((await db.listMcpAuditLogs({ serverKey: 'k', projectId: 'p1' })).map((r) => r.performedBy)).toEqual(['p1']);
    expect(await db.listMcpAuditLogs({ serverKey: 'k', projectId: 'p2' })).toEqual([]);
  });

  it('mongodb: null becomes a null match, a project id an equality match', async () => {
    let captured: Record<string, unknown> | undefined;
    const collection = () => ({
      find: vi.fn((filter: Record<string, unknown>) => {
        captured = filter;
        return { sort: () => ({ skip: () => ({ limit: () => ({ toArray: async () => [] }) }) }) };
      }),
    });
    class Base {
      getTenantDb() { return { collection }; }
    }
    const Mixin = MongoMcpMixin(Base as never) as unknown as new () => Record<string, (...a: unknown[]) => Promise<unknown>>;
    const mongo = new Mixin();
    await mongo.listMcpAuditLogs({ serverKey: 'k', projectId: null });
    expect(captured).toEqual({ serverKey: 'k', projectId: null });
    await mongo.listMcpAuditLogs({ serverKey: 'k', projectId: 'p1' });
    expect(captured).toEqual({ serverKey: 'k', projectId: 'p1' });
  });
});
