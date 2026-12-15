/**
 * Azure AI Speech (fast transcription) as a speech-to-text driver, and the audio length estimate a credit hold is sized by:
 * - the request: the key header, the API version, the audio part and a definition with only the documented options;
 * - the answer mapped onto the gateway's result (text, segments, words, locale, the length the call is billed by);
 * - the Foundry resource reached by its name (`<name>.cognitiveservices.azure.com`) or an https endpoint, API 2025-10-15;
 * - WAV, FLAC, MP4/M4A and MP3 lengths read from their headers, anything else estimated from its size, capped.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/providers/contracts/guardedFetch', () => {
  const delegate = (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init);
  return { guardedFetch: delegate, createGuardedFetch: () => delegate };
});

import {
  AzureSpeechProviderContract,
  azureSpeechBaseUrl,
  azureSpeechLocale,
  parseAzureFastTranscription,
} from '@/lib/providers/contracts/azureSpeech.contract';
import {
  estimateAudioSeconds,
  flacDurationSeconds,
  MAX_ESTIMATED_AUDIO_SECONDS,
  mp3DurationSeconds,
  mp4DurationSeconds,
  wavDurationSeconds,
} from '@/lib/services/models/audioDuration';
import { providerRegistry } from '@/lib/providers';

/** A PCM WAV of `seconds` at 16 kHz mono 16-bit (32,000 bytes a second). */
function wav(seconds: number, opts: { dataSize?: number; extraChunk?: boolean } = {}): Uint8Array {
  const byteRate = 32_000;
  const data = Math.round(seconds * byteRate);
  const extra = opts.extraChunk ? 8 + 3 + 1 : 0; // an odd-sized LIST chunk, padded
  const out = new Uint8Array(44 + extra + data);
  const view = new DataView(out.buffer);
  const text = (offset: number, s: string) => { for (let i = 0; i < s.length; i += 1) out[offset + i] = s.charCodeAt(i); };
  text(0, 'RIFF');
  view.setUint32(4, out.length - 8, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  let offset = 36;
  if (opts.extraChunk) {
    text(offset, 'LIST');
    view.setUint32(offset + 4, 3, true);
    offset += 12;
  }
  text(offset, 'data');
  view.setUint32(offset + 4, opts.dataSize ?? data, true);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const bytesOf = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));

/** A FLAC file: the marker, a STREAMINFO block with the sample rate and total samples, then some frame bytes. */
function flac(sampleRate: number, totalSamples: number): Uint8Array {
  const out = new Uint8Array(8 + 34 + 1000);
  out.set(bytesOf('fLaC'));
  out[4] = 0x80; // the last metadata block, type 0 (STREAMINFO)
  out[7] = 34;
  const info = 8;
  out[info + 10] = (sampleRate >> 12) & 0xff;
  out[info + 11] = (sampleRate >> 4) & 0xff;
  out[info + 12] = ((sampleRate & 0x0f) << 4) | 0x02;
  out[info + 13] = 0xf0 | (Math.floor(totalSamples / 2 ** 32) & 0x0f);
  new DataView(out.buffer).setUint32(info + 14, totalSamples % 2 ** 32);
  return out;
}

function mp4Box(type: string, ...parts: Uint8Array[]): Uint8Array {
  const body = concat(...parts);
  const out = concat(new Uint8Array(4), bytesOf(type), body);
  new DataView(out.buffer).setUint32(0, out.length);
  return out;
}

/** An M4A file: ftyp, mdat, moov with an mvhd of the timescale and duration (moov after mdat unless moovFirst). */
function mp4(timescale: number, duration: number, opts: { version?: 0 | 1; moovFirst?: boolean } = {}): Uint8Array {
  const v1 = opts.version === 1;
  const mvhd = new Uint8Array(v1 ? 112 : 100);
  const view = new DataView(mvhd.buffer);
  mvhd[0] = v1 ? 1 : 0;
  view.setUint32(v1 ? 20 : 12, timescale);
  if (v1) view.setBigUint64(24, BigInt(duration));
  else view.setUint32(16, duration);
  const moov = mp4Box('moov', mp4Box('mvhd', mvhd));
  const ftyp = mp4Box('ftyp', bytesOf('M4A '), new Uint8Array(8));
  const mdat = mp4Box('mdat', new Uint8Array(5000));
  return opts.moovFirst ? concat(ftyp, moov, mdat) : concat(ftyp, mdat, moov);
}

/** MPEG-1 Layer III frames at 128 kbit/s, 44.1 kHz stereo (417 bytes each), optionally a Xing count and an ID3 tag. */
function mp3(frames: number, opts: { xingFrames?: number; id3?: boolean } = {}): Uint8Array {
  const tag = opts.id3 ? 110 : 0;
  const out = new Uint8Array(tag + frames * 417);
  if (opts.id3) out.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 100]);
  for (let i = 0; i < frames; i += 1) out.set([0xff, 0xfb, 0x90, 0x00], tag + i * 417);
  if (opts.xingFrames) {
    const xing = tag + 4 + 32;
    out.set([...bytesOf('Xing'), 0, 0, 0, 1], xing);
    new DataView(out.buffer).setUint32(xing + 8, opts.xingFrames);
  }
  return out;
}

const SAMPLE = {
  durationMilliseconds: 61_500,
  combinedPhrases: [{ text: 'Merhaba dünya. İkinci cümle.' }],
  phrases: [
    {
      offsetMilliseconds: 960, durationMilliseconds: 1200, text: 'Merhaba dünya.', locale: 'tr-TR', confidence: 0.93, speaker: 1,
      words: [
        { text: 'Merhaba', offsetMilliseconds: 960, durationMilliseconds: 500 },
        { text: 'dünya.', offsetMilliseconds: 1460, durationMilliseconds: 700 },
      ],
    },
    { offsetMilliseconds: 3000, durationMilliseconds: 900, text: 'İkinci cümle.', locale: 'tr-TR', confidence: 0.9 },
  ],
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Azure Speech fast transcription', () => {
  it('is a registered speech driver (to text, to speech)', () => {
    const contract = providerRegistry.getContract('azure-speech');
    expect(contract.domains).toEqual(['stt', 'tts']);
  });

  it('maps the answer: text, segments, words, locale and the billed length', () => {
    const result = parseAzureFastTranscription(SAMPLE);
    expect(result.text).toBe('Merhaba dünya. İkinci cümle.');
    expect(result.language).toBe('tr-TR');
    expect(result.duration).toBe(61.5);
    expect(result.usage).toEqual({ inputSeconds: 61.5, inputTokens: 0, outputTokens: 0 });
    expect(result.segments).toEqual([
      { id: 0, start: 0.96, end: 2.16, text: 'Merhaba dünya.' },
      { id: 1, start: 3, end: 3.9, text: 'İkinci cümle.' },
    ]);
    expect(result.words).toEqual([
      { start: 0.96, end: 1.46, word: 'Merhaba' },
      { start: 1.46, end: 2.16, word: 'dünya.' },
    ]);
  });

  it('reports no length when the answer has none (never a made-up one)', () => {
    const result = parseAzureFastTranscription({ phrases: [{ text: 'a' }, { text: 'b' }] });
    expect(result.text).toBe('a b');
    expect(result.duration).toBeUndefined();
    expect(result.usage?.inputSeconds).toBeUndefined();
  });

  it('asks for a locale only when it can name one', () => {
    expect(azureSpeechLocale('tr')).toBe('tr-TR');
    expect(azureSpeechLocale('EN')).toBe('en-US');
    expect(azureSpeechLocale('de-AT')).toBe('de-AT');
    expect(azureSpeechLocale('xx')).toBeUndefined();
    expect(azureSpeechLocale(undefined)).toBeUndefined();
  });

  it('reaches the Foundry resource by its name, or an https endpoint (which wins)', () => {
    expect(azureSpeechBaseUrl({ instanceName: 'Example-Foundry' })).toBe('https://example-foundry.cognitiveservices.azure.com');
    expect(azureSpeechBaseUrl({ instanceName: 'example-foundry', endpoint: 'https://speech.example.invalid/x' })).toBe('https://speech.example.invalid');
    expect(azureSpeechBaseUrl({ endpoint: 'https://res.cognitiveservices.azure.com/' })).toBe('https://res.cognitiveservices.azure.com');
    expect(() => azureSpeechBaseUrl({ endpoint: 'http://res.example.invalid' })).toThrow(/https/);
    expect(() => azureSpeechBaseUrl({ instanceName: 'example.foundry/../x' })).toThrow(/Foundry resource name or its endpoint/);
    expect(() => azureSpeechBaseUrl({ instanceName: '-bad-' })).toThrow(/Foundry resource name or its endpoint/);
    expect(() => azureSpeechBaseUrl({})).toThrow(/Foundry resource name or its endpoint/);
  });

  it('sends the audio with a definition of the documented options only, under the key header', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify(SAMPLE), { status: 200, headers: { 'content-type': 'application/json' } });
    }));
    const runtime = await AzureSpeechProviderContract.createRuntime({
      credentials: { apiKey: 'speech-key-placeholder' },
      settings: { instanceName: 'example-foundry' },
    } as never);
    const stt = await runtime.createSttRuntime!({ modelId: 'fast-transcription', category: 'stt' } as never);
    const result = await stt.transcribe({
      audio: { data: Buffer.from('abc'), fileName: 'call.mp3', contentType: 'audio/mpeg' },
      language: 'tr',
      extra: { diarization: { maxSpeakers: 3 }, profanityFilterMode: 'Masked', channels: [0, 0, 7], unknownOption: 'x' },
    });
    expect(result.duration).toBe(61.5);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://example-foundry.cognitiveservices.azure.com/speechtotext/transcriptions:transcribe?api-version=2025-10-15');
    expect(calls[0].init.headers).toEqual({ 'Ocp-Apim-Subscription-Key': 'speech-key-placeholder' });
    const form = calls[0].init.body as FormData;
    expect((form.get('audio') as File).name).toBe('call.mp3');
    expect(JSON.parse(String(form.get('definition')))).toEqual({
      locales: ['tr-TR'],
      diarization: { enabled: true, maxSpeakers: 3 },
      profanityFilterMode: 'Masked',
      channels: [0],
    });
  });

  it('reports an upstream failure with its status', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('quota', { status: 429 })));
    const runtime = await AzureSpeechProviderContract.createRuntime({ credentials: { apiKey: 'k' }, settings: { instanceName: 'example-foundry' } } as never);
    const stt = await runtime.createSttRuntime!({ modelId: 'fast-transcription', category: 'stt' } as never);
    await expect(stt.transcribe({ audio: { data: Buffer.from('a') } })).rejects.toMatchObject({ status: 429 });
  });

  it('cannot translate', async () => {
    const runtime = await AzureSpeechProviderContract.createRuntime({ credentials: { apiKey: 'k' }, settings: { instanceName: 'example-foundry' } } as never);
    const stt = await runtime.createSttRuntime!({ modelId: 'fast-transcription', category: 'stt' } as never);
    expect(stt.translate).toBeUndefined();
  });
});

describe('Azure Speech neural text to speech', () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const MP3 = Buffer.from([0x49, 0x44, 0x33, 1, 2, 3]);

  async function tts(settings: Record<string, unknown> = { instanceName: 'example-foundry' }, modelSettings?: Record<string, unknown>) {
    const runtime = await AzureSpeechProviderContract.createRuntime({ credentials: { apiKey: 'speech-key-placeholder' }, settings } as never);
    return runtime.createTtsRuntime!({ modelId: 'neural-tts', category: 'tts', ...(modelSettings ? { modelSettings } : {}) } as never);
  }
  const ssmlOf = (i = 0) => String(calls[i].init.body);

  afterEach(() => { calls.length = 0; });

  function stubOk(status = 200) {
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return status === 200 ? new Response(MP3, { status, headers: { 'content-type': 'audio/mpeg' } }) : new Response('quota text', { status });
    }));
  }

  it('posts SSML to the resource with the key, the output format and a user agent, and returns the audio', async () => {
    stubOk();
    const result = await (await tts()).synthesize({ text: 'Merhaba dünya', voice: 'tr-TR-EmelNeural' });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://example-foundry.cognitiveservices.azure.com/tts/cognitiveservices/v1');
    expect(calls[0].init.method).toBe('POST');
    expect(calls[0].init.headers).toEqual({
      'Ocp-Apim-Subscription-Key': 'speech-key-placeholder',
      'Content-Type': 'application/ssml+xml',
      'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
      'User-Agent': expect.stringMatching(/\S/),
    });
    expect(ssmlOf()).toBe(
      "<speak version='1.0' xml:lang='tr-TR'><voice xml:lang='tr-TR' name='tr-TR-EmelNeural'>Merhaba dünya</voice></speak>",
    );
    expect(result.audio.equals(MP3)).toBe(true);
    expect(result.contentType).toBe('audio/mpeg');
    expect(result.format).toBe('mp3');
    expect(result.usage).toEqual({ inputCharacters: 'Merhaba dünya'.length });
  });

  it('reports the synthesis on a 2xx answer, before the audio is read, and not on a refusal', async () => {
    stubOk();
    const onSynthesized = vi.fn();
    await (await tts()).synthesize({ text: 'Merhaba', onSynthesized });
    expect(onSynthesized).toHaveBeenCalledTimes(1);

    stubOk(429);
    const refused = vi.fn();
    await expect((await tts()).synthesize({ text: 'Merhaba', onSynthesized: refused })).rejects.toBeTruthy();
    expect(refused).not.toHaveBeenCalled();

    // A 200 whose body breaks off: synthesized all the same.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({
      start(controller) { controller.error(new Error('socket hang up')); },
    }), { status: 200 })));
    const cutOff = vi.fn();
    await expect((await tts()).synthesize({ text: 'Merhaba', onSynthesized: cutOff })).rejects.toBeTruthy();
    expect(cutOff).toHaveBeenCalledTimes(1);
  });

  it('escapes the text for SSML', async () => {
    stubOk();
    await (await tts()).synthesize({ text: `<b>"A" & 'B'</b>`, voice: 'en-US-AvaMultilingualNeural' });
    expect(ssmlOf()).toContain('&lt;b&gt;&quot;A&quot; &amp; &apos;B&apos;&lt;/b&gt;');
    expect(ssmlOf()).not.toContain('<b>');
  });

  it('uses the request voice when it is an Azure ShortName (colons allowed), else the route default, else the built-in one', async () => {
    stubOk();
    const speak = await tts({ instanceName: 'example-foundry' }, { defaultVoice: 'de-DE-KatjaNeural' });
    await speak.synthesize({ text: 'a', voice: 'tr-TR-Elif:MAI-Voice-2' });
    await speak.synthesize({ text: 'a', voice: 'alloy' });
    await speak.synthesize({ text: 'a' });
    await (await tts()).synthesize({ text: 'a', voice: 'nova' });
    expect(ssmlOf(0)).toContain("xml:lang='tr-TR'><voice xml:lang='tr-TR' name='tr-TR-Elif:MAI-Voice-2'>");
    expect(ssmlOf(1)).toContain("name='de-DE-KatjaNeural'");
    expect(ssmlOf(1)).toContain("xml:lang='de-DE'");
    expect(ssmlOf(2)).toContain("name='de-DE-KatjaNeural'");
    expect(ssmlOf(3)).toContain("xml:lang='en-US'><voice xml:lang='en-US' name='en-US-AvaMultilingualNeural'>");
  });

  it('maps speed to a prosody rate clamped to 0.5-2.0, and omits it at 1 or without one', async () => {
    stubOk();
    const speak = await tts();
    await speak.synthesize({ text: 'a', speed: 1.25 });
    await speak.synthesize({ text: 'a', speed: 4 });
    await speak.synthesize({ text: 'a', speed: 0.1 });
    await speak.synthesize({ text: 'a', speed: 1 });
    await speak.synthesize({ text: 'a' });
    expect(ssmlOf(0)).toContain('<prosody rate="1.25">a</prosody>');
    expect(ssmlOf(1)).toContain('<prosody rate="2">a</prosody>');
    expect(ssmlOf(2)).toContain('<prosody rate="0.5">a</prosody>');
    expect(ssmlOf(3)).not.toContain('prosody');
    expect(ssmlOf(4)).not.toContain('prosody');
  });

  it('maps the formats Azure produces, and refuses the others before anything is sent', async () => {
    stubOk();
    const speak = await tts();
    const wanted: Array<[Parameters<typeof speak.synthesize>[0]['format'], string, string]> = [
      ['mp3', 'audio-24khz-48kbitrate-mono-mp3', 'audio/mpeg'],
      ['opus', 'ogg-24khz-16bit-mono-opus', 'audio/ogg'],
      ['wav', 'riff-24khz-16bit-mono-pcm', 'audio/wav'],
      ['pcm', 'raw-24khz-16bit-mono-pcm', 'audio/pcm'],
    ];
    for (const [format, azure, contentType] of wanted) {
      const result = await speak.synthesize({ text: 'a', format });
      expect(result.format).toBe(format);
      expect(result.contentType).toBe(contentType);
      expect((calls[calls.length - 1].init.headers as Record<string, string>)['X-Microsoft-OutputFormat']).toBe(azure);
    }
    const sent = calls.length;
    for (const format of ['aac', 'flac'] as const) {
      await expect(speak.synthesize({ text: 'a', format })).rejects.toMatchObject({ status: 400, message: expect.stringContaining(format) });
    }
    expect(calls).toHaveLength(sent);
  });

  it('reports an upstream failure with its status', async () => {
    stubOk(429);
    await expect((await tts()).synthesize({ text: 'a' })).rejects.toMatchObject({ status: 429 });
  });
});

describe('audio length estimate (sizes the credit hold)', () => {
  it('reads a WAV length from its header, past other chunks', () => {
    expect(wavDurationSeconds(wav(2.5))).toBe(2.5);
    expect(wavDurationSeconds(wav(1, { extraChunk: true }))).toBe(1);
    expect(estimateAudioSeconds(wav(2.5))).toBe(3);
  });

  it('takes what follows the header when a streamed WAV leaves its data size unset', () => {
    expect(wavDurationSeconds(wav(2, { dataSize: 0xffffffff }))).toBe(2);
    expect(wavDurationSeconds(wav(2, { dataSize: 0 }))).toBe(2);
  });

  it('reads a FLAC length from STREAMINFO, so a lossless file is not held at many times its length', () => {
    // 25 minutes at 16 kHz: about 48 MB, which the 32 kbit/s rule would hold as 200 minutes.
    expect(flacDurationSeconds(flac(16_000, 24_000_000))).toBe(1500);
    expect(estimateAudioSeconds(flac(16_000, 24_000_000))).toBe(1500);
    expect(flacDurationSeconds(flac(48_000, 2 ** 32 + 48_000))).toBeCloseTo((2 ** 32 + 48_000) / 48_000, 3);
    expect(flacDurationSeconds(flac(16_000, 0))).toBeNull();
  });

  it('reads an MP4/M4A length from its movie header, wherever moov sits and in either version', () => {
    expect(mp4DurationSeconds(mp4(44_100, 44_100 * 90))).toBe(90);
    expect(mp4DurationSeconds(mp4(1000, 61_500, { moovFirst: true }))).toBe(61.5);
    expect(mp4DurationSeconds(mp4(48_000, 48_000 * 600, { version: 1 }))).toBe(600);
    // A fragmented file states no length: the size rule applies.
    expect(mp4DurationSeconds(mp4(1000, 0))).toBeNull();
  });

  it('reads an MP3 length from its Xing frame count, else its first frame bitrate, past an ID3 tag', () => {
    // MPEG-1 Layer III, 128 kbit/s, 44.1 kHz: 417-byte frames, 16,000 bytes a second.
    expect(mp3DurationSeconds(mp3(100))).toBeCloseTo(41_700 / 16_000, 6);
    expect(mp3DurationSeconds(mp3(100, { id3: true }))).toBeCloseTo(41_700 / 16_000, 6);
    expect(mp3DurationSeconds(mp3(3, { xingFrames: 10_000 }))).toBeCloseTo((10_000 * 1152) / 44_100, 6);
    // A lone sync pattern that is not followed by a second frame is not taken for one.
    const noise = new Uint8Array(1_000_000);
    noise.set([0xff, 0xfb, 0x90, 0x00]);
    expect(mp3DurationSeconds(noise)).toBeNull();
    expect(estimateAudioSeconds(noise)).toBe(250);
  });

  it('estimates anything else at 32 kbit/s, at least 1 second and at most the cap', () => {
    expect(wavDurationSeconds(new Uint8Array(100))).toBeNull();
    // 1 MB of compressed audio at 4,000 bytes a second.
    expect(estimateAudioSeconds(new Uint8Array(1_000_000))).toBe(250);
    expect(estimateAudioSeconds(new Uint8Array(10))).toBe(1);
    expect(estimateAudioSeconds(new Uint8Array(200_000_000))).toBe(MAX_ESTIMATED_AUDIO_SECONDS);
  });
});
