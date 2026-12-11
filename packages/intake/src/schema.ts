/**
 * What intake learns about one library file, and the graph that connects them.
 *
 * An `Analysis` is saved per file as `library/analysis/<hash16>.json` and is
 * keyed by the file's content hash, so the same photo dropped into two shards
 * is analysed once. The `Graph` (`library/graph.json`) connects analyses
 * across the whole project, which is what later lets shards form networks.
 *
 * Every field the AI step fills is optional or defaults to empty: an analysis
 * made offline (local palette, hashed embedding, guessed names) is still a
 * valid analysis, and a later AI pass only adds to it.
 */
import { MediaKind } from '@shards/core/recipe';
import { z } from 'zod';

export const ANALYSIS_SCHEMA = 'shards.analysis/1' as const;
export const GRAPH_SCHEMA = 'shards.graph/1' as const;

const Unit = z.number().min(0).max(1);
export const Hex = z.string().regex(/^#[0-9a-f]{6}$/, 'a colour is #rrggbb, lower case');
/** sha256 of the file's bytes, 64 lower-case hex digits. */
export const Hash = z.string().regex(/^[0-9a-f]{64}$/, 'a content hash is 64 hex digits');

export const ENTITY_TYPES = ['person', 'place', 'object', 'organization', 'event', 'date', 'concept', 'other'] as const;
export const EntityType = z.enum(ENTITY_TYPES);
export type EntityType = z.infer<typeof EntityType>;

/** Something named or shown: a person, a place, an object, a date. */
export const Entity = z.object({
  name: z.string().min(1),
  type: EntityType.default('other'),
  /** How central it is to the item, 0–1. */
  salience: Unit.default(0.5),
  /** Seconds into the media where it appears or is mentioned (empty when the item has no timeline). */
  at: z.array(z.number().nonnegative()).default([]),
});
export type Entity = z.infer<typeof Entity>;

/** One colour of the item's palette and how much of the item it covers. */
export const Swatch = z.object({
  color: Hex,
  weight: Unit,
  name: z.string().optional(),
});
export type Swatch = z.infer<typeof Swatch>;

/** Affect on two axes, plus a few words for it. */
export const Mood = z.object({
  /** Unpleasant (-1) to pleasant (1). */
  valence: z.number().min(-1).max(1),
  /** Calm (0) to intense (1). */
  arousal: Unit,
  tags: z.array(z.string()).default([]),
});
export type Mood = z.infer<typeof Mood>;

/** A notable moment in time-based media (the brief's "timestamps"). */
export const Moment = z.object({
  at: z.number().nonnegative(),
  end: z.number().nonnegative().optional(),
  label: z.string(),
});
export type Moment = z.infer<typeof Moment>;

export const Segment = z.object({
  start: z.number().nonnegative(),
  end: z.number().nonnegative(),
  text: z.string(),
});
export type Segment = z.infer<typeof Segment>;

export const Transcript = z.object({
  /** Which model made it, e.g. `openai/whisper-1` or `local/whisper.cpp`. */
  model: z.string(),
  language: z.string().optional(),
  text: z.string(),
  segments: z.array(Segment).default([]),
  /** Whether segment times came from the model (true) or were spread evenly (false). */
  timed: z.boolean().default(false),
});
export type Transcript = z.infer<typeof Transcript>;

export const Embedding = z.object({
  /** e.g. `openai/text-embedding-3-small` or `local/hashed-256`. Only equal models are compared. */
  model: z.string(),
  dims: z.number().int().positive(),
  vector: z.array(z.number()),
}).refine((e) => e.vector.length === e.dims, 'vector length must equal dims');
export type Embedding = z.infer<typeof Embedding>;

/** Faces seen, without identities: a count and notes on expression and position. */
export const Faces = z.object({
  count: z.number().int().nonnegative(),
  notes: z.array(z.string()).default([]),
});
export type Faces = z.infer<typeof Faces>;

/** One step of the analysis, for the console and the spend ledger. */
export const Step = z.object({
  step: z.string(),
  /** `local` for work done on this machine. */
  provider: z.string(),
  model: z.string().optional(),
  ok: z.boolean(),
  error: z.string().optional(),
  costUsd: z.number().nonnegative().optional(),
  ms: z.number().nonnegative().optional(),
});
export type Step = z.infer<typeof Step>;

export const Analysis = z.object({
  schema: z.literal(ANALYSIS_SCHEMA),
  hash: Hash,
  kind: MediaKind,
  /** The file's original name, a useful hint to the model. */
  name: z.string().optional(),
  /** Measured sizes: characters of a text, seconds of audio or video, pixels of an image. */
  stats: z
    .object({
      chars: z.number().int().nonnegative(),
      duration: z.number().nonnegative(),
      width: z.number().int().positive(),
      height: z.number().int().positive(),
    })
    .partial()
    .default({}),
  summary: z.string().default(''),
  entities: z.array(Entity).default([]),
  palette: z.array(Swatch).default([]),
  mood: Mood.optional(),
  themes: z.array(z.string()).default([]),
  timestamps: z.array(Moment).default([]),
  faces: Faces.optional(),
  transcript: Transcript.optional(),
  embedding: Embedding.optional(),
  steps: z.array(Step).default([]),
  /** ISO time of the last change. */
  updatedAt: z.string(),
});
export type Analysis = z.infer<typeof Analysis>;
export type AnalysisInput = z.input<typeof Analysis>;

export function parseAnalysis(json: unknown): Analysis {
  return Analysis.parse(json);
}

/** How much each signal counts toward an edge's weight. Renormalised over the signals both ends have. */
export const SignalWeights = z.object({
  entities: z.number().nonnegative().default(0.35),
  embedding: z.number().nonnegative().default(0.35),
  palette: z.number().nonnegative().default(0.15),
  mood: z.number().nonnegative().default(0.15),
});
export type SignalWeights = z.infer<typeof SignalWeights>;
export const SIGNALS = ['entities', 'embedding', 'palette', 'mood'] as const;
export type Signal = (typeof SIGNALS)[number];

export const GraphEdge = z.object({
  /** Content hashes, `a < b`. */
  a: Hash,
  b: Hash,
  weight: Unit,
  /** Each signal's similarity, 0–1, where both ends had that signal. */
  signals: z.object({
    entities: Unit.optional(),
    embedding: Unit.optional(),
    palette: Unit.optional(),
    mood: Unit.optional(),
  }),
  /** Entity names both ends share, most salient first. */
  shared: z.array(z.string()).default([]),
});
export type GraphEdge = z.infer<typeof GraphEdge>;

export const Graph = z.object({
  schema: z.literal(GRAPH_SCHEMA),
  weights: SignalWeights.default(SignalWeights.parse({})),
  nodes: z.array(z.object({ hash: Hash, kind: MediaKind })).default([]),
  edges: z.array(GraphEdge).default([]),
});
export type Graph = z.infer<typeof Graph>;

export function parseGraph(json: unknown): Graph {
  return Graph.parse(json);
}
