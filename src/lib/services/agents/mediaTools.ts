/**
 * The Media tools an agent is given (Build › Media, `mediaCapabilities.ts`): one function per kind, built for a run that
 * has a session.
 *
 * What they make is saved with `saveAgentOutputFile` straight into the agent's Files bucket (`session_files_create` is
 * not used: it takes text only), each kind with its own size limit (`MediaKindDef.maxFileMb`, cut to the platform's upload
 * ceiling) instead of Files › Largest file. They count toward the turn's file cap shared with the agent's file tools
 * (`turn`), and ride on the answer like those (`collectOutputs`).
 *
 * A run where nothing can be saved (no bucket, a bucket that cannot take a file, no session) still has the tools: a call
 * answers what is missing without calling the paid model, so the agent can tell the person why.
 */

import { Buffer } from 'node:buffer';
import type { createTool as CreateSdkTool, ToolInterface as AgentSdkToolInterface } from '@cognipeer/agent-sdk';
import type { IAgentConfig, IAgentConversation, IAgentMessageAttachment, IAgentToolBinding } from '@/lib/database';
import { createLogger } from '@/lib/core/logger';
import { checkBudget, settleUsageBudget, type QuotaContext } from '@/lib/quota/quotaGuard';
import { readResponseBytes, ResponseTooLargeError, safeFetch } from '@/lib/security/outboundFetch';
import { extractAssistantText } from '@/lib/services/models/gatewayGuardrails';
import { handleChatCompletion, handleImageRequest } from '@/lib/services/models/inferenceService';
import { calculateCost } from '@/lib/services/models/usageLogger';
import type { TraceToolDefinition } from '@/lib/services/tracingToolDefinitions';
import { sniffMedia } from '@/lib/services/tools/mediaSniff';
import { toolOutput, type ToolOutput } from '@/lib/services/tools/toolOutput';
import { AgentAttachmentError } from './agentErrors';
import { agentSpendSettler, assertAgentSpendAllowed, AgentSpendLimitError, type AgentSpendScope } from './agentSpendLimits';
import { uniqueOutputName, type OutputCollection } from './agentFileOutputTools';
import { sessionFileDownloadUrl } from './clientWire';
import { mediaMaxFileBytes, mediaSettingValue, runnableMediaKinds, type MediaKindDef } from './mediaCapabilities';
import type { SessionImageSource } from './sessionImages';
import { listSessionFiles, saveAgentOutputFile, type AgentOutputTurn, type SessionFileScope } from './sessionFiles';
import { isSyntheticActor } from './syntheticActor';
import { markPlatformSavedOutput } from './toolMedia';

const logger = createLogger('agent-media-tools');

export const GENERATE_IMAGE_TOOL = 'generate_image';
export const EDIT_IMAGE_TOOL = 'edit_image';
export const DESCRIBE_IMAGE_TOOL = 'describe_image';

const DESCRIBE_SYSTEM_PROMPT = 'You describe a picture for an assistant that cannot see it. Be factual and complete: the subject, '
    + 'the layout, every piece of text (verbatim), numbers, charts and their values, people and what they do, and anything unusual. '
    + 'Do not guess beyond what is visible; say when something is unreadable.';
const DESCRIBE_DEFAULT_QUESTION = 'Describe this picture.';

/** How long a provider that answers with a link gets to hand over the picture. */
const IMAGE_DOWNLOAD_TIMEOUT_MS = 30_000;

const IMAGE_EXTENSIONS: Readonly<Record<string, string>> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
};

export interface MediaToolDeps {
    createToolFn: typeof CreateSdkTool;
    zod: typeof import('zod').z;
    guard: {
        protect<A extends Record<string, unknown>, R>(
            spec: { name: string; requestedName: string },
            execute: (safeArgs: A) => Promise<R>,
        ): (args: A) => Promise<R | string>;
    };
    binding: Pick<IAgentToolBinding, 'config'>;
    scope: SessionFileScope;
    /** The session the results are saved to; absent in a run without one. */
    conversation?: Pick<IAgentConversation, '_id' | 'agentKey'>;
    agentConfig: IAgentConfig;
    actorId: string;
    tokenId?: string;
    /** The turn's file count, shared with the agent's file tools. */
    turn: AgentOutputTurn;
    /** Why nothing can be saved in this run (told to the agent on every call), or null when results can be saved. */
    cannotSave: string | null;
    /** The platform's largest upload (`limits.fileUploadMaxMb`): no kind saves a larger file. */
    uploadCeilingMb: number;
    /** Whose spend limit the media models draw on (the run's); absent for a run that is not debited. */
    spend?: AgentSpendScope;
    /** The run's pictures by id: files of the session and images earlier tools showed (`tm_…`). */
    images?: SessionImageSource;
    /** Whether the agent's own model takes images. */
    modelTakesImages: boolean;
}

/** A picture to describe: one of the run's (`images`), or bytes a tool read (a sandbox file, a frame sheet). */
export type DescribeImageInput = { fileId: string } | { data: string; mimeType: string };

/** Image › Describe, for `read`: turns a picture into text with the vision model picked in Build › Media. */
export interface ImageDescriber {
    /** The description. Never throws: a failure is said in the text. */
    describe(image: DescribeImageInput, question?: string): Promise<string>;
}

export interface MediaTools {
    tools: AgentSdkToolInterface[];
    definitions: TraceToolDefinition[];
    /** The system-prompt section naming the tools. Empty when none is given. */
    prompt: string;
    /** The files the tools saved this turn. Never throws. */
    collectOutputs: () => Promise<OutputCollection>;
    /** Image › Describe, when it is on: `read` uses it for pictures the agent's model cannot see. */
    describer?: ImageDescriber;
}

/** The spend check of a media call: the gateway's, on the media model's own counter (`image`, the model key). */
function quotaContextOf(deps: MediaToolDeps, domain: QuotaContext['domain'], modelKey: string): QuotaContext {
    return {
        domain,
        tenantDbName: deps.scope.tenantDbName,
        tenantId: deps.scope.tenantId,
        projectId: deps.scope.projectId,
        resourceKey: modelKey,
        ...(deps.actorId && !isSyntheticActor(deps.actorId) ? { userId: deps.actorId } : {}),
        ...(deps.tokenId ? { tokenId: deps.tokenId } : {}),
    };
}

/** The picture's bytes: the base64 the provider sent, or what its link serves (public addresses only, time and size bounded). */
async function imageBytes(image: { b64Json?: string; url?: string }, maxBytes: number): Promise<Buffer> {
    if (image.b64Json) {
        const data = Buffer.from(image.b64Json, 'base64');
        if (data.length > maxBytes) throw new ResponseTooLargeError(maxBytes);
        return data;
    }
    if (!image.url) throw new Error('The model returned no picture.');
    const response = await safeFetch(image.url, { method: 'GET' }, { timeoutMs: IMAGE_DOWNLOAD_TIMEOUT_MS });
    if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error(`The picture could not be downloaded from the provider (HTTP ${response.status}).`);
    }
    return readResponseBytes(response, { maxBytes });
}

const megabytes = (bytes: number) => `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;

export function buildMediaTools(deps: MediaToolDeps): MediaTools {
    const { createToolFn, zod, guard } = deps;
    const runnable = runnableMediaKinds(deps.binding);
    const touched = new Map<string, IAgentMessageAttachment>();
    const tools: AgentSdkToolInterface[] = [];
    const definitions: TraceToolDefinition[] = [];
    const promptLines: string[] = [];

    // Saves of one turn one at a time: names stay unique and the turn's count true.
    let chain: Promise<unknown> = Promise.resolve();
    const serial = <T>(fn: () => Promise<T>): Promise<T> => {
        const run = chain.then(fn, fn);
        chain = run.catch(() => undefined);
        return run;
    };

    const save = (def: MediaKindDef, stem: string, ext: string, contentType: string, data: Buffer) => serial(async () => {
        const conversationId = String(deps.conversation!._id);
        const taken = (await listSessionFiles(deps.scope, conversationId)).map((file) => file.name);
        const file = await saveAgentOutputFile({
            scope: deps.scope,
            conversation: deps.conversation!,
            agentConfig: deps.agentConfig,
            fileName: uniqueOutputName(stem, ext, taken),
            contentType,
            data,
            actorId: deps.actorId,
            ...(deps.tokenId ? { tokenId: deps.tokenId } : {}),
            maxFileBytes: mediaMaxFileBytes(def, deps.uploadCeilingMb),
            turn: deps.turn,
            metadata: { mediaKind: def.id },
        });
        touched.set(file.fileId, file);
        return file;
    });

    /** One picture from the image model (drawn or edited): spend checked, saved under the kind's limit, shown to the model. */
    const pictureFromModel = async (
        def: MediaKindDef,
        modelKey: string,
        verb: 'create' | 'edit',
        request: Pick<Parameters<typeof handleImageRequest>[0], 'input' | 'edit'>,
    ): Promise<string | ToolOutput> => {
        const failed = verb === 'create' ? 'Could not create the picture' : 'Could not edit the picture';
        const maxBytes = mediaMaxFileBytes(def, deps.uploadCeilingMb);
        const quota = quotaContextOf(deps, 'image', modelKey);
        try {
            const budget = await checkBudget(quota);
            if (!budget.allowed) return `${failed}: ${budget.reason || 'the spend limit is used up'}.`;
        } catch (error) {
            logger.warn('Media spend check failed', { error: error instanceof Error ? error.message : String(error) });
            return `${failed}: the spend limit could not be checked right now.`;
        }
        try {
            const result = await handleImageRequest({
                tenantDbName: deps.scope.tenantDbName,
                projectId: deps.scope.projectId,
                modelKey,
                ...request,
            });
            const cost = calculateCost(result.model.pricing, result.usage, result.model);
            void settleUsageBudget(quota, cost);
            deps.spend?.observe?.(cost);

            const image = result.response.data[0];
            if (!image) return `${failed}: the model returned none.`;
            const data = await imageBytes({ b64Json: image.b64_json, url: image.url }, maxBytes);
            const sniffed = sniffMedia(data.subarray(0, 64));
            const contentType = sniffed.kind === 'image' && sniffed.mimeType ? sniffed.mimeType : '';
            const ext = IMAGE_EXTENSIONS[contentType];
            if (!ext) return `${failed}: the model returned something that is not a picture.`;
            const file = await save(def, verb === 'create' ? 'image' : 'image-edit', ext, contentType, data);
            const conversationId = String(deps.conversation!._id);
            const answer = {
                file_id: file.fileId,
                filename: file.name,
                mime_type: file.mimeType,
                size_bytes: file.size,
                download_url: sessionFileDownloadUrl(conversationId, file.fileId),
                ...(image.revised_prompt ? { revised_prompt: image.revised_prompt } : {}),
            };
            // The picture rides as data: `withToolMedia` shows it to a model that takes images, else names the file.
            return markPlatformSavedOutput(toolOutput([
                { type: 'image', mimeType: contentType, name: file.name, savedFileId: file.fileId, data: data.toString('base64') },
            ], { structuredContent: answer }));
        } catch (error) {
            if (error instanceof AgentAttachmentError) return `Could not save the picture: ${error.message}`;
            if (error instanceof ResponseTooLargeError) return `Could not save the picture: it is larger than ${megabytes(maxBytes)}.`;
            logger.warn('Image model call for an agent failed', { modelKey, verb, error: error instanceof Error ? error.message : String(error) });
            return `${failed}: ${error instanceof Error ? error.message : 'the image model failed'}.`;
        }
    };

    const sizeSchema = zod.string().optional().describe('Optional size such as "1024x1024", "1536x1024" or "1024x1536"; the model\'s default when left out.');
    const sizeOf = (value: unknown) => (typeof value === 'string' && value.trim() ? { size: value.trim() } : {});

    const generate = runnable.find((kind) => kind.def.id === 'image.generate');
    if (generate) {
        const { def, modelKey } = generate;
        tools.push(createToolFn({
            name: GENERATE_IMAGE_TOOL,
            description: [
                'Create a picture from a description. It is saved as a file in this conversation and delivered to the user with your answer.',
                'Describe the subject, style, composition and any text in the picture precisely.',
                'Returns { file_id, filename, mime_type, size_bytes, download_url, revised_prompt }; when you can see images, the picture is shown to you too.',
            ].join(' '),
            schema: zod.object({
                prompt: zod.string().describe('What the picture shows, in detail.'),
                size: sizeSchema,
            }),
            func: guard.protect(
                { name: 'agent.media.generate_image', requestedName: GENERATE_IMAGE_TOOL },
                async (args: { prompt?: unknown; size?: unknown }): Promise<string | ToolOutput> => {
                    if (deps.cannotSave) return `Could not create the picture: ${deps.cannotSave}`;
                    if (typeof args.prompt !== 'string' || args.prompt.trim() === '') return 'prompt is required.';
                    return pictureFromModel(def, modelKey, 'create', { input: { prompt: args.prompt.trim(), n: 1, ...sizeOf(args.size) } });
                },
            ),
        }) as AgentSdkToolInterface);
        definitions.push({
            name: GENERATE_IMAGE_TOOL,
            description: 'Create a picture from a description; saved in the conversation and delivered with the answer.',
            parameters: {
                type: 'object',
                properties: {
                    prompt: { type: 'string', description: 'What the picture shows.' },
                    size: { type: 'string', description: 'Optional size, e.g. 1024x1024.' },
                },
                required: ['prompt'],
            },
        });
        promptLines.push(`- ${GENERATE_IMAGE_TOOL}({ prompt, size? }) creates a picture. Call it when the user asks for an image; do not describe one in words instead.`);
    }

    const editKind = runnable.find((kind) => kind.def.id === 'image.edit');
    if (editKind) {
        const { def, modelKey } = editKind;
        const withMask = mediaSettingValue(def, editKind.entry, 'mask') === true;
        /** A picture of the run as the provider takes it, or why it cannot be used. */
        const pictureOf = async (fileId: string, what: string): Promise<{ data: Buffer; mimeType: string; name: string } | string> => {
            const found = deps.images ? await deps.images.find(fileId) : null;
            if (!found || !deps.images) return `${what} "${fileId}" is not a picture of this conversation.`;
            const picture = await deps.images.read(fileId);
            return { data: Buffer.from(picture.base64, 'base64'), mimeType: picture.mediaType, name: found.name };
        };
        const shape: Record<string, import('zod').z.ZodTypeAny> = {
            fileId: zod.string().min(1).describe('The picture to change: a file id of this conversation, or a tm_… id an earlier tool result showed.'),
            prompt: zod.string().describe('What to change, and what the result should look like.'),
            size: sizeSchema,
        };
        if (withMask) shape.maskFileId = zod.string().optional().describe('Optional PNG of the same size whose fully transparent areas are the only ones that may change.');
        tools.push(createToolFn({
            name: EDIT_IMAGE_TOOL,
            description: 'Change a picture of this conversation as described (add, remove or restyle something). '
                + 'The result is saved as a new file and delivered to the user with your answer; the original is kept.',
            schema: zod.object(shape),
            func: guard.protect(
                { name: 'agent.media.edit_image', requestedName: EDIT_IMAGE_TOOL },
                async (args: { fileId?: unknown; prompt?: unknown; size?: unknown; maskFileId?: unknown }): Promise<string | ToolOutput> => {
                    if (deps.cannotSave) return `Could not edit the picture: ${deps.cannotSave}`;
                    if (typeof args.fileId !== 'string' || args.fileId.trim() === '') return 'fileId is required.';
                    if (typeof args.prompt !== 'string' || args.prompt.trim() === '') return 'prompt is required.';
                    try {
                        const image = await pictureOf(args.fileId.trim(), 'The picture');
                        if (typeof image === 'string') return image;
                        let mask: typeof image | undefined;
                        if (withMask && typeof args.maskFileId === 'string' && args.maskFileId.trim()) {
                            const found = await pictureOf(args.maskFileId.trim(), 'The mask');
                            if (typeof found === 'string') return found;
                            if (found.mimeType !== 'image/png') return 'The mask must be a PNG picture.';
                            mask = found;
                        }
                        return await pictureFromModel(def, modelKey, 'edit', {
                            input: { prompt: args.prompt.trim(), n: 1, ...sizeOf(args.size) },
                            edit: { image, ...(mask ? { mask } : {}) },
                        });
                    } catch (error) {
                        logger.warn('Reading a picture to edit failed', { error: error instanceof Error ? error.message : String(error) });
                        return `Could not edit the picture: ${error instanceof Error ? error.message : 'it could not be read'}.`;
                    }
                },
            ),
        }) as AgentSdkToolInterface);
        definitions.push({
            name: EDIT_IMAGE_TOOL,
            description: 'Change a picture of this conversation as described; the result is saved as a new file.',
            parameters: {
                type: 'object',
                properties: {
                    fileId: { type: 'string', description: 'File id or tm_… id of the picture.' },
                    prompt: { type: 'string', description: 'What to change.' },
                    size: { type: 'string', description: 'Optional size, e.g. 1024x1024.' },
                    ...(withMask ? { maskFileId: { type: 'string', description: 'Optional PNG mask; transparent areas change.' } } : {}),
                },
                required: ['fileId', 'prompt'],
            },
        });
        promptLines.push(`- ${EDIT_IMAGE_TOOL}({ fileId, prompt${withMask ? ', maskFileId?' : ''}, size? }) changes a picture the user attached or a tool made; the result is a new file.`);
    }

    let describer: ImageDescriber | undefined;
    const describeKind = runnable.find((kind) => kind.def.id === 'image.describe');
    // A model that sees pictures looks at them itself: Describe only stands in for one that cannot.
    if (describeKind && !deps.modelTakesImages) {
        const { modelKey } = describeKind;
        describer = {
            async describe(image, question) {
                try {
                    let picture: { base64: string; mediaType: string };
                    if ('fileId' in image) {
                        if (!deps.images || !(await deps.images.find(image.fileId))) return `"${image.fileId}" is not a picture of this conversation.`;
                        picture = await deps.images.read(image.fileId);
                    } else {
                        picture = { base64: image.data, mediaType: image.mimeType };
                    }
                    if (deps.spend) await assertAgentSpendAllowed(deps.spend, modelKey);
                    const { response } = await handleChatCompletion({
                        tenantDbName: deps.scope.tenantDbName,
                        tenantId: deps.scope.tenantId,
                        projectId: deps.scope.projectId,
                        modelKey,
                        body: {
                            messages: [
                                { role: 'system', content: DESCRIBE_SYSTEM_PROMPT },
                                {
                                    role: 'user',
                                    content: [
                                        { type: 'text', text: question?.trim() || DESCRIBE_DEFAULT_QUESTION },
                                        { type: 'image_url', image_url: { url: `data:${picture.mediaType};base64,${picture.base64}` } },
                                    ],
                                },
                            ],
                        },
                        ...(deps.spend ? { quotaChecked: true, onUsageSettled: agentSpendSettler(deps.spend, modelKey) } : {}),
                    });
                    const answer = extractAssistantText(response).trim();
                    return answer || 'The vision model returned no description.';
                } catch (error) {
                    if (error instanceof AgentSpendLimitError) return `The picture could not be described: ${error.message}.`;
                    logger.warn('Image description for an agent failed', { modelKey, error: error instanceof Error ? error.message : String(error) });
                    return `The picture could not be described: ${error instanceof Error ? error.message : 'the vision model failed'}.`;
                }
            },
        };
        const run = describer;
        tools.push(createToolFn({
            name: DESCRIBE_IMAGE_TOOL,
            description: 'Have a vision model look at a picture of this conversation and answer about it: a description, or a specific question '
                + '(read the handwriting, what does the chart show). `read` already describes pictures; use this for a closer look or a question.',
            schema: zod.object({
                fileId: zod.string().min(1).describe('The picture: a file id of this conversation, or a tm_… id an earlier tool result showed.'),
                question: zod.string().optional().describe('What to find out about the picture; a full description when left out.'),
            }),
            func: guard.protect(
                { name: 'agent.media.describe_image', requestedName: DESCRIBE_IMAGE_TOOL },
                async (args: { fileId?: unknown; question?: unknown }): Promise<string> => {
                    if (typeof args.fileId !== 'string' || args.fileId.trim() === '') return 'fileId is required.';
                    return run.describe({ fileId: args.fileId.trim() }, typeof args.question === 'string' ? args.question : undefined);
                },
            ),
        }) as AgentSdkToolInterface);
        definitions.push({
            name: DESCRIBE_IMAGE_TOOL,
            description: 'Have a vision model describe a picture of this conversation, or answer a question about it.',
            parameters: {
                type: 'object',
                properties: {
                    fileId: { type: 'string', description: 'File id or tm_… id of the picture.' },
                    question: { type: 'string', description: 'Optional question about the picture.' },
                },
                required: ['fileId'],
            },
        });
        promptLines.push(`- ${DESCRIBE_IMAGE_TOOL}({ fileId, question? }) has a vision model look at a picture. \`read\` already gives you a description of pictures; ask this one a precise question when you need more.`);
    }

    const prompt = promptLines.length > 0
        ? [
            '## Media tools',
            ...promptLines,
            ...(generate || editKind ? ['What these tools make is saved in this conversation and delivered to the user automatically after your turn: name the file in your answer, never paste its data or a link you made up.'] : []),
        ].join('\n')
        : '';

    return {
        tools,
        definitions,
        prompt,
        collectOutputs: async () => ({ attachments: [...touched.values()], warnings: [] }),
        ...(describer ? { describer } : {}),
    };
}
