/**
 * Seeded randomness. Every procedural choice in a shard comes from here, keyed
 * by the shard's seed and a label, so it is the same on every machine, every
 * run, in the editor and on the site.
 *
 * Streams are *forked by name*, never drawn in sequence across items: the
 * thorns of a shard do not move when an item is added, and one item's tears do
 * not move when another item is rerolled.
 */

/** 32-bit FNV-1a over a string, mixed with a seed. */
export function hashString(text: string, seed = 0x811c9dc5): number {
  let h = (seed ^ 0x811c9dc5) >>> 0;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return fmix32(h);
}

/** MurmurHash3's finaliser: spreads every input bit over every output bit. */
export function fmix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Combine any number of 32-bit values and labels into one seed. */
export function mixSeed(...parts: (number | string)[]): number {
  let h = 0x9e3779b9;
  for (const part of parts) {
    const v = typeof part === 'number' ? fmix32(part >>> 0) : hashString(part);
    h = fmix32((h ^ v) + 0x9e3779b9 + (h << 6) + (h >>> 2));
  }
  return h >>> 0;
}

export interface Rng {
  readonly seed: number;
  /** Uniform in [0, 1). */
  next(): number;
  range(min: number, max: number): number;
  int(min: number, maxInclusive: number): number;
  /** Uniform sign, ±1. */
  sign(): number;
  /** Approximately normal, mean 0, sd 1. */
  gauss(): number;
  pick<T>(list: readonly T[]): T;
  chance(p: number): boolean;
  /** A point uniformly on the unit sphere. */
  onSphere(): [number, number, number];
  /** An independent stream, keyed by name. */
  fork(label: string | number): Rng;
}

/**
 * sfc32: small, fast, statistically sound, and identical in every JS engine
 * because it is integer arithmetic only.
 */
export function createRng(seed: number): Rng {
  let a = fmix32(seed ^ 0xa5a5a5a5);
  let b = fmix32(seed + 0x3c6ef372);
  let c = fmix32(seed ^ 0x5bd1e995);
  let d = fmix32(seed + 1) | 1;
  const raw = (): number => {
    a >>>= 0;
    b >>>= 0;
    c >>>= 0;
    d >>>= 0;
    let t = (a + b) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0;
    t = (t + d) | 0;
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
  // Warm up: the first outputs of a freshly seeded sfc32 correlate with the seed.
  for (let i = 0; i < 12; i++) raw();

  const rng: Rng = {
    seed: seed >>> 0,
    next: raw,
    range: (min, max) => min + (max - min) * raw(),
    int: (min, max) => min + Math.floor(raw() * (max - min + 1)),
    sign: () => (raw() < 0.5 ? -1 : 1),
    gauss: () => {
      // Irwin–Hall with 6 terms: cheap, bounded, close enough to normal for shapes.
      let s = 0;
      for (let i = 0; i < 6; i++) s += raw();
      return (s - 3) * Math.SQRT2;
    },
    pick: (list) => list[Math.floor(raw() * list.length) % list.length],
    chance: (p) => raw() < p,
    onSphere: () => {
      const z = raw() * 2 - 1;
      const t = raw() * Math.PI * 2;
      const r = Math.sqrt(1 - z * z);
      return [r * Math.cos(t), z, r * Math.sin(t)];
    },
    fork: (label) => createRng(mixSeed(seed >>> 0, label)),
  };
  return rng;
}

/** The seed of one item's procedural detail: shard seed, item id and reroll count. */
export function itemSeed(shardSeed: number, itemId: string, reroll = 0): number {
  return mixSeed(shardSeed, 'item', itemId, reroll);
}

/** A fresh random 32-bit seed for a new shard (not deterministic, by design). */
export function freshSeed(): number {
  const buf = new Uint32Array(1);
  globalThis.crypto.getRandomValues(buf);
  return buf[0] >>> 0;
}
