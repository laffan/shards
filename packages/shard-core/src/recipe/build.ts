/**
 * Small, pure helpers for making and changing recipes. The editor uses these
 * so every change goes through the schema; nothing here touches geometry.
 */
import { createRng, freshSeed, mixSeed } from '../random';
import { defaultStyle, styleSpec } from '../styles/specs';
import {
  type AssetRef,
  type Item,
  type MediaKind,
  type Placement,
  type Recipe,
  RECIPE_SCHEMA,
  parseRecipe,
} from './schema';

export function newRecipe(id: string, title = 'Untitled shard', seed = freshSeed()): Recipe {
  return parseRecipe({ schema: RECIPE_SCHEMA, id, title, seed });
}

/** A short id that is stable for a given (seed, salt) and unlikely to collide. */
export function makeId(prefix: string, seed: number, salt: string | number): string {
  return `${prefix}${mixSeed(seed, salt).toString(36).padStart(7, '0').slice(0, 7)}`;
}

const EXT_KIND: Record<string, MediaKind> = {
  txt: 'text',
  md: 'text',
  markdown: 'text',
  rtf: 'text',
  jpg: 'photo',
  jpeg: 'photo',
  png: 'photo',
  webp: 'photo',
  gif: 'photo',
  avif: 'photo',
  heic: 'photo',
  mp4: 'video',
  m4v: 'video',
  mov: 'video',
  webm: 'video',
  mp3: 'audio',
  wav: 'audio',
  m4a: 'audio',
  aac: 'audio',
  ogg: 'audio',
  flac: 'audio',
  glb: 'model',
  gltf: 'model',
  fbx: 'model',
};

/** Which kind of media a file is, from its name (and MIME type when given). */
export function kindOfFile(name: string, mime = ''): MediaKind | null {
  const ext = name.toLowerCase().split('.').pop() ?? '';
  if (EXT_KIND[ext]) return EXT_KIND[ext];
  if (mime.startsWith('image/')) return 'photo';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('text/')) return 'text';
  if (mime.startsWith('model/')) return 'model';
  return null;
}

export interface AddItemOptions {
  id?: string;
  style?: string;
  placement?: Partial<Placement>;
  label?: string;
}

/**
 * Add an asset (if new) and an item presenting it. The item arrives in its
 * kind's default style with a seeded placement; the intake layout step usually
 * replaces the placement with one from the connection graph.
 */
export function addItem(recipe: Recipe, assetId: string, asset: AssetRef, options: AddItemOptions = {}): Recipe {
  const index = recipe.items.length;
  const id = options.id ?? uniqueItemId(recipe, assetId);
  const style = options.style ?? defaultStyle(asset.kind);
  if (!styleSpec(style)?.id.startsWith(`${asset.kind}.`)) {
    throw new Error(`${style} cannot present a ${asset.kind}`);
  }
  const rng = createRng(mixSeed(recipe.seed, 'arrive', id));
  // Golden-angle spiral, jittered: a reasonable spread until the layout runs.
  const golden = Math.PI * (3 - Math.sqrt(5));
  const placement: Placement = {
    azimuth: index * golden + rng.range(-0.3, 0.3),
    elevation: rng.range(-0.75, 0.75),
    radius: rng.range(2.1, 3.0),
    spin: rng.range(-Math.PI, Math.PI),
    tilt: rng.range(-0.35, 0.35),
    scale: 1,
    facing: 'outward',
    ...options.placement,
  };
  const item: Item = {
    id,
    asset: assetId,
    style,
    label: options.label,
    reroll: 0,
    placement,
    distortion: 0.35,
    cameraResponse: 0.5,
    effects: { bleed: [], pixelate: 0, tear: 0 },
    params: {},
    media: asset.kind === 'video' || asset.kind === 'audio' ? { playback: 'intermittent', volume: 0.8, start: 0, interval: 14, length: 6 } : undefined,
    hidden: false,
  };
  return parseRecipe({
    ...recipe,
    assets: { ...recipe.assets, [assetId]: asset },
    items: [...recipe.items, item],
  });
}

function uniqueItemId(recipe: Recipe, assetId: string): string {
  const taken = new Set(recipe.items.map((i) => i.id));
  for (let n = 0; ; n++) {
    const id = makeId('it', recipe.seed, `${assetId}:${n}`);
    if (!taken.has(id)) return id;
  }
}

/** Remove an item, and every bleed and link that names it. Unused assets go too. */
export function removeItem(recipe: Recipe, itemId: string): Recipe {
  const items = recipe.items
    .filter((i) => i.id !== itemId)
    .map((i) => ({ ...i, effects: { ...i.effects, bleed: i.effects.bleed.filter((b) => b.into !== itemId) } }));
  const used = new Set(items.map((i) => i.asset));
  const assets = Object.fromEntries(Object.entries(recipe.assets).filter(([k]) => used.has(k)));
  const links = recipe.links.filter((l) => l.a !== itemId && l.b !== itemId);
  return parseRecipe({ ...recipe, items, assets, links });
}

/** Replace one item with a patched copy, validated. */
export function updateItem(recipe: Recipe, itemId: string, patch: (item: Item) => Item): Recipe {
  return parseRecipe({ ...recipe, items: recipe.items.map((i) => (i.id === itemId ? patch(i) : i)) });
}

/** A canonical JSON string: stable key order, so git diffs show only real changes. */
export function serializeRecipe(recipe: Recipe): string {
  return `${JSON.stringify(sortKeys(recipe), null, 2)}\n`;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const head = ['schema', 'id', 'title', 'description', 'seed'];
    const keys = Object.keys(obj).sort((a, b) => {
      const ia = head.indexOf(a);
      const ib = head.indexOf(b);
      if (ia >= 0 || ib >= 0) return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      return a.localeCompare(b);
    });
    const out: Record<string, unknown> = {};
    for (const k of keys) if (obj[k] !== undefined) out[k] = sortKeys(obj[k]);
    return out;
  }
  return value;
}
