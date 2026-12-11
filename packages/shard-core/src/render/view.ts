/**
 * ShardView: one shard on screen. The static site and the editor both render
 * through this class; nothing here assumes a desktop (pointer events, no
 * hover-only behaviour, no Node APIs).
 *
 * Rendering is on demand. A frame is drawn when the camera moves (or eases
 * after a flick), when the recipe changes, when media finishes loading, or
 * while an item in `loop` playback is visible. With the camera still, the
 * GPU is idle and the shard does not change.
 *
 * Recipe updates are diffed: uniform-only edits (distortion of most styles,
 * camera response, pixelation, tearing, bleed amounts, post, core colour)
 * change uniforms; placement edits move objects; only edits that change
 * generated geometry rebuild an item.
 */
import {
  Color,
  Group,
  PMREMGenerator,
  PerspectiveCamera,
  Raycaster,
  Scene,
  Vector2,
  Vector3,
  WebGPURenderer,
} from 'three/webgpu';
import { uniform } from 'three/tsl';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { type CameraPose, type CameraResponse, createCameraResponse } from '../camera/response';
import { AudioEngine, type Voice } from '../media/audio';
import { type LoadedMedia, MediaLoader, type MediaLoaderOptions } from '../media/loader';
import type { ImageSource } from '../media/source';
import { createRng, itemSeed, mixSeed } from '../random';
import type { Item, Recipe } from '../recipe/schema';
import { resolveParams } from '../styles/specs';
import { styleModule } from '../styles/index';
import type { StyleContext, StyleInstance, StyleModule } from '../styles/types';
import { ItemUniforms } from '../tsl/surface';
import { BleedComposite } from './bleed';
import { OrbitControls } from './orbit';
import { ShardPost } from './post';
import { ShardStructure } from './structure';
import { ShardUniforms } from './uniforms';
import type { V3 } from '../geometry/tubes';

export type Backend = 'webgpu' | 'webgl';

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
}

export interface ShardViewEvents {
  /** An item failed to load or build; the rest of the shard still renders. */
  itemError: { id: string; error: unknown };
  /** Media and items for the current recipe are ready. */
  ready: { recipe: Recipe };
  /** A tap or click on an item (null on empty space). */
  pick: { id: string | null };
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
  failed: boolean;
}

const UP = new Vector3(0, 1, 0);

export class ShardView {
  readonly renderer: WebGPURenderer;
  readonly backend: Backend;
  readonly scene = new Scene();
  readonly camera: PerspectiveCamera;
  readonly shared = new ShardUniforms();
  readonly controls: OrbitControls;
  readonly audio = new AudioEngine();
  readonly loader: MediaLoader;

  private readonly structure: ShardStructure;
  private readonly post: ShardPost;
  private readonly itemsGroup = new Group();
  private readonly entries = new Map<string, Entry>();
  private response: CameraResponse;
  private recipe: Recipe | null = null;
  private selected: string | null = null;
  private dirty = true;
  private running = true;
  private last = performance.now();
  private frameHandle = 0;
  private resizeObserver: ResizeObserver;
  private listeners: { [K in keyof ShardViewEvents]?: Set<Listener<K>> } = {};
  private generation = 0;
  private readonly raycaster = new Raycaster();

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

    // A dim room for glossy surfaces to reflect, so nothing is flatly black
    // where the core's light does not reach.
    const pmrem = new PMREMGenerator(renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();
    this.scene.environmentIntensity = 0.12;

    this.post = new ShardPost(renderer, this.scene, this.camera, this.shared);
    this.loader = new MediaLoader(options.media);
    this.response = createCameraResponse('pose', { minDistance: 1.6, maxDistance: 12 });

    this.controls = new OrbitControls(renderer.domElement);
    this.controls.enabled = options.controls ?? true;
    this.controls.onGesture = () => void this.audio.enable();
    this.controls.onTap = (x, y) => this.emit('pick', { id: this.pick(x, y) });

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

  // ── recipe ───────────────────────────────────────────────────────────────

  get currentRecipe(): Recipe | null {
    return this.recipe;
  }

  /**
   * Show a recipe (or an edited version of the one shown). Resolves when its
   * media is loaded and its items are built.
   */
  async setRecipe(recipe: Recipe): Promise<void> {
    const generation = ++this.generation;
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
    this.controls.setLimits({ minDistance: distance.min, maxDistance: distance.max, inertia: recipe.camera.inertia });
    if (first) {
      this.controls.setPose({ azimuth: recipe.camera.initial.azimuth, elevation: recipe.camera.initial.elevation, distance: distance.initial });
    }
    if (first || previous?.camera.mode !== recipe.camera.mode || previous?.camera.memory !== recipe.camera.memory ||
        previous?.camera.distance.min !== distance.min || previous?.camera.distance.max !== distance.max) {
      this.response = createCameraResponse(recipe.camera.mode, { minDistance: distance.min, maxDistance: distance.max, memory: recipe.camera.memory });
      this.response.reset(this.controls.pose);
    }

    // Load media for every item (cached by URL; failures are per item).
    const loads = await Promise.all(
      recipe.items.map(async (item) => {
        try {
          return { id: item.id, media: await this.loader.load(recipe.assets[item.asset]) };
        } catch (error) {
          return { id: item.id, media: null, error };
        }
      }),
    );
    if (generation !== this.generation) return; // a newer recipe arrived meanwhile

    const keep = new Set(recipe.items.map((i) => i.id));
    for (const [id, entry] of this.entries) if (!keep.has(id)) this.removeEntry(entry);

    // Phase 1: every item's own image (what it bleeds into others).
    for (const { id, media, error } of loads as { id: string; media: LoadedMedia | null; error?: unknown }[]) {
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
        this.disposeBuild(entry);
        this.disposeSource(entry);
        try {
          entry.src = this.makeSource(recipe, entry, key);
          entry.failed = false;
        } catch (e) {
          this.fail(entry, e);
        }
      }
    }

    // Phase 2: build what changed, with bleed composites from phase 1.
    const incoming = new Map<string, { from: Entry; amount: number; index: number }[]>();
    for (const item of recipe.items) {
      const from = this.entries.get(item.id)!;
      item.effects.bleed.forEach((b, index) => {
        const list = incoming.get(b.into) ?? [];
        list.push({ from, amount: b.amount, index });
        incoming.set(b.into, list);
      });
    }
    for (const item of recipe.items) {
      const entry = this.entries.get(item.id)!;
      if (!entry.src) continue;
      const bleeds = (incoming.get(item.id) ?? []).filter((b) => b.from.src && !b.from.failed);
      const key = this.buildKey(recipe, entry, bleeds.map((b) => `${b.from.id}:${b.index}:${b.from.src!.key}`));
      if (key !== entry.buildKey || !entry.instance) {
        this.disposeBuild(entry);
        try {
          this.build(recipe, entry, bleeds.map((b) => ({ source: b.from.src!.source, amount: b.amount, seed: mixSeed(recipe.seed, 'bleed', b.from.id, item.id) })));
          entry.buildKey = key;
        } catch (e) {
          this.fail(entry, e);
        }
      } else if (entry.composite) {
        entry.composite.setAmounts(bleeds.map((b) => b.amount));
      }
      this.place(recipe, entry);
      entry.root.visible = !item.hidden;
    }

    this.updateStructure(recipe);
    this.updateVoices(recipe);
    this.setSelected(this.selected);
    this.requestRender();
    this.emit('ready', { recipe });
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
        failed: false,
      };
      this.entries.set(item.id, entry);
    }
    return entry;
  }

  /** What an item's own image depends on. */
  private sourceKey(recipe: Recipe, item: Item): string {
    return JSON.stringify([item.style, item.params, recipe.assets[item.asset], item.media ?? null, item.reroll, recipe.seed]);
  }

  /** What an item's built object depends on, beyond its source. */
  private buildKey(recipe: Recipe, entry: Entry, bleeds: string[]): string {
    const { item, module } = entry;
    return JSON.stringify([
      entry.src?.key,
      module.rebuildOnDistortion ? item.distortion : null,
      item.placement.scale,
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
    const ctx: StyleContext = {
      recipe,
      item,
      params: resolveParams(item.style, item.params),
      seed,
      rng: createRng(seed),
      shared: this.shared,
      iu: entry.iu,
      media: entry.media!,
      R: recipe.core.radius,
      loopTime: entry.loopTime,
      cache: new Map(),
      track: (r) => (resources.push(r), r),
    };
    return { key, ctx, source: entry.module.source(ctx), resources };
  }

  private build(recipe: Recipe, entry: Entry, inputs: { source: ImageSource; amount: number; seed: number }[]): void {
    const src = entry.src!;
    const resources = entry.buildResources;
    // A fresh view of the context for this build: same cache (so text strips
    // and pages are made once), its own resource list, the current item.
    const ctx: StyleContext = {
      ...src.ctx,
      recipe,
      item: entry.item,
      params: resolveParams(entry.item.style, entry.item.params),
      rng: createRng(src.ctx.seed),
      R: recipe.core.radius,
      track: (r) => (resources.push(r), r),
    };
    let image = src.source;
    if (inputs.length) {
      const composite = new BleedComposite(src.source, inputs, this.shared, entry.iu);
      entry.composite = composite;
      image = { aspect: src.source.aspect, texture: composite.texture, sample: (uv) => composite.sampleNode(uv) };
    }
    const instance = entry.module.create(ctx, image);
    instance.object.userData.itemId = entry.id;
    instance.object.traverse((o) => (o.userData.itemId = entry.id));
    entry.root.add(instance.object);
    entry.instance = instance;
  }

  private fail(entry: Entry, error: unknown): void {
    entry.failed = true;
    this.disposeBuild(entry);
    this.emit('itemError', { id: entry.id, error });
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
    root.updateMatrixWorld(true);
  }

  private updateStructure(recipe: Recipe): void {
    const R = recipe.core.radius;
    const positions = new Map<string, V3>();
    for (const item of recipe.items) {
      if (item.hidden) continue;
      const d = sphere(item.placement.azimuth, item.placement.elevation).multiplyScalar(item.placement.radius * R);
      positions.set(item.id, [d.x, d.y, d.z]);
    }
    const ends = [...positions].map(([id, position]) => ({ id, position }));
    const links = recipe.links
      .filter((l) => positions.has(l.a) && positions.has(l.b))
      .map((l) => ({ a: positions.get(l.a)!, b: positions.get(l.b)!, key: `${l.a}~${l.b}` }));
    this.structure.update(recipe, ends, links);
  }

  private updateVoices(recipe: Recipe): void {
    const voices: Voice[] = [];
    for (const entry of this.entries.values()) {
      const m = entry.media;
      if (!m || m.kind !== 'audio' || !m.buffer || entry.item.hidden) continue;
      const duration = m.duration || 1;
      voices.push({
        id: entry.id,
        buffer: m.buffer,
        volume: entry.item.media?.volume ?? 0.8,
        response: entry.item.cameraResponse,
        offset: createRng(mixSeed(itemSeed(recipe.seed, entry.id, entry.item.reroll), 'clip')).next(),
        loop: entry.item.media?.playback === 'loop',
        span: [(entry.item.media?.start ?? 0) / duration, (entry.item.media?.end ?? duration) / duration],
      });
    }
    this.audio.setVoices(voices);
  }

  // ── selection & picking ─────────────────────────────────────────────────

  setSelected(id: string | null): void {
    this.selected = id;
    for (const e of this.entries.values()) e.iu.selected.value = e.id === id ? 1 : 0;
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
      if (id && this.entries.get(id)?.root.visible) return id;
    }
    return null;
  }

  /** Switch camera response between pose and accumulate without editing the recipe. */
  setMode(mode: 'pose' | 'accumulate'): void {
    const r = this.recipe;
    this.response = createCameraResponse(mode, {
      minDistance: r?.camera.distance.min ?? 1.6,
      maxDistance: r?.camera.distance.max ?? 12,
      memory: r?.camera.memory ?? 1,
    });
    this.response.reset(this.controls.pose);
    this.requestRender();
  }

  get mode(): 'pose' | 'accumulate' {
    return this.response.mode;
  }

  // ── frame loop ──────────────────────────────────────────────────────────

  requestRender(): void {
    this.dirty = true;
  }

  private tick = (now: number): void => {
    if (!this.running) return;
    this.frameHandle = requestAnimationFrame(this.tick);
    const dt = Math.min(0.1, Math.max(0, (now - this.last) / 1000));
    this.last = now;

    const moved = this.controls.update(dt);
    let looping = false;
    for (const e of this.entries.values()) {
      if (e.item.hidden || e.failed) continue;
      if (e.item.media?.playback === 'loop' && e.media && (e.media.kind === 'video' || e.media.kind === 'audio')) {
        e.loopTime.value = ((e.loopTime.value as number) + dt / Math.max(0.1, e.media.duration)) % 1;
        looping = true;
      }
      if (e.instance?.update?.(dt)) looping = true;
    }
    const pose = this.controls.pose;
    const state = this.response.update(pose, dt);
    this.shared.applyResponse(pose, state, dt);

    const pans = new Map<string, number>();
    const right = new Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0);
    for (const e of this.entries.values()) pans.set(e.id, e.root.getWorldPosition(new Vector3()).normalize().dot(right));
    this.audio.update(dt, state.phase, this.shared.sensitivity.value as number, state.angularSpeed, pans);

    if (!(moved || looping || this.dirty || this.shared.settling)) return;
    this.dirty = false;
    const t0 = performance.now();
    this.render(pose);
    this.emit('frame', { pose: { ...pose }, ms: performance.now() - t0 });
  };

  private render(pose: CameraPose): void {
    const { camera, shared } = this;
    const d = pose.distance;
    camera.position.set(
      d * Math.cos(pose.elevation) * Math.sin(pose.azimuth),
      d * Math.sin(pose.elevation),
      d * Math.cos(pose.elevation) * Math.cos(pose.azimuth),
    );
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();

    // Where the core lands on screen, for the lensing and the fringing.
    const c = new Vector3(0, 0, 0).project(camera);
    (shared.coreScreen.value as Vector2).set(c.x * 0.5 + 0.5, c.y * 0.5 + 0.5);
    const R = this.recipe?.core.radius ?? 0.32;
    shared.coreScreenRadius.value = R / (2 * d * Math.tan((camera.fov * Math.PI) / 360));

    for (const e of this.entries.values()) if (e.composite && e.root.visible) e.composite.render(this.renderer);
    this.post.render();
  }

  /** Draw a frame now, whatever has changed: for screenshots and tests. */
  renderNow(): void {
    this.render(this.controls.pose);
  }

  setPose(pose: CameraPose): void {
    this.controls.setPose(pose);
    this.requestRender();
  }

  resize(): void {
    const { container } = this.options;
    const w = Math.max(1, container.clientWidth);
    const h = Math.max(1, container.clientHeight);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.shared.aspect.value = w / h;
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

  private disposeSource(entry: Entry): void {
    for (const r of entry.src?.resources ?? []) r.dispose();
    entry.src = null;
  }

  private removeEntry(entry: Entry): void {
    this.disposeBuild(entry);
    this.disposeSource(entry);
    this.itemsGroup.remove(entry.root);
    this.entries.delete(entry.id);
  }

  dispose(): void {
    this.running = false;
    cancelAnimationFrame(this.frameHandle);
    this.resizeObserver.disconnect();
    for (const e of [...this.entries.values()]) this.removeEntry(e);
    this.controls.dispose();
    this.audio.dispose();
    this.structure.dispose();
    this.post.dispose();
    this.loader.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}

/** Unit vector for an azimuth (about +y, from +z toward +x) and elevation. */
export function sphere(azimuth: number, elevation: number): Vector3 {
  return new Vector3(Math.cos(elevation) * Math.sin(azimuth), Math.sin(elevation), Math.cos(elevation) * Math.cos(azimuth));
}
