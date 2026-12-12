/**
 * The shard network: where each shard sits on the map, and the loose strands
 * between them.
 *
 * Places come from `shards/index.json` (an entry's `at`). A shard without one
 * is put in the nearest free spot on a spiral round the others, the same way
 * every time. The strands are derived from the places and never saved: enough
 * of them to join every shard (a minimum spanning tree), each shard's nearest
 * neighbour, and its second nearest when that is nearly as close. Ten shards
 * get a dozen or so strands: a loose web, not a mesh.
 */
import type { IndexEntry, MapPoint, ShardIndex } from '../recipe/project';
import { hashString } from '../random';

export interface NetworkNode {
  id: string;
  title: string;
  x: number;
  y: number;
  /** Whether the place is saved in the index (else it was worked out). */
  placed: boolean;
}

export interface NetworkLink {
  a: string;
  b: string;
  /** Map units. */
  length: number;
  /** 0–1: shorter strands, relative to the rest, are stronger. */
  strength: number;
  /** For the strand's own curve and dust. */
  seed: number;
}

export interface ShardNetwork {
  nodes: NetworkNode[];
  links: NetworkLink[];
}

const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));
/** The closest an unplaced shard is put to another. */
const MIN_GAP = 0.8;
/** A second neighbour is joined too when it is at most this much further than the first. */
const SECOND_NEIGHBOUR = 1.3;

/** Every shard's place: its own where saved, else a free spot near the others. */
export function placeShards(entries: readonly IndexEntry[]): NetworkNode[] {
  const taken: MapPoint[] = entries.flatMap((e) => (e.at ? [e.at] : []));
  const cx = taken.length ? taken.reduce((s, p) => s + p.x, 0) / taken.length : 0;
  const cy = taken.length ? taken.reduce((s, p) => s + p.y, 0) / taken.length : 0;
  let k = 0;
  return entries.map((e) => {
    if (e.at) return { id: e.id, title: e.title, x: e.at.x, y: e.at.y, placed: true };
    for (; ; k++) {
      const r = 0.62 * Math.sqrt(k);
      const p = { x: cx + r * Math.cos(k * GOLDEN_ANGLE), y: cy + r * Math.sin(k * GOLDEN_ANGLE) };
      if (taken.every((q) => Math.hypot(q.x - p.x, q.y - p.y) >= MIN_GAP)) {
        taken.push(p);
        k++;
        return { id: e.id, title: e.title, x: round(p.x), y: round(p.y), placed: false };
      }
    }
  });
}

/** The strands between shards at these places. */
export function linkShards(nodes: readonly Pick<NetworkNode, 'id' | 'x' | 'y'>[]): NetworkLink[] {
  const n = nodes.length;
  if (n < 2) return [];
  const d = (i: number, j: number) => Math.hypot(nodes[i].x - nodes[j].x, nodes[i].y - nodes[j].y);
  const pairs = new Set<string>();
  const add = (i: number, j: number) => pairs.add(i < j ? `${i} ${j}` : `${j} ${i}`);

  // Prim's minimum spanning tree: every shard reachable from every other.
  const inTree = new Array<boolean>(n).fill(false);
  const best = new Array<number>(n).fill(Infinity);
  const from = new Array<number>(n).fill(-1);
  best[0] = 0;
  for (let step = 0; step < n; step++) {
    let u = -1;
    for (let i = 0; i < n; i++) if (!inTree[i] && (u < 0 || best[i] < best[u])) u = i;
    inTree[u] = true;
    if (from[u] >= 0) add(u, from[u]);
    for (let v = 0; v < n; v++) {
      if (inTree[v]) continue;
      const dv = d(u, v);
      if (dv < best[v]) {
        best[v] = dv;
        from[v] = u;
      }
    }
  }
  // Each shard's nearest neighbour, and the next when it is nearly as near.
  for (let i = 0; i < n; i++) {
    const order = [...Array(n).keys()].filter((j) => j !== i).sort((a, b) => d(i, a) - d(i, b) || a - b);
    add(i, order[0]);
    if (order[1] !== undefined && d(i, order[1]) <= d(i, order[0]) * SECOND_NEIGHBOUR) add(i, order[1]);
  }

  const links = [...pairs].map((key) => {
    const [i, j] = key.split(' ').map(Number);
    const [a, b] = nodes[i].id < nodes[j].id ? [nodes[i].id, nodes[j].id] : [nodes[j].id, nodes[i].id];
    return { a, b, length: d(i, j), strength: 0, seed: hashString(`${a}~${b}`) };
  });
  const lengths = links.map((l) => l.length).sort((x, y) => x - y);
  const typical = lengths[Math.floor(lengths.length / 2)] || 1;
  for (const l of links) l.strength = Math.max(0.3, Math.min(1, typical / Math.max(1e-6, l.length)));
  return links.sort((x, y) => (x.a + x.b < y.a + y.b ? -1 : 1));
}

/** The whole network of a project's shards. */
export function shardNetwork(index: Pick<ShardIndex, 'shards'>): ShardNetwork {
  const nodes = placeShards(index.shards);
  return { nodes, links: linkShards(nodes) };
}

const round = (v: number) => Math.round(v * 1000) / 1000;
