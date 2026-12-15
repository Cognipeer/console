/**
 * Cross-tenant isolation of the quality domains (see isolation.helper.ts): evaluation datasets, items, suites, runs and
 * targets, red-team campaigns, runs, attempts and probes, analysis definitions, runs and results, guardrails, word lists
 * and evaluation logs, PII policies, prompts, versions and comments. Every probe writes twin data in tenants A and B
 * (same keys, project ids, item ids and attempt keys) and attacks A from B, including the claim and sweep queries that
 * workers run (a sweep from B must never fail, claim or reap A's runs).
 */

import { expect } from 'vitest';
import { attempt, describeIsolation, exposesNothing, idOf, type IsolationTenant } from './isolation.helper';

const PROJECT = 'p1';
const ids = (rows: Array<{ _id?: unknown; id?: unknown }>) => rows.map((row) => idOf(row)).sort();
const msg = (content: string) => [{ role: 'user' as const, content }];
const future = () => new Date(Date.now() + 3_600_000);

describeIsolation('Quality: evaluation', (probe) => {
  probe('datasets and items: twin keys and item ids; B cannot read, edit, append to or delete A\'s', async ({ db, a, b, inA, inB }) => {
    const dataset = (t: IsolationTenant) => db.createEvaluationDataset({ tenantId: t.tenantId, projectId: PROJECT, key: 'ds', name: `DS of ${t.slug}`, source: 'manual', createdBy: 'u1' } as never);
    const dsA = await inA(async () => { const d = await dataset(a); await db.createEvaluationDatasetItems(idOf(d), [{ id: 'a', input: msg('secret-a') }, { id: 'b', input: msg('two') }]); return d; });
    await inB(async () => { const d = await dataset(b); await db.createEvaluationDatasetItems(idOf(d), [{ id: 'a', input: msg('beta') }]); });

    await inB(async () => {
      expect(await attempt(() => db.findEvaluationDatasetById(idOf(dsA)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.listEvaluationDatasetItems(idOf(dsA)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.countEvaluationDatasetItems(idOf(dsA)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findEvaluationDatasetItem(idOf(dsA), 'a'))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateEvaluationDatasetItem(idOf(dsA), 'a', { input: msg('hijacked') } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteEvaluationDatasetItem(idOf(dsA), 'a'))).toSatisfy(exposesNothing);
      await attempt(() => db.createEvaluationDatasetItems(idOf(dsA), [{ id: 'planted', input: msg('x') }]));
      await attempt(() => db.replaceEvaluationDatasetItems(idOf(dsA), []));
      expect(await attempt(() => db.patchEvaluationDatasetMetadata(idOf(dsA), { parity: { status: 'x' } }))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateEvaluationDataset(idOf(dsA), { name: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteEvaluationDataset(idOf(dsA)))).toSatisfy(exposesNothing);
      expect((await db.findEvaluationDatasetByKey('ds', PROJECT))?.name).toMatch(/^DS of /);
      expect((await db.listEvaluationDatasets()).length).toBe(1);
    });
    await inA(async () => {
      expect((await db.findEvaluationDatasetById(idOf(dsA)))?.name).toBe(`DS of ${a.slug}`);
      expect((await db.listEvaluationDatasetItems(idOf(dsA))).map((i) => i.id)).toEqual(['a', 'b']);
      expect(await db.countEvaluationDatasetItems(idOf(dsA))).toBe(2);
    });
  });

  probe('suites, targets and runs: B cannot claim, cancel, fail or list A\'s runs; sweeps from B leave A\'s runs alone', async ({ db, a, b, inA, inB }) => {
    const suite = (t: IsolationTenant) => db.createEvaluationSuite({ tenantId: t.tenantId, projectId: PROJECT, key: 's', name: `Suite of ${t.slug}`, targetKey: 't1', datasetKey: 'd1', scorers: [{ type: 'assertion', weight: 1 }], createdBy: 'u1' } as never);
    const target = (t: IsolationTenant) => db.createEvaluationTarget({ tenantId: t.tenantId, projectId: PROJECT, key: 't1', name: `Target of ${t.slug}`, kind: 'model', modelKey: 'gpt', createdBy: 'u1' } as never);
    const run = (t: IsolationTenant, over: Record<string, unknown> = {}) => db.createEvaluationRun({ tenantId: t.tenantId, projectId: PROJECT, suiteKey: 's', targetKey: 't1', datasetKey: 'd1', status: 'pending', mode: 'async', progress: { total: 2, completed: 0, failed: 0 }, items: [], createdBy: 'u1', ...over } as never);
    const seeded = await inA(async () => ({ suite: await suite(a), target: await target(a), pending: await run(a), running: await run(a, { status: 'running', startedAt: new Date(Date.now() - 86_400_000), heartbeatAt: new Date(Date.now() - 86_400_000) }) }));
    const runB = await inB(async () => { await suite(b); await target(b); await run(b, { status: 'running', startedAt: new Date(Date.now() - 86_400_000), heartbeatAt: new Date(Date.now() - 86_400_000) }); return run(b); });

    await inB(async () => {
      expect(await attempt(() => db.findEvaluationSuiteById(idOf(seeded.suite)))).toSatisfy(exposesNothing);
      expect((await db.findEvaluationSuiteByKey('s', PROJECT))?.name).toMatch(/^Suite of iso-b-/);
      expect(ids(await db.listEvaluationSuites())).not.toContain(idOf(seeded.suite));
      expect(await attempt(() => db.updateEvaluationSuite(idOf(seeded.suite), { name: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteEvaluationSuite(idOf(seeded.suite)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findEvaluationTargetById(idOf(seeded.target)))).toSatisfy(exposesNothing);
      expect((await db.findEvaluationTargetByKey('t1', PROJECT))?.name).toMatch(/^Target of iso-b-/);
      expect(await attempt(() => db.updateEvaluationTarget(idOf(seeded.target), { name: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteEvaluationTarget(idOf(seeded.target)))).toSatisfy(exposesNothing);

      expect(await attempt(() => db.findEvaluationRunById(idOf(seeded.pending)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.claimEvaluationRun(idOf(seeded.pending), new Date()))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.touchEvaluationRun(idOf(seeded.running), new Date()))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.requestEvaluationRunCancel(idOf(seeded.pending), new Date()))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateEvaluationRun(idOf(seeded.pending), { status: 'failed' } as never))).toSatisfy(exposesNothing);
      expect(await db.listEvaluationRuns({ suiteKey: 's' }).then(ids)).not.toContain(idOf(seeded.pending));
      expect(await db.listEvaluationRunSummaries({ suiteKey: 's' }).then(ids)).not.toContain(idOf(seeded.pending));
      expect(await db.countEvaluationRuns({ suiteKey: 's' })).toBe(2);
      expect(await db.listEvaluationRunsByStatus(['pending', 'running']).then(ids)).not.toContain(idOf(seeded.running));
      // Sweeps: only B's rows change.
      expect(await db.failStaleEvaluationRuns(future(), 'Worker lost')).toBe(1);
      expect(await db.expirePendingEvaluationRuns(future(), 'Never started')).toBe(1);
      expect((await db.findEvaluationRunById(idOf(runB)))?.status).toBe('failed');
      expect(await attempt(() => db.deleteEvaluationRun(idOf(seeded.pending)))).toSatisfy(exposesNothing);
    });
    await inA(async () => {
      expect((await db.findEvaluationRunById(idOf(seeded.pending)))?.status).toBe('pending');
      expect((await db.findEvaluationRunById(idOf(seeded.running)))?.status).toBe('running');
      expect((await db.findEvaluationSuiteById(idOf(seeded.suite)))?.name).toBe(`Suite of ${a.slug}`);
      expect(await db.countEvaluationRuns({ suiteKey: 's' })).toBe(2);
      expect((await db.claimEvaluationRun(idOf(seeded.pending), new Date()))?.status).toBe('running');
    });
  });
});

describeIsolation('Quality: red team and analysis', (probe) => {
  probe('red-team: twin campaign keys and attempt keys; B cannot update, reap or read A\'s runs and attempts', async ({ db, a, b, inA, inB }) => {
    const campaign = (t: IsolationTenant) => db.createRedTeamCampaign({ tenantId: t.tenantId, projectId: PROJECT, key: 'c', name: `Campaign of ${t.slug}`, targetKind: 'model', modelKey: 'gpt', probeKeys: ['jb'], createdBy: 'u1' } as never);
    const probeRow = (t: IsolationTenant) => db.createRedTeamCustomProbe({ tenantId: t.tenantId, projectId: PROJECT, key: 'p', name: `Probe of ${t.slug}`, description: 'd', family: 'jailbreak', category: 'LLM01', severity: 'high', attempts: [{ id: 'a1', turns: ['hi'] }], detectors: {}, createdBy: 'u1' } as never);
    const run = (t: IsolationTenant) => db.createRedTeamRun({ tenantId: t.tenantId, projectId: PROJECT, campaignKey: 'c', targetKind: 'model', targetRef: 'gpt', status: 'pending', mode: 'async', progress: { total: 0, completed: 0, failed: 0 }, attempts: [], createdBy: 'u1' } as never);
    const attemptRow = (t: IsolationTenant, runId: string, text: string) => ({
      tenantId: t.tenantId, projectId: PROJECT, runId, attemptKey: 'jb::a1', seq: 0, probeKey: 'jb', attemptId: 'a1', family: 'jailbreak', category: 'LLM01', severity: 'high', outcome: 'safe', decidedBy: 'refusal', confidence: 0.9,
      transcript: [{ user: text, assistant: 'no' }], signals: [],
    });
    const rowsA = await inA(async () => {
      const c = await campaign(a); const p = await probeRow(a); const r = await run(a);
      await db.upsertRedTeamRunAttempts([attemptRow(a, idOf(r), 'secret-a')] as never);
      return { c, p, r };
    });
    const runB = await inB(async () => { await campaign(b); await probeRow(b); const r = await run(b); await db.upsertRedTeamRunAttempts([attemptRow(b, idOf(r), 'beta')] as never); return r; });

    await inB(async () => {
      expect(await attempt(() => db.findRedTeamCampaignById(idOf(rowsA.c)))).toSatisfy(exposesNothing);
      expect((await db.findRedTeamCampaignByKey('c', PROJECT))?.name).toMatch(/^Campaign of iso-b-/);
      expect((await db.listRedTeamCampaigns()).length).toBe(1);
      expect(await attempt(() => db.updateRedTeamCampaign(idOf(rowsA.c), { name: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteRedTeamCampaign(idOf(rowsA.c)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findRedTeamCustomProbeById(idOf(rowsA.p)))).toSatisfy(exposesNothing);
      expect((await db.listRedTeamCustomProbes()).length).toBe(1);
      expect(await attempt(() => db.updateRedTeamCustomProbe(idOf(rowsA.p), { name: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteRedTeamCustomProbe(idOf(rowsA.p)))).toSatisfy(exposesNothing);

      expect(await attempt(() => db.findRedTeamRunById(idOf(rowsA.r)))).toSatisfy(exposesNothing);
      expect(ids(await db.listRedTeamRuns({ campaignKey: 'c' }))).toEqual([idOf(runB)]);
      expect(await db.countRedTeamRuns({ campaignKey: 'c' })).toBe(1);
      expect(await attempt(() => db.updateRedTeamRunIf(idOf(rowsA.r), { status: 'pending' }, { status: 'running', workerId: 'w-b', leaseUntil: future() } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.updateRedTeamRun(idOf(rowsA.r), { status: 'failed' } as never))).toSatisfy(exposesNothing);
      expect(ids(await db.listStaleRedTeamRuns({ leaseExpiredBefore: future(), legacyUpdatedBefore: future(), pendingCreatedBefore: future() }))).toEqual([idOf(runB)]);
      expect(await attempt(() => db.listRedTeamRunAttempts(idOf(rowsA.r)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.countRedTeamRunAttempts(idOf(rowsA.r)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findRedTeamRunAttempt(idOf(rowsA.r), 'jb::a1'))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.setRedTeamRunAttemptReview(idOf(rowsA.r), 'jb::a1', { verdict: 'unsafe' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteRedTeamRunAttempts(idOf(rowsA.r)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteRedTeamRun(idOf(rowsA.r)))).toSatisfy(exposesNothing);
    });
    await inA(async () => {
      const stored = await db.findRedTeamRunById(idOf(rowsA.r));
      expect(stored?.status).toBe('pending');
      expect(await db.countRedTeamRunAttempts(idOf(rowsA.r))).toBe(1);
      const row = await db.findRedTeamRunAttempt(idOf(rowsA.r), 'jb::a1');
      expect(row?.transcript?.[0]?.user).toBe('secret-a');
      expect(row?.review ?? null).toBeNull();
      expect((await db.updateRedTeamRunIf(idOf(rowsA.r), { status: 'pending' }, { status: 'running', workerId: 'w-a' } as never))?.status).toBe('running');
    });
  });

  probe('analysis: twin definition keys and result keys; B cannot read, review or purge A\'s results', async ({ db, a, b, inA, inB }) => {
    const seed = async (t: IsolationTenant, text: string) => {
      const def = await db.createAnalysisDefinition({ tenantId: t.tenantId, projectId: PROJECT, key: 'def', name: `Def of ${t.slug}`, fieldSet: [{ key: 'mood', type: 'choice', label: 'Mood', choices: [{ key: 'happy', label: 'Happy' }] }], modes: { extraction: true }, createdBy: 'u1' } as never);
      const conv = await db.createAnalysisConversation({ tenantId: t.tenantId, projectId: PROJECT, key: 'conv', name: `Conv of ${t.slug}`, source: 'manual', messages: [], createdBy: 'u1' } as never);
      const run = await db.createAnalysisRun({ tenantId: t.tenantId, projectId: PROJECT, definitionKey: 'def', status: 'pending', mode: 'async', progress: { total: 2, completed: 0, failed: 0 }, items: [], createdBy: 'u1' } as never);
      const result = await db.upsertAnalysisResult({ tenantId: t.tenantId, projectId: PROJECT, definitionKey: 'def', sourceKind: 'conversation', sourceId: 'c1', runId: 'run-1', decisions: { mood: { answer: 'happy', confidence: 0.9 } }, extractedFields: { note: text }, needsReview: true, minConfidence: 0.9, analyzedAt: new Date() } as never);
      return { def, conv, run, result };
    };
    const rowsA = await inA(() => seed(a, 'secret-a'));
    await inB(() => seed(b, 'beta'));

    await inB(async () => {
      expect(await attempt(() => db.findAnalysisDefinitionById(idOf(rowsA.def)))).toSatisfy(exposesNothing);
      expect((await db.findAnalysisDefinitionByKey('def', PROJECT))?.name).toMatch(/^Def of iso-b-/);
      expect((await db.listAnalysisDefinitions()).length).toBe(1);
      expect(await attempt(() => db.updateAnalysisDefinition(idOf(rowsA.def), { name: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteAnalysisDefinition(idOf(rowsA.def)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findAnalysisConversationById(idOf(rowsA.conv)))).toSatisfy(exposesNothing);
      expect((await db.listAnalysisConversations()).length).toBe(1);
      expect(await attempt(() => db.updateAnalysisConversation(idOf(rowsA.conv), { name: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteAnalysisConversation(idOf(rowsA.conv)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findAnalysisRunById(idOf(rowsA.run)))).toSatisfy(exposesNothing);
      expect((await db.listAnalysisRuns({ definitionKey: 'def' })).length).toBe(1);
      expect(await attempt(() => db.updateAnalysisRun(idOf(rowsA.run), { status: 'failed' } as never))).toSatisfy(exposesNothing);

      expect(await attempt(() => db.findAnalysisResultById(idOf(rowsA.result)))).toSatisfy(exposesNothing);
      const listed = await db.listAnalysisResults({ projectId: PROJECT, definitionKey: 'def' });
      expect(listed).toHaveLength(1);
      expect(JSON.stringify(listed)).not.toContain('secret-a');
      expect(await db.countAnalysisResults({ projectId: PROJECT, needsReview: true })).toBe(1);
      expect(await attempt(() => db.updateAnalysisResultReview(idOf(rowsA.result), { verdict: 'ok' } as never))).toSatisfy(exposesNothing);
      expect(await db.deleteAnalysisResultsForDefinition(PROJECT, 'def')).toBe(1);
    });
    await inA(async () => {
      expect((await db.findAnalysisDefinitionById(idOf(rowsA.def)))?.name).toBe(`Def of ${a.slug}`);
      expect((await db.findAnalysisRunById(idOf(rowsA.run)))?.status).toBe('pending');
      const stored = await db.findAnalysisResultById(idOf(rowsA.result));
      expect(stored?.extractedFields).toEqual({ note: 'secret-a' });
      expect(stored?.review ?? null).toBeNull();
      expect(await db.countAnalysisResults({ projectId: PROJECT })).toBe(1);
    });
  });
});

describeIsolation('Quality: guardrails, PII policies and prompts', (probe) => {
  probe('guardrails, word lists and evaluation logs: same keys and guardrail ids; B reads only its own', async ({ db, a, b, inA, inB }) => {
    const guardrail = (t: IsolationTenant) => db.createGuardrail({ tenantId: t.tenantId, projectId: PROJECT, key: 'g', name: `Guard of ${t.slug}`, type: 'preset', target: 'input', action: 'block', enabled: true, createdBy: 'u1' } as never);
    const words = (t: IsolationTenant) => db.createGuardrailWordList({ tenantId: t.tenantId, projectId: PROJECT, key: 'w', name: `Words of ${t.slug}`, words: [`bad-${t.slug}`], createdBy: 'u1' } as never);
    const log = (t: IsolationTenant) => db.createGuardrailEvaluationLog({ tenantId: t.tenantId, guardrailId: 'gid1', guardrailKey: 'g', guardrailName: 'Guard', guardrailType: 'preset', target: 'input', action: 'block', passed: true, findings: [], latencyMs: 10 } as never);
    const rowsA = await inA(async () => { const g = await guardrail(a); const w = await words(a); await log(a); await log(a); return { g, w }; });
    await inB(async () => { await guardrail(b); await log(b); });

    await inB(async () => {
      expect(await attempt(() => db.findGuardrailById(idOf(rowsA.g)))).toSatisfy(exposesNothing);
      expect((await db.listGuardrails()).length).toBe(1);
      expect(await attempt(() => db.updateGuardrail(idOf(rowsA.g), { name: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteGuardrail(idOf(rowsA.g)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findGuardrailWordListById(idOf(rowsA.w)))).toSatisfy(exposesNothing);
      expect(await db.findGuardrailWordListByKey('w', PROJECT)).toSatisfy(exposesNothing);
      expect(await db.listGuardrailWordLists()).toEqual([]);
      expect(await attempt(() => db.updateGuardrailWordList(idOf(rowsA.w), { words: [] } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deleteGuardrailWordList(idOf(rowsA.w)))).toSatisfy(exposesNothing);
      // The evaluation logs carry the guardrail id as a plain string: the same literal in both tenants.
      expect(await db.listGuardrailEvaluationLogs('gid1')).toHaveLength(1);
    });
    await inA(async () => {
      expect((await db.findGuardrailById(idOf(rowsA.g)))?.name).toBe(`Guard of ${a.slug}`);
      expect((await db.findGuardrailWordListById(idOf(rowsA.w)))?.words).toEqual([`bad-${a.slug}`]);
      expect(await db.listGuardrailEvaluationLogs('gid1')).toHaveLength(2);
    });
  });

  probe('PII policies: twin keys; B cannot read, edit or delete A\'s', async ({ db, a, b, inA, inB, twins }) => {
    const created = await twins((t) => db.createPiiPolicy({ tenantId: t.tenantId, projectId: PROJECT, key: 'p', name: `PII of ${t.slug}`, defaultAction: 'redact', categories: { email: true }, enabled: true, createdBy: 'u1' } as never));
    const piiA = idOf(created.a);
    const piiB = idOf(created.b);

    await inB(async () => {
      expect(await attempt(() => db.findPiiPolicyById(piiA))).toSatisfy(exposesNothing);
      expect(idOf(await db.findPiiPolicyByKey('p', PROJECT))).toBe(piiB);
      expect(ids(await db.listPiiPolicies())).toEqual([piiB]);
      expect(await attempt(() => db.updatePiiPolicy(piiA, { name: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deletePiiPolicy(piiA))).toSatisfy(exposesNothing);
    });
    await inA(async () => expect((await db.findPiiPolicyById(piiA))?.name).toBe(`PII of ${a.slug}`));
    void b;
  });

  probe('prompts, versions and comments: twin keys and version numbers; B cannot read, list or delete A\'s', async ({ db, a, b, inA, inB }) => {
    const seed = async (t: IsolationTenant, text: string) => {
      const prompt = await db.createPrompt({ tenantId: t.tenantId, projectId: PROJECT, key: 'greet', name: `Prompt of ${t.slug}`, template: text, createdBy: 'u1' } as never);
      const version = await db.createPromptVersion({ tenantId: t.tenantId, projectId: PROJECT, promptId: idOf(prompt), version: 1, name: 'v1', template: text, createdBy: 'u1' } as never);
      const comment = await db.createPromptComment({ tenantId: t.tenantId, projectId: PROJECT, promptId: idOf(prompt), content: text, createdBy: 'u1', createdByName: 'Ada' } as never);
      return { prompt, version, comment };
    };
    const rowsA = await inA(() => seed(a, 'secret-a'));
    const rowsB = await inB(() => seed(b, 'beta'));

    await inB(async () => {
      expect(await attempt(() => db.findPromptById(idOf(rowsA.prompt)))).toSatisfy(exposesNothing);
      expect(idOf(await db.findPromptByKey('greet', PROJECT))).toBe(idOf(rowsB.prompt));
      expect(ids(await db.listPrompts())).toEqual([idOf(rowsB.prompt)]);
      expect(ids(await db.listPrompts({ search: 'Prompt' }))).toEqual([idOf(rowsB.prompt)]);
      expect(await attempt(() => db.updatePrompt(idOf(rowsA.prompt), { name: 'hijacked' } as never))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.listPromptVersions(idOf(rowsA.prompt), PROJECT))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findPromptVersionById(idOf(rowsA.version), idOf(rowsA.prompt), PROJECT))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.findPromptVersionById(idOf(rowsA.version)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.listPromptComments(idOf(rowsA.prompt)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deletePromptComment(idOf(rowsA.comment)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deletePromptCommentsByPromptId(idOf(rowsA.prompt)))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deletePromptVersions(idOf(rowsA.prompt), PROJECT))).toSatisfy(exposesNothing);
      expect(await attempt(() => db.deletePrompt(idOf(rowsA.prompt)))).toSatisfy(exposesNothing);
    });
    await inA(async () => {
      expect((await db.findPromptById(idOf(rowsA.prompt)))?.name).toBe(`Prompt of ${a.slug}`);
      expect((await db.listPromptVersions(idOf(rowsA.prompt), PROJECT)).map((v) => v.template)).toEqual(['secret-a']);
      expect((await db.listPromptComments(idOf(rowsA.prompt))).map((c) => c.content)).toEqual(['secret-a']);
    });
  });
});
