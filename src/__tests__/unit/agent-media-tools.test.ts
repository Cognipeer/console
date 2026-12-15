/**
 * The Media tools (`mediaTools.ts`) with the model call, the spend check and storage faked: Image › Generate saves the
 * picture in the session and shows it to the model, answers without calling the model when nothing can be saved or the
 * spend limit is used up, and downloads a picture a provider only links to. Image › Edit sends a picture of the run
 * (and its mask) to the model the same way. Image › Describe has the vision model read a
 * picture, for the agent (`describe_image`) and for `read` (`describePictures`).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const hoisted = vi.hoisted(() => ({
    image: vi.fn(),
    save: vi.fn(),
    list: vi.fn(),
    budget: vi.fn(),
    settle: vi.fn(),
    fetch: vi.fn(),
    chat: vi.fn(),
    spendAllowed: vi.fn(),
    settler: vi.fn(),
}));

vi.mock('@/lib/core/logger', () => ({
    createLogger: () => ({ info: vi.fn(), debug: vi.fn(), error: vi.fn(), warn: vi.fn() }),
}));
vi.mock('@/lib/services/models/inferenceService', () => ({ handleImageRequest: hoisted.image, handleChatCompletion: hoisted.chat }));
vi.mock('@/lib/services/models/gatewayGuardrails', () => ({
    extractAssistantText: (response: { choices: Array<{ message: { content: string } }> }) => response.choices[0].message.content,
}));
vi.mock('@/lib/services/agents/agentSpendLimits', async () => {
    const { AgentSpendLimitError } = await import('@/lib/services/agents/agentErrors');
    return { AgentSpendLimitError, assertAgentSpendAllowed: hoisted.spendAllowed, agentSpendSettler: () => hoisted.settler };
});
vi.mock('@/lib/services/models/usageLogger', () => ({ calculateCost: () => ({ currency: 'USD', totalCost: 0.04 }) }));
vi.mock('@/lib/quota/quotaGuard', () => ({ checkBudget: hoisted.budget, settleUsageBudget: hoisted.settle }));
vi.mock('@/lib/services/agents/sessionFiles', () => ({ saveAgentOutputFile: hoisted.save, listSessionFiles: hoisted.list }));
vi.mock('@/lib/security/outboundFetch', async () => {
    const actual = await vi.importActual<typeof import('@/lib/security/outboundFetch')>('@/lib/security/outboundFetch');
    return { ...actual, safeFetch: hoisted.fetch };
});

import { createTool } from '@cognipeer/agent-sdk';
import { buildMediaTools, type MediaToolDeps } from '@/lib/services/agents/mediaTools';
import { describePictures } from '@/lib/services/agents/readTool';
import { toolOutput } from '@/lib/services/tools/toolOutput';
import { AgentSpendLimitError } from '@/lib/services/agents/agentErrors';
import { mediaBinding } from '@/lib/services/agents/mediaCapabilities';
import { isToolOutput } from '@/lib/services/tools/toolOutput';
import { AgentAttachmentError } from '@/lib/services/agents/agentErrors';

// The 8-byte PNG signature and a little more: what `sniffMedia` recognises as a picture.
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);

function deps(overrides: Partial<MediaToolDeps> = {}): MediaToolDeps {
    return {
        createToolFn: createTool,
        zod: z,
        guard: { protect: (_spec, execute) => execute as never },
        binding: mediaBinding({ 'image.generate': { modelKey: 'gpt-image-1' } })!,
        scope: { tenantDbName: 'tenant_x', tenantId: 't1', projectId: 'p1' },
        conversation: { _id: 'c1', agentKey: 'helper' },
        agentConfig: { modelKey: 'm', attachments: { bucketKey: 'files' } },
        actorId: 'u1',
        turn: { saved: 0, maxFiles: 10 },
        cannotSave: null,
        uploadCeilingMb: 50,
        modelTakesImages: true,
        ...overrides,
    };
}

const call = (built: ReturnType<typeof buildMediaTools>, args: Record<string, unknown>) =>
    (built.tools[0] as unknown as { func: (a: Record<string, unknown>) => Promise<unknown> }).func(args);

beforeEach(() => {
    vi.clearAllMocks();
    hoisted.budget.mockResolvedValue({ allowed: true });
    hoisted.list.mockResolvedValue([{ name: 'image.png' }]);
    hoisted.save.mockImplementation(async (input: { fileName: string; contentType: string; data: Buffer }) => ({
        fileId: 'f9',
        name: input.fileName,
        mimeType: input.contentType,
        size: input.data.length,
        origin: 'agent_output',
    }));
    hoisted.image.mockResolvedValue({
        response: { data: [{ b64_json: PNG.toString('base64'), revised_prompt: 'a red fox, watercolour' }], usage: { images: 1 } },
        model: { pricing: {} },
    });
});

describe('generate_image', () => {
    it('is the only tool of a binding with Image › Generate on, and is named in the prompt', () => {
        const built = buildMediaTools(deps());
        expect(built.tools.map((tool) => tool.name)).toEqual(['generate_image']);
        expect(built.definitions.map((definition) => definition.name)).toEqual(['generate_image']);
        expect(built.prompt).toContain('generate_image');
    });

    it('gives nothing for a kind without a model', () => {
        const built = buildMediaTools(deps({ binding: mediaBinding({ 'image.generate': {} })! }));
        expect(built.tools).toEqual([]);
        expect(built.prompt).toBe('');
    });

    it('saves the picture in the session under its own limit and the shared turn count, and shows it to the model', async () => {
        const turn = { saved: 0, maxFiles: 10 };
        const built = buildMediaTools(deps({ turn }));
        const result = await call(built, { prompt: ' a fox ', size: '1024x1024' });

        expect(hoisted.image).toHaveBeenCalledWith(expect.objectContaining({
            modelKey: 'gpt-image-1',
            input: { prompt: 'a fox', n: 1, size: '1024x1024' },
        }));
        expect(hoisted.save).toHaveBeenCalledWith(expect.objectContaining({
            fileName: 'image-1.png',
            contentType: 'image/png',
            maxFileBytes: 10 * 1024 * 1024,
            turn,
            metadata: { mediaKind: 'image.generate' },
        }));
        expect(hoisted.budget).toHaveBeenCalledWith(expect.objectContaining({ domain: 'image', resourceKey: 'gpt-image-1', userId: 'u1' }));
        expect(hoisted.settle).toHaveBeenCalledWith(expect.objectContaining({ domain: 'image' }), { currency: 'USD', totalCost: 0.04 });

        expect(isToolOutput(result)).toBe(true);
        const output = result as { content: Array<Record<string, unknown>>; structuredContent: Record<string, unknown> };
        expect(output.content[0]).toMatchObject({ type: 'image', mimeType: 'image/png', savedFileId: 'f9', data: PNG.toString('base64') });
        expect(output.structuredContent).toMatchObject({ file_id: 'f9', filename: 'image-1.png', revised_prompt: 'a red fox, watercolour' });

        const collected = await built.collectOutputs();
        expect(collected.attachments.map((file) => file.fileId)).toEqual(['f9']);
    });

    it('tells the agent why when nothing can be saved, without calling the model', async () => {
        const built = buildMediaTools(deps({ cannotSave: 'this agent has no Files bucket to save it in.' }));
        await expect(call(built, { prompt: 'a fox' })).resolves.toBe('Could not create the picture: this agent has no Files bucket to save it in.');
        expect(hoisted.image).not.toHaveBeenCalled();
        expect(hoisted.budget).not.toHaveBeenCalled();
    });

    it('does not call the model when the spend limit is used up', async () => {
        hoisted.budget.mockResolvedValue({ allowed: false, reason: 'Monthly budget exceeded' });
        const result = await call(buildMediaTools(deps()), { prompt: 'a fox' });
        expect(result).toBe('Could not create the picture: Monthly budget exceeded.');
        expect(hoisted.image).not.toHaveBeenCalled();
    });

    it('downloads a picture the provider only links to, through the guarded fetch', async () => {
        hoisted.image.mockResolvedValue({ response: { data: [{ url: 'https://cdn.example.com/x.png' }] }, model: { pricing: {} } });
        hoisted.fetch.mockResolvedValue(new Response(PNG, { status: 200 }));
        const result = await call(buildMediaTools(deps()), { prompt: 'a fox' });
        expect(hoisted.fetch).toHaveBeenCalledWith('https://cdn.example.com/x.png', { method: 'GET' }, { timeoutMs: 30_000 });
        expect(isToolOutput(result)).toBe(true);
    });

    it('refuses a picture over its limit and something that is not a picture', async () => {
        const big = buildMediaTools(deps({ uploadCeilingMb: 0.000001 }));
        await expect(call(big, { prompt: 'a fox' })).resolves.toMatch(/Could not save the picture: it is larger than/);
        hoisted.image.mockResolvedValue({ response: { data: [{ b64_json: Buffer.from('not a picture').toString('base64') }] }, model: { pricing: {} } });
        await expect(call(buildMediaTools(deps()), { prompt: 'a fox' })).resolves.toMatch(/is not a picture/);
        expect(hoisted.save).not.toHaveBeenCalled();
    });

    it('passes a storage refusal on to the agent', async () => {
        hoisted.save.mockRejectedValue(new AgentAttachmentError(409, 'too_many_files', 'At most 10 files can be created in one turn.'));
        await expect(call(buildMediaTools(deps()), { prompt: 'a fox' })).resolves.toBe('Could not save the picture: At most 10 files can be created in one turn.');
    });

    it('asks for a prompt', async () => {
        await expect(call(buildMediaTools(deps()), { prompt: '  ' })).resolves.toBe('prompt is required.');
    });
});

describe('Image › Describe', () => {
    const images = {
        find: vi.fn(async (fileId: string) => (fileId === 'f1' ? { name: 'chart.png', size: 10 } : null)),
        read: vi.fn(async () => ({ base64: 'QUJD', mediaType: 'image/png' })),
    };
    const spend = { tenantDbName: 'tenant_x', tenantId: 't1', projectId: 'p1', licenseType: 'FREE' } as unknown as NonNullable<MediaToolDeps['spend']>;
    const describeDeps = (overrides: Partial<MediaToolDeps> = {}) => deps({
        binding: mediaBinding({ 'image.describe': { modelKey: 'vision-llm' } })!,
        images,
        spend,
        ...overrides,
    });

    beforeEach(() => {
        hoisted.spendAllowed.mockResolvedValue(undefined);
        hoisted.chat.mockResolvedValue({ response: { choices: [{ message: { content: ' A bar chart of sales. ' } }] } });
    });

    it('gives describe_image only to an agent model that cannot see; one that can looks at pictures itself', () => {
        const blind = buildMediaTools(describeDeps({ modelTakesImages: false }));
        expect(blind.tools.map((tool) => tool.name)).toEqual(['describe_image']);
        expect(blind.describer).toBeDefined();
        const seeing = buildMediaTools(describeDeps({ modelTakesImages: true }));
        expect(seeing.tools).toEqual([]);
        expect(seeing.describer).toBeUndefined();
        expect(seeing.prompt).toBe('');
    });

    it('sends the picture and the question to the vision model on the run\'s spend limit', async () => {
        const built = buildMediaTools(describeDeps({ modelTakesImages: false }));
        await expect(call(built, { fileId: 'f1', question: 'What is the trend?' })).resolves.toBe('A bar chart of sales.');
        expect(hoisted.spendAllowed).toHaveBeenCalledWith(spend, 'vision-llm');
        expect(hoisted.chat).toHaveBeenCalledWith(expect.objectContaining({
            modelKey: 'vision-llm',
            quotaChecked: true,
            onUsageSettled: hoisted.settler,
            body: { messages: [
                expect.objectContaining({ role: 'system' }),
                { role: 'user', content: [
                    { type: 'text', text: 'What is the trend?' },
                    { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
                ] },
            ] },
        }));
    });

    it('answers without calling the model for an unknown picture or a used-up spend limit', async () => {
        const built = buildMediaTools(describeDeps({ modelTakesImages: false }));
        await expect(call(built, { fileId: 'nope' })).resolves.toBe('"nope" is not a picture of this conversation.');
        hoisted.spendAllowed.mockRejectedValue(new AgentSpendLimitError('Budget exceeded'));
        await expect(call(built, { fileId: 'f1' })).resolves.toBe('The picture could not be described: Budget exceeded.');
        expect(hoisted.chat).not.toHaveBeenCalled();
    });

    it('turns the pictures `read` returns into text for a model that cannot see', async () => {
        const output = toolOutput([
            { type: 'text', text: '[chart.png — image image/png, 10 B]' },
            { type: 'image', fileId: 'f1', name: 'chart.png', mimeType: 'image/png' },
        ]);
        const blind = await describePictures({ describe: buildMediaTools(describeDeps({ modelTakesImages: false })).describer }, output);
        expect(blind.content.map((block) => block.type)).toEqual(['text', 'text']);
        expect(blind.content[1]).toEqual({ type: 'text', text: '[Description of chart.png by a vision model]\nA bar chart of sales.' });

        expect(await describePictures({ describe: undefined }, output)).toBe(output);
    });
});

describe('edit_image', () => {
    const images = {
        find: vi.fn(async (fileId: string) => ({ f1: { name: 'photo.jpg', size: 10 }, m1: { name: 'mask.png', size: 5 }, j1: { name: 'mask.jpg', size: 5 } } as Record<string, { name: string; size: number }>)[fileId] ?? null),
        read: vi.fn(async (fileId: string) => ({ base64: Buffer.from(`bytes-${fileId}`).toString('base64'), mediaType: fileId === 'f1' || fileId === 'j1' ? 'image/jpeg' : 'image/png' })),
    };
    const editDeps = (mask: boolean, overrides: Partial<MediaToolDeps> = {}) => deps({
        binding: mediaBinding({ 'image.edit': { modelKey: 'gpt-image-1', ...(mask ? { settings: { mask: true } } : {}) } })!,
        images,
        ...overrides,
    });

    it('takes a mask only when the setting is on', () => {
        const schemaKeys = (built: ReturnType<typeof buildMediaTools>) => Object.keys((built.tools[0] as unknown as { schema: { shape: object } }).schema.shape);
        expect(schemaKeys(buildMediaTools(editDeps(false)))).toEqual(['fileId', 'prompt', 'size']);
        expect(schemaKeys(buildMediaTools(editDeps(true)))).toEqual(['fileId', 'prompt', 'size', 'maskFileId']);
    });

    it('sends the picture and its mask to the image model and saves the result as a new file', async () => {
        const result = await call(buildMediaTools(editDeps(true)), { fileId: 'f1', prompt: ' purple sky ', maskFileId: 'm1' });
        expect(hoisted.image).toHaveBeenCalledWith(expect.objectContaining({
            modelKey: 'gpt-image-1',
            input: { prompt: 'purple sky', n: 1 },
            edit: {
                image: { data: Buffer.from('bytes-f1'), mimeType: 'image/jpeg', name: 'photo.jpg' },
                mask: { data: Buffer.from('bytes-m1'), mimeType: 'image/png', name: 'mask.png' },
            },
        }));
        expect(hoisted.save).toHaveBeenCalledWith(expect.objectContaining({ fileName: 'image-edit.png', metadata: { mediaKind: 'image.edit' } }));
        expect(isToolOutput(result)).toBe(true);
    });

    it('answers without calling the model for a picture it cannot use', async () => {
        const built = buildMediaTools(editDeps(true));
        await expect(call(built, { fileId: 'nope', prompt: 'x' })).resolves.toBe('The picture "nope" is not a picture of this conversation.');
        await expect(call(built, { fileId: 'f1', prompt: 'x', maskFileId: 'j1' })).resolves.toBe('The mask must be a PNG picture.');
        await expect(call(buildMediaTools(editDeps(false, { cannotSave: 'no bucket.' })), { fileId: 'f1', prompt: 'x' })).resolves.toBe('Could not edit the picture: no bucket.');
        expect(hoisted.image).not.toHaveBeenCalled();
    });
});
