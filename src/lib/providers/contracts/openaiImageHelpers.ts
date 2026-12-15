/**
 * OpenAI-schema image generation, shared by every contract that speaks it
 * (OpenAI, any OpenAI-compatible base URL, Azure).
 *
 * The wire shape is `POST {base}/images/generations`, and `POST {base}/images/edits` (multipart) for an edit; Azure needs a
 * deployment-scoped URL and its own auth header, so both are injectable exactly
 * as they are for audio (`openaiAudioHelpers`).
 */
import { guardedFetch } from './guardedFetch';
import { upstreamError } from './upstreamError';
import type {
  GeneratedImage,
  ImageEditInput,
  ImageGenerateInput,
  ImageResult,
  ImageRuntime,
} from '../domains/image';

export interface OpenAiImageClientOptions {
  apiKey: string;
  baseUrl: string;
  organization?: string;
  /** Image model id (e.g. gpt-image-1, dall-e-3, gpt-image-2). */
  modelId: string;
  /** Extra headers — Azure authenticates with `api-key` instead of a bearer. */
  extraHeaders?: Record<string, string>;
  /** Override the URL builder (Azure puts the deployment in the path). */
  buildUrl?: (path: ImagePath) => string;
}

type ImagePath = '/images/generations' | '/images/edits';

/** `json: false` for a multipart body: `fetch` sets its Content-Type with the boundary. */
function buildHeaders(opts: OpenAiImageClientOptions, json = true): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${opts.apiKey}`,
    ...(json ? { 'Content-Type': 'application/json' } : {}),
  };
  if (opts.organization) headers['OpenAI-Organization'] = opts.organization;
  if (opts.extraHeaders) Object.assign(headers, opts.extraHeaders);
  return headers;
}

function resolveUrl(opts: OpenAiImageClientOptions, path: ImagePath = '/images/generations'): string {
  if (opts.buildUrl) return opts.buildUrl(path);
  return `${opts.baseUrl.replace(/\/$/, '')}${path}`;
}

function toGeneratedImage(entry: Record<string, unknown>): GeneratedImage {
  const image: GeneratedImage = {};
  if (typeof entry.b64_json === 'string') image.b64Json = entry.b64_json;
  if (typeof entry.url === 'string') image.url = entry.url;
  if (typeof entry.revised_prompt === 'string') image.revisedPrompt = entry.revised_prompt;
  return image;
}

export function createOpenAiImageRuntime(opts: OpenAiImageClientOptions): ImageRuntime {
  const generate = async (input: ImageGenerateInput): Promise<ImageResult> => {
    const body: Record<string, unknown> = {
      model: opts.modelId,
      prompt: input.prompt,
    };
    if (typeof input.n === 'number') body.n = input.n;
    if (input.size) body.size = input.size;
    if (input.quality) body.quality = input.quality;
    if (input.style) body.style = input.style;
    if (input.background) body.background = input.background;
    if (input.outputFormat) body.output_format = input.outputFormat;
    // `gpt-image-*` rejects `response_format` outright — it always answers with
    // base64 — so it is only forwarded when the caller actually asked for one.
    if (input.responseFormat) body.response_format = input.responseFormat;
    if (input.user) body.user = input.user;
    if (input.extra) Object.assign(body, input.extra);

    const response = await guardedFetch(resolveUrl(opts), {
      method: 'POST',
      headers: buildHeaders(opts),
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      throw await upstreamError('OpenAI image generation failed', response);
    }
    return toResult(response);
  };

  const toResult = async (response: Response): Promise<ImageResult> => {
    const payload = (await response.json()) as Record<string, unknown>;
    const data = Array.isArray(payload.data) ? payload.data : [];
    const images = data.map((entry) => toGeneratedImage((entry ?? {}) as Record<string, unknown>));
    const usage = (payload.usage ?? {}) as Record<string, unknown>;
    const inputDetails = (usage.input_tokens_details ?? {}) as Record<string, unknown>;
    const outputDetails = usage.output_tokens_details as Record<string, unknown> | undefined;
    // An images endpoint answers with pictures: without a split, every output token is a picture token.
    const imageOutputTokens = typeof outputDetails?.image_tokens === 'number'
      ? outputDetails.image_tokens
      : typeof usage.output_tokens === 'number' ? usage.output_tokens : undefined;

    return {
      images,
      model: typeof payload.model === 'string' ? payload.model : opts.modelId,
      usage: {
        images: images.length,
        ...(typeof usage.input_tokens === 'number' ? { inputTokens: usage.input_tokens } : {}),
        ...(typeof usage.output_tokens === 'number' ? { outputTokens: usage.output_tokens } : {}),
        ...(typeof usage.total_tokens === 'number' ? { totalTokens: usage.total_tokens } : {}),
        ...(typeof inputDetails.image_tokens === 'number' ? { imageInputTokens: inputDetails.image_tokens } : {}),
        ...(imageOutputTokens !== undefined ? { imageOutputTokens } : {}),
      },
      raw: payload,
    };
  };

  const edit = async (input: ImageEditInput): Promise<ImageResult> => {
    const form = new FormData();
    form.append('model', opts.modelId);
    form.append('prompt', input.prompt);
    // `image[]`: the field name of OpenAI's multipart example; it takes one picture or several.
    form.append('image[]', new Blob([new Uint8Array(input.image.data)], { type: input.image.mimeType }), input.image.name);
    if (input.mask) form.append('mask', new Blob([new Uint8Array(input.mask.data)], { type: input.mask.mimeType }), input.mask.name);
    if (typeof input.n === 'number') form.append('n', String(input.n));
    if (input.size) form.append('size', input.size);
    if (input.quality) form.append('quality', input.quality);
    if (input.background) form.append('background', input.background);
    if (input.outputFormat) form.append('output_format', input.outputFormat);
    if (input.responseFormat) form.append('response_format', input.responseFormat);
    if (input.user) form.append('user', input.user);
    for (const [key, value] of Object.entries(input.extra ?? {})) {
      form.append(key, typeof value === 'string' ? value : JSON.stringify(value));
    }

    const response = await guardedFetch(resolveUrl(opts, '/images/edits'), {
      method: 'POST',
      headers: buildHeaders(opts, false),
      body: form,
    });
    if (!response.ok) {
      throw await upstreamError('OpenAI image edit failed', response);
    }
    return toResult(response);
  };

  return { generate, edit };
}
