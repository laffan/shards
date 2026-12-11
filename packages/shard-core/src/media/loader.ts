/**
 * Loading an item's asset into something the styles can draw: a texture for
 * a photo, a frame atlas for a video, an envelope (and buffer) for audio, a
 * scene graph for a model, a string for text. Cached by URL, so several items
 * presenting one asset load it once.
 */
import {
  CanvasTexture,
  type Object3D,
  SRGBColorSpace,
  type Texture,
  TextureLoader,
  LinearMipmapLinearFilter,
  LinearFilter,
  ClampToEdgeWrapping,
} from 'three/webgpu';
import type { AssetRef } from '../recipe/schema';

export interface LoadedPhoto {
  kind: 'photo';
  texture: Texture;
  aspect: number;
  /** A small copy of the pixels, for palette and composites. */
  width: number;
  height: number;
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
  /** The element, for `loop` playback. */
  element: HTMLVideoElement;
  duration: number;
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
}

export class MediaLoader {
  private cache = new Map<string, Promise<LoadedMedia>>();
  private blobUrls: string[] = [];

  constructor(private readonly options: MediaLoaderOptions = {}) {}

  url(asset: AssetRef): string {
    if (this.options.resolve) return this.options.resolve(asset);
    const base = this.options.baseUrl ?? (typeof location !== 'undefined' ? location.href : 'http://localhost/');
    return new URL(asset.path ?? '', base).href;
  }

  load(asset: AssetRef): Promise<LoadedMedia> {
    if (asset.kind === 'text' && asset.text !== undefined) {
      return Promise.resolve({ kind: 'text', text: asset.text });
    }
    const key = `${asset.kind}:${this.url(asset)}`;
    let p = this.cache.get(key);
    if (!p) {
      p = this.loadUncached(asset);
      this.cache.set(key, p);
      p.catch(() => this.cache.delete(key));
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

  private async loadUncached(asset: AssetRef): Promise<LoadedMedia> {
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
        const img = texture.image as { width: number; height: number };
        return { kind: 'photo', texture, aspect: img.width / img.height, width: img.width, height: img.height };
      }
      case 'video':
        return loadVideo(await this.source(asset));
      case 'audio':
        return loadAudio(await this.source(asset));
      case 'model':
        return loadModel(await this.source(asset), asset);
    }
  }

  dispose(): void {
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
 */
async function loadVideo(src: string): Promise<LoadedVideo> {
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
  const cellW = Math.floor(2048 / cols);
  const cellH = Math.max(1, Math.round(cellW / aspect));
  const canvas = document.createElement('canvas');
  canvas.width = cellW * cols;
  canvas.height = cellH * rows;
  const ctx = canvas.getContext('2d')!;
  for (let i = 0; i < frames; i++) {
    const t = duration > 0 ? ((i + 0.5) / frames) * duration : 0;
    if (Math.abs(video.currentTime - t) > 1e-3) {
      video.currentTime = t;
      await once(video, 'seeked');
    }
    ctx.drawImage(video, (i % cols) * cellW, Math.floor(i / cols) * cellH, cellW, cellH);
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.magFilter = LinearFilter;
  return { kind: 'video', atlas: { texture, cols, rows, frames, aspect }, element: video, duration };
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

async function loadModel(src: string, asset: AssetRef): Promise<LoadedModel> {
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

/** Split text into page-sized chunks at word boundaries. */
export function paginate(text: string, pages: number): string[] {
  const words = text.replace(/\s+/g, ' ').trim().split(' ');
  const per = Math.max(1, Math.ceil(words.length / pages));
  const out: string[] = [];
  for (let i = 0; i < words.length; i += per) out.push(words.slice(i, i + per).join(' '));
  return out.length ? out : [''];
}

/** A page of wrapped text on paper, as a texture. */
export function textPage(text: string, o: { font: string; ink: string; paper: string; size?: number }): CanvasTexture {
  const size = o.size ?? 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = Math.round(size * 1.3);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = o.paper;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const px = Math.round(size / 17);
  ctx.font = `${px}px ${FONT_STACKS[o.font] ?? FONT_STACKS.serif}`;
  ctx.fillStyle = o.ink;
  ctx.textBaseline = 'top';
  const margin = size * 0.1;
  const maxW = canvas.width - margin * 2;
  let y = margin;
  let lineText = '';
  for (const word of text.split(' ')) {
    const test = lineText ? `${lineText} ${word}` : word;
    if (ctx.measureText(test).width > maxW && lineText) {
      ctx.fillText(lineText, margin, y);
      y += px * 1.45;
      lineText = word;
      if (y > canvas.height - margin) break;
    } else {
      lineText = test;
    }
  }
  if (y <= canvas.height - margin) ctx.fillText(lineText, margin, y);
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
