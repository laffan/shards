/**
 * The webview's half of the intake pipeline: decoding a library file into
 * what `@shards/intake` analyses (text, pixels, encoded images, video frames,
 * renders of a 3D model, decoded sound). The AI half goes to the backend,
 * which makes every provider call from Rust.
 */
import type { EncodedImage, IntakeHost, PixelData } from '@shards/intake';
import * as THREE from 'three/webgpu';
import type { Backend, LibraryEntry } from './backend/types';

function canvas(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}

function fit(w: number, h: number, maxSide: number): [number, number] {
  const s = Math.min(1, maxSide / Math.max(w, h));
  return [Math.max(1, Math.round(w * s)), Math.max(1, Math.round(h * s))];
}

async function toBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

async function encode(c: HTMLCanvasElement, type: 'image/jpeg' | 'image/png' = 'image/jpeg'): Promise<EncodedImage> {
  const blob = await new Promise<Blob | null>((r) => c.toBlob(r, type, 0.86));
  if (!blob) throw new Error('The image could not be encoded');
  return { mediaType: type, data: await toBase64(blob) };
}

function pixelsOf(source: CanvasImageSource, w: number, h: number, maxSide: number): PixelData {
  const [pw, ph] = fit(w, h, maxSide);
  const c = canvas(pw, ph);
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(source, 0, 0, pw, ph);
  const img = ctx.getImageData(0, 0, pw, ph);
  return { data: img.data, width: pw, height: ph };
}

function drawn(source: CanvasImageSource, w: number, h: number, maxSide: number, background?: string): HTMLCanvasElement {
  const [cw, ch] = fit(w, h, maxSide);
  const c = canvas(cw, ch);
  const ctx = c.getContext('2d')!;
  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, cw, ch);
  }
  ctx.drawImage(source, 0, 0, cw, ch);
  return c;
}

async function loadImage(url: string): Promise<ImageBitmap> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  return createImageBitmap(await res.blob());
}

function loadMedia(url: string, kind: 'video' | 'audio'): Promise<HTMLVideoElement | HTMLAudioElement> {
  return new Promise((resolve, reject) => {
    const el = document.createElement(kind);
    el.crossOrigin = 'anonymous';
    el.preload = 'auto';
    el.muted = true;
    el.onloadedmetadata = () => resolve(el);
    el.onerror = () => reject(new Error(`The ${kind} could not be read (${el.error?.message ?? 'unsupported format'})`));
    el.src = url;
  });
}

function seek(video: HTMLVideoElement, t: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      video.removeEventListener('seeked', done);
      resolve();
    };
    video.addEventListener('seeked', done);
    video.onerror = () => reject(new Error('Seeking failed'));
    video.currentTime = Math.min(Math.max(0, t), Math.max(0, video.duration - 0.05));
  });
}

/** Renders of a model from `count` directions around it, on a transparent background. */
async function renderViews(url: string, ext: string, count: number, size: number): Promise<HTMLCanvasElement[]> {
  let scene: THREE.Object3D;
  if (ext === 'fbx') {
    const { FBXLoader } = await import('three/addons/loaders/FBXLoader.js');
    scene = (await new FBXLoader().loadAsync(url)) as unknown as THREE.Object3D;
  } else {
    const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
    scene = (await new GLTFLoader().loadAsync(url)).scene as unknown as THREE.Object3D;
  }
  // WebGL 2 here: its canvas can be copied right after a render.
  const renderer = new THREE.WebGPURenderer({ antialias: true, alpha: true, forceWebGL: true });
  await renderer.init();
  renderer.setSize(size, size, false);
  renderer.setClearColor(0x000000, 0);
  const world = new THREE.Scene();
  world.add(new THREE.HemisphereLight(0xffffff, 0x404050, 2.2));
  const key = new THREE.DirectionalLight(0xffffff, 2.5);
  key.position.set(3, 4, 5);
  world.add(key);
  world.add(scene);
  const box = new THREE.Box3().setFromObject(scene);
  const sphere = box.getBoundingSphere(new THREE.Sphere());
  const radius = sphere.radius || 1;
  const camera = new THREE.PerspectiveCamera(35, 1, radius / 100, radius * 100);
  const out: HTMLCanvasElement[] = [];
  for (let i = 0; i < count; i++) {
    const az = (i / count) * Math.PI * 2 + 0.4;
    const el = i % 2 ? 0.45 : 0.15;
    const d = radius / Math.sin((35 * Math.PI) / 360) * 1.1;
    camera.position.set(
      sphere.center.x + Math.cos(el) * Math.sin(az) * d,
      sphere.center.y + Math.sin(el) * d,
      sphere.center.z + Math.cos(el) * Math.cos(az) * d,
    );
    camera.lookAt(sphere.center);
    renderer.render(world, camera);
    const c = canvas(size, size);
    c.getContext('2d')!.drawImage(renderer.domElement, 0, 0, size, size);
    out.push(c);
  }
  renderer.dispose();
  return out;
}

export function intakeHost(backend: Backend, projectId: string, entry: LibraryEntry, url: string, log: (level: 'info' | 'warn' | 'error', message: string) => void): IntakeHost {
  let image: Promise<ImageBitmap> | null = null;
  const photo = () => (image ??= loadImage(url));
  let media: Promise<HTMLVideoElement | HTMLAudioElement> | null = null;
  const element = () => (media ??= loadMedia(url, entry.kind === 'video' ? 'video' : 'audio'));

  return {
    async readText() {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      return res.text();
    },
    async pixels(maxSide) {
      const img = await photo();
      return pixelsOf(img, img.width, img.height, maxSide);
    },
    async encodedImage(maxSide) {
      const img = await photo();
      return encode(drawn(img, img.width, img.height, maxSide));
    },
    async frames(times, maxSide) {
      const video = (await element()) as HTMLVideoElement;
      const out = [];
      for (const at of times) {
        await seek(video, at);
        const c = drawn(video, video.videoWidth, video.videoHeight, maxSide);
        out.push({ at, image: await encode(c), pixels: pixelsOf(c, c.width, c.height, 256) });
      }
      return out;
    },
    async views(count, size) {
      const views = await renderViews(url, entry.ext, count, size);
      return Promise.all(
        views.map(async (c) => {
          // A grey ground for the vision model; the palette reads the transparent render.
          const shown = drawn(c, size, size, size, '#808080');
          return { image: await encode(shown), pixels: pixelsOf(c, size, size, 256) };
        }),
      );
    },
    async sound() {
      const data = await (await fetch(url)).arrayBuffer();
      const ctx = new OfflineAudioContext(1, 1, 44100);
      let buffer: AudioBuffer;
      try {
        buffer = await ctx.decodeAudioData(data);
      } catch {
        throw new Error('No sound could be decoded from this file');
      }
      const channels: Float32Array[] = [];
      for (let i = 0; i < buffer.numberOfChannels; i++) channels.push(buffer.getChannelData(i));
      return { channels, rate: buffer.sampleRate };
    },
    async duration() {
      const el = await element();
      return Number.isFinite(el.duration) ? el.duration : 0;
    },
    structured: (request) => backend.aiStructured(projectId, request),
    transcribe: (wav) => backend.aiTranscribe(projectId, wav),
    embed: (texts) => backend.aiEmbed(projectId, texts),
    log,
  };
}
