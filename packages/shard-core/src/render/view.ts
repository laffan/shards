/**
 * ShardView: one shard on screen. The static site and the editor both render
 * through this class; nothing here assumes a desktop (pointer events, no
 * hover-only behaviour, no Node APIs).
 *
 * Frames are drawn when something changes: the camera moves (or eases after
 * a flick), the recipe changes, media finishes loading, the camera flies to
 * or from an item, or the shard is moving on its own. Its own motion is
 * strands and dust drifting, colored lights circling, and videos and sounds
 * playing a passage now and then. That motion is drawn at up to 30 frames a
 * second. A shard with `atmosphere.drift` 0 and no media playing is drawn
 * only when the camera moves.
 *
 * Recipe updates are diffed: uniform-only edits (distortion of most styles,
 * camera response, pixelation, tearing, bleed amounts, post, core color)
 * change uniforms; placement edits move objects; only edits that change
 * generated geometry rebuild an item. A rebuilt item's materials are compiled
 * in the background (`compileAsync`, against the render target they will be
 * drawn into) before it replaces the old one, so editing does not stall the
 * page; `busy` events report what is happening meanwhile.
 *
 * Two views of the same shard: 'full' (lit, shadowed, post-processed,
 * moving) and 'flat' (unlit color, no post-processing, still), for quick
 * editing on modest hardware.
 */
import {
  Box3,
  Color,
  Group,
  LinearFilter,
  type Object3D,
  PMREMGenerator,
  PerspectiveCamera,
  Raycaster,
  SRGBColorSpace,
  Scene,
  Sphere,
  Vector2,
  Vector3,
  VideoTexture,
  WebGPURenderer,
} from 'three/webgpu';
import { uniform } from 'three/tsl';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { type CameraPose, type CameraResponse, createCameraResponse } from '../camera/response';
import { AudioEngine, type Voice } from '../media/audio';
import { type LoadedMedia, type LoadedVideo, MediaLoader, type MediaLoaderOptions } from '../media/loader';
import { Passages } from '../media/passages';
import type { ImageSource } from '../media/source';
import { createRng, itemSeed, mixSeed } from '../random';
import { type Item, type Recipe, playbackOf } from '../recipe/schema';
import { resolveParams } from '../styles/specs';
import { styleModule } from '../styles/index';
import type { StyleContext, StyleInstance, StyleModule } from '../styles/types';
import { ItemUniforms } from '../tsl/surface';
import { BleedComposite } from './bleed';
import { applyView } from './flat';
import { OrbitControls } from './orbit';
import { ShardPost } from './post';
import { ShardStructure } from './structure';
import { ShardUniforms } from './uniforms';
import type { RGB, StrandEnd, V3 } from '../geometry/tubes';

export type Backend = 'webgpu' | 'webgl';
export type RenderMode = 'full' | 'flat';

export interface ShardViewOptions {
  /** The element the canvas fills. */
  container: HTMLElement;
  /** 'auto' (default) uses WebGPU where available and WebGL 2 otherwise. */
  backend?: 'auto' | Backend;
  media?: MediaLoaderOptions;
  /** Cap on device pixel ratio (default 2). */
  maxPixelRatio?: number;
  /** Camera input (default true). */
  controls?: boolean;
  /** Antialiasing (default true). */
  antialias?: boolean;
  /** Clicking an item flies the camera to it; clicking again flies back (default true). */
  focusOnClick?: boolean;
}

/** What the view is busy with, for a progress display. */
export interface BusyState {
  label: string;
  /** Steps done and to do; `total` 0 when the amount is unknown. */
  done: number;
  total: number;
}

/** A part of the view, as fractions of its width and height from its top left. */
export interface ViewRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** How to draw while exporting: see `ShardView.capture`. */
export interface CaptureFormat {
  /** The frame, in pixels. */
  width: number;
  height: number;
  /**
   * The part of the view that fills the frame (the whole view when left
   * out). Give it the frame's shape, or the picture is stretched.
   */
  region?: ViewRegion;
  /** Draw at least this many frames a second, for a recording. */
  fps?: number;
}

export interface ShardViewEvents {
  /** An item failed to load or build; the rest of the shard still renders. */
  itemError: { id: string; error: unknown };
  /** Media and items for the current recipe are ready. */
  ready: { recipe: Recipe };
  /** A tap or click on an item (null on empty space). */
  pick: { id: string | null };
  /** The camera is flying to an item (or, with null, back to the whole shard). */
  focus: { id: string | null };
  /** Loading, building or compiling; null when done. */
  busy: BusyState | null;
  /** A frame was drawn. */
  frame: { pose: CameraPose; ms: number };
}

type Listener<K extends keyof ShardViewEvents> = (e: ShardViewEvents[K]) => void;

interface SourceState {
  key: string;
  ctx: StyleContext;
  source: ImageSource;
  resources: { dispose(): void }[];
}

interface VideoPlayer {
  element: HTMLVideoElement;
  texture: VideoTexture;
  /** Wanted state; the element follows it. */
  playing: boolean;
  /** Started, but no frame from the new place yet: the picture waits before fading in. */
  waiting: boolean;
  /** Where the paused element was last sent ahead to, for the next passage. */
  cued: number | null;
  /** When to try again after the browser paused it on its own. */
  retryAt: number;
  /** The element's time at the last upload to the texture: the same time needs no new upload. */
  uploaded: number;
}

interface Entry {
  id: string;
  item: Item;
  module: StyleModule;
  root: Group;
  iu: ItemUniforms;
  loopTime: ReturnType<typeof uniform>;
  media: LoadedMedia | null;
  src: SourceState | null;
  buildKey: string;
  instance: StyleInstance | null;
  composite: BleedComposite | null;
  buildResources: { dispose(): void }[];
  /** Resources of a replaced source, kept until the new build is shown. */
  retired: { dispose(): void }[];
  failed: boolean;
  player: VideoPlayer | null;
  passages: Passages | null;
  /** What `iu.live` is easing toward. */
  liveTarget: number;
}

/** A build waiting for its shaders before it replaces what is on screen. */
interface Staged {
  entry: Entry;
  key: string;
  instance: StyleInstance;
  composite: BleedComposite | null;
  resources: { dispose(): void }[];
}

interface Flight {
  /** The item flown to; null while flying back. */
  id: string | null;
  from: { target: Vector3; pose: CameraPose };
  to: { target: Vector3; pose: CameraPose };
  t: number;
}

const UP = new Vector3(0, 1, 0);
const scratchVector = new Vector3();
const FLIGHT_SECONDS = 1.1;
/** Most frames a second for the shard's own motion; fewer where the GPU cannot keep up. */
const AMBIENT_FPS = 30;
/** Radians a second at `camera.autoRotate` 1: about one turn a minute. */
const AUTO_ROTATE_MAX = 0.1;
/** Frames a second while a video plays on screen: its own rate, near enough. */
const VIDEO_FPS = 30;
const MIN_AMBIENT_FPS = 4;
const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

export class ShardView {
  readonly renderer: WebGPURenderer;
  readonly backend: Backend;
  readonly scene = new Scene();
  readonly camera: PerspectiveCamera;
  readonly shared = new ShardUniforms();
  readonly controls: OrbitControls;
  readonly audio = new AudioEngine();
  readonly loader: MediaLoader;
  /** Click to fly to an item (see ShardViewOptions.focusOnClick). */
  focusOnClick: boolean;

  private readonly structure: ShardStructure;
  private readonly post: ShardPost;
  private readonly itemsGroup = new Group();
  /** New builds, in the scene only while their materials compile. */
  private readonly compiling = new Group();
  private compileQueue: Promise<void> = Promise.resolve();
  /** While above 0, no frames are drawn (a compile is under way). */
  private paused = 0;
  private readonly entries = new Map<string, Entry>();
  private response: CameraResponse;
  private recipe: Recipe | null = null;
  private selected: string | null = null;
  private tempHidden = new Set<string>();
  private dirty = true;
  private running = true;
  private last = performance.now();
  private lastDrawn = 0;
  private frameHandle = 0;
  /** The viewpoint of the last frame drawn. */
  private drawnPose: CameraPose | null = null;
  private autoRotate = true;
  private resizeObserver: ResizeObserver;
  private listeners: { [K in keyof ShardViewEvents]?: Set<Listener<K>> } = {};
  private generation = 0;
  private readonly raycaster = new Raycaster();
  private renderMode: RenderMode = 'full';
  private motion = true;
  private clock = 0;
  private ambientFrames = 0;
  /** Frames a second for the shard's own motion now (see `pace`). */
  private ambientFps = AMBIENT_FPS;
  /** Smoothed time between animation frames, in ms. */
  private cadence = 16.7;
  private lastPaced = 0;
  private drewLast = false;
  private busyState: BusyState | null = null;
  private foreground: BusyState | null = null;
  private background: BusyState | null = null;
  /** Where the camera looks: the core's centre, or an item while focused. */
  private readonly target = new Vector3();
  private flight: Flight | null = null;
  private focusedId: string | null = null;
  /** The pose to return to from an item. */
  private home: CameraPose | null = null;
  private lastHit: Vector3 | null = null;
  /** The mouse over the canvas (client coordinates), for hover; null when it is elsewhere. */
  private hoverAt: { x: number; y: number } | null = null;
  /** The item under the mouse, as of the last check. */
  private hoveredId: string | null = null;
  private hoverDue = false;
  private hoverCheckedAt = 0;
  private readonly unhover: () => void;
  private effective: CameraPose = { azimuth: 0, elevation: 0, distance: 5 };
  private captureFormat: CaptureFormat | null = null;
  private screenPixelRatio = 1;

  static async create(options: ShardViewOptions): Promise<ShardView> {
    const forceWebGL = options.backend === 'webgl' || (options.backend !== 'webgpu' && !('gpu' in navigator));
    const renderer = new WebGPURenderer({ antialias: options.antialias ?? true, forceWebGL });
    await renderer.init();
    return new ShardView(renderer, options);
  }

  private constructor(renderer: WebGPURenderer, private readonly options: ShardViewOptions) {
    this.renderer = renderer;
    // What actually runs, which is not always what was asked for: WebGPURenderer
    // falls back to WebGL 2 by itself where WebGPU cannot start.
    const backend = renderer.backend as { isWebGPUBackend?: boolean };
    this.backend = backend.isWebGPUBackend ? 'webgpu' : 'webgl';
    this.focusOnClick = options.focusOnClick ?? true;

    const { container } = options;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, options.maxPixelRatio ?? 2));
    renderer.shadowMap.enabled = true;
    renderer.domElement.style.display = 'block';
    renderer.domElement.style.width = '100%';
    renderer.domElement.style.height = '100%';
    renderer.domElement.style.outline = 'none';
    container.appendChild(renderer.domElement);

    this.camera = new PerspectiveCamera(38, 1, 0.02, 200);
    this.scene.background = new Color('#000000');
    this.structure = new ShardStructure(this.shared);
    this.scene.add(this.structure.group);
    this.scene.add(this.itemsGroup);
    this.scene.add(this.compiling);

    // A dim room for glossy surfaces to reflect, so nothing is flatly black
    // where the core's light does not reach.
    const pmrem = new PMREMGenerator(renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();
    this.scene.environmentIntensity = 0.12;

    this.post = new ShardPost(renderer, this.scene, this.camera, this.shared);
    this.loader = new MediaLoader({ ...options.media, onUpdate: () => this.mediaUpdated() });
    this.response = createCameraResponse('pose', { minDistance: 1.6, maxDistance: 12 });

    this.controls = new OrbitControls(renderer.domElement);
    this.controls.enabled = options.controls ?? true;
    this.controls.onGesture = () => void this.audio.enable();
    this.controls.onTap = (x, y) => this.tap(x, y);
    // Hover, for pieces that draw together under the mouse (see updateGather).
    const canvas = renderer.domElement;
    const move = (e: PointerEvent) => {
      if (e.pointerType !== 'mouse') return;
      this.hoverAt = e.buttons ? null : { x: e.clientX, y: e.clientY };
      this.hoverDue = true;
    };
    const leave = () => {
      this.hoverAt = null;
      this.hoverDue = true;
    };
    canvas.addEventListener('pointermove', move, { passive: true });
    canvas.addEventListener('pointerleave', leave);
    this.unhover = () => {
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerleave', leave);
    };

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();
    this.frameHandle = requestAnimationFrame(this.tick);
  }

  // ── events ───────────────────────────────────────────────────────────────

  on<K extends keyof ShardViewEvents>(type: K, fn: Listener<K>): () => void {
    const all = this.listeners as Record<string, Set<Listener<K>> | undefined>;
    const set = (all[type] ??= new Set());
    set.add(fn);
    return () => set.delete(fn);
  }

  private emit<K extends keyof ShardViewEvents>(type: K, e: ShardViewEvents[K]): void {
    for (const fn of (this.listeners[type] ?? []) as Set<Listener<K>>) fn(e);
  }

  /** What the view is busy with now, if anything. */
  get busy(): BusyState | null {
    return this.busyState;
  }

  private setBusy(state: BusyState | null): void {
    this.foreground = state;
    this.emitBusy();
  }

  private emitBusy(): void {
    const state = this.foreground ?? this.background;
    if (state === this.busyState) return;
    this.busyState = state;
    this.emit('busy', state);
  }

  /** A video's frames came in: redraw, and say how far the sampling has got. */
  private mediaUpdated(): void {
    this.requestRender();
    let done = 0;
    let total = 0;
    let name = '';
    for (const e of this.entries.values()) {
      const m = e.media;
      if (m?.kind !== 'video' || m.sampled >= m.atlas.frames) continue;
      done += m.sampled;
      total += m.atlas.frames;
      name ||= this.recipe ? labelOf(this.recipe, e.item) : '';
    }
    this.background = total ? { label: `Sampling frames of ${name}`, done, total } : null;
    this.emitBusy();
  }

  // ── recipe ───────────────────────────────────────────────────────────────

  get currentRecipe(): Recipe | null {
    return this.recipe;
  }

  /**
   * Show a recipe (or an edited version of the one shown). Resolves when its
   * media is loaded and its items are built and on screen. A newer call
   * supersedes an older one still in progress.
   */
  async setRecipe(recipe: Recipe): Promise<void> {
    const generation = ++this.generation;
    const stale = () => generation !== this.generation;
    try {
      await this.applyRecipe(recipe, stale);
    } finally {
      if (!stale() && this.foreground) this.setBusy(null);
    }
  }

  private async applyRecipe(recipe: Recipe, stale: () => boolean): Promise<void> {
    const previous = this.recipe;
    this.recipe = recipe;
    const first = !previous || previous.id !== recipe.id;

    this.shared.applyRecipe(recipe);
    this.post.apply(recipe);
    (this.scene.background as Color).set(recipe.atmosphere.background);
    this.scene.environmentIntensity = 0.03 + recipe.atmosphere.reflections * 0.3;
    this.camera.fov = recipe.camera.fov;
    this.camera.updateProjectionMatrix();
    const { distance } = recipe.camera;
    if (first) {
      this.flight = null;
      this.focusedId = null;
      this.home = null;
      this.target.set(0, 0, 0);
      this.controls.setLimits({ minDistance: distance.min, maxDistance: distance.max, inertia: recipe.camera.inertia });
      this.controls.setPose({ azimuth: recipe.camera.initial.azimuth, elevation: recipe.camera.initial.elevation, distance: distance.initial });
    } else if (!this.focusedId && !this.flight) {
      this.controls.setLimits({ minDistance: distance.min, maxDistance: distance.max, inertia: recipe.camera.inertia });
    }
    if (first || previous?.camera.mode !== recipe.camera.mode || previous?.camera.memory !== recipe.camera.memory ||
        previous?.camera.distance.min !== distance.min || previous?.camera.distance.max !== distance.max) {
      this.response = createCameraResponse(recipe.camera.mode, { minDistance: distance.min, maxDistance: distance.max, memory: recipe.camera.memory });
      this.response.reset(this.effectivePose());
    }

    // ── media: cached by URL; failures are per item ──
    const fresh = recipe.items.filter((i) => !this.loader.has(recipe.assets[i.asset]));
    const total = new Set(fresh.map((i) => i.asset)).size;
    let loaded = 0;
    if (total) this.setBusy({ label: `Loading ${labelOf(recipe, fresh[0])}`, done: 0, total });
    const loads = await Promise.all(
      recipe.items.map(async (item) => {
        const asset = recipe.assets[item.asset];
        const isNew = !this.loader.has(asset);
        let settled = false;
        try {
          const media = await this.loader.load(
            asset,
            isNew ? (f, what) => !stale() && !settled && this.setBusy({ label: `Loading ${labelOf(recipe, item)} (${what})`, done: loaded + f, total }) : undefined,
          );
          settled = true;
          return { id: item.id, media, error: undefined as unknown };
        } catch (error) {
          return { id: item.id, media: null, error };
        } finally {
          settled = true;
          if (isNew && !stale()) {
            loaded++;
            this.setBusy({ label: loaded < total ? 'Loading media' : 'Building', done: loaded, total });
          }
        }
      }),
    );
    if (stale()) return;

    const keep = new Set(recipe.items.map((i) => i.id));
    for (const [id, entry] of this.entries) if (!keep.has(id)) this.removeEntry(entry);

    // ── phase 1: every item's own image (what it bleeds into others) ──
    for (const { id, media, error } of loads) {
      const item = recipe.items.find((i) => i.id === id)!;
      const entry = this.entryFor(item);
      entry.item = item;
      entry.media = media;
      entry.iu.apply(item, itemSeed(recipe.seed, item.id, item.reroll));
      if (!media) {
        this.fail(entry, error ?? new Error('could not load media'));
        continue;
      }
      const key = this.sourceKey(recipe, item);
      if (entry.src?.key !== key) {
        this.retireSource(entry);
        try {
          entry.src = this.makeSource(recipe, entry, key);
          entry.failed = false;
        } catch (e) {
          this.fail(entry, e);
        }
      }
    }

    // ── phase 2: build what changed, with bleed composites from phase 1 ──
    const incoming = new Map<string, { from: Entry; amount: number; index: number }[]>();
    for (const item of recipe.items) {
      const from = this.entries.get(item.id)!;
      item.effects.bleed.forEach((b, index) => {
        const list = incoming.get(b.into) ?? [];
        list.push({ from, amount: b.amount, index });
        incoming.set(b.into, list);
      });
    }
    const staged: Staged[] = [];
    const work: { entry: Entry; key: string; inputs: { source: ImageSource; amount: number; seed: number }[] }[] = [];
    for (const item of recipe.items) {
      const entry = this.entries.get(item.id)!;
      if (!entry.src) continue;
      const bleeds = (incoming.get(item.id) ?? []).filter((b) => b.from.src && !b.from.failed);
      const key = this.buildKey(recipe, entry, bleeds.map((b) => `${b.from.id}:${b.index}:${b.from.src!.key}`));
      if (key !== entry.buildKey || !entry.instance) {
        work.push({
          entry,
          key,
          inputs: bleeds.map((b) => ({ source: b.from.src!.source, amount: b.amount, seed: mixSeed(recipe.seed, 'bleed', b.from.id, item.id) })),
        });
      } else if (entry.composite) {
        entry.composite.setAmounts(bleeds.map((b) => b.amount));
      }
    }
    let slice = performance.now();
    for (let k = 0; k < work.length; k++) {
      const { entry, key, inputs } = work[k];
      // Let the page breathe (and a progress display paint) during long builds.
      if (performance.now() - slice > 40) {
        this.setBusy({ label: `Building ${labelOf(recipe, entry.item)}`, done: k, total: work.length });
        await nextFrame();
        slice = performance.now();
        if (stale()) return this.discard(staged);
      }
      try {
        staged.push({ entry, key, ...this.build(recipe, entry, inputs) });
      } catch (e) {
        this.fail(entry, e);
      }
    }

    // ── the shard's body (strands take colors from the media) ──
    const lightsBefore = this.structure.lightCount;
    this.updateStructure(recipe);
    const lightsChanged = this.structure.lightCount !== lightsBefore && !first;

    // ── compile the new materials off the main path, then swap them in ──
    if (staged.length || lightsChanged) {
      await this.precompile(staged.map((s) => s.instance.object), staged.length ? 'Preparing shaders' : 'Preparing lights');
      if (stale()) return this.discard(staged);
    }
    for (const s of staged) {
      this.disposeBuild(s.entry);
      this.disposeRetired(s.entry);
      s.entry.instance = s.instance;
      s.entry.composite = s.composite;
      s.entry.buildResources = s.resources;
      s.entry.buildKey = s.key;
      // The view may have changed while it compiled.
      applyView(s.instance.object, this.renderMode === 'flat');
      s.entry.root.add(s.instance.object);
    }
    for (const item of recipe.items) {
      const entry = this.entries.get(item.id);
      if (!entry) continue;
      this.place(recipe, entry);
      entry.root.visible = this.shown(entry);
    }

    this.updateVoices(recipe);
    this.setSelected(this.selected);
    this.mediaUpdated();
    this.emit('ready', { recipe });
  }

  /** A superseded call's builds: never shown, so dispose them. */
  private discard(staged: Staged[]): void {
    for (const s of staged) {
      s.instance.dispose();
      s.composite?.dispose();
      for (const r of s.resources) r.dispose();
    }
  }

  private entryFor(item: Item): Entry {
    let entry = this.entries.get(item.id);
    if (!entry) {
      const root = new Group();
      root.name = `item:${item.id}`;
      root.userData.itemId = item.id;
      this.itemsGroup.add(root);
      entry = {
        id: item.id,
        item,
        module: styleModule(item.style),
        root,
        iu: new ItemUniforms(),
        loopTime: uniform(0),
        media: null,
        src: null,
        buildKey: '',
        instance: null,
        composite: null,
        buildResources: [],
        retired: [],
        failed: false,
        player: null,
        passages: null,
        liveTarget: 0,
      };
      this.entries.set(item.id, entry);
    }
    return entry;
  }

  /** What an item's own image depends on. */
  private sourceKey(recipe: Recipe, item: Item): string {
    const playback = playbackOf(item);
    return JSON.stringify([item.style, item.params, recipe.assets[item.asset], playback === 'scrub' ? 'scrub' : 'plays', item.media?.start, item.media?.end, item.reroll, recipe.seed]);
  }

  /** What an item's built object depends on, beyond its source. */
  private buildKey(recipe: Recipe, entry: Entry, bleeds: string[]): string {
    const { item, module } = entry;
    return JSON.stringify([
      entry.src?.key,
      module.rebuildOnDistortion ? item.distortion : null,
      module.spec.anchor === 'core' ? item.placement.scale : null,
      module.spec.anchor === 'core' ? item.placement.radius : null,
      recipe.core.radius,
      bleeds,
    ]);
  }

  private makeSource(recipe: Recipe, entry: Entry, key: string): SourceState {
    const { item } = entry;
    entry.module = styleModule(item.style);
    const seed = itemSeed(recipe.seed, item.id, item.reroll);
    const resources: { dispose(): void }[] = [];
    const media = entry.media!;
    const plays = media.kind === 'video' && playbackOf(item) !== 'scrub';
    if (plays && !entry.player) entry.player = makePlayer(media, this.videoHost());
    if (!plays && entry.player) this.disposePlayer(entry);
    const ctx: StyleContext = {
      recipe,
      item: styleItem(item, entry.module),
      params: resolveParams(item.style, item.params),
      seed,
      rng: createRng(seed),
      shared: this.shared,
      iu: entry.iu,
      media,
      R: recipe.core.radius,
      loopTime: entry.loopTime,
      player: entry.player ? { texture: entry.player.texture } : null,
      cache: new Map(),
      track: (r) => (resources.push(r), r),
    };
    return { key, ctx, source: entry.module.source(ctx), resources };
  }

  /** Build an item's object (not yet shown) from its current source. */
  private build(recipe: Recipe, entry: Entry, inputs: { source: ImageSource; amount: number; seed: number }[]): Omit<Staged, 'entry' | 'key'> {
    const src = entry.src!;
    const resources: { dispose(): void }[] = [];
    // A fresh view of the context for this build: same cache (so text strips
    // and pages are made once), its own resource list, the current item.
    const ctx: StyleContext = {
      ...src.ctx,
      recipe,
      item: styleItem(entry.item, entry.module),
      params: resolveParams(entry.item.style, entry.item.params),
      rng: createRng(src.ctx.seed),
      R: recipe.core.radius,
      track: (r) => (resources.push(r), r),
    };
    let image = src.source;
    let composite: BleedComposite | null = null;
    if (inputs.length) {
      const c = new BleedComposite(src.source, inputs, this.shared, entry.iu);
      composite = c;
      image = { aspect: src.source.aspect, texture: c.texture, sample: (uv) => c.sampleNode(uv) };
    }
    try {
      const instance = entry.module.create(ctx, image);
      instance.object.userData.itemId = entry.id;
      instance.object.traverse((o) => (o.userData.itemId = entry.id));
      if (this.renderMode === 'flat') applyView(instance.object, true);
      return { instance, composite, resources };
    } catch (e) {
      composite?.dispose();
      for (const r of resources) r.dispose();
      throw e;
    }
  }

  /**
   * Compile materials before they are drawn, so the first frame with them
   * does not stall. `objects` not yet in the scene (new builds) join it for
   * the compile only. Nothing is drawn meanwhile: three's compile works in
   * slices between frames, and a frame drawn between two slices can leave
   * the renderer's state wrong. The full view compiles through its scene
   * pass, as that pass will draw; the flat view, against the canvas.
   * Compiles run one at a time.
   */
  private precompile(objects: Object3D[], label = 'Preparing shaders'): Promise<void> {
    const run = async () => {
      const renderer = this.renderer;
      const added = objects.filter((o) => !o.parent);
      for (const o of added) this.compiling.add(o);
      // Everything is compiled, wherever the camera points now.
      const culled: Object3D[] = [];
      this.scene.traverse((o) => {
        if (o.frustumCulled) {
          culled.push(o);
          o.frustumCulled = false;
        }
      });
      this.paused++;
      this.setBusy({ label, done: 0, total: 0 });
      try {
        const scenePass = this.post.scenePass as unknown as { compileAsync?(r: WebGPURenderer): Promise<void> } | null;
        if (this.renderMode === 'full' && scenePass?.compileAsync) await scenePass.compileAsync(renderer);
        else await renderer.compileAsync(this.scene, this.camera);
      } catch (e) {
        // A material that cannot compile shows its error when drawn.
        console.warn('precompile failed', e);
      } finally {
        for (const o of culled) o.frustumCulled = true;
        for (const o of added) this.compiling.remove(o);
        this.paused--;
        this.requestRender();
      }
    };
    const job = this.compileQueue.then(run, run);
    this.compileQueue = job.catch(() => undefined);
    return job;
  }

  private fail(entry: Entry, error: unknown): void {
    entry.failed = true;
    this.disposeBuild(entry);
    this.emit('itemError', { id: entry.id, error });
  }

  private shown(entry: Entry): boolean {
    return !entry.item.hidden && !this.tempHidden.has(entry.id) && !entry.failed;
  }

  /** Put an item where its placement says. */
  private place(recipe: Recipe, entry: Entry): void {
    const { placement } = entry.item;
    const R = recipe.core.radius;
    const dir = sphere(placement.azimuth, placement.elevation);
    const root = entry.root;
    root.up.copy(Math.abs(dir.y) > 0.98 ? new Vector3(0, 0, 1) : UP);
    if (entry.module.spec.anchor === 'core') {
      root.position.set(0, 0, 0);
      root.lookAt(dir);
    } else {
      const at = dir.clone().multiplyScalar(placement.radius * R);
      root.position.copy(at);
      if (placement.facing === 'core') root.lookAt(0, 0, 0);
      else if (placement.facing === 'tangent') root.lookAt(at.clone().add(new Vector3(-dir.z, 0, dir.x)));
      else root.lookAt(at.clone().multiplyScalar(2));
    }
    root.rotateZ(placement.spin);
    root.rotateX(placement.tilt);
    // Items out in the shard are scaled whole, so a size change needs no rebuild;
    // rings and knots round the core scale their own widths (see styleItem).
    root.scale.setScalar(entry.module.spec.anchor === 'core' ? 1 : placement.scale);
    root.updateMatrixWorld(true);
  }

  private updateStructure(recipe: Recipe): void {
    const R = recipe.core.radius;
    const positions = new Map<string, V3>();
    const colors = new Map<string, RGB | null>();
    for (const item of recipe.items) {
      if (item.hidden) continue;
      const d = sphere(item.placement.azimuth, item.placement.elevation).multiplyScalar(item.placement.radius * R);
      positions.set(item.id, [d.x, d.y, d.z]);
      const m = this.entries.get(item.id)?.media;
      colors.set(item.id, m && (m.kind === 'photo' || m.kind === 'video') ? m.color : null);
    }
    const ends: StrandEnd[] = [...positions].map(([id, position]) => ({ id, position, color: colors.get(id) ?? null }));
    const links = recipe.links
      .filter((l) => positions.has(l.a) && positions.has(l.b))
      .map((l) => ({ a: positions.get(l.a)!, b: positions.get(l.b)!, key: `${l.a}~${l.b}`, colorA: colors.get(l.a) ?? null, colorB: colors.get(l.b) ?? null }));
    this.structure.update(recipe, ends, links);
    if (this.renderMode === 'flat') for (const mesh of this.structure.meshes()) applyView(mesh, true);
  }

  private updateVoices(recipe: Recipe): void {
    const voices: Voice[] = [];
    for (const entry of this.entries.values()) {
      const m = entry.media;
      if (!m || m.kind !== 'audio' || !m.buffer || !this.shown(entry)) continue;
      const duration = m.duration || 1;
      voices.push({
        id: entry.id,
        buffer: m.buffer,
        volume: entry.item.media?.volume ?? 0.8,
        response: entry.item.cameraResponse,
        offset: createRng(mixSeed(itemSeed(recipe.seed, entry.id, entry.item.reroll), 'clip')).next(),
        mode: playbackOf(entry.item),
        span: [(entry.item.media?.start ?? 0) / duration, (entry.item.media?.end ?? duration) / duration],
      });
    }
    this.audio.setVoices(voices);
  }

  // ── selection, hiding & picking ─────────────────────────────────────────

  setSelected(id: string | null): void {
    this.selected = id;
    for (const e of this.entries.values()) e.iu.selected.value = e.id === id ? 1 : 0;
    this.requestRender();
  }

  /**
   * Hide items in this view only, without changing the recipe (the editor's
   * layer eyes). Hidden items are not drawn, picked or heard.
   */
  setTemporarilyHidden(ids: Iterable<string>): void {
    this.tempHidden = new Set(ids);
    for (const entry of this.entries.values()) entry.root.visible = this.shown(entry);
    if (this.focusedId && this.tempHidden.has(this.focusedId)) this.unfocus();
    if (this.recipe) this.updateVoices(this.recipe);
    this.requestRender();
  }

  /** The item under a point in client coordinates, if any. */
  pick(clientX: number, clientY: number): string | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    const hits = this.raycaster.intersectObject(this.itemsGroup, true);
    for (const hit of hits) {
      const id = hit.object.userData.itemId as string | undefined;
      if (id && this.entries.get(id)?.root.visible) {
        this.lastHit = hit.point.clone();
        return id;
      }
    }
    this.lastHit = null;
    return null;
  }

  private tap(x: number, y: number): void {
    // The canvas is letterboxed and cropped while exporting: a click would land elsewhere.
    if (this.captureFormat) return;
    const id = this.pick(x, y);
    this.emit('pick', { id });
    if (!this.focusOnClick) return;
    if (this.focusedId && (id === null || id === this.focusedId)) this.unfocus();
    else if (id) this.focusItem(id, this.lastHit);
  }

  // ── flying to an item ───────────────────────────────────────────────────

  /** The item the camera is on (or flying to), if any. */
  get focused(): string | null {
    return this.focusedId;
  }

  /**
   * Fly the camera to an item, framing it, seen from outside the shard.
   * `at` is the point that was clicked; for rings and coils round the core
   * the camera goes to that part of them.
   */
  focusItem(id: string, at: Vector3 | null = null): void {
    const entry = this.entries.get(id);
    const recipe = this.recipe;
    if (!entry?.instance || !recipe || !entry.root.visible) return;
    const R = recipe.core.radius;
    let centre: Vector3;
    let radius: number;
    if (entry.module.spec.anchor === 'core') {
      // Rings and knots circle the core: go to the part that was clicked, or
      // else to the side nearest the camera, where their faces turn outward.
      centre = at?.clone() ?? this.nearSide(entry, R);
      radius = R * 1.4 * entry.item.placement.scale;
    } else {
      const sphereBounds = new Box3().setFromObject(entry.instance.object).getBoundingSphere(new Sphere());
      centre = sphereBounds.center;
      radius = Math.max(R * 0.3, sphereBounds.radius);
    }
    const vfov = (this.camera.fov * Math.PI) / 180;
    const hfov = 2 * Math.atan(Math.tan(vfov / 2) * this.camera.aspect);
    const fit = (radius / Math.sin(Math.min(vfov, hfov) / 2)) * 1.05;
    // From outside, leaning toward where the camera already is so the flight is short.
    const outward = centre.lengthSq() > 1e-6 ? centre.clone().normalize() : this.camera.position.clone().normalize();
    const current = this.camera.position.clone().sub(centre).normalize();
    const dir = outward.lerp(current, 0.35).normalize();
    const pose = this.controls.pose;
    let azimuth = Math.atan2(dir.x, dir.z);
    azimuth = pose.azimuth + wrapPi(azimuth - pose.azimuth);
    const to: CameraPose = { azimuth, elevation: Math.asin(Math.max(-1, Math.min(1, dir.y))), distance: fit };
    if (!this.focusedId && !this.flight) this.home = { ...pose };
    else if (!this.home) this.home = { ...pose };
    this.flight = { id, from: { target: this.target.clone(), pose: { ...pose } }, to: { target: centre, pose: to }, t: 0 };
    this.focusedId = id;
    this.controls.setLimits({ minDistance: fit * 0.3, maxDistance: Math.max(fit * 4, recipe.camera.distance.max), inertia: recipe.camera.inertia });
    this.emit('focus', { id });
    this.requestRender();
  }

  /**
   * A point on the side of a core item facing the camera: across its axis
   * from the core, so the camera does not end up looking down the axis.
   */
  private nearSide(entry: Entry, R: number): Vector3 {
    const axis = sphere(entry.item.placement.azimuth, entry.item.placement.elevation);
    const side = this.camera.position.clone().normalize();
    side.addScaledVector(axis, -side.dot(axis));
    if (side.lengthSq() < 1e-4) side.set(0, 1, 0).cross(axis);
    if (side.lengthSq() < 1e-4) side.set(1, 0, 0);
    side.normalize();
    const bounds = new Box3().setFromObject(entry.root).getBoundingSphere(new Sphere());
    const far = bounds.center.length() + bounds.radius + R;
    this.raycaster.set(side.clone().multiplyScalar(far), side.clone().negate());
    for (const hit of this.raycaster.intersectObject(entry.root, true)) {
      if (hit.object.userData.itemId === entry.item.id) return hit.point.clone();
    }
    return side.multiplyScalar(Math.max(R * 1.6, bounds.radius * 0.8));
  }

  /**
   * Turn the shard, without coming closer, so an item can be seen: when it
   * is off screen or behind the core, the camera swings round to its side.
   * If the camera is on another item, it goes back to the whole shard.
   * Answers whether the camera moves.
   */
  reveal(id: string): boolean {
    const entry = this.entries.get(id);
    const recipe = this.recipe;
    if (!entry?.instance || !recipe || !entry.root.visible || this.focusedId === id) return false;
    const R = recipe.core.radius;
    const centre =
      entry.module.spec.anchor === 'core'
        ? sphere(entry.item.placement.azimuth, entry.item.placement.elevation).multiplyScalar((entry.item.placement.radius + 0.6) * R)
        : new Box3().setFromObject(entry.instance.object).getBoundingSphere(new Sphere()).center;
    if (!this.focusedId && !this.flight && this.inSight(centre, R)) return false;
    const pose = this.controls.pose;
    const eye = this.focusedId || this.flight ? sphere(pose.azimuth, pose.elevation) : this.camera.position.clone().normalize();
    // Face the item, leaning a little toward where the camera is so the turn
    // is no longer than it needs to be and the core does not sit behind it.
    const dir = centre.lengthSq() > 1e-6 ? centre.clone().normalize() : eye.clone();
    if (dir.dot(eye) > -0.9) dir.lerp(eye, 0.2).normalize();
    const azimuth = pose.azimuth + wrapPi(Math.atan2(dir.x, dir.z) - pose.azimuth);
    const elevation = Math.max(-1.2, Math.min(1.2, Math.asin(Math.max(-1, Math.min(1, dir.y)))));
    const distance = this.focusedId ? (this.home?.distance ?? recipe.camera.distance.initial) : pose.distance;
    this.flight = { id: null, from: { target: this.target.clone(), pose: { ...pose } }, to: { target: new Vector3(), pose: { azimuth, elevation, distance } }, t: 0 };
    if (this.focusedId) {
      this.focusedId = null;
      this.emit('focus', { id: null });
    }
    this.requestRender();
    return true;
  }

  /** Whether a point is well inside the frame and not hidden behind the core. */
  private inSight(point: Vector3, R: number): boolean {
    this.camera.updateMatrixWorld();
    const ndc = point.clone().project(this.camera);
    if (ndc.z > 1 || Math.abs(ndc.x) > 0.8 || Math.abs(ndc.y) > 0.8) return false;
    // Does the line from the eye to the point pass through the core?
    const eye = this.camera.position;
    const seg = point.clone().sub(eye);
    const t = Math.max(0, Math.min(1, -eye.dot(seg) / Math.max(1e-9, seg.lengthSq())));
    return eye.clone().addScaledVector(seg, t).length() > R * 1.25;
  }

  /** Fly back to the whole shard, to where the camera was before. */
  unfocus(): void {
    if (!this.focusedId && !this.flight) return;
    const recipe = this.recipe;
    const pose = this.controls.pose;
    const home = this.home ?? { azimuth: pose.azimuth, elevation: pose.elevation, distance: recipe?.camera.distance.initial ?? 4.6 };
    this.flight = {
      id: null,
      from: { target: this.target.clone(), pose: { ...pose } },
      to: { target: new Vector3(), pose: { ...home, azimuth: pose.azimuth + wrapPi(home.azimuth - pose.azimuth) } },
      t: 0,
    };
    this.focusedId = null;
    this.emit('focus', { id: null });
    this.requestRender();
  }

  /** Advance a flight; true while one is under way. */
  private fly(dt: number): boolean {
    const f = this.flight;
    if (!f) return false;
    f.t = Math.min(1, f.t + dt / FLIGHT_SECONDS);
    const e = f.t < 0.5 ? 4 * f.t ** 3 : 1 - (-2 * f.t + 2) ** 3 / 2;
    this.target.lerpVectors(f.from.target, f.to.target, e);
    // A drag during the flight takes the camera; only the target keeps moving.
    if (!this.controls.dragging) {
      const lerp = (a: number, b: number) => a + (b - a) * e;
      this.controls.setPose({
        azimuth: lerp(f.from.pose.azimuth, f.to.pose.azimuth),
        elevation: lerp(f.from.pose.elevation, f.to.pose.elevation),
        distance: lerp(f.from.pose.distance, f.to.pose.distance),
      });
    }
    if (f.t >= 1) {
      this.flight = null;
      if (f.id === null && this.recipe) {
        this.home = null;
        const { distance, inertia } = this.recipe.camera;
        this.controls.setLimits({ minDistance: distance.min, maxDistance: distance.max, inertia });
      }
    }
    return true;
  }

  /** Where the camera is, relative to the core, as a pose: what the shard responds to. */
  private effectivePose(): CameraPose {
    const pose = this.controls.pose;
    if (this.target.lengthSq() < 1e-10) return { ...pose };
    const p = this.cameraPosition();
    const d = Math.max(1e-4, p.length());
    const raw = Math.atan2(p.x, p.z);
    const prev = this.effective.azimuth;
    return { azimuth: prev + wrapPi(raw - prev), elevation: Math.asin(Math.max(-1, Math.min(1, p.y / d))), distance: d };
  }

  private cameraPosition(): Vector3 {
    const pose = this.controls.pose;
    const d = pose.distance;
    return new Vector3(
      d * Math.cos(pose.elevation) * Math.sin(pose.azimuth),
      d * Math.sin(pose.elevation),
      d * Math.cos(pose.elevation) * Math.cos(pose.azimuth),
    ).add(this.target);
  }

  // ── modes ───────────────────────────────────────────────────────────────

  /** Switch camera response between pose and accumulate without editing the recipe. */
  setMode(mode: 'pose' | 'accumulate'): void {
    const r = this.recipe;
    this.response = createCameraResponse(mode, {
      minDistance: r?.camera.distance.min ?? 1.6,
      maxDistance: r?.camera.distance.max ?? 12,
      memory: r?.camera.memory ?? 1,
    });
    this.response.reset(this.effectivePose());
    this.requestRender();
  }

  get mode(): 'pose' | 'accumulate' {
    return this.response.mode;
  }

  get renderModeNow(): RenderMode {
    return this.renderMode;
  }

  /**
   * The full view (lit, post-processed, moving) or the flat one (unlit,
   * still). The other view's materials are compiled before the switch.
   */
  async setRenderMode(mode: RenderMode): Promise<void> {
    if (mode === this.renderMode) return;
    const flat = mode === 'flat';
    this.renderMode = mode;
    for (const e of this.entries.values()) if (e.instance) applyView(e.instance.object, flat);
    for (const mesh of this.structure.meshes()) applyView(mesh, flat);
    this.structure.setFlat(flat);
    if (flat) this.pausePlayback();
    // Nothing is drawn until the new view's materials are ready.
    await this.precompile([], flat ? 'Switching to the flat view' : 'Switching to the rendered view');
    if (!this.foreground || this.foreground.label.startsWith('Switching')) this.setBusy(null);
    this.requestRender();
  }

  /**
   * Whether the shard moves on its own (drift, playback). On by default; the
   * flat view never moves.
   */
  setMotion(on: boolean): void {
    this.motion = on;
    if (!on) this.pausePlayback();
    this.requestRender();
  }

  get moving(): boolean {
    return this.renderMode === 'full' && this.motion;
  }

  /**
   * Whether the shard may turn on its own when left alone (the recipe's
   * `camera.autoRotate` sets how fast). On by default; the editor can turn it
   * off while someone works.
   */
  setAutoRotate(on: boolean): void {
    this.autoRotate = on;
  }

  /**
   * Shattered and torn items draw their pieces together while the mouse is
   * over them, while the camera is on them, and as the camera comes close.
   * Answers true while any is still moving.
   */
  private updateGather(dt: number, now: number, posed: boolean): boolean {
    // What the mouse is over: when it moves, or the view turns under it; a few times a second at most.
    if (posed && this.hoverAt) this.hoverDue = true;
    if (this.hoverDue && now - this.hoverCheckedAt > 90) {
      this.hoverDue = false;
      this.hoverCheckedAt = now;
      this.hoveredId = this.hoverAt && !this.controls.active && !this.captureFormat ? this.pick(this.hoverAt.x, this.hoverAt.y) : null;
    }
    const recipe = this.recipe;
    let moving = false;
    for (const e of this.entries.values()) {
      if (!e.module.gathers || !e.instance) continue;
      let want = e.id === this.hoveredId || e.id === this.focusedId ? 1 : 0;
      if (want < 1 && recipe && e.root.visible) {
        // Close up: from about two item-sizes away to just over one.
        const size = recipe.core.radius * 1.9 * e.item.placement.scale;
        const d = e.root.getWorldPosition(scratchVector).distanceTo(this.camera.position);
        const t = Math.min(1, Math.max(0, (size * 2.2 - d) / (size * 1.0)));
        want = Math.max(want, t * t * (3 - 2 * t));
      }
      const g = e.iu.gather.value as number;
      if (g === want) continue;
      let next = g + (want - g) * (1 - Math.exp(-dt * 4));
      if (Math.abs(next - want) < 0.003) next = want;
      e.iu.gather.value = next;
      moving = true;
    }
    return moving;
  }

  /** Turn the camera a little, once the view has been left alone for a while. */
  private drift(dt: number): boolean {
    const speed = this.recipe?.camera.autoRotate ?? 0;
    if (!this.autoRotate || speed <= 0 || !this.moving || this.focusedId || this.controls.active) return false;
    // Starts four seconds after the last touch, easing in over three more.
    const idle = this.controls.idleFor;
    const t = Math.min(1, Math.max(0, (idle - 4) / 3));
    if (t <= 0) return false;
    const ease = t * t * (3 - 2 * t);
    this.controls.pose.azimuth += speed * AUTO_ROTATE_MAX * ease * dt;
    return true;
  }

  // ── playback ────────────────────────────────────────────────────────────

  private disposePlayer(entry: Entry): void {
    const p = entry.player;
    if (!p) return;
    this.audio.setElement(entry.id, null);
    p.element.pause();
    p.element.removeAttribute('src');
    p.element.load();
    p.element.remove();
    p.texture.dispose();
    entry.player = null;
  }

  private pausePlayback(): void {
    for (const e of this.entries.values()) {
      e.player?.element.pause();
      if (e.player) e.player.playing = e.player.waiting = false;
      e.passages?.rest(this.clock);
      e.liveTarget = 0;
      e.iu.live.value = 0;
    }
  }

  /** Drive intermittent and loop playback; true while anything is playing or fading. */
  private updatePlayback(dt: number): boolean {
    let active = false;
    for (const e of this.entries.values()) {
      const m = e.media;
      if (!m || (m.kind !== 'video' && m.kind !== 'audio') || e.failed) continue;
      const mode = playbackOf(e.item);
      const visible = this.shown(e);
      const duration = Math.max(0.1, m.duration);
      const from = Math.min(duration, e.item.media?.start ?? 0);
      const to = Math.max(from + 0.2, Math.min(duration, e.item.media?.end ?? duration));
      if (mode === 'intermittent' && visible) {
        const span = { interval: e.item.media?.interval ?? 14, length: e.item.media?.length ?? 6, from, to };
        if (!e.passages) e.passages = new Passages(itemSeed(this.recipe?.seed ?? 0, e.id, e.item.reroll), span, this.clock);
        e.passages.span = span;
        const step = e.passages.update(this.clock);
        if (step === 'start') {
          const p = e.passages.current!;
          if (m.kind === 'video' && e.player) this.playVideo(e, p.offset);
          else if (m.kind === 'video') e.liveTarget = 0;
          else if (m.kind === 'audio') {
            this.audio.phrase(e.id, p.offset, p.length);
            e.liveTarget = 1;
          }
        } else if (step === 'end') {
          e.liveTarget = 0;
        } else if (m.kind === 'video' && e.player?.playing && !e.player.waiting && e.passages.current) {
          // The video keeps real time; the shard's clock slows when frames are
          // slow. End the passage where the video has got to its end.
          const c = e.passages.current;
          const el = e.player.element;
          if (el.ended || el.currentTime >= c.offset + c.length - 0.05) {
            e.passages.finish(this.clock);
            e.liveTarget = 0;
          }
        }
        if (m.kind === 'audio' && e.passages.current) e.loopTime.value = e.passages.position(this.clock) / duration;
      } else if (mode === 'loop' && visible) {
        if (m.kind === 'video' && e.player) {
          // The whole clip loops by itself; a part of it is sent back by hand.
          const whole = from <= 0.05 && to >= duration - 0.05;
          e.player.element.loop = whole;
          if (!e.player.playing) this.playVideo(e, from);
          if (!whole && e.player.element.currentTime >= to - 0.05) e.player.element.currentTime = from;
          if (!e.player.waiting) e.liveTarget = 1;
        } else if (m.kind === 'audio') {
          e.loopTime.value = ((e.loopTime.value as number) + dt / duration) % 1;
          e.liveTarget = 1;
        }
      } else {
        e.liveTarget = 0;
      }
      if (e.player) this.tendPlayer(e, mode);
      // Ease toward the wanted state; pause a video once it has faded out.
      const live = e.iu.live.value as number;
      const next = live + (e.liveTarget - live) * (1 - Math.exp(-dt * 3.5));
      e.iu.live.value = Math.abs(next - e.liveTarget) < 0.002 ? e.liveTarget : next;
      if (e.player?.playing) {
        const el = e.player.element;
        if (e.liveTarget === 0 && (e.iu.live.value as number) === 0 && !e.player.waiting) {
          el.pause();
          e.player.playing = false;
        } else {
          // Its sound fades with its picture, and is heard once audio has started.
          this.audio.setElement(e.id, el, (e.item.media?.volume ?? 0.8) * (e.iu.live.value as number));
          const silent = !(this.audio.audible && this.audio.routed(e.id));
          if (el.muted !== silent) el.muted = silent;
        }
      }
      if (e.liveTarget > 0 || (e.iu.live.value as number) > 0 || e.player?.playing || mode === 'loop') active = true;
    }
    return active;
  }

  /**
   * Keep a video element in step with what the item wants:
   * - once a started passage has a frame from its new place, fade it in (not
   *   before, or the fade would show the last passage's frame);
   * - if the browser paused it on its own (WebKit pauses muted videos it
   *   thinks no one sees), start it again, or give up and fade out;
   * - while it rests, seek ahead to where the next passage starts, so that
   *   passage does not begin with a slow seek.
   */
  private tendPlayer(e: Entry, mode: string): void {
    const p = e.player!;
    const el = p.element;
    if (p.playing) {
      if (el.error) {
        p.playing = p.waiting = false;
        e.liveTarget = 0;
        return;
      }
      if (p.waiting && !el.paused && !el.seeking && el.readyState >= HAVE_CURRENT_DATA) {
        p.waiting = false;
        p.texture.needsUpdate = true;
        if (mode !== 'intermittent' || e.passages?.current) e.liveTarget = 1;
      }
      if (el.paused && !el.ended && !p.waiting && e.liveTarget > 0) {
        const now = performance.now();
        if (now >= p.retryAt) {
          p.retryAt = now + 2000;
          el.play().catch(() => {
            p.playing = false;
            e.liveTarget = 0;
          });
        }
      }
      if (el.ended && !el.loop) e.liveTarget = 0;
      return;
    }
    const next = mode === 'intermittent' ? e.passages?.upcoming : null;
    if (next !== null && next !== undefined && !el.seeking && el.readyState >= HAVE_METADATA && p.cued !== next) {
      p.cued = next;
      if (Math.abs(el.currentTime - next) > 0.05) el.currentTime = next;
    }
  }

  /** Whether a video is playing where it can be seen, so frames should keep pace with it. */
  private videoOnScreen(): boolean {
    for (const e of this.entries.values()) {
      if (e.player?.playing && !e.player.waiting && e.root.visible && (e.iu.live.value as number) > 0) return true;
    }
    return false;
  }

  /** A place in the page for the players: see makePlayer. */
  private videoHostElement: HTMLElement | null = null;
  private videoHost(): HTMLElement {
    if (!this.videoHostElement) {
      const host = document.createElement('div');
      host.setAttribute('aria-hidden', 'true');
      host.dataset.shardVideos = '';
      Object.assign(host.style, { position: 'fixed', left: '0', bottom: '0', width: '2px', height: '2px', overflow: 'hidden', opacity: '0.01', pointerEvents: 'none' });
      document.body.append(host);
      this.videoHostElement = host;
    }
    return this.videoHostElement;
  }

  private playVideo(e: Entry, at: number): void {
    const p = e.player!;
    const el = p.element;
    p.playing = true;
    p.waiting = true;
    p.cued = null;
    p.retryAt = performance.now() + 2000;
    // Its sound goes through the mixer once audio has started; before that it plays muted.
    this.audio.setElement(e.id, el, 0);
    el.muted = !(this.audio.audible && this.audio.routed(e.id));
    // Usually it was sent there while resting (tendPlayer), and no seek is needed.
    if (Math.abs(el.currentTime - at) > 0.25) {
      try {
        el.currentTime = at;
      } catch {
        // Not seekable yet: it plays from wherever it is.
      }
    }
    // It fades in once a frame has come (tendPlayer).
    el.play().catch(() => {
      // Refused (autoplay policy): play it silently instead.
      el.muted = true;
      el.play().catch(() => {
        p.playing = p.waiting = false;
        e.liveTarget = 0;
      });
    });
  }

  // ── frame loop ──────────────────────────────────────────────────────────

  requestRender(): void {
    this.dirty = true;
  }

  private tick = (now: number): void => {
    if (!this.running) return;
    this.frameHandle = requestAnimationFrame(this.tick);
    if (this.paused > 0) {
      this.last = now;
      return;
    }
    const gap = now - this.last;
    const dt = Math.min(0.1, Math.max(0, gap / 1000));
    this.last = now;
    this.pace(now, gap);

    const moved = this.controls.update(dt);
    const flying = this.fly(dt);
    const drifting = !moved && !flying && this.drift(dt);
    const moving = this.moving && !!this.recipe;
    let ambient = false;
    if (moving) {
      this.clock += dt;
      this.shared.time.value = this.clock;
      this.structure.tick(this.clock);
      ambient = (this.recipe!.atmosphere.drift > 0) || this.structure.lightCount > 0;
      if (this.updatePlayback(dt)) ambient = true;
    }
    for (const e of this.entries.values()) {
      if (!e.root.visible || e.failed) continue;
      if (e.instance?.update?.(dt)) ambient = true;
    }
    const pose = this.effectivePose();
    this.effective = pose;
    const state = this.response.update(pose, dt);
    this.shared.applyResponse(pose, state, dt);

    const pans = new Map<string, number>();
    const right = new Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0);
    const eye = this.camera.position;
    for (const e of this.entries.values()) pans.set(e.id, e.root.getWorldPosition(new Vector3()).sub(eye).normalize().dot(right));
    this.audio.update(dt, state.phase, this.shared.sensitivity.value as number, state.angularSpeed, pans);

    // Any change of viewpoint is drawn at once, whatever else is going on.
    const posed = !this.drawnPose || pose.azimuth !== this.drawnPose.azimuth || pose.elevation !== this.drawnPose.elevation || pose.distance !== this.drawnPose.distance;
    // Turning on its own is slow: it is paced like the rest of the shard's own motion.
    if (drifting) ambient = true;
    // Pieces drawing together: a short movement, drawn smoothly.
    const gathering = this.updateGather(dt, now, posed);
    const urgent = moved || (posed && !drifting) || flying || gathering || this.dirty || (this.shared.settling && !drifting);
    // A playing video keeps its own pace, whatever the GPU did a moment ago.
    const video = this.videoOnScreen();
    // A recording wants a steady frame rate, whether or not anything moves.
    const steady = this.captureFormat?.fps ?? 0;
    if (!urgent) {
      if (!ambient && !video && !steady) return;
      // The shard's own motion is slow: half the frame rate is plenty, and less will do.
      const fps = steady || (video ? Math.max(VIDEO_FPS, this.ambientFps) : this.ambientFps);
      if (now - this.lastDrawn < 1000 / fps - 2) return;
    }
    // Playing videos are copied to their textures on every frame drawn: the
    // browser's own signal for a new frame does not come in WebKit for a
    // video it is not showing.
    for (const e of this.entries.values()) {
      const p = e.player;
      if (!p?.playing || p.waiting || p.element.paused || !e.root.visible || p.element.readyState < HAVE_CURRENT_DATA) continue;
      // An upload is a full copy of the frame: only when the video has moved on.
      if (p.element.currentTime === p.uploaded) continue;
      p.uploaded = p.element.currentTime;
      p.texture.needsUpdate = true;
    }
    // Shadows follow every camera-driven frame, and every third of the rest.
    const shadow = this.structure.light.shadow;
    if (urgent || this.ambientFrames++ % 3 === 0) shadow.needsUpdate = true;
    this.dirty = false;
    this.drawnPose = pose;
    this.lastDrawn = now;
    this.drewLast = true;
    const t0 = performance.now();
    this.render();
    this.emit('frame', { pose: { ...pose }, ms: performance.now() - t0 });
  };

  /**
   * Keep the shard's own motion from swamping the GPU, which the rest of the
   * page shares: when animation frames come late (the GPU is behind), draw
   * the motion less often; when they come on time again, more often.
   */
  private pace(now: number, gap: number): void {
    const drew = this.drewLast;
    this.drewLast = false;
    if (gap > 250) {
      // Very late after a frame of ours: the GPU is far behind. Otherwise the
      // page was hidden or busy elsewhere, which says nothing about the GPU.
      if (drew && gap < 5000) this.ambientFps = MIN_AMBIENT_FPS;
      return;
    }
    this.cadence += (gap - this.cadence) * 0.1;
    if (now - this.lastPaced < 600) return;
    this.lastPaced = now;
    if (this.cadence > 34) this.ambientFps = Math.max(MIN_AMBIENT_FPS, this.ambientFps * 0.7);
    else if (this.cadence < 21) this.ambientFps = Math.min(AMBIENT_FPS, this.ambientFps + 2);
  }

  private render(): void {
    const { camera, shared } = this;
    camera.position.copy(this.cameraPosition());
    camera.up.set(0, 1, 0);
    camera.lookAt(this.target);
    camera.updateMatrixWorld();

    // Where the core lands on screen, for the lensing and the fringing.
    const coreDistance = camera.position.length();
    const c = new Vector3(0, 0, 0).project(camera);
    (shared.coreScreen.value as Vector2).set(c.x * 0.5 + 0.5, c.y * 0.5 + 0.5);
    const R = this.recipe?.core.radius ?? 0.32;
    // A fraction of the frame's height: of the part of the view drawn, while exporting.
    const shown = camera.view?.enabled ? camera.view.height / camera.view.fullHeight : 1;
    shared.coreScreenRadius.value = R / (2 * coreDistance * Math.tan((camera.fov * Math.PI) / 360)) / shown;

    for (const e of this.entries.values()) if (e.composite && e.root.visible) e.composite.render(this.renderer);
    if (this.renderMode === 'flat') {
      this.renderer.render(this.scene, camera);
      return;
    }
    // While on an item, focus on it rather than on the core.
    const onItem = this.target.lengthSq() > 1e-8;
    this.post.render(onItem ? camera.position.distanceTo(this.target) : coreDistance, onItem ? 0 : 1);
  }

  /** Draw a frame now, whatever has changed: for screenshots and tests. */
  renderNow(): void {
    this.newNodeFrame();
    this.render();
  }

  /**
   * three's passes draw the scene once per animation frame (the scene pass
   * updates per node frame, which the renderer advances once a frame), so a
   * second drawing in the same frame, at another size or from another view,
   * would reuse the first one's picture. Start a new node frame first. The
   * renderer has no public way to do this; three is pinned (0.187).
   */
  private newNodeFrame(): void {
    const nodes = (this.renderer as unknown as { _nodes?: { nodeFrame?: { update?: () => void } } })._nodes;
    nodes?.nodeFrame?.update?.();
  }

  /** The canvas drawn to. */
  get canvas(): HTMLCanvasElement {
    return this.renderer.domElement;
  }

  /**
   * Draw at a size of its own, from part of the view, until `capture(null)`:
   * for exporting a picture or a recording. The canvas keeps its place on
   * the page and shows the frame letterboxed; clicks do not pick items.
   */
  capture(format: CaptureFormat | null): void {
    const style = this.renderer.domElement.style;
    if (format) {
      if (!this.captureFormat) this.screenPixelRatio = this.renderer.getPixelRatio();
      this.captureFormat = { ...format, width: Math.max(1, Math.round(format.width)), height: Math.max(1, Math.round(format.height)) };
      this.renderer.setPixelRatio(1);
      style.objectFit = 'contain';
    } else if (this.captureFormat) {
      this.captureFormat = null;
      this.renderer.setPixelRatio(this.screenPixelRatio);
      this.camera.clearViewOffset();
      style.objectFit = '';
    }
    this.resize();
  }

  /**
   * Draw a frame now and copy it into a 2D canvas, at its top left. The copy
   * has to be made in the same task as the drawing: the browser may clear
   * what the GPU drew once the task ends.
   */
  grab(into: CanvasRenderingContext2D): void {
    this.newNodeFrame();
    this.render();
    into.drawImage(this.renderer.domElement, 0, 0);
  }

  setPose(pose: CameraPose): void {
    this.controls.setPose(pose);
    this.requestRender();
  }

  resize(): void {
    const { container } = this.options;
    const w = Math.max(1, container.clientWidth);
    const h = Math.max(1, container.clientHeight);
    const f = this.captureFormat;
    this.camera.aspect = w / h;
    if (f) {
      // The whole view's frustum, of which the region is drawn into the frame.
      const r = f.region ?? { x: 0, y: 0, width: 1, height: 1 };
      this.renderer.setSize(f.width, f.height, false);
      this.camera.setViewOffset(w, h, r.x * w, r.y * h, r.width * w, r.height * h);
      this.shared.aspect.value = f.width / f.height;
    } else {
      this.renderer.setSize(w, h, false);
      this.camera.updateProjectionMatrix();
      this.shared.aspect.value = w / h;
    }
    this.requestRender();
  }

  // ── teardown ────────────────────────────────────────────────────────────

  private disposeBuild(entry: Entry): void {
    if (entry.instance) {
      entry.root.remove(entry.instance.object);
      entry.instance.dispose();
      entry.instance = null;
    }
    entry.composite?.dispose();
    entry.composite = null;
    for (const r of entry.buildResources) r.dispose();
    entry.buildResources = [];
    entry.buildKey = '';
  }

  /** Keep a replaced source's resources until the build that replaces them is shown. */
  private retireSource(entry: Entry): void {
    if (entry.src) entry.retired.push(...entry.src.resources);
    entry.src = null;
  }

  private disposeRetired(entry: Entry): void {
    for (const r of entry.retired) r.dispose();
    entry.retired = [];
  }

  private removeEntry(entry: Entry): void {
    this.disposeBuild(entry);
    this.retireSource(entry);
    this.disposeRetired(entry);
    this.disposePlayer(entry);
    this.itemsGroup.remove(entry.root);
    this.entries.delete(entry.id);
    if (this.focusedId === entry.id) this.unfocus();
  }

  dispose(): void {
    this.running = false;
    cancelAnimationFrame(this.frameHandle);
    this.unhover();
    this.resizeObserver.disconnect();
    for (const e of [...this.entries.values()]) this.removeEntry(e);
    this.controls.dispose();
    this.audio.dispose();
    this.structure.dispose();
    this.post.dispose();
    this.loader.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
    this.videoHostElement?.remove();
  }
}

/**
 * A texture for a playing video that the frame loop refreshes (see the tick).
 * three's VideoTexture waits for requestVideoFrameCallback, which WebKit
 * does not call for a video that is not on screen, and these never are.
 */
class PlayerTexture extends VideoTexture {
  constructor(video: HTMLVideoElement) {
    super(video);
    const own = this as unknown as { _requestVideoFrameCallbackId: number };
    if (own._requestVideoFrameCallbackId) {
      video.cancelVideoFrameCallback(own._requestVideoFrameCallbackId);
      own._requestVideoFrameCallbackId = 0;
    }
  }
  override update(): void {}
}

const HAVE_METADATA = 1;
const HAVE_CURRENT_DATA = 2;

/**
 * A player of its own for each playing video item: items sharing a file play
 * independently. It sits in the page, two pixels square and all but
 * transparent: WebKit pauses, and stops decoding, muted videos that are not
 * in the page or not in view.
 */
function makePlayer(media: LoadedVideo, host: HTMLElement): VideoPlayer {
  const element = document.createElement('video');
  element.crossOrigin = 'anonymous';
  // Muted, the attribute too (WebKit's autoplay rules read it), and inline, so
  // it may start without a gesture; its sound joins the mixer later.
  element.muted = true;
  element.defaultMuted = true;
  element.setAttribute('muted', '');
  element.playsInline = true;
  element.setAttribute('playsinline', '');
  element.disablePictureInPicture = true;
  element.preload = 'auto';
  element.loop = false;
  Object.assign(element.style, { width: '2px', height: '2px', display: 'block' });
  element.src = media.element.currentSrc || media.element.src;
  host.append(element);
  const texture = new PlayerTexture(element);
  texture.colorSpace = SRGBColorSpace;
  texture.minFilter = LinearFilter;
  texture.magFilter = LinearFilter;
  texture.generateMipmaps = false;
  return { element, texture, playing: false, waiting: false, cued: null, retryAt: 0, uploaded: -1 };
}

/**
 * The item as a style sees it. Items placed out in the shard are built at
 * scale 1 and scaled by their root (see place); those round the core keep
 * their scale, which widens their bands without moving them out.
 */
function styleItem(item: Item, module: StyleModule): Item {
  if (module.spec.anchor === 'core' || item.placement.scale === 1) return item;
  return { ...item, placement: { ...item.placement, scale: 1 } };
}

function labelOf(recipe: Recipe, item: Item | undefined): string {
  if (!item) return 'media';
  return item.label || recipe.assets[item.asset]?.name || item.id;
}

/** Wrap an angle difference into (−π, π]. */
function wrapPi(a: number): number {
  const t = (a + Math.PI) % (Math.PI * 2);
  return (t < 0 ? t + Math.PI * 2 : t) - Math.PI;
}

/** Unit vector for an azimuth (about +y, from +z toward +x) and elevation. */
export function sphere(azimuth: number, elevation: number): Vector3 {
  return new Vector3(Math.cos(elevation) * Math.sin(azimuth), Math.sin(elevation), Math.cos(elevation) * Math.cos(azimuth));
}
