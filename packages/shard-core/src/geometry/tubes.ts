/**
 * Procedural geometry as plain arrays: thorns, strands and anything else built
 * from tapered tubes along curves. No three.js here, so the shapes can be
 * tested for determinism without a GPU; `toBufferGeometry` wraps the result.
 */
import { type Rng, createRng, mixSeed } from '../random';
import type { Recipe } from '../recipe/schema';

export type V3 = [number, number, number];

export interface MeshArrays {
  positions: number[];
  normals: number[];
  uvs: number[];
  /** Per-vertex extra: x = position along the tube (0 base..1 tip), y = which tube (0..1). */
  extra: number[];
  indices: number[];
}

export function emptyArrays(): MeshArrays {
  return { positions: [], normals: [], uvs: [], extra: [], indices: [] };
}

const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const norm = (a: V3): V3 => {
  const l = len(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
export const v3 = { add, sub, scale, dot, cross, len, norm };

/** Any unit vector perpendicular to `d`. */
export function perpendicular(d: V3): V3 {
  const helper: V3 = Math.abs(d[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  return norm(cross(d, helper));
}

/**
 * Sweep a ring of `sides` vertices along `points`, radius from `radius(t)`.
 * Frames are parallel-transported, so tubes do not twist or pinch.
 */
export function sweepTube(
  out: MeshArrays,
  points: V3[],
  radius: (t: number) => number,
  sides: number,
  tubeTag: number | ((t: number) => number),
): void {
  const tagAt = typeof tubeTag === 'number' ? () => tubeTag : tubeTag;
  const n = points.length;
  if (n < 2) return;
  const base = out.positions.length / 3;
  let tangent = norm(sub(points[1], points[0]));
  let normal = perpendicular(tangent);
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const next = i < n - 1 ? norm(sub(points[i + 1], points[i])) : tangent;
    // Parallel transport: rotate the normal by the change in tangent.
    const axis = cross(tangent, next);
    const s = len(axis);
    if (s > 1e-6) {
      const a = norm(axis);
      const angle = Math.atan2(s, dot(tangent, next));
      normal = rotate(normal, a, angle);
    }
    tangent = next;
    const binormal = norm(cross(tangent, normal));
    const r = radius(t);
    const tag = tagAt(t);
    for (let j = 0; j <= sides; j++) {
      const theta = (j / sides) * Math.PI * 2;
      const dir = add(scale(normal, Math.cos(theta)), scale(binormal, Math.sin(theta)));
      const p = add(points[i], scale(dir, r));
      out.positions.push(p[0], p[1], p[2]);
      out.normals.push(dir[0], dir[1], dir[2]);
      out.uvs.push(j / sides, t);
      out.extra.push(t, tag);
    }
  }
  const ring = sides + 1;
  for (let i = 0; i < n - 1; i++) {
    for (let j = 0; j < sides; j++) {
      const a = base + i * ring + j;
      const b = a + ring;
      out.indices.push(a, a + 1, b, b, a + 1, b + 1);
    }
  }
}

/** Rodrigues' rotation of `v` about unit `axis`. */
function rotate(v: V3, axis: V3, angle: number): V3 {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const k = axis;
  const kv = cross(k, v);
  const kd = dot(k, v);
  return [
    v[0] * c + kv[0] * s + k[0] * kd * (1 - c),
    v[1] * c + kv[1] * s + k[1] * kd * (1 - c),
    v[2] * c + kv[2] * s + k[2] * kd * (1 - c),
  ];
}

export interface ThornTarget {
  /** Item id: its thorns are seeded by it, so they stay put when others change. */
  id: string;
  /** World position of the item's centre. */
  position: V3;
}

/**
 * The thorns: tapered, curling spines growing out of the core, some ending in
 * hooked barbs, plus one or two that skewer each item so the imagery reads as
 * pinned in place.
 */
export function buildThorns(recipe: Recipe, targets: ThornTarget[]): MeshArrays {
  const out = emptyArrays();
  const t = recipe.thorns;
  const R = recipe.core.radius;
  const rng = createRng(mixSeed(recipe.seed, 'thorns'));
  const total = t.count + (t.count > 0 ? targets.length * 2 : 0);
  let tag = 0;
  for (let i = 0; i < t.count; i++) {
    const dir = rng.onSphere() as V3;
    const length = rng.range(t.length[0], t.length[1]) * R * (0.6 + 0.4 * rng.next());
    thorn(out, rng.fork(i), dir, length, t.thickness * R * rng.range(0.55, 1.25), t.curl, t.barbs, tag++ / total, R);
  }
  // Items are skewered only where the shard has thorns at all.
  for (const target of t.count > 0 ? targets : []) {
    const local = createRng(mixSeed(recipe.seed, 'skewer', target.id));
    const dist = len(target.position);
    if (dist < R * 1.2) continue;
    const count = local.chance(0.55) ? 2 : 1;
    for (let k = 0; k < count; k++) {
      const jitter: V3 = [local.gauss() * 0.06, local.gauss() * 0.06, local.gauss() * 0.06];
      const dir = norm(add(norm(target.position), jitter));
      const length = dist - R * 0.9 + R * local.range(0.4, 1.4);
      thorn(out, local.fork(k), dir, length, t.thickness * R * local.range(0.7, 1.1), t.curl * 0.12, t.barbs * 0.5, tag++ / total, R);
    }
  }
  return out;
}

function thorn(
  out: MeshArrays,
  rng: Rng,
  dir: V3,
  length: number,
  thickness: number,
  curl: number,
  barbs: number,
  tag: number,
  R: number,
): void {
  const u = perpendicular(dir);
  const w = norm(cross(dir, u));
  const a = rng.range(-1, 1) * curl;
  const b = rng.range(-1, 1) * curl;
  const waves = rng.range(0.6, 1.8);
  const phase = rng.range(0, Math.PI * 2);
  const start = scale(dir, R * 0.86);
  const segments = Math.max(10, Math.min(36, Math.round(length / (R * 0.12))));
  const points: V3[] = [];
  for (let i = 0; i <= segments; i++) {
    const s = i / segments;
    const along = scale(dir, length * s);
    const bend = add(
      scale(u, a * length * 0.7 * s * s),
      scale(w, b * length * 0.22 * Math.sin(s * Math.PI * waves + phase) * s),
    );
    points.push(add(add(start, along), bend));
  }
  const bulge = rng.range(0.1, 0.35);
  sweepTube(
    out,
    points,
    (s) => {
      const flare = 1 + 1.4 * Math.pow(Math.max(0, 1 - s / 0.07), 2);
      // Thick at the root, then a long, fine point.
      const body = Math.pow(1 - s, 1.9) * (1 + bulge * Math.sin(s * Math.PI));
      return Math.max(0, thickness * flare * body);
    },
    7,
    tag,
  );
  if (rng.chance(barbs)) {
    const count = rng.int(1, 3);
    for (let k = 0; k < count; k++) {
      const s = rng.range(0.25, 0.8);
      const idx = Math.min(points.length - 2, Math.floor(s * segments));
      const p = points[idx];
      const tan = norm(sub(points[idx + 1], p));
      const side = norm(add(scale(u, Math.cos(k * 2.4 + phase)), scale(w, Math.sin(k * 2.4 + phase))));
      // Hooked back toward the core, like a rose's prickles.
      const barbDir = norm(add(scale(side, 0.9), scale(tan, -0.55)));
      const barbLen = length * rng.range(0.07, 0.16);
      const barbPts: V3[] = [];
      for (let j = 0; j <= 6; j++) {
        const q = j / 6;
        barbPts.push(add(add(p, scale(barbDir, barbLen * q)), scale(tan, -barbLen * 0.35 * q * q)));
      }
      const r0 = thickness * Math.pow(1 - s, 1.25) * 0.75;
      sweepTube(out, barbPts, (q) => r0 * Math.pow(1 - q, 1.1), 5, tag);
    }
  }
}

export type RGB = [number, number, number];

export interface StrandEnd {
  id: string;
  position: V3;
  /** The item's own colour (linear RGB), for strands that pass through it; null for none. */
  color?: RGB | null;
}

export interface StrandLink {
  a: V3;
  b: V3;
  key: string;
  colorA?: RGB | null;
  colorB?: RGB | null;
}

export interface StrandArrays extends MeshArrays {
  /**
   * Per vertex, rgba: a colour taken from the items the strand passes, and
   * how much of it to show (0: the strand's own colour).
   */
  colors: number[];
}

/** Centripetal Catmull–Rom through a closed loop of points, `perSpan` samples per span. */
export function closedSpline(points: V3[], perSpan: number): V3[] {
  const n = points.length;
  const out: V3[] = [];
  const at = (i: number) => points[((i % n) + n) % n];
  for (let i = 0; i < n; i++) {
    const p0 = at(i - 1);
    const p1 = at(i);
    const p2 = at(i + 1);
    const p3 = at(i + 2);
    const t01 = Math.sqrt(len(sub(p1, p0))) || 1e-4;
    const t12 = Math.sqrt(len(sub(p2, p1))) || 1e-4;
    const t23 = Math.sqrt(len(sub(p3, p2))) || 1e-4;
    // Tangents of the centripetal parameterisation (Barry–Goldman, folded).
    const m1 = scale(add(sub(scale(sub(p1, p0), 1 / t01), scale(sub(p2, p0), 1 / (t01 + t12))), scale(sub(p2, p1), 1 / t12)), t12);
    const m2 = scale(add(sub(scale(sub(p2, p1), 1 / t12), scale(sub(p3, p1), 1 / (t12 + t23))), scale(sub(p3, p2), 1 / t23)), t12);
    for (let k = 0; k < perSpan; k++) {
      const u = k / perSpan;
      const u2 = u * u;
      const u3 = u2 * u;
      const h00 = 2 * u3 - 3 * u2 + 1;
      const h10 = u3 - 2 * u2 + u;
      const h01 = -2 * u3 + 3 * u2;
      const h11 = u3 - u2;
      out.push(add(add(scale(p1, h00), scale(m1, h10)), add(scale(p2, h01), scale(m2, h11))));
    }
  }
  out.push(out[0]);
  return out;
}

/**
 * The strands: long, fine threads wound round the whole shard like yarn round
 * a ball, each a closed loop with no loose ends. One passes through each
 * item, one through each linked pair, and the rest wander the space between.
 * A strand through an item takes on the item's colour near it (its `colors`
 * alpha says how much), and its `extra.y` is 0 where it is pinned to an item
 * and 1 where it may sway freely.
 */
export function buildStrands(recipe: Recipe, items: StrandEnd[], links: StrandLink[]): StrandArrays {
  const out: StrandArrays = { ...emptyArrays(), colors: [] };
  const R = recipe.core.radius;
  const budget = recipe.thorns.strands;
  if (budget === 0) return out;
  // From just outside the core to a little beyond the farthest item.
  const reach = Math.max(R * 4.2, ...items.map((i) => len(i.position) * 1.35));
  const inner = R * 1.6;
  const outer = Math.min(reach, R * 12);
  const palette = items.map((i) => i.color).filter((c): c is RGB => !!c);

  /**
   * Waypoints orbiting a seeded axis at about one distance from the core
   * (`around`, or a seeded one), through the given fixed points: a strand is
   * a long, gently wavering orbit, and strands at different distances and
   * tilts layer round the whole shard.
   */
  const wind = (rng: Rng, fixed: V3[], count: number, around?: number): { points: V3[]; pinned: number[] } => {
    const axis = rng.onSphere() as V3;
    const u0 = perpendicular(axis);
    const w0 = cross(axis, u0);
    const points: V3[] = [];
    let angle = rng.range(0, Math.PI * 2);
    const turns = rng.range(1, 1.6);
    const step = (turns * Math.PI * 2) / count;
    const r0 = around ?? inner + (outer - inner) * Math.pow(rng.next(), 0.7);
    let lift = rng.range(-0.3, 0.3);
    for (let i = 0; i < count; i++) {
      angle += step * rng.range(0.75, 1.25);
      lift = lift * 0.5 + rng.range(-0.35, 0.35);
      const dir = norm(add(add(scale(u0, Math.cos(angle)), scale(w0, Math.sin(angle))), scale(axis, lift)));
      const r = Math.min(outer, Math.max(inner, r0 * rng.range(0.82, 1.18)));
      points.push(scale(dir, r));
    }
    // Each fixed point replaces the waypoint nearest it, so the loop passes through it.
    const pinned: number[] = [];
    for (const f of fixed) {
      let best = -1;
      let bd = Infinity;
      points.forEach((p, i) => {
        if (pinned.includes(i)) return;
        const d = len(sub(p, f));
        if (d < bd) {
          bd = d;
          best = i;
        }
      });
      if (best >= 0) {
        points[best] = f;
        pinned.push(best);
      }
    }
    return { points, pinned };
  };

  const draw = (rng: Rng, way: { points: V3[]; pinned: number[] }, colorOf: (i: number) => RGB | null) => {
    const n = way.points.length;
    const perSpan = 22;
    const raw = closedSpline(way.points, perSpan);
    // Keep the thread clear of the core.
    const pts = raw.map((p) => {
      const r = len(p);
      return r < inner ? scale(norm(p), inner + (r - inner) * 0.25) : p;
    });
    const total = n * perSpan;
    const pinT = way.pinned.map((i) => i / n);
    const dist = (t: number, at: number) => Math.min(Math.abs(t - at), 1 - Math.abs(t - at));
    const free = (t: number) => {
      let f = 1;
      for (const at of pinT) f = Math.min(f, smooth01(dist(t, at) / 0.05));
      return f;
    };
    const radius = R * 0.0052 * rng.range(0.6, 1.35);
    const startVertex = out.positions.length / 3;
    sweepTube(out, pts, () => radius, 3, free);
    const ring = 4;
    // Colour: blend between the colours of neighbouring waypoints.
    for (let k = 0; k <= total; k++) {
      const t = k / total;
      const x = t * n;
      const i0 = Math.floor(x) % n;
      const i1 = (i0 + 1) % n;
      const f = x - Math.floor(x);
      const c0 = colorOf(i0);
      const c1 = colorOf(i1);
      const w0 = c0 ? 1 : 0;
      const w1 = c1 ? 1 : 0;
      const a = w0 * (1 - f) + w1 * f;
      const mixc = (j: number) => ((c0 ? c0[j] : 0) * w0 * (1 - f) + (c1 ? c1[j] : 0) * w1 * f) / Math.max(1e-4, a);
      const rgba = [mixc(0), mixc(1), mixc(2), a];
      for (let j = 0; j < ring; j++) out.colors.push(...rgba);
    }
    // sweepTube adds `ring` vertices per point; keep the colours in step.
    const added = out.positions.length / 3 - startVertex;
    while (out.colors.length / 4 < startVertex + added) out.colors.push(0, 0, 0, 0);
  };

  let used = 0;
  // One through each item, coloured by it near the item.
  for (const item of items) {
    if (used >= budget) break;
    const rng = createRng(mixSeed(recipe.seed, 'strand', item.id));
    const way = wind(rng, [item.position], rng.int(7, 10), len(item.position) * rng.range(0.9, 1.15));
    const at = way.pinned[0];
    const n = way.points.length;
    // The item's colour runs a waypoint either side of it, then fades.
    draw(rng, way, (i) => (i === at || i === (at + 1) % n || i === (at + n - 1) % n ? item.color ?? null : null));
    used++;
  }
  // One through each linked pair, shading from one item's colour to the other's.
  for (const link of links) {
    if (used >= budget) break;
    const rng = createRng(mixSeed(recipe.seed, 'link', link.key));
    const way = wind(rng, [link.a, link.b], rng.int(8, 11), ((len(link.a) + len(link.b)) / 2) * rng.range(0.95, 1.1));
    const [ia, ib] = way.pinned;
    draw(rng, way, (i) => (i === ia ? link.colorA ?? null : i === ib ? link.colorB ?? null : null));
    used++;
  }
  // The rest wander; some carry a colour from the shard's photos and videos.
  const loose = createRng(mixSeed(recipe.seed, 'loose'));
  for (; used < budget; used++) {
    const rng = loose.fork(used);
    const way = wind(rng, [], rng.int(7, 11));
    const color = palette.length && rng.chance(0.55) ? rng.pick(palette) : null;
    const lit = new Set(color ? [rng.int(0, way.points.length - 1), rng.int(0, way.points.length - 1)] : []);
    draw(rng, way, (i) => (lit.has(i) ? color : null));
  }
  return out;
}

const smooth01 = (x: number) => {
  const t = Math.min(1, Math.max(0, x));
  return t * t * (3 - 2 * t);
};

/** Seeded points around the core, denser near it, for the dust motes. */
export function buildDust(recipe: Recipe): Float32Array {
  const rng = createRng(mixSeed(recipe.seed, 'dust'));
  const count = Math.round(recipe.atmosphere.dust * 1400);
  const R = recipe.core.radius;
  const out = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    const d = rng.onSphere();
    const r = R * (1.15 + Math.pow(rng.next(), 1.8) * 9);
    out[i * 4] = d[0] * r;
    out[i * 4 + 1] = d[1] * r;
    out[i * 4 + 2] = d[2] * r;
    out[i * 4 + 3] = rng.next();
  }
  return out;
}
