/**
 * How long an audio file plays, for the credit hold of a call paid by the length of its audio. The call itself is
 * settled at the length the provider reports; this only sizes the hold taken before it.
 *
 * Read from the header where the format states it: WAV (byte rate and data size), FLAC (STREAMINFO), MP4/M4A (`mvhd`),
 * MP3 (the Xing/Info frame count, else the first frame's bitrate). Anything else (Ogg, WebM, unknown) is estimated from
 * its size at a low speech bitrate (32 kbit/s), so it is rather over- than under-estimated. Always clamped to
 * [1 s, MAX_ESTIMATED_AUDIO_SECONDS].
 */

/** 32 kbit/s: low for speech recordings (phone apps record at 32-128 kbit/s; voice notes may go lower). */
const ASSUMED_BYTES_PER_SECOND = 4000;
/** The longest audio a hold is sized for (4 hours). */
export const MAX_ESTIMATED_AUDIO_SECONDS = 4 * 3600;
/** Header walks stop after this many boxes/chunks, so a malformed file cannot keep one going. */
const MAX_WALK_STEPS = 1024;

function ascii(data: Uint8Array, offset: number, text: string): boolean {
  if (offset < 0 || offset + text.length > data.length) return false;
  for (let i = 0; i < text.length; i += 1) {
    if (data[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function u32le(data: Uint8Array, offset: number): number {
  return (data[offset] | (data[offset + 1] << 8) | (data[offset + 2] << 16) | (data[offset + 3] << 24)) >>> 0;
}

function u32be(data: Uint8Array, offset: number): number {
  return ((data[offset] << 24) | (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3]) >>> 0;
}

function u64be(data: Uint8Array, offset: number): number {
  return u32be(data, offset) * 2 ** 32 + u32be(data, offset + 4);
}

/** Where the audio starts after an ID3v2 tag (0 without one). */
function id3v2End(data: Uint8Array): number {
  if (!ascii(data, 0, 'ID3') || data.length < 10) return 0;
  const size = ((data[6] & 0x7f) << 21) | ((data[7] & 0x7f) << 14) | ((data[8] & 0x7f) << 7) | (data[9] & 0x7f);
  return 10 + size + (data[5] & 0x10 ? 10 : 0);
}

/** The length of a RIFF/WAVE file from its `fmt ` byte rate and `data` size; null when it is not one or is malformed. */
export function wavDurationSeconds(data: Uint8Array): number | null {
  if (!ascii(data, 0, 'RIFF') || !ascii(data, 8, 'WAVE')) return null;
  let byteRate = 0;
  let offset = 12;
  // A header has a handful of chunks; the walk stops at the data chunk or after a bounded number of steps.
  for (let step = 0; step < 64 && offset + 8 <= data.length; step += 1) {
    const size = u32le(data, offset + 4);
    if (ascii(data, offset, 'fmt ') && offset + 20 <= data.length) {
      byteRate = u32le(data, offset + 16);
    } else if (ascii(data, offset, 'data')) {
      if (byteRate <= 0) return null;
      // A streamed WAV may leave the size unset (0 or 0xFFFFFFFF): what follows the header is the data.
      const available = data.length - (offset + 8);
      const bytes = size > 0 && size <= available ? size : available;
      return bytes / byteRate;
    }
    // Chunks are word-aligned.
    offset += 8 + size + (size % 2);
  }
  return null;
}

/** The length of a FLAC file from its STREAMINFO block (sample rate and total samples); null when unknown. */
export function flacDurationSeconds(data: Uint8Array): number | null {
  const start = id3v2End(data);
  // "fLaC", then STREAMINFO (always the first block): a 4-byte block header and 34 bytes of data.
  if (!ascii(data, start, 'fLaC') || data.length < start + 26 || (data[start + 4] & 0x7f) !== 0) return null;
  const info = start + 8;
  const sampleRate = (data[info + 10] << 12) | (data[info + 11] << 4) | (data[info + 12] >> 4);
  const totalSamples = (data[info + 13] & 0x0f) * 2 ** 32 + u32be(data, info + 14);
  return sampleRate > 0 && totalSamples > 0 ? totalSamples / sampleRate : null;
}

/** The boxes in [from, to): their type and where their content starts and ends. */
function* mp4Boxes(data: Uint8Array, from: number, to: number): Generator<{ type: string; start: number; end: number }> {
  let offset = from;
  for (let step = 0; step < MAX_WALK_STEPS && offset + 8 <= to; step += 1) {
    let size = u32be(data, offset);
    let header = 8;
    if (size === 1) {
      if (offset + 16 > to) return;
      size = u64be(data, offset + 8);
      header = 16;
    } else if (size === 0) {
      size = to - offset;
    }
    if (size < header) return;
    const type = String.fromCharCode(data[offset + 4], data[offset + 5], data[offset + 6], data[offset + 7]);
    const end = Math.min(to, offset + size);
    yield { type, start: offset + header, end };
    offset += size;
  }
}

/** The length of an MP4/M4A file from its movie header (`moov/mvhd`); null when it is not one or states none. */
export function mp4DurationSeconds(data: Uint8Array): number | null {
  if (!ascii(data, 4, 'ftyp')) return null;
  for (const box of mp4Boxes(data, 0, data.length)) {
    if (box.type !== 'moov') continue;
    for (const child of mp4Boxes(data, box.start, box.end)) {
      if (child.type !== 'mvhd') continue;
      const version = data[child.start];
      const fields = child.start + 4 + (version === 1 ? 16 : 8);
      if (fields + (version === 1 ? 12 : 8) > child.end) return null;
      const timescale = u32be(data, fields);
      const duration = version === 1 ? u64be(data, fields + 4) : u32be(data, fields + 4);
      // A fragmented file states 0; an unknown length is all ones.
      if (timescale === 0 || duration === 0 || duration === 0xffffffff) return null;
      return duration / timescale;
    }
    return null;
  }
  return null;
}

/** Layer III bitrates (kbit/s) by bitrate index: MPEG-1, then MPEG-2 and 2.5. */
const MPEG1_L3_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG2_L3_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];
/** Sample rates by version bits (3 MPEG-1, 2 MPEG-2, 0 MPEG-2.5) and rate index. */
const MPEG_SAMPLE_RATES: Record<number, number[]> = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

/**
 * The length of an MP3 file: exact from a Xing/Info frame count (VBR files and LAME's CBR files carry one), else from
 * the first frame's bitrate. A frame counts only when the next frame starts where it ends. Null when no frame is found.
 */
export function mp3DurationSeconds(data: Uint8Array): number | null {
  const start = id3v2End(data);
  for (let offset = start; offset + 4 <= data.length && offset < start + 4096; offset += 1) {
    if (data[offset] !== 0xff || (data[offset + 1] & 0xe0) !== 0xe0) continue;
    const version = (data[offset + 1] >> 3) & 3;
    const layer = (data[offset + 1] >> 1) & 3;
    const bitrateIndex = data[offset + 2] >> 4;
    const rateIndex = (data[offset + 2] >> 2) & 3;
    // Layer III only (bits 01); version 1 and the last indexes are reserved.
    if (version === 1 || layer !== 1 || bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) continue;
    const mpeg1 = version === 3;
    const kbps = (mpeg1 ? MPEG1_L3_KBPS : MPEG2_L3_KBPS)[bitrateIndex];
    const sampleRate = MPEG_SAMPLE_RATES[version][rateIndex];
    const padding = (data[offset + 2] >> 1) & 1;
    const next = offset + Math.floor(((mpeg1 ? 144000 : 72000) * kbps) / sampleRate) + padding;
    if (next + 2 > data.length || data[next] !== 0xff || (data[next + 1] & 0xe0) !== 0xe0) continue;
    const mono = data[offset + 3] >> 6 === 3;
    const tag = offset + 4 + (mpeg1 ? (mono ? 17 : 32) : mono ? 9 : 17);
    if ((ascii(data, tag, 'Xing') || ascii(data, tag, 'Info')) && tag + 12 <= data.length && (data[tag + 7] & 1) === 1) {
      const frames = u32be(data, tag + 8);
      if (frames > 0) return (frames * (mpeg1 ? 1152 : 576)) / sampleRate;
    }
    return (data.length - offset) / (kbps * 125);
  }
  return null;
}

/** The length a file's header states (WAV, FLAC, MP4/M4A, MP3); null when it states none this module reads. */
export function audioDurationSeconds(data: Uint8Array): number | null {
  for (const read of [wavDurationSeconds, flacDurationSeconds, mp4DurationSeconds, mp3DurationSeconds]) {
    const seconds = read(data);
    if (seconds !== null && Number.isFinite(seconds) && seconds > 0) return seconds;
  }
  return null;
}

/** The estimated length of an audio file in seconds: at least 1, at most MAX_ESTIMATED_AUDIO_SECONDS. */
export function estimateAudioSeconds(data: Uint8Array): number {
  const seconds = audioDurationSeconds(data) ?? data.byteLength / ASSUMED_BYTES_PER_SECOND;
  return Math.min(MAX_ESTIMATED_AUDIO_SECONDS, Math.max(1, Math.ceil(seconds)));
}
