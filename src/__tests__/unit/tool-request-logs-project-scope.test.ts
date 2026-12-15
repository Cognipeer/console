/**
 * Tool request logs are read for one project: tool keys are unique per project, so another project of the
 * tenant may hold a tool with the same key. List, count and aggregate all honour the project filter.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { SQLiteProvider } from '@/lib/database/sqlite.provider';

let tmpDir = '';
let db: SQLiteProvider;

beforeAll(async () => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'cognipeer-tool-logs-'));
  db = new SQLiteProvider(tmpDir, 'tool_logs_main');
  await db.connect();
  await db.switchToTenant('tool_logs_tenant');
  for (const projectId of ['p1', 'p2', 'p2', undefined]) {
    await db.createToolRequestLog({
      tenantId: 't1', projectId, toolKey: 'github', actionKey: 'list', actionName: 'List', status: 'success',
      requestPayload: { project: projectId ?? null },
    });
  }
});

afterAll(async () => {
  await db.disconnect();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe('tool request logs project scope', () => {
  it('never returns the rows written without a project for a project read', async () => {
    const rows = await db.listToolRequestLogs('github', { projectId: 'p1' });
    expect(rows.every((r) => r.projectId === 'p1')).toBe(true);
    expect(await db.countToolRequestLogs('github', { projectId: 'p3' })).toBe(0);
  });

  it('lists only the rows of the requested project', async () => {
    const rows = await db.listToolRequestLogs('github', { projectId: 'p1' });
    expect(rows).toHaveLength(1);
    expect(rows[0].projectId).toBe('p1');
  });

  it('counts only the rows of the requested project', async () => {
    expect(await db.countToolRequestLogs('github', { projectId: 'p1' })).toBe(1);
    expect(await db.countToolRequestLogs('github', { projectId: 'p2' })).toBe(2);
    expect(await db.countToolRequestLogs('github', { projectId: 'p3' })).toBe(0);
  });

  it('aggregates only the rows of the requested project', async () => {
    const agg = await db.aggregateToolRequestLogs('github', { projectId: 'p2' });
    expect(agg.totalRequests).toBe(2);
  });
});
