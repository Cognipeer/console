/**
 * Every text or JSON column of a core retention target with a content phase is declared: content (cleared at the
 * content days) or kept (the target's `keeps`). A new column in neither fails here (../helpers/retentionFieldCoverage).
 * The enterprise targets have their own test (modules/data-retention).
 */
import type Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { REDACTED_AT_COLUMN, REDACTED_AT_CORE_TABLES } from '@/lib/database/provider/retentionStamp';
import { getRetentionTargets, type RetentionTarget } from '@/lib/retention/targets';
import { contentFieldsOf, fieldCoverageIssues } from '../helpers/retentionFieldCoverage';
import { makeProviderHandle, type ProviderHandle } from './db-parity.helper';

describe('retention field coverage (core)', () => {
  let handle: ProviderHandle;
  let raw: Database.Database;
  const core = () => getRetentionTargets().filter((target) => target.edition === 'core');

  beforeAll(async () => {
    handle = (await makeProviderHandle('sqlite'))!;
    await handle.setup();
    const db = handle.getDb();
    const slug = `fields-${Date.now().toString(36)}`;
    await db.createTenant({ companyName: 'Fields', slug, dbName: `tenant_${slug}`, licenseType: 'ENTERPRISE', ownerId: 'pending' } as never);
    await db.switchToTenant(`tenant_${slug}`);
    raw = (db as unknown as { getTenantDb(): Database.Database }).getTenantDb();
  }, 60_000);

  afterAll(async () => {
    await handle?.teardown();
  });

  it('declares every text and JSON column of each content target as content or kept', () => {
    expect(core().filter((target) => contentFieldsOf(target).length > 0).length).toBeGreaterThanOrEqual(14);
    expect(fieldCoverageIssues(raw, core())).toEqual([]);
  });

  it('reports a column that is neither, a declared field the table lacks, and a field declared twice', () => {
    const usage = core().find((target) => target.id === 'model_usage_logs')!;
    const broken: RetentionTarget = { ...usage, keeps: [...(usage.keeps ?? []).filter((field) => field !== 'routing'), 'nope', 'providerRequest'] };
    expect(fieldCoverageIssues(raw, [broken])).toEqual([
      'model_usage_logs: declares nope, which model_usage_logs does not have',
      'model_usage_logs: providerRequest is declared both content and kept',
      'model_usage_logs: routing is neither content nor kept',
    ]);
  });

  it('every core table with a content phase has the redaction stamp column', () => {
    const tables = new Set(core().filter((target) => contentFieldsOf(target).length > 0).map((target) => target.collection));
    for (const table of tables) {
      expect(REDACTED_AT_CORE_TABLES, table).toContain(table);
      const columns = raw.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
      expect(columns.map((column) => column.name), table).toContain(REDACTED_AT_COLUMN);
    }
  });
});
