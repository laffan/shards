/**
 * Exporting what the viewport shows: a still at a size of its own, or a few
 * seconds of video.
 *
 * Both draw through `ShardView.capture`, which renders the chosen part of the
 * view straight at the output size (no upscaling of a screen-sized frame).
 * Video is encoded with WebCodecs (through mediabunny) from a 2D copy of each
 * frame, not with `canvas.captureStream()` and MediaRecorder: WebKit, which
 * the desktop app runs in, has a history of blank or black frames from
 * captured WebGL canvases.
 */
import type { ShardView, ViewRegion } from '@shards/core';
import {
  BufferTarget,
  CanvasSource,
  MediaStreamAudioTrackSource,
  Mp4OutputFormat,
  Output,
  Quality,
  WebMOutputFormat,
  getFirstEncodableAudioCodec,
  getFirstEncodableVideoCodec,
  type AudioCodec,
  type VideoCodec,
} from 'mediabunny';

/** The largest frame a still is drawn at: past this, the GPU's buffers get very large. */
export const MAX_SIDE = 8192;
export const MAX_PIXELS = 4096 * 4096;

export interface StillOptions {
  width: number;
  height: number;
  region?: ViewRegion;
  type: 'png' | 'jpeg';
}

/** Fit a size within the limits, keeping its shape. */
export function withinLimits(width: number, height: number): { width: number; height: number } {
  let s = Math.min(1, MAX_SIDE / width, MAX_SIDE / height, Math.sqrt(MAX_PIXELS / (width * height)));
  if (!Number.isFinite(s) || s <= 0) s = 1;
  return { width: Math.max(16, Math.round(width * s)), height: Math.max(16, Math.round(height * s)) };
}

/** Draw one frame at the given size and encode it. */
export async function captureStill(view: ShardView, options: StillOptions): Promise<Uint8Array> {
  const { width, height } = withinLimits(options.width, options.height);
  const copy = document.createElement('canvas');
  copy.width = width;
  copy.height = height;
  const ctx = copy.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('No 2D canvas to copy the picture into');
  view.capture({ width, height, region: options.region });
  try {
    view.grab(ctx);
  } finally {
    view.capture(null);
    // Draw the screen-sized frame at once, so the stretched export frame is never shown.
    view.renderNow();
  }
  const type = options.type === 'jpeg' ? 'image/jpeg' : 'image/png';
  const blob = await new Promise<Blob | null>((resolve) => copy.toBlob(resolve, type, 0.95));
  if (!blob) throw new Error('The picture could not be encoded');
  return new Uint8Array(await blob.arrayBuffer());
}

export interface RecordOptions {
  width: number;
  height: number;
  region?: ViewRegion;
  seconds: number;
  fps?: number;
  /** Record the shard's sound too, when there is a way to encode it. */
  sound: boolean;
  /** Seconds recorded so far, a few times a second. */
  onProgress?: (seconds: number) => void;
}

export interface Recorded {
  bytes: Uint8Array;
  extension: 'mp4' | 'webm';
  /** Frames drawn but not encoded, because the encoder fell behind. */
  dropped: number;
  frames: number;
  sound: boolean;
}

export interface Recording {
  /** Ends early and keeps what was recorded. */
  stop(): void;
  /** Ends and throws the recording away (`done` rejects with an AbortError). */
  cancel(): void;
  readonly done: Promise<Recorded>;
}

const VIDEO_CODECS: VideoCodec[] = ['avc', 'hevc', 'vp9', 'av1', 'vp8'];

/** Whether this system can encode video at all. */
export function canRecord(): boolean {
  return typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined';
}

/**
 * Record the view for a number of seconds. Call from a click: the sound has
 * to be started by a gesture.
 */
export function recordView(view: ShardView, options: RecordOptions): Recording {
  const fps = options.fps ?? 30;
  const { width, height } = options;
  let stopRequested = false;
  let cancelled = false;
  let wake: (() => void) | null = null;
  const stop = () => {
    stopRequested = true;
    wake?.();
  };
  // Started inside the click, before anything is awaited.
  const soundReady = options.sound ? view.audio.enable().catch(() => undefined) : Promise.resolve();

  const done = (async (): Promise<Recorded> => {
    if (!canRecord()) throw new Error('This system has no video encoder (WebCodecs)');
    const codec = await getFirstEncodableVideoCodec(VIDEO_CODECS, { width, height });
    if (!codec) throw new Error('No video codec this system can encode at this size');
    const webm = codec === 'vp8' || codec === 'vp9';
    const format = webm ? new WebMOutputFormat() : new Mp4OutputFormat({ fastStart: 'in-memory' });
    const target = new BufferTarget();
    const output = new Output({ format, target });

    const copy = document.createElement('canvas');
    copy.width = width;
    copy.height = height;
    const ctx = copy.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('No 2D canvas to copy frames into');
    const video = new CanvasSource(copy, { codec, quality: new Quality('very-high'), keyFrameInterval: 1 });
    output.addVideoTrack(video, { frameRate: fps });

    let track: MediaStreamTrack | null = null;
    let soundError: Promise<void> | null = null;
    if (options.sound) {
      await soundReady;
      track = view.audio.tap();
      const audioCodecs = format.getSupportedAudioCodecs().filter((c): c is AudioCodec => c === 'aac' || c === 'opus');
      const audioCodec = track ? await getFirstEncodableAudioCodec(audioCodecs, { numberOfChannels: 2, sampleRate: 48000 }) : null;
      if (track && audioCodec) {
        const audio = new MediaStreamAudioTrackSource(track as MediaStreamAudioTrack, { codec: audioCodec, quality: new Quality('high') });
        soundError = audio.errorPromise;
        output.addAudioTrack(audio);
      } else if (track) {
        view.audio.untap(track);
        track = null;
      }
    }

    let frames = 0;
    let dropped = 0;
    let inFlight = 0;
    let failure: unknown = null;
    let t0 = -1;
    let lastAt = -Infinity;
    const minGap = (1 / fps) * 0.85;
    const pending = new Set<Promise<void>>();

    const off = view.on('frame', () => {
      if (stopRequested || failure) return;
      const now = performance.now() / 1000;
      if (t0 < 0) t0 = now;
      const t = now - t0;
      if (t - lastAt < minGap) return;
      if (t >= options.seconds) return stop();
      // The encoder is behind: skip this frame rather than hold the drawing up.
      if (inFlight > 6) {
        dropped++;
        return;
      }
      lastAt = t;
      // The view has just drawn: copy now, while the drawing buffer still holds the frame.
      ctx.drawImage(view.canvas, 0, 0, width, height);
      inFlight++;
      frames++;
      const p = video.add(t, 1 / fps).then(
        () => {
          inFlight--;
          pending.delete(p);
        },
        (e: unknown) => {
          failure ??= e;
          stop();
        },
      );
      pending.add(p);
      options.onProgress?.(t);
    });

    const ticker = setInterval(() => {
      if (t0 >= 0) options.onProgress?.(Math.min(options.seconds, performance.now() / 1000 - t0));
      // Frames stopped coming (the window was hidden, or the GPU is stuck): end on time all the same.
      if (t0 >= 0 && performance.now() / 1000 - t0 > options.seconds + 2) stop();
    }, 100);

    view.capture({ width, height, region: options.region, fps });
    try {
      await output.start();
      view.requestRender();
      await new Promise<void>((resolve) => {
        wake = resolve;
        if (stopRequested) resolve();
        soundError?.catch((e: unknown) => {
          failure ??= e;
          resolve();
        });
      });
    } finally {
      off();
      clearInterval(ticker);
      view.capture(null);
      if (track) view.audio.untap(track);
    }
    if (cancelled) {
      await output.cancel();
      throw new DOMException('Recording cancelled', 'AbortError');
    }
    await Promise.allSettled([...pending]);
    if (failure) {
      await output.cancel().catch(() => undefined);
      throw failure;
    }
    if (!frames) {
      await output.cancel();
      throw new Error('No frames were drawn while recording');
    }
    await output.finalize();
    if (!target.buffer) throw new Error('The recording came out empty');
    return { bytes: new Uint8Array(target.buffer), extension: webm ? 'webm' : 'mp4', dropped, frames, sound: !!track };
  })();

  return {
    stop,
    cancel: () => {
      cancelled = true;
      stop();
    },
    done,
  };
}

/** A file name from a shard's title and the time: `my-shard-2026-12-11-1405.png`. */
export function exportName(title: string | undefined, extension: string, at = new Date()): string {
  const base =
    (title ?? 'shard')
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'shard';
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
  return `${base}-${stamp}.${extension}`;
}
