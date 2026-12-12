/**
 * Shattered glass: a pane broken around an impact point into radial wedges
 * cut by rings, the way glass actually breaks. Plain arrays.
 */
import { createRng } from '../random';
import { type MeshArrays, type V3, emptyArrays, v3 } from './tubes';

export interface Shard2D {
  /** Outline, counter-clockwise, in pane units (x in −w/2..w/2, y in −h/2..h/2). */
  outline: [number, number][];
  centroid: [number, number];
}

/** Break a w × h pane into about `count` shards. */
export function shatterPane(seed: number, count: number, w: number, h: number): Shard2D[] {
  const rng = createRng(seed);
  const impact: [number, number] = [rng.range(-0.25, 0.25) * w, rng.range(-0.25, 0.25) * h];
  const rays = Math.max(3, Math.round(Math.sqrt(count) * 1.7));
  const rings = Math.max(1, Math.round(count / rays));
  const angles: number[] = [];
  for (let i = 0; i < rays; i++) angles.push(((i + rng.range(-0.35, 0.35)) / rays) * Math.PI * 2);
  angles.sort((a, b) => a - b);
  const far = Math.hypot(w, h);
  const radii = [0];
  for (let r = 1; r <= rings; r++) radii.push(far * Math.pow(r / rings, 1.6) * (r === rings ? 1.2 : rng.range(0.85, 1.1)));
  const clamp = (p: [number, number]): [number, number] => [
    Math.min(w / 2, Math.max(-w / 2, p[0])),
    Math.min(h / 2, Math.max(-h / 2, p[1])),
  ];
  const at = (a: number, r: number): [number, number] => clamp([impact[0] + Math.cos(a) * r, impact[1] + Math.sin(a) * r]);
  const shards: Shard2D[] = [];
  for (let i = 0; i < rays; i++) {
    const a0 = angles[i];
    const a1 = i + 1 < rays ? angles[i + 1] : angles[0] + Math.PI * 2;
    for (let r = 0; r < rings; r++) {
      const outline: [number, number][] = [];
      const steps = r === rings - 1 ? 6 : 2;
      // Inner edge, then outer edge back: arcs sampled so clamping to the
      // pane follows its corners.
      if (radii[r] === 0) outline.push(impact);
      else for (let k = 0; k <= 1; k++) outline.push(at(a0 + (a1 - a0) * k, radii[r]));
      for (let k = steps; k >= 0; k--) outline.push(at(a0 + ((a1 - a0) * k) / steps, radii[r + 1]));
      // Drop repeated points (from clamping) and slivers.
      const clean = outline.filter((p, j) => j === 0 || Math.hypot(p[0] - outline[j - 1][0], p[1] - outline[j - 1][1]) > 1e-4);
      const area = polygonArea(clean);
      if (clean.length < 3 || Math.abs(area) < w * h * 0.0008) continue;
      if (area < 0) clean.reverse();
      const c = clean.reduce((acc, p) => [acc[0] + p[0] / clean.length, acc[1] + p[1] / clean.length], [0, 0] as [number, number]);
      shards.push({ outline: clean, centroid: c });
    }
  }
  return shards;
}

function polygonArea(p: [number, number][]): number {
  let a = 0;
  for (let i = 0; i < p.length; i++) {
    const [x0, y0] = p[i];
    const [x1, y1] = p[(i + 1) % p.length];
    a += x0 * y1 - x1 * y0;
  }
  return a / 2;
}

export interface PlacedShard {
  shard: Shard2D;
  /** Where its centroid ends up, and its rotation (Euler XYZ), after the break scatters it. */
  offset: V3;
  rotation: V3;
}

/**
 * Extrude placed shards into one mesh. Extra attributes: `shard` =
 * (centroid x, y, z, random 0..1) for per-shard motion in the shader;
 * `home` = where the vertex is in the unbroken pane, for drawing the pieces
 * back together; `face` = 1 on the front, −1 on the back, 0 on the broken
 * edges. UVs are the pane's own (0..1 over w × h), before scattering.
 */
export function extrudeShards(placed: PlacedShard[], w: number, h: number, thickness: number, seed: number): MeshArrays & { shard: number[]; home: number[]; face: number[] } {
  const out = { ...emptyArrays(), shard: [] as number[], home: [] as number[], face: [] as number[] };
  const rng = createRng(seed);
  for (const { shard, offset, rotation } of placed) {
    const rand = rng.next();
    const [cx, cy] = shard.centroid;
    const centre: V3 = [cx + offset[0], cy + offset[1], offset[2]];
    const rot = (p: V3): V3 => eulerRotate(p, rotation);
    const place = (x: number, y: number, z: number): V3 => v3.add(rot([x - cx, y - cy, z]), centre);
    const n = shard.outline.length;
    let face = 1;
    let z0 = 0;
    const push = (p: V3, normal: V3, u: number, v: number) => {
      out.home.push((u - 0.5) * w, (v - 0.5) * h, z0);
      out.face.push(face);
      out.positions.push(p[0], p[1], p[2]);
      out.normals.push(normal[0], normal[1], normal[2]);
      out.uvs.push(u, v);
      out.extra.push(0, rand);
      out.shard.push(centre[0], centre[1], centre[2], rand);
    };
    const up = rot([0, 0, 1]);
    const down = v3.scale(up, -1);
    for (const [side, z, normal] of [
      [0, thickness / 2, up],
      [1, -thickness / 2, down],
    ] as const) {
      const base = out.positions.length / 3;
      face = side === 0 ? 1 : -1;
      z0 = z;
      push(place(cx, cy, z), normal, cx / w + 0.5, cy / h + 0.5);
      for (const [x, y] of shard.outline) push(place(x, y, z), normal, x / w + 0.5, y / h + 0.5);
      for (let i = 0; i < n; i++) {
        const a = base + 1 + i;
        const b = base + 1 + ((i + 1) % n);
        if (side === 0) out.indices.push(base, a, b);
        else out.indices.push(base, b, a);
      }
    }
    // Edges: the bright, green-tinged sides of broken glass.
    for (let i = 0; i < n; i++) {
      const [x0, y0] = shard.outline[i];
      const [x1, y1] = shard.outline[(i + 1) % n];
      const edge = rot(v3.norm([y1 - y0, -(x1 - x0), 0]));
      const base = out.positions.length / 3;
      face = 0;
      z0 = thickness / 2;
      push(place(x0, y0, thickness / 2), edge, x0 / w + 0.5, y0 / h + 0.5);
      push(place(x1, y1, thickness / 2), edge, x1 / w + 0.5, y1 / h + 0.5);
      z0 = -thickness / 2;
      push(place(x0, y0, -thickness / 2), edge, x0 / w + 0.5, y0 / h + 0.5);
      push(place(x1, y1, -thickness / 2), edge, x1 / w + 0.5, y1 / h + 0.5);
      for (const k of [3, 0, 1]) out.extra[(base + k) * 2] = 1;
      out.extra[(base + 2) * 2] = 1;
      out.indices.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
    }
  }
  return out;
}

function eulerRotate(p: V3, [ax, ay, az]: V3): V3 {
  let [x, y, z] = p;
  let c = Math.cos(ax);
  let s = Math.sin(ax);
  [y, z] = [y * c - z * s, y * s + z * c];
  c = Math.cos(ay);
  s = Math.sin(ay);
  [x, z] = [x * c + z * s, -x * s + z * c];
  c = Math.cos(az);
  s = Math.sin(az);
  [x, y] = [x * c - y * s, x * s + y * c];
  return [x, y, z];
}
