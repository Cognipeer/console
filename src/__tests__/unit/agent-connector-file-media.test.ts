/**
 * A connector action run through the agent's Tool Bridge (`buildBoundTools`), with the real `createTool`, zod and tool
 * guard: a picture the action stores in the conversation comes back with the call's answer for `withToolMedia` to show,
 * per call; a document, an error or a call outside a conversation answer as before; and the bridge says whether a bound
 * tool stores what it fetches (the run then offers `read` from its first call).
 *
 * Faked: the Tools service (the tool record and `executeToolAction`, which here plays the connector: it stores through
 * the conversation files it is handed, as a package's `ctx.files.create` does) and the guardrail engine.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ITool } from '@/lib/database';
import {
    __resetToolActionExecutorForTests,
    registerToolConversationFileWriterCheck,
    type ToolConversationFiles,
} from '@/enterprise/tool-actions';

// SYNC factories (an async factory with importOriginal silently fails to intercept here, see agent-tool-guardrail.test.ts).
const hoisted = vi.hoisted(() => ({
    runHook: vi.fn(),
    getToolByKey: vi.fn(),
    executeToolAction: vi.fn(),
    logToolRequest: vi.fn(),
}));

vi.mock('@/lib/services/guardrail/hooks/engine', () => ({
    runHook: hoisted.runHook,
    resolveGuardrail: vi.fn(async () => null),
    ensureDefaultToolGuardrail: vi.fn(async () => ({ key: 'tool-safety-default' })),
    DEFAULT_TOOL_GUARDRAIL_KEY: 'tool-safety-default',
    mergeVerdicts: vi.fn(),
    assertContractVersion: vi.fn(),
}));
vi.mock('@/lib/services/tools', () => ({
    getToolByKey: hoisted.getToolByKey,
    executeToolAction: hoisted.executeToolAction,
    logToolRequest: hoisted.logToolRequest,
    toolRequestSecretValues: () => [],
    addSecretValues: () => undefined,
}));
vi.mock('@/lib/services/agents/sharedResourceAccess', () => ({ mayUseSharedResource: vi.fn(async () => true) }));

import { buildBoundTools, createAgentToolGuard } from '@/lib/services/agents/agentService';
import { createToolMediaStore, withToolMedia } from '@/lib/services/agents/toolMedia';
import { allowVerdict, type HookCall } from '@/lib/services/guardrail/hooks/contract';
import { isToolOutput } from '@/lib/services/tools/toolOutput';

const SCOPE = { tenantDbName: 't_acme', tenantId: 'tenant-acme', projectId: 'proj-1', agentKey: 'mail-agent' } as const;
const BINDING = { source: 'tool', sourceKey: 'mail', toolNames: ['get_attachment'] };

function mailTool(): ITool {
    return {
        _id: 'tool-mail',
        tenantId: SCOPE.tenantId,
        projectId: SCOPE.projectId,
        key: 'mail',
        name: 'Mail',
        type: 'connector',
        status: 'active',
        upstreamAuth: { type: 'connector', connectorId: 'con-1' },
        metadata: { connector: { id: 'con-1', definitionKey: 'acme.mail', packageVersion: '1.0.0' } },
        actions: [{
            key: 'get_attachment',
            name: 'get_attachment',
            description: 'Fetches an attachment into the conversation',
            inputSchema: { type: 'object', properties: { name: { type: 'string' } } },
            executionType: 'connector_action',
        }],
        createdBy: 'user-1',
    } as unknown as ITool;
}

function png(extra = 128): Buffer {
    const head = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head);
    head.writeUInt32BE(13, 8);
    head.write('IHDR', 12, 'ascii');
    head.writeUInt32BE(640, 16);
    head.writeUInt32BE(480, 20);
    return Buffer.concat([head, Buffer.from(Array.from({ length: extra }, (_, i) => (i * 13 + 5) % 251))]);
}

/** The conversation's files: each stored file gets the next id. */
function conversationFiles(): ToolConversationFiles & { create: ReturnType<typeof vi.fn> } {
    let n = 0;
    return {
        create: vi.fn(async () => ({ fileId: `file${(n += 1)}`, conversationId: 'conv-1' })),
        read: vi.fn(async () => null),
    };
}

/** The connector: stores the file its arguments name through the files it was handed, then answers with the reference. */
const FILES: Record<string, { mimeType: string; data: Buffer }> = {
    'photo.png': { mimeType: 'image/png', data: png() },
    'other.png': { mimeType: 'image/png', data: png(256) },
    'cv.pdf': { mimeType: 'application/pdf', data: Buffer.from('%PDF-1.7\n', 'latin1') },
};
function connectorStores(options: { isError?: boolean; delayMs?: number } = {}) {
    return async (_tool: ITool, _action: string, args: Record<string, unknown>, _headers: unknown, call?: { conversationFiles?: ToolConversationFiles }) => {
        const name = String(args.name);
        const file = FILES[name]!;
        if (!call?.conversationFiles) return { result: { stored: false, error: 'no conversation' }, latencyMs: 1 };
        if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
        const ref = await call.conversationFiles.create({ name, mimeType: file.mimeType, data: file.data });
        if (options.isError) return { result: '{"error":"vendor_unavailable"}', latencyMs: 2, isError: true };
        return { result: { file: ref, name, mimeType: file.mimeType, size: file.data.length }, latencyMs: 2 };
    };
}

async function build(options: { conversationFiles?: ToolConversationFiles } = {}) {
    const { createTool } = await import('@cognipeer/agent-sdk');
    const { z } = await import('zod');
    const guard = createAgentToolGuard({ ...SCOPE, config: {}, actorId: 'user-1', source: 'agent' });
    return buildBoundTools(SCOPE.tenantDbName, SCOPE.tenantId, SCOPE.projectId, [BINDING], createTool, z, guard,
        undefined, undefined, undefined, undefined, options);
}

type Invocable = { invoke?: (input: Record<string, unknown>) => Promise<unknown> };
const invoke = (tool: unknown, args: Record<string, unknown>) => (tool as Invocable).invoke!(args);

beforeEach(() => {
    vi.clearAllMocks();
    __resetToolActionExecutorForTests();
    hoisted.runHook.mockImplementation(async ({ hook }: { hook: string }) => ({ decision: 'allow', hook, findings: [] }));
    hoisted.getToolByKey.mockResolvedValue(mailTool());
    hoisted.executeToolAction.mockImplementation(connectorStores());
});

describe('a connector call that stores a picture in the conversation', () => {
    it('answers with the picture for withToolMedia, and the model reads the answer, the image and the file it is saved as', async () => {
        const files = conversationFiles();
        const { tools } = await build({ conversationFiles: files });

        const raw = await invoke(tools[0], { name: 'photo.png' });

        // What the bridge returns: the action's answer and the picture as data, named by the file it is saved as.
        expect(isToolOutput(raw)).toBe(true);
        expect(raw).toEqual({
            kind: 'tool_output',
            content: [{ type: 'image', mimeType: 'image/png', data: FILES['photo.png']!.data.toString('base64'), name: 'photo.png', savedFileId: 'file1' }],
            structuredContent: { file: { fileId: 'file1', conversationId: 'conv-1' }, name: 'photo.png', mimeType: 'image/png', size: FILES['photo.png']!.data.length },
        });
        // The run's files got the bytes as the connector sent them, once.
        expect(files.create).toHaveBeenCalledOnce();
        expect(files.create.mock.calls[0]![0]).toMatchObject({ name: 'photo.png', mimeType: 'image/png', data: FILES['photo.png']!.data });

        // Through withToolMedia, as the run wraps every tool: the model reads a short JSON; the bytes wait in the store.
        const store = createToolMediaStore();
        const read = JSON.parse(await invoke(withToolMedia(tools[0] as never, { store, modelTakesImages: true, maxImageBytes: 5 * 1024 * 1024 }), { name: 'photo.png' }) as string);
        expect(read).toMatchObject({
            ok: true,
            structured: { file: { fileId: 'file2', conversationId: 'conv-1' }, name: 'photo.png' },
            attachedImages: [{ name: 'photo.png', mimeType: 'image/png', width: 640, height: 480 }],
        });
        expect(read.note).toContain('saved in this conversation as file file2');
        expect(store.get(read.attachedImages[0].fileId)).toMatchObject({ base64: FILES['photo.png']!.data.toString('base64') });
    });

    it('logs the action\'s own answer (a reference), never the picture', async () => {
        const { tools } = await build({ conversationFiles: conversationFiles() });

        await invoke(tools[0], { name: 'photo.png' });

        expect(hoisted.logToolRequest).toHaveBeenCalledOnce();
        const logged = JSON.stringify(hoisted.logToolRequest.mock.calls[0]);
        expect(logged).toContain('"fileId":"file1"');
        expect(logged).not.toContain(FILES['photo.png']!.data.toString('base64').slice(0, 40));
    });

    it('two calls at once each answer with their own picture only', async () => {
        hoisted.executeToolAction.mockImplementation(async (...args: Parameters<ReturnType<typeof connectorStores>>) => (
            connectorStores({ delayMs: String(args[2].name) === 'photo.png' ? 30 : 0 })(...args)
        ));
        const { tools } = await build({ conversationFiles: conversationFiles() });

        const [slow, fast] = await Promise.all([invoke(tools[0], { name: 'photo.png' }), invoke(tools[0], { name: 'other.png' })]) as Array<{ content: Array<{ name: string; savedFileId: string }> }>;

        expect(slow.content.map((block) => [block.name, block.savedFileId])).toEqual([['photo.png', 'file2']]);
        expect(fast.content.map((block) => [block.name, block.savedFileId])).toEqual([['other.png', 'file1']]);
    });
});

describe('a tool.post guardrail on a connector call that stored a picture', () => {
    it('evaluates the answer without the picture\'s bytes, and the picture still reaches the model', async () => {
        hoisted.runHook.mockImplementation(async ({ hook }: HookCall) => allowVerdict({ hook, traceId: 'trace-1' }));
        const { createTool } = await import('@cognipeer/agent-sdk');
        const { z } = await import('zod');
        const guard = createAgentToolGuard({
            ...SCOPE,
            config: { guardrails: [{ key: 'gr-tools', hooks: ['tool.post'] }] },
            actorId: 'user-1',
            source: 'agent',
        });
        const { tools } = await buildBoundTools(SCOPE.tenantDbName, SCOPE.tenantId, SCOPE.projectId, [BINDING], createTool, z, guard,
            undefined, undefined, undefined, undefined, { conversationFiles: conversationFiles() });

        const raw = await invoke(tools[0], { name: 'photo.png' });

        const base64 = FILES['photo.png']!.data.toString('base64');
        const post = hoisted.runHook.mock.calls.map(([call]) => call as HookCall).find((call) => call.hook === 'tool.post');
        expect(post?.subject.kind).toBe('tool_result');
        const scanned = (post!.subject as { text: string }).text;
        // The guardrail reads the answer and the picture's name and file, never the picture's bytes.
        expect(scanned).toContain('file1');
        expect(scanned).toContain('photo.png');
        expect(scanned).not.toContain(base64.slice(0, 40));
        expect(isToolOutput(raw)).toBe(true);
        expect((raw as { content: Array<{ data?: string }> }).content[0]!.data).toBe(base64);
    });
});

describe('a connector call that answers as before', () => {
    it('a document: the plain JSON answer', async () => {
        const { tools } = await build({ conversationFiles: conversationFiles() });

        const raw = await invoke(tools[0], { name: 'cv.pdf' });

        expect(raw).toBe(JSON.stringify({ file: { fileId: 'file1', conversationId: 'conv-1' }, name: 'cv.pdf', mimeType: 'application/pdf', size: FILES['cv.pdf']!.data.length }));
    });

    it('an error the action reports, even after it stored a picture: the error text, no picture', async () => {
        hoisted.executeToolAction.mockImplementation(connectorStores({ isError: true }));
        const { tools } = await build({ conversationFiles: conversationFiles() });

        expect(await invoke(tools[0], { name: 'photo.png' })).toBe('{"error":"vendor_unavailable"}');
    });

    it('outside a conversation: the action gets no conversation files and the answer is plain', async () => {
        const { tools } = await build();

        expect(await invoke(tools[0], { name: 'photo.png' })).toBe('{"stored":false,"error":"no conversation"}');
        expect(hoisted.executeToolAction.mock.calls[0]![4]).not.toHaveProperty('conversationFiles');
    });
});

describe('storesConversationFiles: whether a bound tool stores what it fetches', () => {
    it('true for a tool the registered check names, in a conversation', async () => {
        registerToolConversationFileWriterCheck((tool) => tool.key === 'mail');

        expect((await build({ conversationFiles: conversationFiles() })).storesConversationFiles).toBe(true);
    });

    it('false outside a conversation, for a tool the check does not name, and with nothing registered', async () => {
        registerToolConversationFileWriterCheck((tool) => tool.key === 'mail');
        expect((await build()).storesConversationFiles).toBe(false);

        registerToolConversationFileWriterCheck(() => false);
        expect((await build({ conversationFiles: conversationFiles() })).storesConversationFiles).toBe(false);

        __resetToolActionExecutorForTests();
        expect((await build({ conversationFiles: conversationFiles() })).storesConversationFiles).toBe(false);
    });

    it('false when the tool\'s actions are not bound (none of them is on the binding)', async () => {
        registerToolConversationFileWriterCheck(() => true);
        const { createTool } = await import('@cognipeer/agent-sdk');
        const { z } = await import('zod');
        const guard = createAgentToolGuard({ ...SCOPE, config: {}, actorId: 'user-1', source: 'agent' });

        const built = await buildBoundTools(SCOPE.tenantDbName, SCOPE.tenantId, SCOPE.projectId,
            [{ ...BINDING, toolNames: ['send_mail'] }], createTool, z, guard, undefined, undefined, undefined, undefined,
            { conversationFiles: conversationFiles() });

        expect(built.tools).toEqual([]);
        expect(built.storesConversationFiles).toBe(false);
    });

    it('false with no bindings at all', async () => {
        const { createTool } = await import('@cognipeer/agent-sdk');
        const { z } = await import('zod');
        const guard = createAgentToolGuard({ ...SCOPE, config: {}, actorId: 'user-1', source: 'agent' });

        expect(await buildBoundTools(SCOPE.tenantDbName, SCOPE.tenantId, SCOPE.projectId, [], createTool, z, guard))
            .toEqual({ cleanupTasks: [], tools: [], definitions: [], storesConversationFiles: false });
    });
});
