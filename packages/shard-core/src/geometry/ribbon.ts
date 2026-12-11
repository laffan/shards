/**
 * Flat ribbons swept along curves: the knotted string, the paper ribbon, the
 * ticker tape and the waveform bands. Plain arrays, like tubes.ts.
 */
import { type MeshArrays, type V3, emptyArrays, perpendicular, v3 } from './tubes';

export interface RibbonOptions {
  /** Width at point i (t = i / (n − 1)). */
  width: (t: number, i: number) => number;
  /**
   * How the ribbon's flat side is turned:
   * - 'radial': the face looks away from the origin (text reads from outside);
   * - 'axis': the ribbon lies flat in the plane through the origin and the curve,
   *   like a record groove;
   * - 'transport': parallel-transported frames, no preferred direction.
   */
  facing: 'radial' | 'axis' | 'transport';
  /** Extra rotation of the width direction about the tangent, radians, at t. */
  twist?: (t: number) => number;
  /** Distance along the curve per unit of u (texture repeats once per unit). Defaults to the whole length = 1. */
  uLength?: number;
  /** Shift of the centre line across the width, −0.5..0.5 (0 centres it). */
  offset?: number;
}

export interface Ribbon extends MeshArrays {
  /** Arc length of the curve. */
  length: number;
  /**
   * Per vertex: the direction u increases in (along the curve) and the one v
   * increases in (across it), so a shader can turn text the readable way up.
   */
  along: number[];
  across: number[];
}

/** Cumulative arc length along a polyline. */
export function arcLengths(points: V3[]): number[] {
  const out = [0];
  for (let i = 1; i < points.length; i++) out.push(out[i - 1] + v3.len(v3.sub(points[i], points[i - 1])));
  return out;
}

const rotateAbout = (v: V3, axis: V3, angle: number): V3 => {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const d = v3.dot(axis, v);
  const x = v3.cross(axis, v);
  return [
    v[0] * c + x[0] * s + axis[0] * d * (1 - c),
    v[1] * c + x[1] * s + axis[1] * d * (1 - c),
    v[2] * c + x[2] * s + axis[2] * d * (1 - c),
  ];
};

/**
 * Sweep a ribbon along `points`. UV: u runs along the curve (in units of
 * `uLength`), v across it (0 at one edge, 1 at the other). The `extra`
 * attribute holds (t along the curve, 0).
 */
export function buildRibbon(points: V3[], o: RibbonOptions, into: MeshArrays = emptyArrays()): Ribbon {
  const n = points.length;
  const lengths = arcLengths(points);
  const total = lengths[n - 1] || 1;
  const uLength = o.uLength ?? total;
  const along: number[] = [];
  const across: number[] = [];
  if (n < 2) return { ...into, length: 0, along, across };
  const base = into.positions.length / 3;

  let prevSide: V3 | null = null;
  let tangent = v3.norm(v3.sub(points[1], points[0]));
  let transport = perpendicular(tangent);
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    const p = points[i];
    const next = i < n - 1 ? v3.norm(v3.sub(points[i + 1], p)) : tangent;
    const T = i === 0 ? next : v3.norm(v3.add(tangent, next));
    // Parallel transport (used as the fallback for the other facings too).
    const axis = v3.cross(tangent, next);
    const s = v3.len(axis);
    if (s > 1e-6) transport = rotateAbout(transport, v3.norm(axis), Math.atan2(s, v3.dot(tangent, next)));
    tangent = next;

    let side: V3;
    if (o.facing === 'transport') {
      side = v3.norm(v3.cross(T, transport));
    } else {
      const radial = v3.norm(p);
      // 'radial': width runs across the tangent, along the sphere about the origin.
      // 'axis': width runs along the radial direction itself.
      const candidate = o.facing === 'radial' ? v3.cross(T, radial) : v3.sub(radial, v3.scale(T, v3.dot(radial, T)));
      side = v3.len(candidate) > 0.08 ? v3.norm(candidate) : (prevSide ?? v3.norm(v3.cross(T, transport)));
    }
    if (prevSide && v3.dot(side, prevSide) < 0) side = v3.scale(side, -1);
    prevSide = side;
    if (o.twist) side = rotateAbout(side, T, o.twist(t));
    const normal = v3.norm(v3.cross(side, T));

    const w = o.width(t, i);
    const shift = (o.offset ?? 0) * w;
    for (let edge = 0; edge < 2; edge++) {
      const k = (edge === 0 ? -0.5 : 0.5) * w + shift;
      into.positions.push(p[0] + side[0] * k, p[1] + side[1] * k, p[2] + side[2] * k);
      into.normals.push(normal[0], normal[1], normal[2]);
      into.uvs.push(lengths[i] / uLength, edge);
      into.extra.push(t, 0);
      along.push(T[0], T[1], T[2]);
      across.push(side[0], side[1], side[2]);
    }
  }
  for (let i = 0; i < n - 1; i++) {
    const a = base + i * 2;
    into.indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
  }
  return { ...into, length: total, along, across };
}

/** A (p, q) torus knot around the z axis: tube centre radius `major`, tube radius `minor`. */
export function torusKnot(p: number, q: number, major: number, minor: number, t: number): V3 {
  const r = major + minor * Math.cos(q * t);
  return [r * Math.cos(p * t), r * Math.sin(p * t), minor * Math.sin(q * t)];
}
