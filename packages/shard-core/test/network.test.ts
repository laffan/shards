import { describe, expect, it } from 'vitest';
import { INDEX_SCHEMA, linkShards, parseIndex, placeShards, shardNetwork } from '../src/index';

const entries = (n: number, placed: Record<number, { x: number; y: number }> = {}) =>
  Array.from({ length: n }, (_, i) => ({ id: `s${i}`, title: `Shard ${i}`, ...(placed[i] ? { at: placed[i] } : {}) }));

function connected(nodes: { id: string }[], links: { a: string; b: string }[]): boolean {
  const seen = new Set([nodes[0].id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const l of links) {
      if (seen.has(l.a) !== seen.has(l.b)) {
        seen.add(l.a);
        seen.add(l.b);
        grew = true;
      }
    }
  }
  return seen.size === nodes.length;
}

describe('the shard network', () => {
  it('keeps saved places and puts the rest in free space, the same way every time', () => {
    const list = entries(10, { 2: { x: 3, y: -1 }, 5: { x: 3.5, y: -1.2 } });
    const nodes = placeShards(list);
    expect(nodes.map((n) => n.id)).toEqual(list.map((e) => e.id));
    expect(nodes[2]).toMatchObject({ x: 3, y: -1, placed: true });
    expect(nodes[5]).toMatchObject({ x: 3.5, y: -1.2, placed: true });
    for (const n of nodes.filter((n) => !n.placed)) {
      for (const m of nodes) if (m !== n) expect(Math.hypot(n.x - m.x, n.y - m.y)).toBeGreaterThanOrEqual(0.799);
    }
    expect(placeShards(list)).toEqual(nodes);
  });

  it('joins every shard, loosely', () => {
    for (const n of [2, 3, 7, 10, 25]) {
      const { nodes, links } = shardNetwork({ shards: entries(n) });
      expect(connected(nodes, links)).toBe(true);
      expect(links.length).toBeGreaterThanOrEqual(n - 1);
      expect(links.length).toBeLessThanOrEqual(2 * n);
      for (const l of links) {
        expect(l.a < l.b).toBe(true);
        expect(l.strength).toBeGreaterThanOrEqual(0.3);
        expect(l.strength).toBeLessThanOrEqual(1);
      }
    }
    expect(linkShards([{ id: 'only', x: 0, y: 0 }])).toEqual([]);
  });

  it('joins far-apart groups through their nearest shards', () => {
    const nodes = [
      { id: 'a', x: 0, y: 0 },
      { id: 'b', x: 1, y: 0 },
      { id: 'c', x: 10, y: 0 },
      { id: 'd', x: 11, y: 0 },
    ];
    const pairs = linkShards(nodes).map((l) => `${l.a}-${l.b}`);
    expect(pairs).toContain('b-c');
    expect(pairs).not.toContain('a-d');
  });

  it('reads places from the index, and indexes without them', () => {
    const withPlaces = parseIndex({ schema: INDEX_SCHEMA, shards: [{ id: 'a', title: 'A', at: { x: 0.5, y: -2 } }] });
    expect(withPlaces.shards[0].at).toEqual({ x: 0.5, y: -2 });
    const without = parseIndex({ schema: INDEX_SCHEMA, shards: [{ id: 'a' }] });
    expect(without.shards[0].at).toBeUndefined();
  });
});
