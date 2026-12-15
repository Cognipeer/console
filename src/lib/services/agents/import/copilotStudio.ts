/**
 * Microsoft Copilot Studio → console agent.
 *
 * Two documents are recognised:
 *   - The agent snapshot (`botContent.yml`, `kind: BotDefinition`): the whole agent in one YAML file, with every
 *     topic, action and knowledge source under `components`. Copilot Studio writes it from the test pane
 *     ("Save snapshot", a zip holding this file).
 *   - `agent.mcs.yml` (`kind: GptComponentMetadata`) of an agent cloned with the VS Code extension: the agent's
 *     instructions only; its topics, actions and knowledge are separate files there.
 *
 * The GPT component gives the agent its name, instructions and model hint; its capabilities and the agent's AI settings
 * map onto the Cognipeer ones they match (code interpreter → Sandbox, web browsing → Web Search, file analysis →
 * Files, deep reasoning → reasoning effort). Child agents (`AgentDialog`) become inline sub-agents. Custom topics are
 * handed to Flows (one flow each, bound to the agent as a tool) by `importService.ts`; the default topics every agent
 * has (Greeting, Goodbye, Fallback, …) and event-triggered ones are left out. Actions (connectors, Power Automate
 * flows, MCP servers, connected agents) and knowledge sources carry no credentials, address or content in the file, so
 * they are reported, not built.
 *
 * Pure: turns the document into a plan.
 */

import { AgentDocumentParseError, type ParsedAgentDocument } from './document';

/** Topics every Copilot Studio agent is created with (the schema name's last part, which is not translated). */
const DEFAULT_TOPICS = new Set([
    'ConversationStart', 'Greeting', 'Goodbye', 'ThankYou', 'StartOver', 'ResetConversation', 'EndofConversation',
    'Escalate', 'Fallback', 'MultipleTopicsMatched', 'OnError', 'Signin', 'Search',
]);

/** Triggers a model can choose a topic by: the only ones a flow tool can stand for. */
const CALLABLE_TRIGGERS = new Set(['OnRecognizedIntent', 'OnRedirect']);

export interface CopilotTopicPlan {
    /** Schema name, unique per agent. */
    ref: string;
    name: string;
    description?: string;
    dialog: unknown;
    /** The topic asks the user to confirm before it runs (`confirmation`); otherwise Copilot Studio runs it unasked. */
    confirm?: boolean;
}

/** Agent settings that have a Cognipeer equivalent: the import switches each on. */
export interface CopilotCapabilities {
    /** `gptCapabilities.codeInterpreter` → Sandbox. */
    codeInterpreter: boolean;
    /** `gptCapabilities.webBrowsing` → the Web Search tool. */
    webSearch: boolean;
    /** `aISettings.isFileAnalysisEnabled` (users may upload files to the chat) → Files. */
    fileUploads: boolean;
    /** `aISettings.optInUseLatestModels` ("Use deep reasoning") → reasoning effort high. */
    deepReasoning: boolean;
}

/** A child agent (`AgentDialog`): its own instructions, picked by the parent by its description. */
export interface CopilotChildAgentPlan {
    ref: string;
    name: string;
    description?: string;
    instructions?: string;
}

export interface CopilotStudioPlan {
    name: string;
    description?: string;
    systemPrompt?: string;
    /** `aISettings.model.modelNameHint` (e.g. `GPT5Chat`, `Sonnet46`). */
    model?: string;
    conversationStarters: string[];
    capabilities: CopilotCapabilities;
    childAgents: CopilotChildAgentPlan[];
    /** An imported topic asks the user something (a `Question`): the agent may ask too. */
    asksUser: boolean;
    topics: CopilotTopicPlan[];
    /** Topics left out, with why (default topic, event trigger, inactive). */
    skippedTopics: Array<{ name: string; reason: string }>;
    unsupported: Array<{ code: string; message: string }>;
    /** The agent's schema name, kept as provenance. */
    source?: { schemaName?: string };
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const rec = (v: unknown): Rec => (isRec(v) ? v : {});

/** What kind of action a `TaskDialog` runs, as a reader knows it. */
function actionKind(action: Rec): string {
    switch (action.kind) {
        case 'InvokeConnectorTaskAction': return 'connector';
        case 'InvokeFlowTaskAction': return 'Power Automate flow';
        case 'InvokeAIBuilderModelTaskAction': return 'AI Builder prompt';
        case 'InvokeConnectedAgentTaskAction': return 'connected agent';
        case 'InvokeComputerUsingAgentTaskAction': return 'computer use';
        case 'InvokeExternalAgentTaskAction': return rec(action.operationDetails).kind === 'ModelContextProtocolMetadata' ? 'MCP server' : 'external agent';
        default: return str(action.kind) ?? 'action';
    }
}

function capabilities(gptCapabilities: unknown, aISettings: unknown): CopilotCapabilities {
    const gpt = rec(gptCapabilities);
    const ai = rec(aISettings);
    return {
        codeInterpreter: gpt.codeInterpreter === true,
        webSearch: gpt.webBrowsing === true,
        fileUploads: ai.isFileAnalysisEnabled === true,
        deepReasoning: ai.optInUseLatestModels === true,
    };
}

/** Settings with no Cognipeer equivalent, said once each. */
function settingNotes(gptCapabilities: unknown, aISettings: unknown): CopilotStudioPlan['unsupported'] {
    const gpt = rec(gptCapabilities);
    const ai = rec(aISettings);
    const notes: CopilotStudioPlan['unsupported'] = [];
    if (gpt.generateImages === true) {
        notes.push({ code: 'copilot_images', message: 'Image generation was on in Copilot Studio; Cognipeer agents have no built-in image tool. Bind one (a Tool or an MCP server) if the agent needs it.' });
    }
    if (ai.useModelKnowledge === false) {
        notes.push({ code: 'copilot_model_knowledge', message: 'General knowledge was off in Copilot Studio: the agent answered only from its knowledge sources. Say so in the instructions if it should keep doing that.' });
    }
    const moderation = str(ai.contentModeration);
    if (moderation) {
        notes.push({ code: 'copilot_moderation', message: `Content moderation was "${moderation}" in Copilot Studio. That level tunes how selective generated answers are, which Cognipeer has no setting for; it is not a safety filter. Bind a guardrail if the agent needs one.` });
    }
    return notes;
}

/** Does any step of the dialog ask the user a question? */
const asksQuestion = (dialog: unknown): boolean => JSON.stringify(dialog ?? null).includes('"kind":"Question"');

export function detectCopilotStudio(doc: ParsedAgentDocument): number {
    if (doc.data.kind === 'BotDefinition' && Array.isArray(doc.data.components)) return 100;
    if (doc.data.kind === 'GptComponentMetadata') return 95;
    return 0;
}

/** `{System.Bot.Components.Topics.'<schema>'.DisplayName}` in the instructions → whatever `name(schema)` gives. */
export function replaceTopicReferences(text: string, name: (ref: string) => string | undefined): string {
    return text.replace(/\{System\.Bot\.Components\.Topics\.'([^']+)'\.DisplayName\}/g, (whole, ref: string) => name(ref) ?? whole);
}

function starters(value: unknown): string[] {
    return list(value).map((s) => (isRec(s) ? str(s.text) ?? str(s.title) : str(s))).filter((s): s is string => Boolean(s));
}

function topicDescription(component: Rec, dialog: Rec): string | undefined {
    const triggers = list(isRec(dialog.beginDialog) && isRec(dialog.beginDialog.intent) ? dialog.beginDialog.intent.triggerQueries : undefined)
        .map(str).filter((q): q is string => Boolean(q)).slice(0, 5);
    // `modelDescription` is what Copilot Studio's generative orchestration chooses the topic by: the tool description.
    const parts = [str(dialog.modelDescription) ?? str(component.description) ?? str(isRec(component['mcs.metadata']) ? component['mcs.metadata'].description : undefined)];
    if (triggers.length) parts.push(`Example requests: ${triggers.map((q) => `"${q}"`).join(', ')}.`);
    return parts.filter(Boolean).join(' ') || undefined;
}

export function planCopilotStudio(doc: ParsedAgentDocument): CopilotStudioPlan {
    const data = doc.data;
    const unsupported: CopilotStudioPlan['unsupported'] = [];

    if (data.kind === 'GptComponentMetadata') {
        const meta = isRec(data['mcs.metadata']) ? data['mcs.metadata'] : {};
        const model = str(isRec(data.aISettings) && isRec(data.aISettings.model) ? data.aISettings.model.modelNameHint : undefined);
        const name = str(data.displayName) ?? str(meta.componentName);
        if (!name) throw new AgentDocumentParseError('The Copilot Studio agent has no displayName.');
        unsupported.push({
            code: 'copilot_studio_parts',
            message: 'agent.mcs.yml holds the instructions only; topics, actions and knowledge are separate files. Import the agent snapshot (botContent.yml) to bring the topics as well.',
        });
        return {
            name,
            ...(str(meta.description) ? { description: str(meta.description) } : {}),
            ...(str(data.instructions) ? { systemPrompt: str(data.instructions) } : {}),
            ...(model ? { model } : {}),
            conversationStarters: starters(data.conversationStarters),
            capabilities: capabilities(data.gptCapabilities, data.aISettings),
            childAgents: [],
            asksUser: false,
            topics: [],
            skippedTopics: [],
            unsupported: [...unsupported, ...settingNotes(data.gptCapabilities, data.aISettings)],
        };
    }

    const entity = isRec(data.entity) ? data.entity : {};
    const components = list(data.components).filter(isRec);
    const gpt = components.find((c) => c.kind === 'GptComponent');
    const meta = gpt && isRec(gpt.metadata) ? gpt.metadata : {};
    const name = str(entity.displayName) ?? str(meta.displayName) ?? str(gpt?.displayName) ?? str(entity.schemaName);
    if (!name) throw new AgentDocumentParseError('The Copilot Studio agent has no name.');
    const instructions = [str(meta.instructions), str(meta.responseInstructions)].filter(Boolean).join('\n\n') || undefined;
    const model = str(isRec(meta.aISettings) && isRec(meta.aISettings.model) ? meta.aISettings.model.modelNameHint : undefined);

    const aISettings = rec(entity.configuration).aISettings;
    const topics: CopilotTopicPlan[] = [];
    const childAgents: CopilotChildAgentPlan[] = [];
    const skippedTopics: CopilotStudioPlan['skippedTopics'] = [];
    const actions: string[] = [];
    const knowledge: string[] = [];
    for (const component of components) {
        const label = str(component.displayName) ?? str(component.schemaName) ?? '?';
        // Turned off in Copilot Studio: the agent did not use it, so there is nothing to add here either (topics say so below).
        const off = component.state === 'Inactive';
        if (off && component.kind !== 'DialogComponent') continue;
        if (component.kind === 'KnowledgeSourceComponent' || component.kind === 'FileAttachmentComponent') {
            knowledge.push(label);
            continue;
        }
        if (component.kind === 'ExternalTriggerComponent') {
            unsupported.push({ code: 'copilot_trigger', message: `Trigger "${label}" (a Power Automate event) was not imported. Recreate it as a Cognipeer trigger if the agent needs it.` });
            continue;
        }
        if (component.kind !== 'DialogComponent' || !isRec(component.dialog)) continue;
        const dialog = component.dialog;
        if (dialog.kind === 'TaskDialog') {
            if (!off) actions.push(`${label} (${actionKind(rec(dialog.action))})`);
            continue;
        }
        if (dialog.kind === 'AgentDialog') {
            const ref = str(component.schemaName);
            if (off || !ref) continue;
            const description = str(rec(dialog.beginDialog).description) ?? str(dialog.modelDescription) ?? str(component.description);
            const instructions = str(rec(dialog.settings).instructions);
            childAgents.push({ ref, name: label, ...(description ? { description } : {}), ...(instructions ? { instructions } : {}) });
            continue;
        }
        const ref = str(component.schemaName);
        const trigger = isRec(dialog.beginDialog) ? str(dialog.beginDialog.kind) : undefined;
        if (!ref || !trigger) continue;
        if (component.state === 'Inactive') skippedTopics.push({ name: label, reason: 'turned off in Copilot Studio' });
        else if (DEFAULT_TOPICS.has(ref.split('.').pop() ?? '')) skippedTopics.push({ name: label, reason: 'default topic; Cognipeer agents handle this themselves' });
        else if (!CALLABLE_TRIGGERS.has(trigger)) skippedTopics.push({ name: label, reason: `runs on an event (${trigger}), not when the agent chooses it` });
        else {
            const description = topicDescription(component, dialog);
            topics.push({ ref, name: label, ...(description ? { description } : {}), dialog, ...(dialog.confirmation ? { confirm: true } : {}) });
        }
    }
    if (actions.length) {
        unsupported.push({
            code: 'copilot_actions',
            message: `Actions not imported (the file has no connection, address or credentials for them): ${actions.join(', ')}. Add the equivalent Tools, MCP servers, connectors or sub-agents and bind them on the agent.`,
        });
    }
    if (knowledge.length) {
        unsupported.push({
            code: 'copilot_knowledge',
            message: `Knowledge sources not imported (the file has only their location): ${knowledge.join(', ')}. Add them to a knowledge base and give it to the agent.`,
        });
    }
    unsupported.push(...settingNotes(meta.gptCapabilities, aISettings));

    return {
        name,
        ...(str(gpt?.description) ? { description: str(gpt?.description) } : {}),
        ...(instructions ? { systemPrompt: instructions } : {}),
        ...(model ? { model } : {}),
        conversationStarters: starters(meta.conversationStarters),
        capabilities: capabilities(meta.gptCapabilities, aISettings),
        childAgents,
        asksUser: topics.some((t) => asksQuestion(t.dialog)),
        topics,
        skippedTopics,
        unsupported,
        ...(str(entity.schemaName) ? { source: { schemaName: str(entity.schemaName) } } : {}),
    };
}
