/**
 * Config audit history is read for the caller's project only: the same key may exist in several projects of a tenant.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SQLiteProvider } from '@/lib/database/sqlite.provider';

let tmpDir = '';
let db: SQLiteProvider;

beforeAll(async () => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'cognipeer-config-audit-'));
  db = new SQLiteProvider(tmpDir, 'config_audit_main');
  await db.connect();
  await db.switchToTenant('config_audit_tenant');
});

afterAll(async () => {
  await db.disconnect();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe('listConfigAuditLogs project scope', () => {
  it('returns only the rows of the requested project', async () => {
    for (const projectId of ['p1', 'p2']) {
      await db.createConfigAuditLog({
        tenantId: 't1', projectId, configKey: 'SHARED_KEY', action: 'update',
        previousValue: `old-${projectId}`, newValue: `new-${projectId}`, performedBy: `${projectId}@x.test`,
      });
    }
    const p1 = await db.listConfigAuditLogs('SHARED_KEY', { projectId: 'p1' });
    expect(p1.map((r) => r.projectId)).toEqual(['p1']);
    const p2 = await db.listConfigAuditLogs('SHARED_KEY', { projectId: 'p2' });
    expect(p2.map((r) => r.newValue)).toEqual(['new-p2']);
    expect(await db.listConfigAuditLogs('SHARED_KEY', { projectId: 'p3' })).toEqual([]);
  });
});
