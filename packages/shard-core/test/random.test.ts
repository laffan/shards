import { describe, expect, it } from 'vitest';
import { createRng, hashString, itemSeed, mixSeed } from '../src/random';

describe('seeded randomness', () => {
  it('repeats exactly for the same seed', () => {
    const a = createRng(123);
    const b = createRng(123);
    for (let i = 0; i < 1000; i++) expect(a.next()).toBe(b.next());
  });

  it('known values do not drift between engines or releases', () => {
    // If this fails, every published shard would change shape. Do not update
    // these numbers casually.
    const r = createRng(1);
    const first = [r.next(), r.next(), r.next()].map((v) => Math.round(v * 1e9));
    expect(first).toMatchSnapshot();
    expect(hashString('shard')).toMatchSnapshot();
    expect(mixSeed(1, 'thorns', 2)).toMatchSnapshot();
  });

  it('forks independent streams by name', () => {
    const root = createRng(5);
    const x = root.fork('thorns').next();
    root.next();
    root.next();
    expect(root.fork('thorns').next()).toBe(x);
    expect(root.fork('tears').next()).not.toBe(x);
  });

  it('gives each item its own seed, changed only by its reroll', () => {
    expect(itemSeed(9, 'a')).toBe(itemSeed(9, 'a'));
    expect(itemSeed(9, 'a')).not.toBe(itemSeed(9, 'b'));
    expect(itemSeed(9, 'a', 1)).not.toBe(itemSeed(9, 'a', 0));
  });

  it('stays in range and is roughly uniform', () => {
    const r = createRng(77);
    const bins = new Array(10).fill(0);
    for (let i = 0; i < 20000; i++) {
      const v = r.next();
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThan(1);
      bins[Math.floor(v * 10)]++;
    }
    for (const b of bins) expect(Math.abs(b - 2000)).toBeLessThan(200);
  });
});
