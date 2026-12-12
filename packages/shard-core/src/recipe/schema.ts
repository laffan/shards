/**
 * The shard recipe: the one file a shard is saved as, beside its asset files.
 *
 * A recipe holds parameters, never geometry. Everything procedural (where a
 * photo tears, how a thorn curls, which way a string knots) is generated from
 * `seed` and each item's `id` by the runtime, so editing a shard changes
 * numbers here and the same numbers always rebuild the same shard.
 *
 * The full reference, with every field's meaning and range, is
 * `docs/recipe-schema.md`. Keep the two in step: `test/schema-docs.test.ts`
 * fails when a field or a style is missing from the document.
 */
import { z } from 'zod';

export const RECIPE_SCHEMA = 'shards.recipe/1' as const;

const TAU = Math.PI * 2;

/** 0..1, the range of every slider-like amount. */
export const Unit = z.number().min(0).max(1);
export const Color = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'a color is #rrggbb');
export const Id = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, 'ids are letters, digits, - and _, at most 64 characters');

export const MEDIA_KINDS = ['text', 'photo', 'video', 'audio', 'model'] as const;
export const MediaKind = z.enum(MEDIA_KINDS);
export type MediaKind = z.infer<typeof MediaKind>;

/**
 * One asset file (or, for short text, the text itself). `path` is resolved
 * against the recipe's own URL, so a shard directory can be moved with its
 * library without rewriting anything.
 */
export const AssetRef = z
  .object({
    kind: MediaKind,
    path: z.string().min(1).optional(),
    text: z.string().optional(),
    mime: z.string().optional(),
    name: z.string().optional(),
    /** Content hash (sha256, hex) of the file, when it came from the library. */
    hash: z.string().optional(),
    meta: z
      .object({
        width: z.number().positive().optional(),
        height: z.number().positive().optional(),
        duration: z.number().nonnegative().optional(),
        /** For models: the file's format, since a path may not say. */
        format: z.enum(['glb', 'gltf', 'fbx']).optional(),
      })
      .partial()
      .default({}),
  })
  .refine((a) => a.path !== undefined || (a.kind === 'text' && a.text !== undefined), {
    message: 'an asset needs a path, or (for text) inline text',
  });
export type AssetRef = z.infer<typeof AssetRef>;

/**
 * Where an item sits around the core, in spherical coordinates about the
 * core's centre. Radius is in core radii, so a shard scales as one piece.
 */
export const Placement = z.object({
  azimuth: z.number().default(0),
  elevation: z.number().min(-Math.PI / 2).max(Math.PI / 2).default(0),
  radius: z.number().positive().max(12).default(1.6),
  /** Rotation about the radial axis. */
  spin: z.number().default(0),
  /** Lean away from facing the core, about the tangent axis. */
  tilt: z.number().min(-Math.PI).max(Math.PI).default(0),
  scale: z.number().positive().max(20).default(1),
  /** What the item's front faces. */
  facing: z.enum(['core', 'outward', 'tangent']).default('outward'),
});
export type Placement = z.infer<typeof Placement>;

/** This item's image leaking into another item's surface (pre-pass tier). */
export const Bleed = z.object({
  into: Id,
  amount: Unit,
});
export type Bleed = z.infer<typeof Bleed>;

/** Per-material effects shared by every style. */
export const Effects = z.object({
  bleed: z.array(Bleed).max(8).default([]),
  /** Item-level pixelation (never a post-process). */
  pixelate: Unit.default(0),
  /** Seeded tears through the surface that open with camera movement. */
  tear: Unit.default(0),
});
export type Effects = z.infer<typeof Effects>;

export const PLAYBACK_MODES = ['intermittent', 'scrub', 'loop'] as const;
export type Playback = (typeof PLAYBACK_MODES)[number];

/** Time-based media. */
export const MediaSettings = z.object({
  /**
   * `intermittent` (default): plays a passage now and then, on a seeded
   * schedule, and rests between; while resting, a video shows the frame the
   * camera picks. `scrub`: the frame (or audio position) is a function of the
   * camera alone, so the item changes only when the camera moves. `loop`:
   * plays all the time.
   */
  playback: z.enum(PLAYBACK_MODES).default('intermittent'),
  volume: Unit.default(0.8),
  /** Seconds into the file where the usable span starts and ends. */
  start: z.number().nonnegative().default(0),
  end: z.number().positive().optional(),
  /** Intermittent playback: average seconds between passages. */
  interval: z.number().min(2).max(300).default(14),
  /** Intermittent playback: average length of a passage, seconds. */
  length: z.number().min(1).max(120).default(6),
});
export type MediaSettings = z.infer<typeof MediaSettings>;

export const ParamValue = z.union([z.number(), z.string(), z.boolean()]);
export type ParamValue = z.infer<typeof ParamValue>;

/** How an item's media plays when its recipe does not say. */
export function playbackOf(item: { media?: { playback?: Playback } }): Playback {
  return item.media?.playback ?? 'intermittent';
}

export const Item = z.object({
  id: Id,
  /** Key into `assets`. */
  asset: Id,
  /** A presentation style id such as `photo.torn`; see `styles/`. */
  style: z.string().regex(/^(text|photo|video|audio|model)\.[a-z][a-z0-9-]*$/),
  label: z.string().optional(),
  /** Bump to regenerate only this item's procedural detail. */
  reroll: z.number().int().nonnegative().default(0),
  placement: Placement.default(Placement.parse({})),
  /** How distorted or fragmented the item is, in its style's own terms. */
  distortion: Unit.default(0.35),
  /** How much the item changes as the camera orbits (scales the camera uniforms). */
  cameraResponse: Unit.default(0.5),
  effects: Effects.default(Effects.parse({})),
  /** Style-specific parameters; unknown keys are kept, values are clamped by the style. */
  params: z.record(z.string(), ParamValue).default({}),
  media: MediaSettings.optional(),
  hidden: z.boolean().default(false),
});
export type Item = z.infer<typeof Item>;
export type ItemInput = z.input<typeof Item>;

/** Two items tied together: a strand between them and coupled distortion. */
export const Link = z.object({
  a: Id,
  b: Id,
  strength: Unit,
});
export type Link = z.infer<typeof Link>;

/** One extra colored light in the core, beside its own. */
export const CoreLight = z.object({
  color: Color,
  /** Relative to the core's own light (1 is as bright). */
  intensity: z.number().min(0).max(4).default(1),
  /** How far from the centre it sits, in core radii; it drifts round the core. */
  distance: z.number().min(0).max(6).default(1.4),
});
export type CoreLight = z.infer<typeof CoreLight>;

export const Core = z.object({
  /** World units; everything else in the shard is measured in core radii. */
  radius: z.number().positive().max(4).default(0.32),
  color: Color.default('#ffd2a1'),
  /** Brightness of the light the core emits (drives bloom). */
  intensity: z.number().min(0).max(40).default(6),
  /** Extra colored lights, at most six; the corona takes on their colors. */
  lights: z.array(CoreLight).max(6).default([]),
  /** How empty the centre reads: 0 a solid glow, 1 a black hole ringed with light. */
  void: Unit.default(0.82),
  /** How strongly the core bends what is seen through it. */
  lensing: Unit.default(0.45),
  /** How strongly items are drawn and stretched toward the core. */
  pull: Unit.default(0.4),
});
export type Core = z.infer<typeof Core>;

/**
 * A whole number kept within [min, max]. Older recipes allowed more strands
 * and thorns: their values are brought into range rather than refused.
 */
const clampedInt = (min: number, max: number) => z.number().transform((v) => Math.round(Math.min(max, Math.max(min, v))));

/** Most strands, and most thorns, a shard has. */
export const MAX_STRANDS = 40;
export const MAX_THORNS = 40;

export const Thorns = z.object({
  /** A few by default. */
  count: clampedInt(0, MAX_THORNS).default(5),
  /** In core radii. */
  length: z
    .tuple([z.number().positive(), z.number().positive()])
    .default([1.2, 4.2])
    .refine(([a, b]) => a <= b, 'length is [shortest, longest]'),
  /** In core radii, at the base. */
  thickness: z.number().positive().max(1).default(0.07),
  curl: Unit.default(0.45),
  /** How many thorns end in hooked barbs. */
  barbs: Unit.default(0.35),
  roughness: Unit.default(0.28),
  color: Color.default('#1a1412'),
  /** Long fine threads that weave round the whole shard, through its items. */
  strands: clampedInt(0, MAX_STRANDS).default(5),
  strandColor: Color.default('#a08f78'),
  /** How far strands take on the colors of the photos and videos they pass through, 0..1. */
  strandTint: Unit.default(0.6),
});
export type Thorns = z.infer<typeof Thorns>;

export const Atmosphere = z.object({
  background: Color.default('#000000'),
  /** Motes suspended around the shard, lit by the core. */
  dust: Unit.default(0.35),
  haze: Unit.default(0.2),
  /** Strength of the dim studio environment the glossy surfaces reflect. */
  reflections: Unit.default(0.35),
  /**
   * Motion of its own: strands sway, dust floats, colored lights circle.
   * 0 holds everything still, so the shard changes only with the camera.
   */
  drift: Unit.default(0.5),
});
export type Atmosphere = z.infer<typeof Atmosphere>;

export const CameraSettings = z.object({
  /**
   * `pose`: the shard is a pure function of where the camera is, so returning
   * to a view returns to the same shard. `accumulate`: change builds up as the
   * camera travels and does not come back.
   */
  mode: z.enum(['pose', 'accumulate']).default('pose'),
  /** Global multiplier on every item's camera response. */
  sensitivity: z.number().min(0).max(4).default(1),
  fov: z.number().min(10).max(100).default(38),
  distance: z
    .object({
      initial: z.number().positive().default(4.6),
      min: z.number().positive().default(1.6),
      max: z.number().positive().default(12),
    })
    .default({ initial: 4.6, min: 1.6, max: 12 }),
  initial: z
    .object({
      azimuth: z.number().default(0.5),
      elevation: z.number().min(-1.5).max(1.5).default(0.18),
    })
    .default({ azimuth: 0.5, elevation: 0.18 }),
  /** How long a drag keeps turning after release (0 stops dead). */
  inertia: Unit.default(0.55),
  /**
   * How fast the shard turns on its own once no one has touched it for a few
   * seconds (0 never). At 1 it goes round in about a minute.
   */
  autoRotate: Unit.default(0.3),
  /** Accumulate mode: fraction of accumulated change kept per radian travelled (1 keeps all). */
  memory: Unit.default(1),
});
export type CameraSettings = z.infer<typeof CameraSettings>;

export const Post = z.object({
  bloom: z
    .object({
      strength: z.number().min(0).max(4).default(0.9),
      radius: Unit.default(0.55),
      threshold: z.number().min(0).max(4).default(0.6),
    })
    .default({ strength: 0.9, radius: 0.55, threshold: 0.6 }),
  dof: z
    .object({
      enabled: z.boolean().default(true),
      /** World units beyond the core's centre where focus sits (negative: nearer). */
      focusOffset: z.number().min(-10).max(10).default(0),
      /** Distance either side of focus that stays sharp, world units. */
      range: z.number().positive().max(20).default(2.4),
      bokeh: z.number().min(0).max(8).default(1.6),
    })
    .default({ enabled: true, focusOffset: 0, range: 2.4, bokeh: 1.6 }),
  grain: Unit.default(0.18),
  vignette: Unit.default(0.45),
  /** Chromatic fringing; scaled up while the camera turns. */
  chromatic: Unit.default(0.25),
  exposure: z.number().min(0.05).max(8).default(1),
  toneMapping: z.enum(['agx', 'aces', 'neutral']).default('agx'),
});
export type Post = z.infer<typeof Post>;

export const Recipe = z
  .object({
    schema: z.literal(RECIPE_SCHEMA),
    id: Id,
    title: z.string().default('Untitled shard'),
    description: z.string().optional(),
    /** Unsigned 32-bit integer; the root of every procedural choice. */
    seed: z.number().int().min(0).max(0xffffffff),
    core: Core.default(Core.parse({})),
    thorns: Thorns.default(Thorns.parse({})),
    atmosphere: Atmosphere.default(Atmosphere.parse({})),
    camera: CameraSettings.default(CameraSettings.parse({})),
    post: Post.default(Post.parse({})),
    assets: z.record(Id, AssetRef).default({}),
    items: z.array(Item).max(256).default([]),
    links: z.array(Link).max(1024).default([]),
    /** Free-form data for tools (the editor's notes, provenance). Ignored by the runtime. */
    extra: z.record(z.string(), z.unknown()).optional(),
  })
  .superRefine((recipe, ctx) => {
    const itemIds = new Set<string>();
    recipe.items.forEach((item, i) => {
      if (itemIds.has(item.id)) {
        ctx.addIssue({ code: 'custom', path: ['items', i, 'id'], message: `duplicate item id ${item.id}` });
      }
      itemIds.add(item.id);
      const asset = recipe.assets[item.asset];
      if (!asset) {
        ctx.addIssue({ code: 'custom', path: ['items', i, 'asset'], message: `no asset ${item.asset}` });
      } else if (!item.style.startsWith(`${asset.kind}.`)) {
        ctx.addIssue({
          code: 'custom',
          path: ['items', i, 'style'],
          message: `style ${item.style} cannot present a ${asset.kind} asset`,
        });
      }
    });
    recipe.items.forEach((item, i) => {
      item.effects.bleed.forEach((b, j) => {
        if (!itemIds.has(b.into) || b.into === item.id) {
          ctx.addIssue({
            code: 'custom',
            path: ['items', i, 'effects', 'bleed', j, 'into'],
            message: `bleed target ${b.into} is not another item in this shard`,
          });
        }
      });
    });
    recipe.links.forEach((l, i) => {
      if (!itemIds.has(l.a) || !itemIds.has(l.b) || l.a === l.b) {
        ctx.addIssue({ code: 'custom', path: ['links', i], message: `link ${l.a}–${l.b} needs two items in this shard` });
      }
    });
    const d = recipe.camera.distance;
    if (!(d.min <= d.initial && d.initial <= d.max)) {
      ctx.addIssue({ code: 'custom', path: ['camera', 'distance'], message: 'distance needs min ≤ initial ≤ max' });
    }
  });

export type Recipe = z.infer<typeof Recipe>;
export type RecipeInput = z.input<typeof Recipe>;

export class RecipeError extends Error {
  constructor(
    message: string,
    readonly issues: { path: string; message: string }[],
  ) {
    super(message);
    this.name = 'RecipeError';
  }
}

/** Validate and fill defaults. Throws a `RecipeError` listing every problem. */
export function parseRecipe(input: unknown): Recipe {
  const result = Recipe.safeParse(migrateRecipe(input));
  if (!result.success) {
    const issues = result.error.issues.map((issue) => ({
      path: issue.path.map(String).join('.') || '(recipe)',
      message: issue.message,
    }));
    throw new RecipeError(
      `The shard recipe is not valid:\n${issues.map((i) => `  ${i.path}: ${i.message}`).join('\n')}`,
      issues,
    );
  }
  return result.data;
}

/** Like `parseRecipe`, but answers the problems instead of throwing. */
export function checkRecipe(input: unknown): { ok: true; recipe: Recipe } | { ok: false; error: RecipeError } {
  try {
    return { ok: true, recipe: parseRecipe(input) };
  } catch (e) {
    if (e instanceof RecipeError) return { ok: false, error: e };
    throw e;
  }
}

/**
 * Bring an older recipe up to the current schema. There is only one version
 * so far; this is where later versions convert, so files never need editing
 * by hand.
 */
export function migrateRecipe(input: unknown): unknown {
  return input;
}

/** Wrap an angle into [0, 2π). */
export function wrapAngle(a: number): number {
  const r = a % TAU;
  return r < 0 ? r + TAU : r;
}
