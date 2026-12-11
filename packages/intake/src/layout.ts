/**
 * First-pass layout: from what intake learned about each item to where the
 * items sit around the core, which ones are tied together, and which bleed
 * into which.
 *
 * Related items gather on the same side of the core: positions are found by a
 * small force simulation on the sphere of directions, with springs between
 * related items (stronger and shorter the more related) and repulsion between
 * every pair. Items most related to the rest sit nearer the core. Everything
 * is seeded from the recipe's seed, so the same items and analyses always give
 * the same layout. Items listed as fixed keep their placement but still pull
 * on the others, so adding material to a tuned shard does not disturb it.
 *
 * This is a starting point for the person editing; every number it writes is
 * an ordinary recipe parameter.
 */
import { createRng, mixSeed } from '@shards/core/random';
import { type Item, type Link, type Recipe, parseRecipe, styleSpec, wrapAngle } from '@shards/core/recipe';
import { type SimilarityOptions, similarity } from './graph';
import type { Analysis } from './schema';

export interface LayoutOptions {
  /** Item ids that keep their placement, style, links and bleeds. */
  fixed?: Iterable<string>;
  /** Choose each moved item's style from its analysis (default true). */
  styles?: boolean;
  /** Write links between related items (default true). */
  links?: boolean;
  /** Write bleeds between related visual items (default true). */
  bleeds?: boolean;
  iterations?: number;
  similarity?: SimilarityOptions;
}

export interface LayoutPair {
  a: string;
  b: string;
  weight: number;
  shared: string[];
  signals: Record<string, number>;
}

export interface LayoutResult {
  recipe: Recipe;
  /** What was done and why, one line each, for the console. */
  notes: string[];
  /** Every related pair of items, strongest first. */
  pairs: LayoutPair[];
}

type Vec = [number, number, number];
const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a: Vec): Vec => {
  const l = Math.hypot(a[0], a[1], a[2]) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
/** The same convention as the renderer's `sphere()`. */
export const toVec = (azimuth: number, elevation: number): Vec => [
  Math.cos(elevation) * Math.sin(azimuth),
  Math.sin(elevation),
  Math.cos(elevation) * Math.cos(azimuth),
];
export const toAngles = (v: Vec) => ({
  azimuth: wrapAngle(Math.atan2(v[0], v[2])),
  elevation: Math.asin(Math.max(-1, Math.min(1, v[1]))),
});
export const angleBetween = (a: Vec, b: Vec) => Math.acos(Math.max(-1, Math.min(1, dot(a, b))));

/** Where core-anchored styles circle, in core radii, when the layout chooses. */
const CORE_RADIUS: Record<string, number> = {
  'audio.thorns': 1.3,
  'audio.ring': 1.7,
  'text.knot': 2.2,
  'text.ribbon': 2.0,
  'text.ticker': 1.6,
  'model.repeat': 2.3,
};

const ARCHIVAL = /\b(archiv|old|vintage|film|histor|decade|grain|home movie|newsreel|footage)/i;

/**
 * A style for an item from what it holds. Plain rules, meant to be overridden:
 * short texts knot round the core, longer ones become a ribbon or a ticker,
 * long ones pages; photos with faces crumple (whole, so faces stay readable),
 * intense ones glitch, the rest tear; old or sombre footage is distressed,
 * other video is projected through glass; intense sound grows thorns, calm
 * sound rings; models shatter when intense, turn inside out when dark, and
 * otherwise distort.
 */
export function suggestStyle(analysis: Analysis): string {
  const arousal = analysis.mood?.arousal ?? 0.4;
  const valence = analysis.mood?.valence ?? 0;
  switch (analysis.kind) {
    case 'text': {
      const chars = analysis.stats.chars ?? analysis.summary.length;
      if (chars <= 160) return 'text.knot';
      if (chars <= 900) return arousal >= 0.6 ? 'text.ticker' : 'text.ribbon';
      return 'text.pages';
    }
    case 'photo':
      if ((analysis.faces?.count ?? 0) > 0) return 'photo.crumpled';
      if (arousal >= 0.65) return 'photo.glitch';
      return 'photo.torn';
    case 'video':
      if (valence < -0.2 || analysis.themes.some((t) => ARCHIVAL.test(t)) || ARCHIVAL.test(analysis.summary)) return 'video.distressed';
      return 'video.glass';
    case 'audio':
      return arousal >= 0.5 ? 'audio.thorns' : 'audio.ring';
    case 'model':
      if (arousal >= 0.65) return 'model.shatter';
      if (valence <= -0.3) return 'model.invert';
      return 'model.distort';
  }
}

/**
 * Lay out a shard. `analyses` maps asset ids to their analysis; items whose
 * asset has none are placed as if unrelated to the rest.
 */
export function layoutShard(recipe: Recipe, analyses: ReadonlyMap<string, Analysis>, options: LayoutOptions = {}): LayoutResult {
  const items = recipe.items;
  const n = items.length;
  const fixed = new Set(options.fixed ?? []);
  const moving = items.map((it) => !fixed.has(it.id));
  const notes: string[] = [];
  const rng = createRng(mixSeed(recipe.seed, 'layout'));
  const label = (it: Item) => it.label ?? it.id;

  // Pairwise relatedness.
  const W = items.map(() => new Array<number>(n).fill(0));
  const pairs: LayoutPair[] = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const ai = analyses.get(items[i].asset);
      const aj = analyses.get(items[j].asset);
      let w = 0;
      if (items[i].asset === items[j].asset) w = 1;
      else if (ai && aj) {
        const s = similarity(ai, aj, options.similarity);
        w = s.weight;
        if (w > 0) pairs.push({ a: items[i].id, b: items[j].id, weight: w, shared: s.shared, signals: s.signals as Record<string, number> });
      }
      W[i][j] = W[j][i] = w;
    }
  }
  pairs.sort((x, y) => y.weight - x.weight || (x.a + x.b < y.a + y.b ? -1 : 1));

  // Starting directions: fixed items where they are; moving ones on a Fibonacci spiral, turned by the seed.
  const golden = Math.PI * (3 - Math.sqrt(5));
  const turn = rng.range(0, Math.PI * 2);
  const P: Vec[] = items.map((it, i) => {
    if (!moving[i]) return toVec(it.placement.azimuth, it.placement.elevation);
    const y = n === 1 ? 0 : 0.8 - (1.6 * i) / (n - 1);
    const r = Math.sqrt(1 - y * y);
    const a = turn + i * golden;
    return norm([r * Math.sin(a), y, r * Math.cos(a)]);
  });

  // Force simulation on the sphere.
  const iterations = options.iterations ?? 400;
  const minAngle = 0.5;
  const repel = 0.06 + 0.5 / Math.max(n, 2);
  for (let t = 0; t < iterations && moving.some(Boolean); t++) {
    const step = 0.12 * (1 - t / iterations) + 0.004;
    const F: Vec[] = items.map(() => [0, 0, 0]);
    // The shard surrounds its core: the mean direction is pushed toward zero.
    const mean: Vec = [0, 0, 0];
    for (const p of P) {
      mean[0] += p[0] / n;
      mean[1] += p[1] / n;
      mean[2] += p[2] / n;
    }
    for (let i = 0; i < n; i++) {
      if (!moving[i]) continue;
      for (let j = 0; j < n; j++) {
        if (i === j) continue;
        const theta = angleBetween(P[i], P[j]);
        // Unit tangent at P[i] pointing toward P[j] along the great circle.
        let tg: Vec = [P[j][0] - dot(P[i], P[j]) * P[i][0], P[j][1] - dot(P[i], P[j]) * P[i][1], P[j][2] - dot(P[i], P[j]) * P[i][2]];
        if (Math.hypot(...tg) < 1e-6) tg = [rng.gauss(), rng.gauss(), rng.gauss()];
        tg = norm(tg);
        const spring = W[i][j] > 0.05 ? W[i][j] * (theta - minAngle * (1.4 - W[i][j])) : 0;
        // Short-range repulsion keeps items apart; a weak long-range term spreads them round the core.
        const push = repel / (theta * theta + 0.05) + 0.25 * (1 - theta / Math.PI);
        const f = spring - push;
        F[i][0] += tg[0] * f;
        F[i][1] += tg[1] * f;
        F[i][2] += tg[2] * f;
      }
      const md = dot(mean, P[i]);
      F[i][0] -= 1.5 * (mean[0] - md * P[i][0]);
      F[i][1] -= 1.5 * (mean[1] - md * P[i][1]);
      F[i][2] -= 1.5 * (mean[2] - md * P[i][2]);
      // Keep items off the poles, where the default view looks at them edge-on.
      const el = Math.asin(Math.max(-1, Math.min(1, P[i][1])));
      const over = Math.abs(el) - 0.95;
      if (over > 0) {
        const down: Vec = norm([-P[i][0] * P[i][1], 1 - P[i][1] * P[i][1], -P[i][2] * P[i][1]]);
        const s = -Math.sign(el) * over * 3;
        F[i][0] += down[0] * s;
        F[i][1] += down[1] * s;
        F[i][2] += down[2] * s;
      }
    }
    for (let i = 0; i < n; i++) {
      if (!moving[i]) continue;
      const len = Math.hypot(...F[i]);
      const k = len > 0 ? (Math.min(len, 1.5) / len) * step : 0;
      P[i] = norm([P[i][0] + F[i][0] * k, P[i][1] + F[i][1] * k, P[i][2] + F[i][2] * k]);
    }
  }

  // How related each item is to the rest, 0–1.
  const totals = W.map((row) => row.reduce((a, b) => a + b, 0));
  const most = Math.max(1e-6, ...totals);
  const centrality = totals.map((t) => t / most);

  const next: Item[] = items.map((it, i) => {
    if (!moving[i]) return { ...it };
    const analysis = analyses.get(it.asset);
    let style = it.style;
    if (options.styles !== false && analysis) {
      const suggested = suggestStyle(analysis);
      if (suggested !== style && styleSpec(suggested)) {
        notes.push(`${label(it)}: ${styleSpec(suggested)!.label.toLowerCase()} (${suggested})`);
        style = suggested;
      }
    }
    const spec = styleSpec(style);
    const { azimuth, elevation } = toAngles(P[i]);
    const jitter = createRng(mixSeed(recipe.seed, 'layout-radius', it.id)).range(-0.08, 0.08);
    const radius =
      spec?.anchor === 'core'
        ? (CORE_RADIUS[style] ?? 2) + jitter
        : 3.0 - 0.75 * centrality[i] + jitter;
    return {
      ...it,
      style,
      params: style === it.style ? it.params : {},
      placement: { ...it.placement, azimuth: round(azimuth, 3), elevation: round(elevation, 3), radius: round(radius, 2) },
    };
  });

  // Links: replace those touching a moved item; keep those among fixed ones.
  let links: Link[] = recipe.links;
  if (options.links !== false) {
    const movedIds = new Set(items.filter((_, i) => moving[i]).map((it) => it.id));
    links = recipe.links.filter((l) => !movedIds.has(l.a) && !movedIds.has(l.b));
    const count = new Map<string, number>();
    for (const l of links) for (const id of [l.a, l.b]) count.set(id, (count.get(id) ?? 0) + 1);
    const cap = Math.max(1, Math.round(n * 1.25));
    for (const p of pairs) {
      if (links.length >= cap) break;
      if (p.weight < 0.3 || (!movedIds.has(p.a) && !movedIds.has(p.b))) continue;
      if ((count.get(p.a) ?? 0) >= 3 || (count.get(p.b) ?? 0) >= 3) continue;
      if (links.some((l) => (l.a === p.a && l.b === p.b) || (l.a === p.b && l.b === p.a))) continue;
      links.push({ a: p.a, b: p.b, strength: round(Math.min(1, p.weight * 1.2), 2) });
      count.set(p.a, (count.get(p.a) ?? 0) + 1);
      count.set(p.b, (count.get(p.b) ?? 0) + 1);
      notes.push(`tie ${describe(p, items)}`);
    }
  }

  // Bleeds: the more central item of a related visual pair receives the other's image.
  if (options.bleeds !== false) {
    const byId = new Map(next.map((it) => [it.id, it]));
    const movedIds = new Set(items.filter((_, i) => moving[i]).map((it) => it.id));
    for (const it of next) {
      it.effects = {
        ...it.effects,
        bleed: it.effects.bleed.filter((b) => !movedIds.has(it.id) && !movedIds.has(b.into)),
      };
    }
    const received = new Set(next.flatMap((it) => it.effects.bleed.map((b) => b.into)));
    let added = 0;
    const cap = Math.ceil(n / 3);
    const index = new Map(items.map((it, i) => [it.id, i]));
    for (const p of pairs) {
      if (added >= cap) break;
      if (p.weight < 0.35 || (!movedIds.has(p.a) && !movedIds.has(p.b))) continue;
      const ia = index.get(p.a)!;
      const ib = index.get(p.b)!;
      const A = byId.get(p.a)!;
      const B = byId.get(p.b)!;
      const takes = (x: Item) => styleSpec(x.style)?.takesBleed === true;
      let into: Item | undefined;
      let from: Item | undefined;
      if (takes(A) && takes(B)) [into, from] = centrality[ia] >= centrality[ib] ? [A, B] : [B, A];
      else if (takes(A)) [into, from] = [A, B];
      else if (takes(B)) [into, from] = [B, A];
      if (!into || !from || received.has(into.id) || from.asset === into.asset) continue;
      from.effects = { ...from.effects, bleed: [...from.effects.bleed, { into: into.id, amount: round(0.2 + 0.35 * p.weight, 2) }] };
      received.add(into.id);
      added++;
      notes.push(`${label(from)} bleeds into ${label(into)} (${p.weight.toFixed(2)})`);
    }
  }

  const out = parseRecipe({ ...recipe, items: next, links });
  return { recipe: out, notes, pairs };
}

function describe(p: LayoutPair, items: Item[]): string {
  const name = (id: string) => {
    const it = items.find((x) => x.id === id);
    return it?.label ?? id;
  };
  const why = [
    p.shared.length ? `shared ${p.shared.slice(0, 3).join(', ')}` : '',
    ...Object.entries(p.signals)
      .filter(([k]) => k !== 'entities')
      .map(([k, v]) => `${k} ${v.toFixed(2)}`),
  ].filter(Boolean);
  return `${name(p.a)} – ${name(p.b)} ${p.weight.toFixed(2)}${why.length ? ` (${why.join('; ')})` : ''}`;
}

const round = (v: number, d: number) => {
  const f = 10 ** d;
  return Math.round(v * f) / f;
};
