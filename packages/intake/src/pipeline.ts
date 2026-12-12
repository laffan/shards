/**
 * Analysing one library item, step by step, per media kind:
 *
 * | kind  | local (always)                         | AI (when a model is assigned)                     |
 * |-------|----------------------------------------|---------------------------------------------------|
 * | text  | color words, guessed names            | text model: names, colors, mood, themes          |
 * | photo | pixel palette                          | vision model: names, places, faces, mood          |
 * | model | palette of several renders             | vision model on the renders                       |
 * | audio | (none)                                 | transcription, then the text model on it          |
 * | video | palette of sampled frames              | transcription of its sound; vision model on frames + transcript |
 *
 * and an embedding of the result (the API model when assigned, else a hashed
 * one). Every step is recorded in `analysis.steps`; a failing step is logged
 * and skipped, so an item always gets an analysis, however partial.
 *
 * Media decoding happens in the editor's webview (it has image, video and
 * audio decoders, and three.js for model renders), behind `IntakeHost`. AI
 * calls also go through the host, which sends them to the Rust side.
 */
import type { MediaKind } from '@shards/core/recipe';
import { mergeTranscripts, speechPieces, spreadText, transcriptLines } from './audio';
import { type PixelData, extractPalette } from './palette';
import {
  type ItemInfo,
  type ModelAnalysis,
  type Part,
  type StructuredRequest,
  audioRequest,
  modelRequest,
  parseModelAnalysis,
  photoRequest,
  textRequest,
  videoRequest,
} from './prompts';
import { ANALYSIS_SCHEMA, type Analysis, Analysis as AnalysisSchema, type Step, type Transcript } from './schema';
import { colorWords, digest, guessEntities, hashedEmbedding } from './text';

/** Who answered and what it cost; every AI result carries one. */
export interface Billing {
  provider: string;
  model: string;
  costUsd?: number;
}

export interface EncodedImage {
  mediaType: 'image/jpeg' | 'image/png' | 'image/webp';
  /** base64 */
  data: string;
}

export interface IntakeHost {
  // Media (the webview).
  readText(): Promise<string>;
  /** Decoded pixels, scaled so the long side is at most `maxSide`. */
  pixels(maxSide: number): Promise<PixelData>;
  /** The image as sent to a vision model (long side at most `maxSide`). */
  encodedImage(maxSide: number): Promise<EncodedImage>;
  /** Frames of a video at the given seconds, both encoded and as pixels. */
  frames(times: number[], maxSide: number): Promise<{ at: number; image: EncodedImage; pixels: PixelData }[]>;
  /** Renders of a 3D model from `count` directions, transparent background. */
  views(count: number, size: number): Promise<{ image: EncodedImage; pixels: PixelData }[]>;
  /** Decoded sound: channels and rate; rejects when there is no audio track. */
  sound(): Promise<{ channels: Float32Array[]; rate: number }>;
  /** Seconds, for audio and video. */
  duration(): Promise<number>;

  // AI (the Rust side). Each rejects with a readable error when the feature has no model.
  structured(request: StructuredRequest): Promise<{ json: unknown } & Billing>;
  transcribe(wav: Uint8Array): Promise<{ transcript: Transcript } & Billing>;
  embed(texts: string[]): Promise<{ vectors: number[][] } & Billing>;

  log?(level: 'info' | 'warn' | 'error', message: string): void;
}

export interface AnalyzeOptions {
  /** Which AI features to use; false skips the call and uses the local fallback. */
  ai?: { text?: boolean; vision?: boolean; transcription?: boolean; embedding?: boolean };
  /** Keep the parts of an earlier analysis that this run does not redo. */
  previous?: Analysis;
  signal?: AbortSignal;
  now?: () => Date;
  /**
   * Called as each step starts: its name (as recorded in `steps`), how many
   * steps are done and how many there will be, roughly (a long recording is
   * transcribed in several pieces, which raises the total as it goes).
   */
  onProgress?(progress: { step: string; done: number; total: number }): void;
}

/** Steps an analysis will take, before it knows how many pieces a recording has. */
function plannedSteps(kind: MediaKind, ai: Required<NonNullable<AnalyzeOptions['ai']>>): number {
  const embedding = 1;
  switch (kind) {
    case 'text':
      return 1 + (ai.text ? 1 : 0) + embedding;
    case 'photo':
      return 1 + (ai.vision ? 2 : 0) + embedding;
    case 'model':
      return 1 + (ai.vision ? 1 : 0) + embedding;
    case 'audio':
      return 1 + (ai.transcription ? 2 : 0) + (ai.text ? 1 : 0) + embedding;
    case 'video':
      return 2 + (ai.transcription ? 2 : 0) + (ai.vision ? 1 : 0) + embedding;
  }
}

/** Let the page draw and take input between steps: decoding and sampling are heavy. */
const breathe = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export interface ItemToAnalyze {
  hash: string;
  kind: MediaKind;
  name?: string;
}

/** Long side, in pixels, of images sent to vision models. */
export const VISION_SIDE = 1280;
const PIXEL_SIDE = 256;
const VIDEO_FRAMES = 6;
const MODEL_VIEWS = 4;

export async function analyzeItem(host: IntakeHost, item: ItemToAnalyze, options: AnalyzeOptions = {}): Promise<Analysis> {
  const ai = { text: true, vision: true, transcription: true, embedding: true, ...options.ai };
  const steps: Step[] = [];
  let planned = plannedSteps(item.kind, ai);
  const log = (level: 'info' | 'warn' | 'error', message: string) => host.log?.(level, `${item.name ?? item.hash.slice(0, 8)}: ${message}`);

  async function step<T>(name: string, run: () => Promise<{ value: T; billing?: Billing }>): Promise<T | undefined> {
    options.signal?.throwIfAborted();
    if (options.onProgress) {
      planned = Math.max(planned, steps.length + 1);
      options.onProgress({ step: name, done: steps.length, total: planned });
      await breathe();
    }
    const t0 = Date.now();
    try {
      const { value, billing } = await run();
      steps.push({
        step: name,
        provider: billing?.provider ?? 'local',
        model: billing?.model,
        ok: true,
        costUsd: billing?.costUsd,
        ms: Date.now() - t0,
      });
      log('info', `${name} done${billing ? ` (${billing.provider}/${billing.model}${billing.costUsd ? `, $${billing.costUsd.toFixed(4)}` : ''})` : ''}`);
      return value;
    } catch (e) {
      if (options.signal?.aborted) throw e;
      const error = e instanceof Error ? e.message : String(e);
      steps.push({ step: name, provider: 'unknown', ok: false, error, ms: Date.now() - t0 });
      log('warn', `${name} failed: ${error}`);
      return undefined;
    }
  }

  const prev = options.previous;
  const out: Analysis = {
    schema: ANALYSIS_SCHEMA,
    hash: item.hash,
    kind: item.kind,
    name: item.name,
    stats: { ...prev?.stats },
    summary: prev?.summary ?? '',
    entities: prev?.entities ?? [],
    palette: prev?.palette ?? [],
    mood: prev?.mood,
    themes: prev?.themes ?? [],
    timestamps: prev?.timestamps ?? [],
    faces: prev?.faces,
    transcript: prev?.transcript,
    embedding: prev?.embedding,
    steps,
    updatedAt: (options.now?.() ?? new Date()).toISOString(),
  };
  const info: ItemInfo = { kind: item.kind, name: item.name };
  const applyModel = (m: ModelAnalysis | undefined, keepPalette: boolean) => {
    if (!m) return;
    out.summary = m.summary || out.summary;
    if (m.entities.length) out.entities = m.entities;
    if (!keepPalette && m.palette.length) out.palette = m.palette;
    out.mood = m.mood ?? out.mood;
    if (m.themes.length) out.themes = m.themes;
    out.timestamps = m.timestamps;
    out.faces = m.faces ?? out.faces;
  };
  const ask = (request: StructuredRequest, duration?: number) =>
    step(request.feature, async () => {
      const r = await host.structured(request);
      return { value: parseModelAnalysis(r.json, duration), billing: r };
    });
  const transcribe = async () => {
    const sound = await step('decode sound', async () => ({ value: await host.sound() }));
    if (!sound) return undefined;
    const pieces = speechPieces(sound.channels, sound.rate);
    planned += Math.max(0, pieces.length - 1);
    const parts: { offset: number; transcript: Transcript }[] = [];
    for (const [i, p] of pieces.entries()) {
      const r = await step(pieces.length > 1 ? `transcription ${i + 1}/${pieces.length}` : 'transcription', async () => {
        const res = await host.transcribe(p.wav);
        const t = res.transcript;
        // Text without times is spread over the piece so moments still land near the right place.
        const transcript = t.segments.length || !t.text ? t : { ...t, segments: spreadText(t.text, { start: 0, end: p.span.end - p.span.start }), timed: false };
        return { value: transcript, billing: res };
      });
      if (r) parts.push({ offset: p.span.start, transcript: r });
    }
    return mergeTranscripts(parts);
  };

  let body = '';
  switch (item.kind) {
    case 'text': {
      const text = await step('read text', async () => ({ value: await host.readText() }));
      if (text === undefined) break;
      body = text;
      out.stats.chars = text.length;
      const local = colorWords(text);
      if (local.length) out.palette = local;
      if (!out.entities.length) out.entities = guessEntities(text);
      if (ai.text) applyModel(await ask(textRequest(info, text)), false);
      break;
    }
    case 'photo': {
      const px = await step('palette', async () => ({ value: await host.pixels(PIXEL_SIDE) }));
      if (px) out.palette = extractPalette(px);
      if (ai.vision) {
        const image = await step('encode image', async () => ({ value: await host.encodedImage(VISION_SIDE) }));
        if (image) applyModel(await ask(photoRequest(info, { type: 'image', ...image })), out.palette.length > 0);
      }
      break;
    }
    case 'model': {
      const views = await step('render views', async () => ({ value: await host.views(MODEL_VIEWS, 512) }));
      if (views) {
        out.palette = extractPalette(views.map((v) => v.pixels));
        if (ai.vision) applyModel(await ask(modelRequest(info, views.map((v) => ({ type: 'image', ...v.image }) as Part))), out.palette.length > 0);
      }
      break;
    }
    case 'audio': {
      const duration = await step('duration', async () => ({ value: await host.duration() }));
      if (duration) out.stats.duration = duration;
      info.duration = duration;
      if (ai.transcription) out.transcript = (await transcribe()) ?? out.transcript;
      if (ai.text) applyModel(await ask(audioRequest(info, transcriptLines(out.transcript)), duration), false);
      break;
    }
    case 'video': {
      const duration = await step('duration', async () => ({ value: await host.duration() }));
      if (duration) out.stats.duration = duration;
      info.duration = duration;
      const times = duration ? Array.from({ length: VIDEO_FRAMES }, (_, i) => ((i + 0.5) / VIDEO_FRAMES) * duration) : [0];
      const frames = await step('sample frames', async () => ({ value: await host.frames(times, VISION_SIDE) }));
      if (frames?.length) out.palette = extractPalette(frames.map((f) => f.pixels));
      if (ai.transcription) out.transcript = (await transcribe()) ?? out.transcript;
      if (ai.vision && frames?.length) {
        const request = videoRequest(info, frames.map((f) => ({ at: f.at, image: { type: 'image', ...f.image } as Part })), transcriptLines(out.transcript));
        applyModel(await ask(request, duration), out.palette.length > 0);
      }
      break;
    }
  }

  // Embedding: the assigned API model, else the hashed fallback (always available).
  const text = digest(out, body);
  if (text) {
    let embedded = false;
    if (ai.embedding) {
      const e = await step('embedding', async () => {
        const r = await host.embed([text]);
        const v = r.vectors[0];
        if (!v?.length) throw new Error('no vector returned');
        return { value: { model: `${r.provider}/${r.model}`, dims: v.length, vector: v.map((x) => Math.round(x * 1e5) / 1e5) }, billing: r };
      });
      if (e) {
        out.embedding = e;
        embedded = true;
      }
    }
    if (!embedded) {
      out.embedding = hashedEmbedding(text);
      steps.push({ step: 'embedding', provider: 'local', model: out.embedding.model, ok: true });
    }
  }
  return AnalysisSchema.parse(out);
}

/** Total spent across analyses, in US dollars, as recorded by their steps. */
export function analysisCost(analyses: Iterable<Analysis>): number {
  let sum = 0;
  for (const a of analyses) for (const s of a.steps) sum += s.costUsd ?? 0;
  return sum;
}

/** `library/analysis/<first 16 hex of the hash>.json`, beside `library/files/<same>.<ext>`. */
export const analysisPath = (hash: string) => `library/analysis/${hash.slice(0, 16)}.json`;
export const libraryFilePath = (hash: string, ext: string) => `library/files/${hash.slice(0, 16)}.${ext.toLowerCase()}`;
export const GRAPH_PATH = 'library/graph.json';
