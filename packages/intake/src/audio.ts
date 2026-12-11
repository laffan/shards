/**
 * Preparing sound for transcription and putting the results back together.
 *
 * Transcription APIs take files up to 25 MB. Rather than send the original
 * file (any codec, any size), the editor decodes it in the webview, and these
 * helpers mix it to mono, resample it to 16 kHz (what speech models use) and
 * cut it into WAV pieces of at most ten minutes (about 19 MB each) that
 * overlap by a second, so a word on a cut is heard whole by one piece.
 * Each piece's transcript comes back relative to the piece and is shifted and
 * merged here.
 */
import type { Segment, Transcript } from './schema';

export const SPEECH_RATE = 16_000;
export const MAX_PIECE_SECONDS = 600;
export const PIECE_OVERLAP = 1;

/** Average the channels. */
export function toMono(channels: Float32Array[]): Float32Array {
  if (channels.length === 1) return channels[0];
  const n = Math.min(...channels.map((c) => c.length));
  const out = new Float32Array(n);
  for (const c of channels) for (let i = 0; i < n; i++) out[i] += c[i] / channels.length;
  return out;
}

/**
 * Resample by linear interpolation; when going down, each output sample first
 * averages the input samples it covers, a box filter that keeps most aliasing
 * out of the speech band.
 */
export function resample(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return samples;
  const ratio = from / to;
  const n = Math.floor(samples.length / ratio);
  const out = new Float32Array(n);
  if (ratio > 1) {
    for (let i = 0; i < n; i++) {
      const a = i * ratio;
      const b = Math.min(samples.length, a + ratio);
      let sum = 0;
      let count = 0;
      for (let j = Math.floor(a); j < b; j++) {
        sum += samples[j];
        count++;
      }
      out[i] = count ? sum / count : 0;
    }
  } else {
    for (let i = 0; i < n; i++) {
      const x = i * ratio;
      const j = Math.floor(x);
      const t = x - j;
      out[i] = samples[j] * (1 - t) + (samples[Math.min(j + 1, samples.length - 1)] ?? 0) * t;
    }
  }
  return out;
}

/** 16-bit PCM mono WAV. */
export function encodeWav(samples: Float32Array, rate = SPEECH_RATE): Uint8Array {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) bytes[at + i] = s.charCodeAt(i);
  };
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return bytes;
}

export interface Span {
  start: number;
  end: number;
}

/** Where to cut `duration` seconds into pieces of at most `max` seconds, overlapping by `overlap`. */
export function pieces(duration: number, max = MAX_PIECE_SECONDS, overlap = PIECE_OVERLAP): Span[] {
  if (duration <= max) return [{ start: 0, end: duration }];
  const out: Span[] = [];
  const step = Math.max(max - overlap, max / 2);
  for (let start = 0; start < duration; start += step) {
    const end = Math.min(duration, start + max);
    out.push({ start, end });
    if (end >= duration) break;
  }
  return out;
}

/** WAV pieces ready to send, from decoded channels at any rate. */
export function speechPieces(channels: Float32Array[], rate: number, max = MAX_PIECE_SECONDS): { span: Span; wav: Uint8Array }[] {
  const mono = resample(toMono(channels), rate, SPEECH_RATE);
  const duration = mono.length / SPEECH_RATE;
  return pieces(duration, max).map((span) => ({
    span,
    wav: encodeWav(mono.subarray(Math.floor(span.start * SPEECH_RATE), Math.floor(span.end * SPEECH_RATE))),
  }));
}

/**
 * Join piece transcripts: shift each piece's segments by its start, and drop
 * segments of a later piece that begin inside the overlap already covered.
 */
export function mergeTranscripts(parts: { offset: number; transcript: Transcript }[]): Transcript | undefined {
  if (parts.length === 0) return undefined;
  const segments: Segment[] = [];
  let covered = 0;
  let untimedText = '';
  for (const { offset, transcript } of [...parts].sort((a, b) => a.offset - b.offset)) {
    if (transcript.segments.length === 0) {
      untimedText += `${untimedText ? ' ' : ''}${transcript.text.trim()}`;
      continue;
    }
    for (const s of transcript.segments) {
      const start = s.start + offset;
      const end = s.end + offset;
      if (start < covered - 0.25) continue;
      segments.push({ start: round2(start), end: round2(end), text: s.text.trim() });
      covered = Math.max(covered, end);
    }
  }
  const first = parts[0].transcript;
  const text = segments.length ? segments.map((s) => s.text).join(' ') : untimedText;
  return {
    model: first.model,
    language: first.language,
    text,
    segments,
    timed: parts.every((p) => p.transcript.timed),
  };
}

/**
 * When a model returns text without times, spread it over the span by length
 * of sentence so moments still point roughly at the right place. Marked
 * `timed: false`.
 */
export function spreadText(text: string, span: Span): Segment[] {
  const sentences = text.match(/[^.!?…]+[.!?…]*["”’)]?\s*/g)?.map((s) => s.trim()).filter(Boolean) ?? [];
  const total = sentences.reduce((n, s) => n + s.length, 0);
  if (total === 0) return [];
  const length = span.end - span.start;
  let t = span.start;
  return sentences.map((s) => {
    const d = (s.length / total) * length;
    const seg = { start: round2(t), end: round2(t + d), text: s };
    t += d;
    return seg;
  });
}

/** One line per segment, `[12.3] words…`, for prompts. */
export function transcriptLines(t: Transcript | undefined): string {
  if (!t) return '';
  if (t.segments.length === 0) return t.text;
  return t.segments.map((s) => `[${s.start.toFixed(1)}] ${s.text}`).join('\n');
}

const round2 = (v: number) => Math.round(v * 100) / 100;
