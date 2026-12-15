/**
 * The OpenAI-schema image runtime edits a picture: one multipart request to `/images/edits` with the picture, the mask
 * and the prompt (Azure puts the deployment in the URL, the same way it does for generations).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/providers/contracts/guardedFetch', () => {
    const delegate = (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init);
    return { guardedFetch: delegate, createGuardedFetch: () => delegate };
});

import { createOpenAiImageRuntime } from '@/lib/providers/contracts/openaiImageHelpers';

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('OpenAI image edit', () => {
    it('posts the picture, the mask and the prompt as multipart to /images/edits', async () => {
        const fetchMock = vi.fn(async () => new Response(JSON.stringify({
            data: [{ b64_json: 'QUJD' }],
            usage: { input_tokens: 1_005, input_tokens_details: { text_tokens: 5, image_tokens: 1_000 }, output_tokens: 4_160 },
        }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);
        const runtime = createOpenAiImageRuntime({ apiKey: 'sk-x', baseUrl: 'https://api.openai.com/v1/', modelId: 'gpt-image-1' });

        const result = await runtime.edit!({
            prompt: 'make the sky purple',
            n: 1,
            size: '1024x1024',
            image: { data: Buffer.from('png-bytes'), mimeType: 'image/png', name: 'photo.png' },
            mask: { data: Buffer.from('mask-bytes'), mimeType: 'image/png', name: 'mask.png' },
        });

        expect(result.images).toEqual([{ b64Json: 'QUJD' }]);
        // The picture tokens are named apart, for the image-token prices; with no output split, every output token is one.
        expect(result.usage).toMatchObject({ images: 1, inputTokens: 1_005, imageInputTokens: 1_000, outputTokens: 4_160, imageOutputTokens: 4_160 });
        const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe('https://api.openai.com/v1/images/edits');
        expect((init.headers as Record<string, string>)['Content-Type']).toBeUndefined();
        const form = init.body as FormData;
        expect(form.get('model')).toBe('gpt-image-1');
        expect(form.get('prompt')).toBe('make the sky purple');
        expect(form.get('size')).toBe('1024x1024');
        expect(form.get('n')).toBe('1');
        expect((form.get('image[]') as File).name).toBe('photo.png');
        expect(await (form.get('mask') as File).text()).toBe('mask-bytes');
    });

    it('uses the deployment URL Azure builds', async () => {
        const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
        vi.stubGlobal('fetch', fetchMock);
        const runtime = createOpenAiImageRuntime({
            apiKey: 'k',
            baseUrl: 'unused',
            modelId: 'img',
            extraHeaders: { 'api-key': 'k' },
            buildUrl: (path) => `https://x.openai.azure.com/openai/deployments/img${path}?api-version=v`,
        });
        await runtime.edit!({ prompt: 'p', image: { data: Buffer.from('a'), mimeType: 'image/png', name: 'a.png' } });
        expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe('https://x.openai.azure.com/openai/deployments/img/images/edits?api-version=v');
    });
});
