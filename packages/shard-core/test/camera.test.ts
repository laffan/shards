import { describe, expect, it } from 'vitest';
import { AccumulateResponse, PoseResponse, type CameraPose } from '../src/camera/response';

const opts = { minDistance: 2, maxDistance: 10 };
const pose = (azimuth: number, elevation = 0.2, distance = 5): CameraPose => ({ azimuth, elevation, distance });

function orbit(r: PoseResponse | AccumulateResponse, from: number, to: number, steps = 200) {
  for (let i = 1; i <= steps; i++) r.update(pose(from + ((to - from) * i) / steps), 1 / 60);
  return r.state;
}

describe('pose mode', () => {
  it('is a pure function of pose: the same view gives the same phase', () => {
    const r = new PoseResponse(opts);
    r.reset(pose(0.3));
    const start = [...r.state.phase];
    orbit(r, 0.3, 2.9);
    orbit(r, 2.9, -1.1);
    orbit(r, -1.1, 0.3);
    r.update(pose(0.3), 1 / 60);
    r.state.phase.forEach((v, i) => expect(v).toBeCloseTo(start[i], 12));
  });

  it('a full turn returns to the start', () => {
    const r = new PoseResponse(opts);
    r.reset(pose(0.5));
    const a = [...r.state.phase];
    r.update(pose(0.5 + Math.PI * 2), 1);
    r.state.phase.forEach((v, i) => expect(v).toBeCloseTo(a[i], 12));
  });

  it('reports angular speed while turning and none when still', () => {
    const r = new PoseResponse(opts);
    r.reset(pose(0));
    expect(r.update(pose(0.1), 0.1).angularSpeed).toBeCloseTo(1 * Math.cos(0.2), 2);
    expect(r.update(pose(0.1), 0.1).angularSpeed).toBe(0);
  });
});

describe('accumulate mode', () => {
  it('does not return when the camera does', () => {
    const r = new AccumulateResponse(opts);
    r.reset(pose(0.3));
    const start = [...r.state.phase];
    orbit(r, 0.3, 2.0);
    orbit(r, 2.0, 0.3);
    const back = r.state.phase;
    const diff = Math.hypot(back[0] - start[0], back[1] - start[1], back[2] - start[2]);
    expect(diff).toBeGreaterThan(0.05);
    expect(r.state.travel).toBeGreaterThan(3);
  });

  it('a still camera changes nothing', () => {
    const r = new AccumulateResponse(opts);
    r.reset(pose(0.3));
    orbit(r, 0.3, 1.2);
    const before = [...r.state.phase];
    for (let i = 0; i < 100; i++) r.update(pose(1.2), 1 / 60);
    expect(r.state.phase).toEqual(before);
  });

  it('is deterministic for the same path', () => {
    const a = new AccumulateResponse(opts);
    const b = new AccumulateResponse(opts);
    a.reset(pose(0));
    b.reset(pose(0));
    orbit(a, 0, 4);
    orbit(b, 0, 4);
    expect(a.state).toEqual(b.state);
  });
});
