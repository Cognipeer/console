/**
 * A guardrail evaluation log names the agent whose run it evaluated (`agentKey`, tenant migration 19): written and read
 * back the same on every provider, and absent (not null) when the caller is not an agent.
 */
import { beforeEach, expect, it } from 'vitest';
import type { DatabaseProvider } from '@/lib/database';
import { describeForEachProvider } from './db-parity.helper';

describeForEachProvider('guardrail evaluation log agentKey', (getDb: () => DatabaseProvider) => {
  let tenantId: string;

  beforeEach(async () => {
    const slug = `gk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const db = getDb();
    tenantId = String((await db.createTenant({ companyName: 'Guardrail key', slug, dbName: `tenant_${slug}`, licenseType: 'FREE', ownerId: 'u1' }))._id);
    await db.switchToTenant(`tenant_${slug}`);
  });

  it('keeps the agent of the run, and nothing for another caller', async () => {
    const db = getDb();
    const base = {
      tenantId, projectId: 'p1', guardrailId: 'g1', guardrailKey: 'no-secrets', guardrailName: 'No secrets', guardrailType: 'regex',
      target: 'input.pre', action: 'block', passed: false, findings: [], source: 'agent', decision: 'block',
    } as const;
    await db.createGuardrailEvaluationLog({ ...base, agentKey: 'support-bot' } as unknown as Parameters<DatabaseProvider['createGuardrailEvaluationLog']>[0]);
    await db.createGuardrailEvaluationLog({ ...base, source: 'evaluate-api' } as unknown as Parameters<DatabaseProvider['createGuardrailEvaluationLog']>[0]);
    const logs = await db.listGuardrailEvaluationLogs('g1', { passed: false });
    expect(logs.map((l) => l.agentKey ?? undefined).sort()).toEqual(['support-bot', undefined]);
    expect(logs.find((l) => l.source === 'evaluate-api')?.agentKey ?? undefined).toBeUndefined();
  });
});
