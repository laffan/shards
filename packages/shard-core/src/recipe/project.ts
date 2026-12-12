/**
 * The files around recipes in a project: `shards/index.json`, which lists the
 * shards in order, and `shards.project.json`, the project's own settings.
 */
import { z } from 'zod';
import { Id } from './schema';

export const INDEX_SCHEMA = 'shards.index/1';

/** A place on the network map, in map units (neighbouring shards sit about one apart). */
export const MapPoint = z.object({ x: z.number(), y: z.number() });
export type MapPoint = z.infer<typeof MapPoint>;

export const IndexEntry = z.object({
  id: Id,
  title: z.string().default(''),
  /** Recipe path relative to `shards/index.json`; defaults to `<id>/recipe.json`. */
  path: z.string().optional(),
  /** Where the shard sits on the network map; placed automatically when left out. */
  at: MapPoint.optional(),
});
export type IndexEntry = z.infer<typeof IndexEntry>;

export const ShardIndex = z.object({
  schema: z.literal(INDEX_SCHEMA),
  /** The shard the site opens first; defaults to the first listed. */
  default: Id.optional(),
  shards: z.array(IndexEntry),
});
export type ShardIndex = z.infer<typeof ShardIndex>;

export function parseIndex(json: unknown): ShardIndex {
  return ShardIndex.parse(json);
}

export function recipePath(entry: IndexEntry): string {
  return entry.path ?? `${entry.id}/recipe.json`;
}

export const PROJECT_SCHEMA = 'shards.project/1';

export const ProjectFile = z.object({
  schema: z.literal(PROJECT_SCHEMA),
  name: z.string(),
  /** Free-form editor state (open shard, panel sizes); ignored by the site. */
  editor: z.record(z.string(), z.unknown()).default({}),
});
export type ProjectFile = z.infer<typeof ProjectFile>;
