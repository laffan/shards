import { describe, expect, it } from 'vitest';
import { setIn } from '../src/ui/inspector';

describe('setIn', () => {
  it('copies along the path and leaves the original alone', () => {
    const before = { core: { size: 0.3, light: '#fff' }, seed: 7 };
    const after = setIn(before, 'core.size', 0.5);
    expect(after.core.size).toBe(0.5);
    expect(after.core.light).toBe('#fff');
    expect(before.core.size).toBe(0.3);
    expect(after).not.toBe(before);
    expect(after.core).not.toBe(before.core);
  });

  it('keeps arrays as arrays', () => {
    const before = { items: [{ id: 'a', distortion: 0.1 }, { id: 'b', distortion: 0.2 }] };
    const after = setIn(before, 'items.1.distortion', 0.9);
    expect(Array.isArray(after.items)).toBe(true);
    expect(after.items[1]).toEqual({ id: 'b', distortion: 0.9 });
    expect(after.items[0]).toBe(before.items[0]);
    expect(before.items[1].distortion).toBe(0.2);
  });

  it('creates missing objects on the way', () => {
    const after = setIn({} as Record<string, unknown>, 'params.glow', 0.4);
    expect(after).toEqual({ params: { glow: 0.4 } });
  });
});
