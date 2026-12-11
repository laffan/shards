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
  tubeTag: number,
): void {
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
    for (let j = 0; j <= sides; j++) {
      const theta = (j / sides) * Math.PI * 2;
      const dir = add(scale(normal, Math.cos(theta)), scale(binormal, Math.sin(theta)));
      const p = add(points[i], scale(dir, r));
      out.positions.push(p[0], p[1], p[2]);
      out.normals.push(dir[0], dir[1], dir[2]);
      out.uvs.push(j / sides, t);
      out.extra.push(t, tubeTag);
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
  const total = t.count + targets.length * 2;
  let tag = 0;
  for (let i = 0; i < t.count; i++) {
    const dir = rng.onSphere() as V3;
    const length = rng.range(t.length[0], t.length[1]) * R * (0.6 + 0.4 * rng.next());
    thorn(out, rng.fork(i), dir, length, t.thickness * R * rng.range(0.55, 1.25), t.curl, t.barbs, tag++ / total, R);
  }
  for (const target of targets) {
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

export interface StrandEnd {
  id: string;
  position: V3;
}

/**
 * Fine threads: from the core to each item, between linked items, and a few
 * loose ones between thorns. Each sags toward the core, as if the core pulled
 * on it.
 */
export function buildStrands(recipe: Recipe, items: StrandEnd[], links: { a: V3; b: V3; key: string }[]): MeshArrays {
  const out = emptyArrays();
  const R = recipe.core.radius;
  const budget = recipe.thorns.strands;
  if (budget === 0) return out;
  const radius = R * 0.0075;
  const draw = (a: V3, b: V3, rng: Rng, sag: number) => {
    const pts: V3[] = [];
    const mid = scale(add(a, b), 0.5);
    const toCore = scale(norm(mid), -1);
    const span = len(sub(b, a));
    const wobble = perpendicular(norm(sub(b, a)));
    const k = rng.range(-1, 1);
    for (let i = 0; i <= 24; i++) {
      const s = i / 24;
      const p = add(scale(a, 1 - s), scale(b, s));
      const hang = Math.sin(Math.PI * s);
      pts.push(add(add(p, scale(toCore, sag * span * hang)), scale(wobble, k * span * 0.08 * hang)));
    }
    sweepTube(out, pts, () => radius * rng.range(0.6, 1.4), 3, rng.next());
  };
  let used = 0;
  for (const item of items) {
    const rng = createRng(mixSeed(recipe.seed, 'strand', item.id));
    const n = Math.min(2, budget - used);
    for (let k = 0; k < n; k++) {
      const from = scale(norm(add(item.position, [rng.gauss() * R, rng.gauss() * R, rng.gauss() * R])), R * 0.9);
      const to = add(item.position, [rng.gauss() * R * 0.2, rng.gauss() * R * 0.2, rng.gauss() * R * 0.2]);
      draw(from, to, rng, rng.range(0.05, 0.18));
    }
    used += n;
  }
  for (const link of links) {
    const rng = createRng(mixSeed(recipe.seed, 'link', link.key));
    const n = Math.min(3, budget - used);
    for (let k = 0; k < n; k++) {
      const j = (s: number): V3 => [rng.gauss() * s, rng.gauss() * s, rng.gauss() * s];
      draw(add(link.a, j(R * 0.15)), add(link.b, j(R * 0.15)), rng, rng.range(0.1, 0.3));
    }
    used += n;
  }
  const loose = createRng(mixSeed(recipe.seed, 'loose'));
  for (; used < budget; used++) {
    const a = scale(loose.onSphere() as V3, R * loose.range(1.2, 3.2));
    const b = scale(loose.onSphere() as V3, R * loose.range(1.2, 3.2));
    draw(a, b, loose, loose.range(0.15, 0.4));
  }
  return out;
}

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
