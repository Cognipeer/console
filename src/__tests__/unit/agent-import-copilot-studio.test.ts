/**
 * Importing a Microsoft Copilot Studio agent snapshot (botContent.yml): what the plan takes from it, and how the
 * import hands the custom topics to Flows through the seam (or leaves them out when Flows cannot take them).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = {
    switchToTenant: vi.fn(),
    listModels: vi.fn(),
    findAgentByKey: vi.fn(),
    deleteSkill: vi.fn(),
    updateAgent: vi.fn(),
};
vi.mock('@/lib/database', () => ({
    getDatabase: vi.fn(async () => db),
    runWithTenantScope: vi.fn(async (_n: string, fn: (d: unknown) => unknown) => fn(db)),
}));
vi.mock('@/lib/services/mcp/mcpService', () => ({ createMcpServer: vi.fn(), deleteMcpServer: vi.fn(), listMcpServers: vi.fn() }));
vi.mock('@/lib/services/agents/skillService', () => ({ createSkill: vi.fn(), listSkills: vi.fn() }));
vi.mock('@/lib/services/prompts/promptService', () => ({ createPrompt: vi.fn(), deletePrompt: vi.fn() }));
vi.mock('@/lib/services/tools/toolService', () => ({ createTool: vi.fn(), deleteTool: vi.fn() }));
vi.mock('@/lib/services/webSearch/webSearchService', () => ({ hasActiveWebSearch: vi.fn() }));
vi.mock('@/lib/services/agents/agentConfigValidation', () => ({ validateAgentConfig: vi.fn() }));
vi.mock('@/lib/services/agents/agentSandboxTools', () => ({ resolveSandboxAvailability: vi.fn() }));
vi.mock('@/lib/services/agents/sessionFilesBucket', () => ({ listAttachmentBuckets: vi.fn(async () => []) }));
vi.mock('@/lib/services/agents/agentManifest', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@/lib/services/agents/agentManifest')>();
    return { ...actual, applyAgentManifest: vi.fn(), previewAgentImport: vi.fn() };
});

import { listSkills } from '@/lib/services/agents/skillService';
import { resolveSandboxAvailability } from '@/lib/services/agents/agentSandboxTools';
import { hasActiveWebSearch } from '@/lib/services/webSearch/webSearchService';
import { listAttachmentBuckets } from '@/lib/services/agents/sessionFilesBucket';
import { validateAgentConfig } from '@/lib/services/agents/agentConfigValidation';
import { applyAgentManifest, validateAgentManifest } from '@/lib/services/agents/agentManifest';
import { FlowsUnavailableError, registerFlowsHost, type FlowsHost } from '@/enterprise/flows';
import { parseAgentDocument } from '@/lib/services/agents/import/document';
import { detectCopilotStudio, planCopilotStudio } from '@/lib/services/agents/import/copilotStudio';
import { applyAgentDocumentImport, previewAgentDocumentImport } from '@/lib/services/agents/import/importService';

const fn = (f: unknown) => f as ReturnType<typeof vi.fn>;
const CTX = {
    tenantDbName: 't_db', tenantId: 't1', projectId: 'p1', userId: 'u1',
    canNameBucket: async () => ({ allowed: true }), canWriteFlows: async () => true, canPublishFlows: async () => true,
};

/** A trimmed snapshot: the shape Copilot Studio writes, `@odata.count` unquoted as it writes it. */
const SNAPSHOT = `kind: BotDefinition
entity:
  displayName: HR Helper
  schemaName: cr1_hrHelper
components:
  - kind: GptComponent
    displayName: HR Helper
    schemaName: cr1_hrHelper.gpt.default
    metadata:
      instructions: |-
        You help employees.
        Route leave questions to the {System.Bot.Components.Topics.'cr1_hrHelper.topic.LeaveBalance'.DisplayName} topic.
      conversationStarters:
        - title: Leave
          text: How many leave days do I have?
      aISettings:
        model:
          modelNameHint: Sonnet46
  - kind: DialogComponent
    displayName: Greeting
    schemaName: cr1_hrHelper.topic.Greeting
    dialog:
      beginDialog:
        kind: OnRecognizedIntent
        actions: []
  - kind: DialogComponent
    displayName: Leave balance
    description: Tells an employee how many leave days they have left.
    schemaName: cr1_hrHelper.topic.LeaveBalance
    state: Active
    dialog:
      beginDialog:
        kind: OnRecognizedIntent
        intent:
          triggerQueries:
            - how many days off do I have
        actions:
          - kind: SendActivity
            id: s1
            activity: You have 12 days.
  - kind: DialogComponent
    displayName: Init variables
    schemaName: cr1_hrHelper.topic.InitVariables
    dialog:
      beginDialog:
        kind: OnActivity
        actions: []
  - kind: DialogComponent
    displayName: Create ticket
    schemaName: cr1_hrHelper.action.CreateTicket
    dialog:
      kind: TaskDialog
      outputType:
        properties:
          '@odata.count':
            displayName: @odata.count
  - kind: DialogComponent
    displayName: Old approval
    schemaName: cr1_hrHelper.action.OldApproval
    state: Inactive
    dialog:
      kind: TaskDialog
  - kind: KnowledgeSourceComponent
    displayName: Old wiki
    state: Inactive
    configuration:
      source:
        kind: SharePointSearchSource
        site: https://example.sharepoint.com/sites/old
  - kind: KnowledgeSourceComponent
    displayName: HR handbook
    configuration:
      source:
        kind: SharePointSearchSource
        site: https://example.sharepoint.com/sites/hr
`;

const hostFlows = (dryRun: boolean | undefined) => [{
    ref: 'cr1_hrHelper.topic.LeaveBalance',
    ...(dryRun ? {} : { id: 'flow-1' }),
    key: 'leave-balance',
    name: 'Leave balance',
    status: dryRun ? 'planned' as const : 'created' as const,
    toolName: 'flow_leave_balance',
    description: 'Tells an employee how many leave days they have left.',
    unsupported: [],
    notes: [],
    published: true,
}];
const host = {
    importTopicFlows: vi.fn(async (input: { dryRun?: boolean; mayPublish?: boolean }) => ({ flows: hostFlows(input.dryRun) })),
    deleteImportedFlows: vi.fn(async () => undefined),
};

beforeEach(() => {
    vi.clearAllMocks();
    registerFlowsHost(host as unknown as FlowsHost);
    fn(db.listModels).mockResolvedValue([
        { key: 'sonnet', name: 'Sonnet', modelId: 'claude-sonnet-4-6' },
        { key: 'gpt', name: 'GPT', modelId: 'gpt-5.6-luna' },
    ]);
    fn(db.findAgentByKey).mockResolvedValue(null);
    fn(db.updateAgent).mockResolvedValue({});
    fn(listSkills).mockResolvedValue([]);
    fn(validateAgentConfig).mockResolvedValue({ errors: [], warnings: [] });
    fn(applyAgentManifest).mockResolvedValue({ agent: { _id: 'agent-1', key: 'hr-helper', metadata: {} }, action: 'created', missing: [] });
});

afterEach(() => registerFlowsHost(null as unknown as FlowsHost));

describe('planCopilotStudio', () => {
    it('reads the snapshot despite its unquoted @ values, and recognises it', () => {
        const doc = parseAgentDocument(SNAPSHOT);
        expect(detectCopilotStudio(doc)).toBe(100);
        const plan = planCopilotStudio(doc);
        expect(plan).toMatchObject({ name: 'HR Helper', model: 'Sonnet46', conversationStarters: ['How many leave days do I have?'] });
        expect(plan.systemPrompt).toContain('You help employees.');
        expect(plan.topics.map((t) => t.name)).toEqual(['Leave balance']);
        expect(plan.topics[0].description).toBe('Tells an employee how many leave days they have left. Example requests: "how many days off do I have".');
        expect(plan.skippedTopics).toEqual([
            { name: 'Greeting', reason: 'default topic; Cognipeer agents handle this themselves' },
            { name: 'Init variables', reason: 'runs on an event (OnActivity), not when the agent chooses it' },
        ]);
        expect(plan.unsupported.map((u) => u.code)).toEqual(['copilot_actions', 'copilot_knowledge']);
        // Turned off in Copilot Studio: not listed as something to add.
        expect(plan.unsupported.map((u) => u.message).join(' ')).not.toMatch(/Old approval|Old wiki/);
        expect(plan.unsupported.find((u) => u.code === 'copilot_actions')?.message).toContain('Create ticket');
    });

    it('reads unquoted Markdown bold (a leading *) as text', () => {
        const doc = parseAgentDocument([
            'kind: BotDefinition',
            'components:',
            '  - kind: DialogComponent',
            '    activity: **my INDIA is best**.',
            "    lines:",
            "      - **bold** it's text",
            '      - **STARSHIP**',
            '      - kind: ImageCardTemplate',
            '        title: STARSHIP',
        ].join('\n'));
        const c = (doc.data.components as Array<Record<string, unknown>>)[0];
        expect(c.activity).toBe('**my INDIA is best**.');
        expect(c.lines).toEqual(["**bold** it's text", '**STARSHIP**', { kind: 'ImageCardTemplate', title: 'STARSHIP' }]);
    });

    it('describes a topic by its modelDescription (what generative orchestration picks it by), before its description', () => {
        const plan = planCopilotStudio(parseAgentDocument([
            'kind: BotDefinition',
            'entity:',
            '  displayName: Desk',
            'components:',
            '  - kind: DialogComponent',
            '    displayName: Incident Creation',
            '    description: Old text',
            '    schemaName: cr1_desk.topic.IncidentCreation',
            '    dialog:',
            '      modelDescription: Use when the user asks to open a ticket.',
            '      beginDialog:',
            '        kind: OnRecognizedIntent',
            '        intent: {}',
            '        actions: []',
        ].join('\n')));
        expect(plan.topics[0].description).toBe('Use when the user asks to open a ticket.');
    });

    it('still refuses YAML that is broken in other ways', () => {
        expect(() => parseAgentDocument('kind: BotDefinition\ncomponents: [a, b\n')).toThrow(/Not valid YAML/);
    });

    it('reads agent.mcs.yml (instructions only) and says where the topics are', () => {
        const plan = planCopilotStudio(parseAgentDocument('kind: GptComponentMetadata\ndisplayName: EduCoach\ninstructions: Help students.\n'));
        expect(plan).toMatchObject({ name: 'EduCoach', systemPrompt: 'Help students.', topics: [] });
        expect(plan.unsupported[0].code).toBe('copilot_studio_parts');
    });
});

describe('Copilot Studio import', () => {
    it('previews: detected format, matching model, the topic as a planned flow and the skipped ones', async () => {
        const preview = await previewAgentDocumentImport(CTX, SNAPSHOT);
        expect(preview.format).toMatchObject({ id: 'copilot-studio', label: 'Microsoft Copilot Studio', detected: true });
        expect(preview.agent).toMatchObject({ name: 'HR Helper', key: 'hr-helper' });
        expect(preview.model?.suggestedKey).toBe('sonnet');
        expect(preview.topics).toEqual([
            { name: 'Leave balance', status: 'flow', flowKey: 'leave-balance', toolName: 'flow_leave_balance', unsupported: 0, published: true },
            { name: 'Greeting', status: 'skipped', reason: expect.any(String) },
            { name: 'Init variables', status: 'skipped', reason: expect.any(String) },
        ]);
        expect(host.importTopicFlows).toHaveBeenCalledWith(expect.objectContaining({ dryRun: true, agentKey: 'hr-helper' }));
        expect(preview.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(['topics_as_flows', 'copilot_actions', 'copilot_knowledge', 'conversation_starters']));
        expect(preview.warnings.find((w) => w.code === 'topics_as_flows')?.message).toBe(
            '1 topic(s) become flows bound to the agent as tools (tag copilot-studio-import). Published now, every step converted: 1. ');
    });

    it('imports: binds the topic flow as a tool and points the instructions at it', async () => {
        const result = await applyAgentDocumentImport({ ...CTX, canWriteFlows: async () => true }, { content: SNAPSHOT, modelKey: 'sonnet' });
        expect(host.importTopicFlows).toHaveBeenCalledWith(expect.objectContaining({ dryRun: false, agentKey: 'hr-helper', agentName: 'HR Helper' }));
        const manifest = fn(applyAgentManifest).mock.calls[0][4];
        expect(manifest.spec.toolBindings).toEqual([{ source: 'flow', sourceKey: 'leave-balance', toolNames: ['flow_leave_balance'] }]);
        expect(manifest.spec.systemPrompt).toContain('Route leave questions to the flow_leave_balance topic.');
        expect(result.created.flows).toEqual([{ key: 'leave-balance', name: 'Leave balance' }]);
        // The manifest path takes the flow tools only because this import made the flows.
        expect(fn(applyAgentManifest).mock.calls[0][5]).toMatchObject({ flowTools: true });
        expect(validateAgentManifest(manifest)).toEqual(['spec.toolBindings[0]: flow tools cannot be imported (flows are not part of an agent manifest)']);
        expect(validateAgentManifest(manifest, { flowTools: true })).toEqual([]);
        expect(fn(db.updateAgent).mock.calls[0][1].metadata.imported).toMatchObject({ format: 'copilot-studio', schemaName: 'cr1_hrHelper', requestedModel: 'Sonnet46' });
    });

    it('removes the flows it made when the agent cannot be written', async () => {
        fn(applyAgentManifest).mockRejectedValue(new Error('write failed'));
        await expect(applyAgentDocumentImport({ ...CTX, canWriteFlows: async () => true }, { content: SNAPSHOT, modelKey: 'sonnet' })).rejects.toThrow('write failed');
        expect(host.deleteImportedFlows).toHaveBeenCalledWith({ tenantDbName: 't_db', tenantId: 't1', projectId: 'p1' }, ['flow-1']);
    });

    it('imports the agent without its topics when the caller may not write flows', async () => {
        const result = await applyAgentDocumentImport({ ...CTX, canWriteFlows: async () => false }, { content: SNAPSHOT, modelKey: 'sonnet' });
        expect(host.importTopicFlows).not.toHaveBeenCalled();
        expect(fn(applyAgentManifest).mock.calls[0][4].spec.toolBindings).toBeUndefined();
        // With no flow to point at, the instructions name the topic itself.
        expect(fn(applyAgentManifest).mock.calls[0][4].spec.systemPrompt).toContain('Route leave questions to the LeaveBalance topic.');
        expect(result.warnings.find((w) => w.code === 'topics_skipped')?.message).toMatch(/write access to Flows/);
    });

    it('previews what the import does for a caller who may not write flows: the topics are left out there too', async () => {
        const preview = await previewAgentDocumentImport({ ...CTX, canWriteFlows: async () => false }, SNAPSHOT);
        expect(host.importTopicFlows).not.toHaveBeenCalled();
        expect(preview.topics?.[0]).toMatchObject({ name: 'Leave balance', status: 'skipped' });
        expect(preview.warnings.find((w) => w.code === 'topics_skipped')?.message).toMatch(/write access to Flows/);
        // A caller that asks nothing is not let through.
        await previewAgentDocumentImport({ ...CTX, canWriteFlows: undefined }, SNAPSHOT);
        expect(host.importTopicFlows).not.toHaveBeenCalled();
    });

    it('creates the topic flows as drafts for a caller who may write flows but not publish them, in preview and import', async () => {
        host.importTopicFlows.mockImplementation(async (input: { dryRun?: boolean; mayPublish?: boolean }) => ({
            flows: hostFlows(input.dryRun).map((f) => ({ ...f, published: Boolean(input.mayPublish) })),
        }));
        const ctx = { ...CTX, canPublishFlows: async () => false };
        const preview = await previewAgentDocumentImport(ctx, SNAPSHOT);
        const result = await applyAgentDocumentImport(ctx, { content: SNAPSHOT, modelKey: 'sonnet' });
        expect(host.importTopicFlows.mock.calls.map(([input]) => [input.dryRun, input.mayPublish])).toEqual([[true, false], [false, false]]);
        expect(preview.topics?.[0]).toMatchObject({ status: 'flow', published: false });
        for (const warnings of [preview.warnings, result.warnings]) {
            expect(warnings.find((w) => w.code === 'topics_as_flows')?.message).toMatch(/publishing a flow needs admin access to Flows/);
        }
        // Without the question at all, nothing is published either.
        await applyAgentDocumentImport({ ...CTX, canPublishFlows: undefined }, { content: SNAPSHOT, modelKey: 'sonnet' });
        expect(host.importTopicFlows.mock.calls.at(-1)![0].mayPublish).toBe(false);
    });

    it('leaves the topics out when Flows is not licensed or not installed', async () => {
        host.importTopicFlows.mockRejectedValueOnce(new FlowsUnavailableError('license'));
        const unlicensed = await previewAgentDocumentImport(CTX, SNAPSHOT);
        expect(unlicensed.topics?.[0]).toMatchObject({ name: 'Leave balance', status: 'skipped' });

        registerFlowsHost(null as unknown as FlowsHost);
        const community = await applyAgentDocumentImport(CTX, { content: SNAPSHOT, modelKey: 'sonnet' });
        expect(community.warnings.find((w) => w.code === 'topics_skipped')?.message).toMatch(/not part of this installation/);
    });
});

/** An agent with every setting that has a Cognipeer equivalent switched on, and a few that have none. */
const RICH = `kind: BotDefinition
entity:
  displayName: Expense Desk
  schemaName: cr1_expense
  configuration:
    aISettings:
      useModelKnowledge: false
      isFileAnalysisEnabled: true
      contentModeration: High
      optInUseLatestModels: true
components:
  - kind: GptComponent
    schemaName: cr1_expense.gpt.default
    metadata:
      instructions: You check expense reports.
      gptCapabilities:
        webBrowsing: true
        codeInterpreter: true
        generateImages: true
  - kind: DialogComponent
    displayName: Politika Uzmanı
    schemaName: cr1_expense.agent.PolicyExpert
    dialog:
      kind: AgentDialog
      beginDialog:
        kind: OnToolSelected
        description: Answers questions about the expense policy.
      settings:
        instructions: You know the expense policy by heart.
  - kind: DialogComponent
    displayName: Expense MCP
    schemaName: cr1_expense.topic.ExpenseMCP
    dialog:
      kind: TaskDialog
      action:
        kind: InvokeExternalAgentTaskAction
        connectionReference: cr1_expense.shared_mcp.1
        operationDetails:
          kind: ModelContextProtocolMetadata
  - kind: DialogComponent
    displayName: Submit report
    schemaName: cr1_expense.topic.SubmitReport
    dialog:
      confirmation: Submit it now?
      beginDialog:
        kind: OnRecognizedIntent
        actions:
          - kind: Question
            id: q
            variable: init:Topic.Amount
            prompt: How much?
            entity: NumberPrebuiltEntity
  - kind: DialogComponent
    displayName: Show status
    schemaName: cr1_expense.topic.ShowStatus
    dialog:
      beginDialog:
        kind: OnRecognizedIntent
        actions:
          - kind: SendActivity
            id: s
            activity: All paid.
`;

const richFlows = (dryRun: boolean | undefined) => ['SubmitReport', 'ShowStatus'].map((t, i) => ({
    ref: `cr1_expense.topic.${t}`, ...(dryRun ? {} : { id: `f${i}` }), key: t.toLowerCase(), name: t, status: dryRun ? 'planned' as const : 'created' as const,
    toolName: `flow_${t.toLowerCase()}`, description: t, unsupported: [], notes: [], published: true,
}));

describe('Copilot Studio agent settings', () => {
    beforeEach(() => {
        host.importTopicFlows.mockImplementation(async (input: { dryRun?: boolean }) => ({ flows: richFlows(input.dryRun) }));
        fn(resolveSandboxAvailability).mockResolvedValue({ available: true, runner: { listTemplates: async () => [{ key: 'python' }, { key: 'multi-base' }] } });
        fn(hasActiveWebSearch).mockResolvedValue(true);
        fn(listAttachmentBuckets).mockResolvedValue([{ key: 'files', name: 'Files', usable: true }, { key: 'off', name: 'Off', usable: false }]);
    });

    it('reads the capabilities, the child agent and what has no equivalent', () => {
        const plan = planCopilotStudio(parseAgentDocument(RICH));
        expect(plan.capabilities).toEqual({ codeInterpreter: true, webSearch: true, fileUploads: true, deepReasoning: true });
        expect(plan.childAgents).toEqual([{ ref: 'cr1_expense.agent.PolicyExpert', name: 'Politika Uzmanı', description: 'Answers questions about the expense policy.', instructions: 'You know the expense policy by heart.' }]);
        expect(plan.asksUser).toBe(true);
        expect(plan.topics.map((t) => [t.name, Boolean(t.confirm)])).toEqual([['Submit report', true], ['Show status', false]]);
        expect(plan.skippedTopics).toEqual([]); // the child agent is not a skipped topic
        expect(plan.unsupported.map((u) => u.code)).toEqual(['copilot_actions', 'copilot_images', 'copilot_model_knowledge', 'copilot_moderation']);
        expect(plan.unsupported[0].message).toContain('Expense MCP (MCP server)');
    });

    it('switches each one on: Sandbox, Web Search, Files, reasoning, sub-agent, questions, topic tools without approval, citations', async () => {
        const preview = await previewAgentDocumentImport(CTX, RICH);
        expect(preview.enables).toEqual([
            'Sandbox (code interpreter, template multi-base)', 'Web Search', 'Files (bucket Files)', 'Reasoning effort high (deep reasoning)', '1 sub-agent(s) from child agents', 'Questions to the user',
        ]);

        await applyAgentDocumentImport({ ...CTX, canWriteFlows: async () => true }, { content: RICH, modelKey: 'sonnet' });
        const spec = fn(applyAgentManifest).mock.calls[0][4].spec;
        expect(spec).toMatchObject({
            modelKey: 'sonnet',
            systemPrompt: 'You check expense reports.',
            citations: true,
            sandbox: { enabled: true, mode: 'ephemeral', templateKey: 'multi-base' },
            attachments: { enabled: true, bucketKey: 'files' },
            reasoningEffort: 'high',
            subagents: [{ kind: 'inline', name: 'politika_uzmani', title: 'Politika Uzmanı', header: 'Answers questions about the expense policy.', systemPrompt: 'You know the expense policy by heart.' }],
            humanInTheLoop: { askUser: { enabled: true }, toolApproval: { tools: { flow_submitreport: 'always', flow_showstatus: 'never' } } },
        });
        expect(spec.toolBindings).toEqual([
            { source: 'system', sourceKey: 'web_search', toolNames: ['web_search'] },
            { source: 'flow', sourceKey: 'submitreport', toolNames: ['flow_submitreport'] },
            { source: 'flow', sourceKey: 'showstatus', toolNames: ['flow_showstatus'] },
        ]);
    });

    it('says what it could not switch on here, and why', async () => {
        fn(resolveSandboxAvailability).mockResolvedValue({ available: false });
        fn(hasActiveWebSearch).mockResolvedValue(false);
        fn(listAttachmentBuckets).mockResolvedValue([{ key: 'a', name: 'A', usable: true }, { key: 'b', name: 'B', usable: true }]);
        const result = await applyAgentDocumentImport({ ...CTX, canWriteFlows: async () => true }, { content: RICH, modelKey: 'sonnet' });
        const spec = fn(applyAgentManifest).mock.calls[0][4].spec;
        expect(spec.sandbox).toBeUndefined();
        expect(spec.attachments).toBeUndefined();
        expect(spec.toolBindings[0]).toEqual({ source: 'system', sourceKey: 'web_search', toolNames: ['web_search'] }); // bound; the provider comes later
        expect(result.warnings.map((w) => w.code)).toEqual(expect.arrayContaining(['sandbox_unavailable', 'websearch_unavailable', 'copilot_files']));
        expect(result.warnings.find((w) => w.code === 'copilot_files')?.message).toContain('several file buckets');
    });

    it('leaves the sandbox off when the tenant has no sandbox template', async () => {
        fn(resolveSandboxAvailability).mockResolvedValue({ available: true, runner: { listTemplates: async () => [] } });
        const result = await applyAgentDocumentImport({ ...CTX, canWriteFlows: async () => true }, { content: RICH, modelKey: 'sonnet' });
        expect(fn(applyAgentManifest).mock.calls[0][4].spec.sandbox).toBeUndefined();
        expect(result.warnings.map((w) => w.code)).toContain('sandbox_template_missing');
    });

    it('does not name a bucket the caller may not name, and the preview does not offer it either', async () => {
        fn(listAttachmentBuckets).mockResolvedValue([{ key: 'files', name: 'Files', usable: true }]);
        const ctx = { ...CTX, canNameBucket: async () => ({ allowed: false }) };
        const preview = await previewAgentDocumentImport(ctx, RICH);
        const result = await applyAgentDocumentImport(ctx, { content: RICH, modelKey: 'sonnet' });
        expect(fn(applyAgentManifest).mock.calls[0][4].spec.attachments).toBeUndefined();
        expect(preview.enables).not.toContain('Files (bucket Files)');
        for (const warnings of [preview.warnings, result.warnings]) {
            expect(warnings.find((w) => w.code === 'copilot_files')?.message).toMatch(/may not choose the project's bucket/);
        }
    });
});
