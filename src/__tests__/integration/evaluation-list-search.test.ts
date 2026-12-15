/**
 * Evaluation dataset list search on BOTH providers: search terms are matched
 * literally (regex metacharacters carry no special meaning) and a
 * non-string search is ignored.
 */
import { beforeAll, expect, it } from 'vitest';

import { describeForEachProvider } from './db-parity.helper';

const suffix = (): string => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

describeForEachProvider('evaluation list search', (getDb) => {
  const tenantId = 'tenant-eval-list-search';
  const dbName = `tenant_eval_list_search_${suffix()}`;
  const projectId = `project-${suffix()}`;

  beforeAll(async () => {
    const db = getDb();
    await db.switchToTenant(dbName);
    const names = ['Alpha (v2)', 'Alpha v2', 'Plain name'];
    for (const [index, name] of names.entries()) {
      await db.createEvaluationDataset({
        tenantId,
        projectId,
        key: `ds-${index}-${suffix()}`,
        name,
        source: 'manual',
        createdBy: 'user-1',
      });
    }
  });

  it('matches search terms literally', async () => {
    const db = getDb();
    const hits = await db.listEvaluationDatasets({ projectId, search: '(v2)' });
    expect(hits.map((d) => d.name)).toEqual(['Alpha (v2)']);
  });

  it('does not treat the term as a pattern', async () => {
    const db = getDb();
    expect(await db.listEvaluationDatasets({ projectId, search: '.*' })).toHaveLength(0);
    expect(await db.listEvaluationDatasets({ projectId, search: '[' })).toHaveLength(0);
  });
});
