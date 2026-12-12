/**
 * Loading an item's asset into something the styles can draw: a texture for
 * a photo, a frame atlas for a video, an envelope (and buffer) for audio, a
 * scene graph for a model, a string for text. Cached by URL, so several items
 * presenting one asset load it once.
 */
import {
  CanvasTexture,
  Color,
  type Object3D,
  SRGBColorSpace,
  type Texture,
  TextureLoader,
  LinearMipmapLinearFilter,
  LinearFilter,
  ClampToEdgeWrapping,
} from 'three/webgpu';
import type { AssetRef } from '../recipe/schema';

/** Linear RGB, 0..1. */
export type RGB = [number, number, number];

export interface LoadedPhoto {
  kind: 'photo';
  texture: Texture;
  aspect: number;
  /** A small copy of the pixels, for palette and composites. */
  width: number;
  height: number;
  /** The image's most characteristic colour (linear), for strands; null if it cannot be read. */
  color: RGB | null;
}
export interface LoadedText {
  kind: 'text';
  text: string;
}
export interface VideoAtlas {
  texture: Texture;
  cols: number;
  rows: number;
  frames: number;
  aspect: number;
}
export interface LoadedVideo {
  kind: 'video';
  atlas: VideoAtlas;
  /** The element the atlas was sampled from; players make their own from its `src`. */
  element: HTMLVideoElement;
  duration: number;
  /** The clip's most characteristic colour (linear), for strands. */
  color: RGB | null;
  /**
   * Frames of the atlas sampled so far. The atlas starts as the first frame
   * in every cell, so the item can be shown at once, and fills in while it
   * is on screen; `sampling` settles when every frame is in.
   */
  sampled: number;
  sampling: Promise<void>;
}
export interface LoadedAudio {
  kind: 'audio';
  /** Loudness over the file, 0..1, `ENVELOPE_BINS` long. */
  envelope: Float32Array;
  duration: number;
  /** The decoded audio, for playback. Null where decoding is not possible. */
  buffer: AudioBuffer | null;
}
export interface LoadedModel {
  kind: 'model';
  /** A template: styles clone it. */
  scene: Object3D;
}
export type LoadedMedia = LoadedPhoto | LoadedText | LoadedVideo | LoadedAudio | LoadedModel;

export const ENVELOPE_BINS = 512;
export const VIDEO_FRAMES = { cols: 6, rows: 6 };

export interface MediaLoaderOptions {
  /** Turn an asset into a URL. Defaults to resolving `path` against `baseUrl`. */
  resolve?: (asset: AssetRef) => string;
  baseUrl?: string;
  /**
   * Fetch files and load them from blob URLs. Needed where asset URLs are
   * cross-origin without CORS (a desktop app's asset protocol), since frame
   * atlases and textures must be origin-clean.
   */
  viaBlob?: boolean;
  /** Called when loaded media changes later (a video atlas filling in). */
  onUpdate?: (media: LoadedMedia) => void;
}

/** Progress while one asset loads: 0..1 and what is happening. */
export type LoadProgress = (fraction: number, label: string) => void;

export class MediaLoader {
  private cache = new Map<string, Promise<LoadedMedia>>();
  private settled = new Set<string>();
  private blobUrls: string[] = [];
  private disposed = false;

  constructor(private readonly options: MediaLoaderOptions = {}) {}

  url(asset: AssetRef): string {
    if (this.options.resolve) return this.options.resolve(asset);
    const base = this.options.baseUrl ?? (typeof location !== 'undefined' ? location.href : 'http://localhost/');
    return new URL(asset.path ?? '', base).href;
  }

  /** Whether an asset is loaded already (so a view can skip its progress). */
  has(asset: AssetRef): boolean {
    return (asset.kind === 'text' && asset.text !== undefined) || this.settled.has(`${asset.kind}:${this.url(asset)}`);
  }

  load(asset: AssetRef, progress?: LoadProgress): Promise<LoadedMedia> {
    if (asset.kind === 'text' && asset.text !== undefined) {
      return Promise.resolve({ kind: 'text', text: asset.text });
    }
    const key = `${asset.kind}:${this.url(asset)}`;
    let p = this.cache.get(key);
    if (!p) {
      p = this.loadUncached(asset, progress);
      this.cache.set(key, p);
      p.then(
        () => this.settled.add(key),
        () => this.cache.delete(key),
      );
    }
    return p;
  }

  private async source(asset: AssetRef): Promise<string> {
    const url = this.url(asset);
    if (!this.options.viaBlob) return url;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${asset.name ?? asset.path}: ${res.status} ${res.statusText}`);
    const blobUrl = URL.createObjectURL(await res.blob());
    this.blobUrls.push(blobUrl);
    return blobUrl;
  }

  private async loadUncached(asset: AssetRef, progress?: LoadProgress): Promise<LoadedMedia> {
    switch (asset.kind) {
      case 'text': {
        const res = await fetch(this.url(asset));
        if (!res.ok) throw new Error(`${asset.path}: ${res.status}`);
        return { kind: 'text', text: await res.text() };
      }
      case 'photo': {
        const texture = await new TextureLoader().loadAsync(await this.source(asset));
        texture.colorSpace = SRGBColorSpace;
        texture.anisotropy = 8;
        texture.wrapS = texture.wrapT = ClampToEdgeWrapping;
        const img = texture.image as CanvasImageSource & { width: number; height: number };
        return { kind: 'photo', texture, aspect: img.width / img.height, width: img.width, height: img.height, color: keyColor(img) };
      }
      case 'video':
        return loadVideo(await this.source(asset), progress, (m) => this.options.onUpdate?.(m), () => this.disposed);
      case 'audio':
        return loadAudio(await this.source(asset));
      case 'model':
        return loadModel(await this.source(asset), asset);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const p of this.cache.values()) {
      p.then((m) => {
        if (m.kind === 'photo') m.texture.dispose();
        if (m.kind === 'video') {
          m.atlas.texture.dispose();
          m.element.removeAttribute('src');
          m.element.load();
        }
      }).catch(() => {});
    }
    this.cache.clear();
    for (const u of this.blobUrls) URL.revokeObjectURL(u);
    this.blobUrls = [];
  }
}

function once(target: EventTarget, ok: string, fail = 'error'): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      target.removeEventListener(ok, done);
      target.removeEventListener(fail, bad);
      resolve();
    };
    const bad = () => {
      target.removeEventListener(ok, done);
      target.removeEventListener(fail, bad);
      reject(new Error(`could not load media (${fail})`));
    };
    target.addEventListener(ok, done);
    target.addEventListener(fail, bad);
  });
}

/**
 * Sample the video into a grid of frames once, at load. Scrub playback then
 * picks frames in the shader from camera state, which is exact, fast and the
 * same every time — unlike seeking a <video> element per frame.
 *
 * Seeking is slow where keyframes are far apart (each seek decodes from the
 * keyframe before it), so the load resolves after the first frame, put in
 * every cell; the rest are sampled afterwards, in order, and the texture is
 * refreshed as they come in. The desktop app re-encodes imported videos
 * with a keyframe every second, which makes this quick.
 */
async function loadVideo(src: string, progress: LoadProgress | undefined, updated: (m: LoadedVideo) => void, cancelled: () => boolean): Promise<LoadedVideo> {
  const video = document.createElement('video');
  video.crossOrigin = 'anonymous';
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.loop = true;
  video.src = src;
  await once(video, 'loadeddata');
  const duration = Number.isFinite(video.duration) ? video.duration : 0;
  const aspect = video.videoWidth / Math.max(1, video.videoHeight);
  const { cols, rows } = VIDEO_FRAMES;
  const frames = cols * rows;
  // Cells up to 512 pixels wide (a 3072-pixel atlas), so stills between
  // passages are not much softer than the playing video.
  const cellW = Math.max(16, Math.min(512, video.videoWidth || 512));
  const cellH = Math.max(1, Math.round(cellW / aspect));
  const canvas = document.createElement('canvas');
  canvas.width = cellW * cols;
  canvas.height = cellH * rows;
  const ctx = canvas.getContext('2d')!;
  const timeOf = (i: number) => (duration > 0 ? ((i + 0.5) / frames) * duration : 0);
  const seek = async (t: number) => {
    if (Math.abs(video.currentTime - t) <= 1e-3) return;
    video.currentTime = t;
    await once(video, 'seeked');
  };
  const cell = (i: number) => [(i % cols) * cellW, Math.floor(i / cols) * cellH] as const;

  progress?.(0.2, 'first frame');
  await seek(timeOf(0));
  ctx.drawImage(video, 0, 0, cellW, cellH);
  for (let i = 1; i < frames; i++) ctx.drawImage(canvas, 0, 0, cellW, cellH, ...cell(i), cellW, cellH);
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.magFilter = LinearFilter;

  const media: LoadedVideo = {
    kind: 'video',
    atlas: { texture, cols, rows, frames, aspect },
    element: video,
    duration,
    color: keyColor(canvas),
    sampled: 1,
    sampling: Promise.resolve(),
  };
  media.sampling = (async () => {
    // Give the first frame (and whatever else is loading) a moment first.
    await new Promise((r) => setTimeout(r, 50));
    let last = performance.now();
    for (let i = 1; i < frames; i++) {
      if (cancelled()) return;
      try {
        await seek(timeOf(i));
      } catch {
        break;
      }
      ctx.drawImage(video, ...cell(i), cellW, cellH);
      media.sampled = i + 1;
      // Re-uploading the atlas (and its mipmaps) is not free: once a second is plenty.
      const now = performance.now();
      if (now - last > 1000 || i === frames - 1) {
        last = now;
        texture.needsUpdate = true;
        updated(media);
      }
    }
    media.sampled = frames;
    texture.needsUpdate = true;
    updated(media);
  })();
  return media;
}

/**
 * An image's most characteristic colour: the strongest hue (by saturation ×
 * brightness over a small copy), or its mean where it has hardly any colour.
 * Linear RGB. Null where the pixels cannot be read (a cross-origin image).
 */
export function keyColor(image: CanvasImageSource): RGB | null {
  try {
    const n = 24;
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = n;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(image, 0, 0, n, n);
    const data = ctx.getImageData(0, 0, n, n).data;
    const bins = Array.from({ length: 12 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
    let mr = 0;
    let mg = 0;
    let mb = 0;
    let colourful = 0;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i] / 255;
      const g = data[i + 1] / 255;
      const b = data[i + 2] / 255;
      mr += r;
      mg += g;
      mb += b;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const sat = max > 0 ? (max - min) / max : 0;
      const w = sat * sat * max;
      if (w < 0.01) continue;
      const d = max - min || 1;
      let hue = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      if (hue < 0) hue += 6;
      const bin = bins[Math.floor(hue * 2) % 12];
      bin.w += w;
      bin.r += r * w;
      bin.g += g * w;
      bin.b += b * w;
      colourful += w;
    }
    const count = data.length / 4;
    const best = bins.reduce((a, b) => (b.w > a.w ? b : a));
    const pick: RGB = colourful / count > 0.025 && best.w > 0 ? [best.r / best.w, best.g / best.w, best.b / best.w] : [mr / count, mg / count, mb / count];
    // Strands are thin: lift dark colours so they still read.
    const lift = Math.max(...pick) < 0.35 ? 0.35 / Math.max(0.05, Math.max(...pick)) : 1;
    const c = new Color().setRGB(pick[0] * lift, pick[1] * lift, pick[2] * lift, SRGBColorSpace);
    return [c.r, c.g, c.b];
  } catch {
    return null;
  }
}

async function loadAudio(src: string): Promise<LoadedAudio> {
  const data = await (await fetch(src)).arrayBuffer();
  let buffer: AudioBuffer | null = null;
  try {
    // An offline context decodes without a user gesture.
    const ctx = new OfflineAudioContext(1, 1, 44100);
    buffer = await ctx.decodeAudioData(data);
  } catch {
    buffer = null;
  }
  const envelope = new Float32Array(ENVELOPE_BINS);
  if (buffer) {
    const ch = buffer.getChannelData(0);
    const per = Math.max(1, Math.floor(ch.length / ENVELOPE_BINS));
    let peak = 1e-6;
    for (let b = 0; b < ENVELOPE_BINS; b++) {
      let sum = 0;
      const start = b * per;
      for (let i = 0; i < per && start + i < ch.length; i++) sum += ch[start + i] * ch[start + i];
      envelope[b] = Math.sqrt(sum / per);
      peak = Math.max(peak, envelope[b]);
    }
    for (let b = 0; b < ENVELOPE_BINS; b++) envelope[b] = Math.pow(envelope[b] / peak, 0.7);
  }
  return { kind: 'audio', envelope, duration: buffer?.duration ?? 0, buffer };
}

/** Load a glTF, GLB or FBX model; `asset` says which (its format, or its path). */
export async function loadModel(src: string, asset: Pick<AssetRef, 'path' | 'name' | 'meta'>): Promise<LoadedModel> {
  const format = asset.meta?.format ?? (asset.path ?? asset.name ?? '').toLowerCase().split('.').pop();
  if (format === 'fbx') {
    const { FBXLoader } = await import('three/addons/loaders/FBXLoader.js');
    const scene = await new FBXLoader().loadAsync(src);
    return { kind: 'model', scene };
  }
  const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
  const gltf = await new GLTFLoader().loadAsync(src);
  return { kind: 'model', scene: gltf.scene };
}

// ── text ──────────────────────────────────────────────────────────────────

export const FONT_STACKS: Record<string, string> = {
  serif: "'Iowan Old Style', 'Palatino Linotype', Palatino, 'Book Antiqua', Georgia, serif",
  mono: "'SF Mono', Menlo, Consolas, 'Liberation Mono', 'Courier New', monospace",
  hand: "'Bradley Hand', 'Segoe Print', 'Comic Neue', 'Patrick Hand', cursive",
};

export interface TextStripOptions {
  font: string;
  ink: string;
  paper?: string | null;
  /** Pixel height of the strip. */
  height?: number;
  /** Characters between repeats. */
  separator?: string;
  maxWidth?: number;
}

/**
 * Render a line of text into a long strip texture (u along the text). Returns
 * the texture and its aspect (width / height) so geometry can be sized to it.
 */
export function textStrip(text: string, o: TextStripOptions): { texture: CanvasTexture; aspect: number } {
  const clean = text.replace(/\s+/g, ' ').trim() || '…';
  const line = `${clean}${o.separator ?? '   ·   '}`;
  const maxWidth = o.maxWidth ?? 8192;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d')!;
  // A long text is set smaller rather than cut, down to a legible minimum.
  let height = o.height ?? 96;
  // Semi-bold: hairlines vanish once the strip is mipmapped at a distance.
  const fontFor = (h: number) => `600 ${Math.round(h * 0.62)}px ${FONT_STACKS[o.font] ?? FONT_STACKS.serif}`;
  ctx.font = fontFor(height);
  let measured = ctx.measureText(line).width;
  if (measured > maxWidth) {
    height = Math.max(28, Math.floor((height * maxWidth) / measured));
    ctx.font = fontFor(height);
    measured = ctx.measureText(line).width;
  }
  const width = Math.min(maxWidth, Math.max(64, Math.ceil(measured)));
  canvas.width = width;
  canvas.height = height;
  if (o.paper) {
    ctx.fillStyle = o.paper;
    ctx.fillRect(0, 0, width, height);
  } else {
    ctx.clearRect(0, 0, width, height);
  }
  ctx.font = fontFor(height);
  ctx.fillStyle = o.ink;
  ctx.textBaseline = 'middle';
  ctx.fillText(line, 0, height * 0.52);
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.anisotropy = 8;
  return { texture, aspect: width / height };
}

/**
 * Split text into pages at word boundaries, words shared out evenly: at
 * least `pages` of them (if there are that many words), more (up to 24)
 * where that keeps a page under `maxWords`, so type stays large.
 */
export function paginate(text: string, pages: number, maxWords = 45): string[] {
  const words = text.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (!words.length) return [''];
  const count = Math.min(words.length, Math.max(1, Math.min(24, Math.max(pages, Math.ceil(words.length / maxWords)))));
  const out: string[] = [];
  for (let k = 0; k < count; k++) out.push(words.slice(Math.floor((k * words.length) / count), Math.floor(((k + 1) * words.length) / count)).join(' '));
  return out;
}

/** Lines of `text` wrapped to `maxWidth` in the context's current font. */
function wrap(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && line) {
      lines.push(line);
      line = word;
    } else {
      line = test;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/**
 * A page of wrapped text on paper, as a texture. The type is set as large as
 * the page allows (within a book-like range), so a short page reads from a
 * distance and a long one still fits.
 */
export function textPage(text: string, o: { font: string; ink: string; paper: string; size?: number }): CanvasTexture {
  const size = o.size ?? 1024;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = Math.round(size * 1.3);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = o.paper;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const margin = size * 0.09;
  const maxW = canvas.width - margin * 2;
  const maxH = canvas.height - margin * 2;
  const stack = FONT_STACKS[o.font] ?? FONT_STACKS.serif;
  const fontFor = (px: number) => `500 ${px}px ${stack}`;
  const lead = 1.3;
  // The largest size whose wrapped text fits the page.
  let lo = Math.round(size / 34);
  let hi = Math.round(size / 8);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    ctx.font = fontFor(mid);
    if (wrap(ctx, text, maxW).length * mid * lead <= maxH) lo = mid;
    else hi = mid - 1;
  }
  const px = lo;
  ctx.font = fontFor(px);
  ctx.fillStyle = o.ink;
  ctx.textBaseline = 'top';
  let y = margin;
  for (const line of wrap(ctx, text, maxW)) {
    if (y + px > canvas.height - margin * 0.5) break;
    ctx.fillText(line, margin, y);
    y += px * lead;
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.anisotropy = 8;
  return texture;
}

/** The waveform envelope drawn as an image, so audio can bleed and be bled into. */
export function waveformTexture(envelope: Float32Array, color = '#e8d9c4'): CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#060504';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = color;
  const n = envelope.length;
  for (let i = 0; i < n; i++) {
    const h = Math.max(1, envelope[i] * canvas.height * 0.92);
    ctx.fillRect((i / n) * canvas.width, (canvas.height - h) / 2, Math.max(1, canvas.width / n - 0.5), h);
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}
