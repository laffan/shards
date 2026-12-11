/**
 * The connection graph: how strongly each pair of library items is related,
 * and why. Four signals, each 0–1, only where both items have the data:
 *
 * - **entities**: weighted Jaccard over the names both mention (salience as
 *   weight), so a shared central person counts more than a passing mention;
 * - **embedding**: cosine similarity of their embeddings (same model only),
 *   rescaled from a floor below which texts count as unrelated;
 * - **palette**: perceptual (CIEDE2000) closeness of their palettes;
 * - **mood**: closeness on valence and arousal, plus shared mood words.
 *
 * An edge's weight is the weighted mean of the signals present, with the
 * weights renormalised over those signals. The floors and weights are first
 * guesses, to be tuned on real projects; they are parameters, not constants.
 */
import { paletteSimilarity } from './palette';
import {
  type Analysis,
  GRAPH_SCHEMA,
  type Graph,
  type GraphEdge,
  type Signal,
  SIGNALS,
  type SignalWeights,
  SignalWeights as SignalWeightsSchema,
} from './schema';
import { HASHED_MODEL, normalizeName } from './text';

export interface SimilarityOptions {
  weights?: Partial<SignalWeights>;
  /** Cosine at or below which embeddings count as unrelated, per model; `default` otherwise. */
  embeddingFloor?: Record<string, number>;
}

const DEFAULT_FLOORS: Record<string, number> = { [HASHED_MODEL]: 0.02, default: 0.2 };

export interface Similarity {
  weight: number;
  signals: Partial<Record<Signal, number>>;
  shared: string[];
}

/** Entity overlap, 0–1, and the shared names. Short names match longer ones of the same type ("Armstrong", "Neil Armstrong"). */
export function entitySimilarity(a: Analysis, b: Analysis): { score: number; shared: string[] } | undefined {
  if (a.entities.length === 0 || b.entities.length === 0) return undefined;
  const index = (list: Analysis['entities']) => {
    const m = new Map<string, { name: string; type: string; salience: number; tokens: string[] }>();
    for (const e of list) {
      const key = normalizeName(e.name);
      if (!key) continue;
      const prev = m.get(key);
      if (!prev || prev.salience < e.salience) m.set(key, { name: e.name, type: e.type, salience: e.salience, tokens: key.split(' ') });
    }
    return m;
  };
  const A = index(a.entities);
  const B = index(b.entities);
  const matched = new Map<string, string>(); // key in A -> key in B
  for (const [ka] of A) if (B.has(ka)) matched.set(ka, ka);
  // Partial names: every token of the shorter name appears in the longer, same type, a token of 4+ letters.
  for (const [ka, ea] of A) {
    if (matched.has(ka)) continue;
    for (const [kb, eb] of B) {
      if ([...matched.values()].includes(kb) || ea.type !== eb.type || ea.type === 'date') continue;
      const [short, long] = ea.tokens.length <= eb.tokens.length ? [ea.tokens, eb.tokens] : [eb.tokens, ea.tokens];
      if (short.length < long.length && short.some((t) => t.length >= 4) && short.every((t) => long.includes(t))) {
        matched.set(ka, kb);
        break;
      }
    }
  }
  let inter = 0;
  let union = 0;
  const shared: { name: string; s: number }[] = [];
  const usedB = new Set(matched.values());
  for (const [ka, ea] of A) {
    const kb = matched.get(ka);
    if (kb) {
      const eb = B.get(kb)!;
      inter += Math.min(ea.salience, eb.salience);
      union += Math.max(ea.salience, eb.salience);
      shared.push({ name: ea.name.length >= eb.name.length ? ea.name : eb.name, s: ea.salience + eb.salience });
    } else union += ea.salience;
  }
  for (const [kb, eb] of B) if (!usedB.has(kb)) union += eb.salience;
  if (union === 0) return undefined;
  return { score: inter / union, shared: shared.sort((x, y) => y.s - x.s).map((x) => x.name) };
}

export function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

export function embeddingSimilarity(a: Analysis, b: Analysis, floors = DEFAULT_FLOORS): number | undefined {
  const ea = a.embedding;
  const eb = b.embedding;
  if (!ea || !eb || ea.model !== eb.model || ea.dims !== eb.dims) return undefined;
  const floor = floors[ea.model] ?? floors.default ?? 0.2;
  const c = cosine(ea.vector, eb.vector);
  return Math.max(0, Math.min(1, (c - floor) / (1 - floor)));
}

export function moodSimilarity(a: Analysis, b: Analysis): number | undefined {
  if (!a.mood || !b.mood) return undefined;
  const dv = (a.mood.valence - b.mood.valence) / 2;
  const da = a.mood.arousal - b.mood.arousal;
  const closeness = 1 - Math.min(1, Math.hypot(dv, da) / Math.SQRT2);
  const ta = new Set(a.mood.tags.map((t) => t.toLowerCase()));
  const tb = new Set(b.mood.tags.map((t) => t.toLowerCase()));
  const union = new Set([...ta, ...tb]).size;
  const tags = union ? [...ta].filter((t) => tb.has(t)).length / union : 0;
  return 0.75 * closeness + 0.25 * tags;
}

/** How related two analyses are, signal by signal. Identical files are fully related. */
export function similarity(a: Analysis, b: Analysis, options: SimilarityOptions = {}): Similarity {
  if (a.hash === b.hash) return { weight: 1, signals: {}, shared: a.entities.map((e) => e.name) };
  const weights = { ...SignalWeightsSchema.parse({}), ...options.weights };
  const floors = { ...DEFAULT_FLOORS, ...options.embeddingFloor };
  const ent = entitySimilarity(a, b);
  const signals: Partial<Record<Signal, number>> = {
    entities: ent?.score,
    embedding: embeddingSimilarity(a, b, floors),
    palette: paletteSimilarity(a.palette, b.palette),
    mood: moodSimilarity(a, b),
  };
  let sum = 0;
  let w = 0;
  for (const s of SIGNALS) {
    const v = signals[s];
    if (v === undefined) {
      delete signals[s];
      continue;
    }
    signals[s] = round(v);
    sum += weights[s] * v;
    w += weights[s];
  }
  return { weight: w ? round(sum / w) : 0, signals, shared: (ent?.shared ?? []).slice(0, 8) };
}

export interface GraphOptions extends SimilarityOptions {
  /** Edges below this weight are dropped. */
  minWeight?: number;
  /** Each node keeps at most this many of its strongest edges (an edge survives if either end keeps it). */
  perNode?: number;
}

/** Build the project's graph from every analysis. Deterministic for the same input. */
export function buildGraph(analyses: Analysis[], options: GraphOptions = {}): Graph {
  const weights = SignalWeightsSchema.parse({ ...options.weights });
  const minWeight = options.minWeight ?? 0.15;
  const perNode = options.perNode ?? 6;
  const sorted = [...new Map(analyses.map((a) => [a.hash, a])).values()].sort((x, y) => (x.hash < y.hash ? -1 : 1));
  const candidates: GraphEdge[] = [];
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const s = similarity(sorted[i], sorted[j], { ...options, weights });
      if (s.weight >= minWeight) candidates.push({ a: sorted[i].hash, b: sorted[j].hash, weight: s.weight, signals: s.signals, shared: s.shared });
    }
  }
  const byNode = new Map<string, GraphEdge[]>();
  for (const e of candidates) {
    for (const h of [e.a, e.b]) {
      const l = byNode.get(h) ?? [];
      l.push(e);
      byNode.set(h, l);
    }
  }
  const keep = new Set<GraphEdge>();
  for (const list of byNode.values()) {
    list.sort((x, y) => y.weight - x.weight || (x.a + x.b < y.a + y.b ? -1 : 1));
    for (const e of list.slice(0, perNode)) keep.add(e);
  }
  return {
    schema: GRAPH_SCHEMA,
    weights,
    nodes: sorted.map((a) => ({ hash: a.hash, kind: a.kind })),
    edges: candidates.filter((e) => keep.has(e)),
  };
}

/** The edges touching one item, strongest first. */
export function neighbours(graph: Graph, hash: string): { hash: string; edge: GraphEdge }[] {
  return graph.edges
    .filter((e) => e.a === hash || e.b === hash)
    .map((edge) => ({ hash: edge.a === hash ? edge.b : edge.a, edge }))
    .sort((x, y) => y.edge.weight - x.edge.weight);
}

const round = (v: number) => Math.round(v * 1000) / 1000;
