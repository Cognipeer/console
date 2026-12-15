import { guardedFetch } from './guardedFetch';
import { InvalidRequestError, upstreamError } from './upstreamError';
import type { ProviderContract } from '../types';
import type { ModelProviderRuntime } from '../domains/model';
import type {
  SttResult, SttRuntime, SttSegment, SttTranscribeInput, SttWord,
  TtsOutputFormat, TtsResult, TtsRuntime, TtsSynthesizeInput,
} from '../domains/audio';

/**
 * Azure Speech of a Microsoft Foundry resource: speech to text through the fast transcription API (synchronous, files up
 * to the service's size and length limits, priced per audio hour) and text to speech through its neural voices (SSML
 * over the resource's `/tts/cognitiveservices/v1`, priced per character). Speech is a capability of the Foundry
 * resource, not a model deployment: it is reached on the resource's own endpoint with the resource's key, the same
 * resource and key as its model deployments (the `azure` driver). Model ids: `fast-transcription` (stt) and
 * `neural-tts` (tts); the API has no model list.
 */

interface AzureSpeechCredentials {
  apiKey: string;
}

interface AzureSpeechSettings {
  /** The Foundry resource name: `https://<instanceName>.cognitiveservices.azure.com` (as the `azure` driver's). */
  instanceName?: string;
  /** The resource endpoint, for a custom domain. Wins over `instanceName`. */
  endpoint?: string;
  apiVersion?: string;
  /** Text to speech: the voice used when a request names none Azure knows. */
  defaultVoice?: string;
}

export const AZURE_SPEECH_DRIVER = 'azure-speech';
export const AZURE_SPEECH_FAST_TRANSCRIPTION = 'fast-transcription';
export const AZURE_SPEECH_NEURAL_TTS = 'neural-tts';
/** The voice used when the request names none that Azure knows and the route sets no `defaultVoice`. */
export const AZURE_SPEECH_DEFAULT_VOICE = 'en-US-AvaMultilingualNeural';
const TTS_USER_AGENT = 'cognipeer-console';
/** An Azure voice ShortName: a locale prefix (`tr-TR-EmelNeural`; names may hold `:` as in `tr-TR-Elif:MAI-Voice-2`). */
const VOICE_SHORT_NAME_RE = /^([a-z]{2,3}-[A-Za-z0-9]{2,8})-[A-Za-z0-9][A-Za-z0-9:_-]*$/;
const TTS_OUTPUT_FORMATS: Readonly<Partial<Record<TtsOutputFormat, { azure: string; contentType: string }>>> = {
  mp3: { azure: 'audio-24khz-48kbitrate-mono-mp3', contentType: 'audio/mpeg' },
  opus: { azure: 'ogg-24khz-16bit-mono-opus', contentType: 'audio/ogg' },
  wav: { azure: 'riff-24khz-16bit-mono-pcm', contentType: 'audio/wav' },
  pcm: { azure: 'raw-24khz-16bit-mono-pcm', contentType: 'audio/pcm' },
};
const DEFAULT_API_VERSION = '2025-10-15';
/** An Azure resource name: a DNS label. */
const RESOURCE_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/i;
const PROFANITY_MODES = new Set(['None', 'Masked', 'Removed', 'Tags']);

/**
 * The locale the service is asked for. A full locale (`tr-TR`) goes as it is; a bare language code (`tr`, as an
 * OpenAI-shaped client sends it) maps to its most common locale; anything else is left out and the service identifies
 * the language itself.
 */
const LANGUAGE_LOCALES: Readonly<Record<string, string>> = {
  ar: 'ar-SA', da: 'da-DK', de: 'de-DE', el: 'el-GR', en: 'en-US', es: 'es-ES', fi: 'fi-FI', fr: 'fr-FR', he: 'he-IL',
  hi: 'hi-IN', it: 'it-IT', ja: 'ja-JP', ko: 'ko-KR', nb: 'nb-NO', nl: 'nl-NL', pl: 'pl-PL', pt: 'pt-BR', ru: 'ru-RU',
  sv: 'sv-SE', th: 'th-TH', tr: 'tr-TR', uk: 'uk-UA', zh: 'zh-CN',
};

export function azureSpeechLocale(language: string | undefined): string | undefined {
  const value = language?.trim();
  if (!value) return undefined;
  if (/^[a-z]{2,3}-[A-Za-z0-9]{2,8}$/.test(value)) return value;
  return LANGUAGE_LOCALES[value.toLowerCase()];
}

/** The base URL of the Foundry resource: its endpoint, else the one its name gives. */
export function azureSpeechBaseUrl(settings: AzureSpeechSettings): string {
  const endpoint = settings.endpoint?.trim();
  if (endpoint) {
    let parsed: URL;
    try {
      parsed = new URL(endpoint);
    } catch {
      throw new Error('Azure Speech endpoint must be a URL.');
    }
    if (parsed.protocol !== 'https:') throw new Error('Azure Speech endpoint must be an https URL.');
    return parsed.origin;
  }
  const name = settings.instanceName?.trim().toLowerCase();
  if (name && RESOURCE_NAME_RE.test(name)) return `https://${name}.cognitiveservices.azure.com`;
  throw new Error('Azure Speech needs the Foundry resource name or its endpoint.');
}

/** The transcription definition the service takes next to the audio. Only the options it documents are passed on. */
function buildDefinition(input: SttTranscribeInput): Record<string, unknown> {
  const definition: Record<string, unknown> = {};
  const locale = azureSpeechLocale(input.language);
  if (locale) definition.locales = [locale];
  const extra = input.extra ?? {};
  const diarization = extra.diarization;
  if (diarization === true) definition.diarization = { enabled: true, maxSpeakers: 2 };
  else if (diarization && typeof diarization === 'object') {
    const maxSpeakers = (diarization as Record<string, unknown>).maxSpeakers;
    definition.diarization = {
      enabled: true,
      maxSpeakers: typeof maxSpeakers === 'number' && Number.isInteger(maxSpeakers) && maxSpeakers >= 2 && maxSpeakers <= 35 ? maxSpeakers : 2,
    };
  }
  if (typeof extra.profanityFilterMode === 'string' && PROFANITY_MODES.has(extra.profanityFilterMode)) {
    definition.profanityFilterMode = extra.profanityFilterMode;
  }
  if (Array.isArray(extra.channels)) {
    const channels = extra.channels.filter((c): c is number => c === 0 || c === 1);
    if (channels.length > 0) definition.channels = [...new Set(channels)];
  }
  return definition;
}

const ms = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0);
const seconds = (millis: number): number => Math.round(millis) / 1000;

/** Maps the service's answer onto the gateway's transcription result. */
export function parseAzureFastTranscription(raw: unknown): SttResult {
  const body = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const phrases = Array.isArray(body.phrases) ? (body.phrases as Record<string, unknown>[]) : [];
  const combined = Array.isArray(body.combinedPhrases) ? (body.combinedPhrases as Record<string, unknown>[]) : [];
  const text = combined.length > 0
    ? combined.map((p) => (typeof p.text === 'string' ? p.text : '')).filter(Boolean).join('\n')
    : phrases.map((p) => (typeof p.text === 'string' ? p.text : '')).filter(Boolean).join(' ');
  const segments: SttSegment[] = phrases.map((phrase, id) => {
    const start = ms(phrase.offsetMilliseconds);
    return { id, start: seconds(start), end: seconds(start + ms(phrase.durationMilliseconds)), text: typeof phrase.text === 'string' ? phrase.text : '' };
  });
  const words: SttWord[] = [];
  for (const phrase of phrases) {
    if (!Array.isArray(phrase.words)) continue;
    for (const word of phrase.words as Record<string, unknown>[]) {
      const start = ms(word.offsetMilliseconds);
      words.push({ start: seconds(start), end: seconds(start + ms(word.durationMilliseconds)), word: typeof word.text === 'string' ? word.text : '' });
    }
  }
  const durationMs = typeof body.durationMilliseconds === 'number' && Number.isFinite(body.durationMilliseconds) && body.durationMilliseconds >= 0
    ? body.durationMilliseconds
    : undefined;
  const duration = durationMs === undefined ? undefined : seconds(durationMs);
  const language = phrases.find((p) => typeof p.locale === 'string')?.locale as string | undefined;
  return {
    text,
    ...(language ? { language } : {}),
    ...(duration !== undefined ? { duration } : {}),
    ...(segments.length > 0 ? { segments } : {}),
    ...(words.length > 0 ? { words } : {}),
    usage: { ...(duration !== undefined ? { inputSeconds: duration } : {}), inputTokens: 0, outputTokens: 0 },
    raw,
  };
}

export function createAzureSpeechSttRuntime(opts: { apiKey: string; baseUrl: string; apiVersion: string }): SttRuntime {
  return {
    async transcribe(input: SttTranscribeInput): Promise<SttResult> {
      const form = new FormData();
      const blob = new Blob([new Uint8Array(input.audio.data)], { type: input.audio.contentType || 'application/octet-stream' });
      form.append('audio', blob, input.audio.fileName || 'audio');
      form.append('definition', JSON.stringify(buildDefinition(input)));
      const url = `${opts.baseUrl}/speechtotext/transcriptions:transcribe?api-version=${encodeURIComponent(opts.apiVersion)}`;
      const response = await guardedFetch(url, {
        method: 'POST',
        headers: { 'Ocp-Apim-Subscription-Key': opts.apiKey },
        body: form,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      if (!response.ok) throw await upstreamError('Azure Speech transcription failed', response);
      return parseAzureFastTranscription(await response.json());
    },
  };
}

const escapeXml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c] as string);

/** The voice of a call: the request's when it is an Azure ShortName, else the route's `defaultVoice`, else the built-in. */
export function azureSpeechVoice(requested: string | undefined, defaultVoice: string | undefined): { name: string; locale: string } {
  for (const candidate of [requested, defaultVoice]) {
    const name = candidate?.trim();
    const match = name ? VOICE_SHORT_NAME_RE.exec(name) : null;
    if (name && match) return { name, locale: match[1] };
  }
  return { name: AZURE_SPEECH_DEFAULT_VOICE, locale: 'en-US' };
}

/** The SSML document of one synthesis. `speed` is a multiplier, clamped to 0.5-2.0; omitted at 1 or when absent. */
export function buildAzureSsml(text: string, voice: { name: string; locale: string }, speed: number | undefined): string {
  let body = escapeXml(text);
  if (typeof speed === 'number' && Number.isFinite(speed)) {
    const rate = Math.round(Math.min(2, Math.max(0.5, speed)) * 100) / 100;
    if (rate !== 1) body = `<prosody rate="${rate}">${body}</prosody>`;
  }
  return `<speak version='1.0' xml:lang='${voice.locale}'><voice xml:lang='${voice.locale}' name='${escapeXml(voice.name)}'>${body}</voice></speak>`;
}

export function createAzureSpeechTtsRuntime(opts: { apiKey: string; baseUrl: string; defaultVoice?: string }): TtsRuntime {
  return {
    async synthesize(input: TtsSynthesizeInput): Promise<TtsResult> {
      const format: TtsOutputFormat = input.format ?? 'mp3';
      const target = TTS_OUTPUT_FORMATS[format];
      // Refused before anything is sent: Azure cannot produce this format.
      if (!target) {
        throw new InvalidRequestError(
          `Azure Speech cannot produce "${format}" audio; use one of ${Object.keys(TTS_OUTPUT_FORMATS).join(', ')}.`,
        );
      }
      const voice = azureSpeechVoice(input.voice, opts.defaultVoice);
      const response = await guardedFetch(`${opts.baseUrl}/tts/cognitiveservices/v1`, {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': opts.apiKey,
          'Content-Type': 'application/ssml+xml',
          'X-Microsoft-OutputFormat': target.azure,
          'User-Agent': TTS_USER_AGENT,
        },
        body: buildAzureSsml(input.text, voice, input.speed),
        ...(input.signal ? { signal: input.signal } : {}),
      });
      if (!response.ok) throw await upstreamError('Azure Speech synthesis failed', response);
      input.onSynthesized?.();
      return {
        audio: Buffer.from(await response.arrayBuffer()),
        contentType: target.contentType,
        format,
        usage: { inputCharacters: input.text.length },
      };
    },
  };
}

export const AzureSpeechProviderContract: ProviderContract<ModelProviderRuntime, AzureSpeechCredentials, AzureSpeechSettings> = {
  id: AZURE_SPEECH_DRIVER,
  version: '1.0.0',
  domains: ['stt', 'tts'],
  display: {
    label: 'Azure Speech (Microsoft Foundry)',
    description:
      'Speech to text through the fast transcription API of a Microsoft Foundry resource, with word timings and speaker separation, and text to speech with its neural voices. Uses the resource and key of its model deployments.',
  },
  capabilities: {
    'model.categories': ['stt', 'tts'],
    'tts.formats.output': ['mp3', 'opus', 'wav', 'pcm'],
    'stt.supports.timestamps': true,
    'stt.supports.diarization': true,
    'stt.supports.translate': false,
    'stt.formats.input': ['audio/wav', 'audio/mpeg', 'audio/ogg', 'audio/flac', 'audio/webm', 'audio/mp4', 'audio/x-m4a'],
  },
  form: {
    sections: [
      {
        title: 'Credentials',
        fields: [{ name: 'apiKey', label: 'Foundry resource key', type: 'password', required: true }],
      },
      {
        title: 'Settings',
        fields: [
          {
            name: 'instanceName',
            label: 'Foundry resource name',
            type: 'text',
            required: false,
            placeholder: 'my-resource',
            description: 'The Microsoft Foundry resource name (the same name as its openai.azure.com endpoint).',
            scope: 'settings',
          },
          {
            name: 'endpoint',
            label: 'Endpoint URL (instead of the resource name)',
            type: 'text',
            required: false,
            placeholder: 'https://<your-resource>.cognitiveservices.azure.com',
            scope: 'settings',
          },
          {
            name: 'defaultVoice',
            label: 'Default voice (text to speech)',
            type: 'text',
            required: false,
            placeholder: AZURE_SPEECH_DEFAULT_VOICE,
            scope: 'settings',
          },
          {
            name: 'apiVersion',
            label: 'API Version',
            type: 'text',
            required: false,
            placeholder: DEFAULT_API_VERSION,
            scope: 'settings',
          },
        ],
      },
    ],
  },
  createRuntime: ({ credentials, settings }) => {
    const apiKey = credentials.apiKey?.trim();
    if (!apiKey) throw new Error('Azure Speech key is required.');
    const baseUrl = azureSpeechBaseUrl(settings ?? {});
    const apiVersion = (settings?.apiVersion || DEFAULT_API_VERSION).trim();
    const runtime: ModelProviderRuntime = {
      createSttRuntime: () => createAzureSpeechSttRuntime({ apiKey, baseUrl, apiVersion }),
      createTtsRuntime: (config) => {
        const voice = config.modelSettings?.defaultVoice ?? settings?.defaultVoice;
        return createAzureSpeechTtsRuntime({ apiKey, baseUrl, ...(typeof voice === 'string' ? { defaultVoice: voice } : {}) });
      },
    };
    return runtime;
  },
};
