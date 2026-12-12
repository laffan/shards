import { describe, expect, it } from 'vitest';
import { extrudeShards, shatterPane } from '../src/geometry/glass';
import { buildRibbon, torusKnot } from '../src/geometry/ribbon';
import { type MeshArrays, type V3, emptyArrays, sweepTube, v3 } from '../src/geometry/tubes';

/** Share of triangles whose winding (counter-clockwise = front) agrees with the stored normals. */
function windingAgreement(m: MeshArrays): number {
  const P = (i: number): V3 => [m.positions[i * 3], m.positions[i * 3 + 1], m.positions[i * 3 + 2]];
  const N = (i: number): V3 => [m.normals[i * 3], m.normals[i * 3 + 1], m.normals[i * 3 + 2]];
  let agree = 0;
  let total = 0;
  for (let t = 0; t < m.indices.length; t += 3) {
    const [a, b, c] = [m.indices[t], m.indices[t + 1], m.indices[t + 2]];
    const face = v3.cross(v3.sub(P(b), P(a)), v3.sub(P(c), P(a)));
    if (v3.len(face) < 1e-12) continue;
    const n = v3.add(v3.add(N(a), N(b)), N(c));
    total++;
    if (v3.dot(face, n) > 0) agree++;
  }
  return agree / Math.max(1, total);
}

describe('generated geometry', () => {
  it('tubes face outward', () => {
    const m = emptyArrays();
    const pts: V3[] = Array.from({ length: 20 }, (_, i) => [Math.sin(i * 0.3), i * 0.1, Math.cos(i * 0.2)]);
    sweepTube(m, pts, () => 0.05, 6, 0);
    expect(windingAgreement(m)).toBeGreaterThan(0.99);
  });

  it('ribbons face their normals, whatever the facing mode', () => {
    for (const facing of ['radial', 'axis', 'transport'] as const) {
      const pts: V3[] = Array.from({ length: 200 }, (_, i) => torusKnot(2, 3, 1, 0.4, (i / 199) * Math.PI * 2));
      const r = buildRibbon(pts, { facing, width: () => 0.1, twist: (t) => t * 3 });
      expect(windingAgreement(r)).toBeGreaterThan(0.99);
    }
  });

  it('glass shards are closed and face outward', () => {
    const pane = shatterPane(7, 12, 2, 1.5);
    expect(pane.length).toBeGreaterThan(4);
    const m = extrudeShards(
      pane.map((shard) => ({ shard, offset: [0, 0, 0], rotation: [0.2, -0.1, 0.3] })),
      2,
      1.5,
      0.05,
      3,
    );
    expect(windingAgreement(m)).toBeGreaterThan(0.99);
  });

  it('shattered screens keep each piece of the picture where it was', () => {
    const W = 2;
    const H = 1.125;
    const pane = shatterPane(11, 14, W, H);
    // Unscattered, every vertex is at home, and its UV is its place in the pane.
    const still = extrudeShards(pane.map((shard) => ({ shard, offset: [0, 0, 0], rotation: [0, 0, 0] })), W, H, 0.04, 5);
    const n = still.positions.length / 3;
    expect(still.home.length).toBe(n * 3);
    expect(still.face.length).toBe(n);
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < 3; k++) expect(still.positions[i * 3 + k]).toBeCloseTo(still.home[i * 3 + k], 6);
      expect(still.home[i * 3]).toBeCloseTo((still.uvs[i * 2] - 0.5) * W, 6);
      expect(still.home[i * 3 + 1]).toBeCloseTo((still.uvs[i * 2 + 1] - 0.5) * H, 6);
    }
    // Fronts face +z, backs −z, edges neither.
    for (let i = 0; i < n; i++) {
      const nz = still.normals[i * 3 + 2];
      const f = still.face[i];
      if (f === 1) expect(nz).toBeCloseTo(1, 6);
      else if (f === -1) expect(nz).toBeCloseTo(-1, 6);
      else expect(Math.abs(nz)).toBeLessThan(1e-6);
    }
    // Scattered, the home positions (and so the picture) stay the same.
    const scattered = extrudeShards(pane.map((shard) => ({ shard, offset: [0.1, -0.05, 0.2], rotation: [0.2, 0.1, -0.1] })), W, H, 0.04, 5);
    expect(scattered.home).toEqual(still.home);
    expect(scattered.uvs).toEqual(still.uvs);
  });

  it('is deterministic', () => {
    expect(shatterPane(42, 10, 1, 1)).toEqual(shatterPane(42, 10, 1, 1));
  });
});
