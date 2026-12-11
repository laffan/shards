import type { Object3D } from 'three/webgpu';
import type { LoadedMedia } from '../media/loader';
import type { ImageSource } from '../media/source';
import type { Rng } from '../random';
import type { Item, ParamValue, Recipe } from '../recipe/schema';
import type { ShardUniforms, TSLNode } from '../render/uniforms';
import type { ItemUniforms } from '../tsl/surface';
import type { StyleSpec } from './specs';

export interface StyleContext {
  recipe: Recipe;
  item: Item;
  /** Resolved against the style's spec: defaults filled, clamped. */
  params: Record<string, ParamValue>;
  /** This item's seed (shard seed × item id × reroll). */
  seed: number;
  rng: Rng;
  shared: ShardUniforms;
  iu: ItemUniforms;
  media: LoadedMedia;
  /** Core radius in world units: the shard's unit of length. */
  R: number;
  /** 0..1, advanced by the view only for `loop` playback. */
  loopTime: TSLNode;
  /** Per-build memo shared by `source` and `create` (e.g. a text strip both need). */
  cache: Map<string, unknown>;
  /** Register something the view disposes when the item is rebuilt or removed. */
  track<T extends { dispose(): void }>(resource: T): T;
}

/** Compute once per build: `source` and `create` share the result. */
export function memo<T>(ctx: StyleContext, key: string, make: () => T): T {
  if (!ctx.cache.has(key)) ctx.cache.set(key, make());
  return ctx.cache.get(key) as T;
}

export interface StyleInstance {
  object: Object3D;
  /** Return true if the style needs another frame (for `loop` playback). */
  update?(dt: number): boolean;
  dispose(): void;
}

export interface StyleModule {
  spec: StyleSpec;
  /**
   * Where the view puts the object:
   * - 'item': at the item's placement point, turned by its facing;
   * - 'core': centred on the core, its local z axis turned toward the
   *   placement direction (rings, knots and crowns that circle the core).
   */
  anchor: 'item' | 'core';
  /** Whether `distortion` changes generated geometry (else it is a uniform only). */
  rebuildOnDistortion: boolean;
  /**
   * The item's own image, before any bleed: what it looks like when it bleeds
   * into another item, and what a bleed composite starts from.
   */
  source(ctx: StyleContext): ImageSource;
  /** Build the item. `image` is `source(ctx)`, or the bleed composite when something bleeds into it. */
  create(ctx: StyleContext, image: ImageSource): StyleInstance;
}

/** Radius of a core-centred style's circle, in world units, from the item's placement radius. */
export const orbitRadius = (ctx: StyleContext): number => ctx.R * (ctx.item.placement.radius + 0.6);

export const num = (v: ParamValue | undefined, d = 0): number => (typeof v === 'number' ? v : d);
export const str = (v: ParamValue | undefined, d = ''): string => (typeof v === 'string' ? v : d);
