import { describe, expect, it } from 'vitest';
import { buildStrands, type V3, v3 } from '../src/geometry/tubes';
import { Passages } from '../src/media/passages';
import { paginate } from '../src/media/loader';
import { RECIPE_SCHEMA, addItem, parseRecipe, playbackOf } from '../src/recipe';

const base = { schema: RECIPE_SCHEMA, id: 'demo', seed: 42 };

describe('defaults', () => {
  it('has a few thorns, a few strands, drift and no extra lights', () => {
    const r = parseRecipe(base);
    expect(r.thorns.count).toBe(5);
    expect(r.thorns.strands).toBe(5);
    expect(r.atmosphere.drift).toBeGreaterThan(0);
    expect(r.core.lights).toEqual([]);
  });

  it('brings strand and thorn counts from older recipes into range', () => {
    const r = parseRecipe({ ...base, thorns: { count: 600, strands: 120 } });
    expect(r.thorns.count).toBe(40);
    expect(r.thorns.strands).toBe(40);
    expect(parseRecipe({ ...base, thorns: { count: -3, strands: 7.4 } }).thorns).toMatchObject({ count: 0, strands: 7 });
  });

  it('plays video and sound now and then by default', () => {
    let r = parseRecipe(base);
    r = addItem(r, 'v', { kind: 'video', path: 'v.mp4', meta: {} });
    const item = r.items[0];
    expect(playbackOf(item)).toBe('intermittent');
    expect(item.media?.interval).toBeGreaterThan(item.media?.length ?? Infinity);
    // Recipes saved before intermittent playback existed keep what they asked for.
    const old = parseRecipe({ ...base, assets: { a: { kind: 'audio', path: 'a.mp3' } }, items: [{ id: 'i', asset: 'a', style: 'audio.waveform', media: { playback: 'scrub' } }] });
    expect(playbackOf(old.items[0])).toBe('scrub');
    expect(old.items[0].media?.interval).toBe(14);
  });

  it('caps the extra core lights at six', () => {
    const light = { color: '#ff0000' };
    expect(() => parseRecipe({ ...base, core: { lights: Array.from({ length: 7 }, () => light) } })).toThrow();
    expect(parseRecipe({ ...base, core: { lights: [light] } }).core.lights[0]).toEqual({ color: '#ff0000', intensity: 1, distance: 1.4 });
  });
});

describe('strands', () => {
  const recipe = parseRecipe({ ...base, thorns: { strands: 12 } });
  const R = recipe.core.radius;
  const items = [
    { id: 'a', position: [R * 2.5, 0, 0] as V3, color: [0.9, 0.2, 0.1] as [number, number, number] },
    { id: 'b', position: [0, R * 2.8, R * 0.5] as V3, color: null },
  ];
  const links = [{ a: items[0].position, b: items[1].position, key: 'a~b', colorA: items[0].color, colorB: null }];

  it('are deterministic', () => {
    expect(buildStrands(recipe, items, links)).toEqual(buildStrands(recipe, items, links));
  });

  it('carry a color (and a sway weight) for every vertex', () => {
    const s = buildStrands(recipe, items, links);
    const vertices = s.positions.length / 3;
    expect(vertices).toBeGreaterThan(0);
    expect(s.colors.length).toBe(vertices * 4);
    for (let i = 0; i < vertices; i++) {
      const free = s.extra[i * 2 + 1];
      expect(free).toBeGreaterThanOrEqual(0);
      expect(free).toBeLessThanOrEqual(1);
    }
    // The first item's strand takes its color somewhere.
    let tinted = 0;
    for (let i = 0; i < vertices; i++) if (s.colors[i * 4 + 3] > 0.5 && s.colors[i * 4] > 0.8) tinted++;
    expect(tinted).toBeGreaterThan(0);
  });

  it('pass through the items and keep clear of the core', () => {
    const s = buildStrands(recipe, items, links);
    const P = (i: number): V3 => [s.positions[i * 3], s.positions[i * 3 + 1], s.positions[i * 3 + 2]];
    const vertices = s.positions.length / 3;
    for (const item of items) {
      let nearest = Infinity;
      for (let i = 0; i < vertices; i++) nearest = Math.min(nearest, v3.len(v3.sub(P(i), item.position)));
      expect(nearest).toBeLessThan(R * 0.05);
    }
    let inside = 0;
    for (let i = 0; i < vertices; i++) if (v3.len(P(i)) < R * 1.2) inside++;
    expect(inside).toBe(0);
  });

  it('are none when asked for none', () => {
    const none = buildStrands(parseRecipe({ ...base, thorns: { strands: 0 } }), items, links);
    expect(none.positions.length).toBe(0);
    expect(none.colors.length).toBe(0);
  });
});

describe('intermittent playback', () => {
  const span = { interval: 10, length: 4, from: 2, to: 30 };

  it('rests, then plays passages inside the clip, then rests again', () => {
    const p = new Passages(7, span, 0);
    const passages: { start: number; offset: number; length: number; end: number }[] = [];
    let open: { start: number; offset: number; length: number } | null = null;
    for (let t = 0; t < 200; t += 0.1) {
      const step = p.update(t);
      if (step === 'start') open = { ...p.current! };
      if (step === 'end' && open) {
        passages.push({ ...open, end: t });
        open = null;
      }
    }
    expect(passages.length).toBeGreaterThan(5);
    expect(passages[0].start).toBeGreaterThanOrEqual(1.5);
    for (const q of passages) {
      expect(q.offset).toBeGreaterThanOrEqual(span.from);
      expect(q.offset + q.length).toBeLessThanOrEqual(span.to + 1e-9);
      expect(q.length).toBeGreaterThanOrEqual(span.length * 0.65 - 1e-9);
      expect(q.length).toBeLessThanOrEqual(span.length * 1.35 + 1e-9);
      expect(q.end - q.start).toBeCloseTo(q.length, 0);
    }
    for (let i = 1; i < passages.length; i++) expect(passages[i].start - passages[i - 1].end).toBeGreaterThanOrEqual(span.interval * 0.55 - 0.2);
  });

  it('is the same every time for one seed, and differs between items', () => {
    const run = (seed: number) => {
      const p = new Passages(seed, span, 0);
      const starts: number[] = [];
      for (let t = 0; t < 60; t += 0.1) if (p.update(t) === 'start') starts.push(Math.round(t * 10));
      return starts;
    };
    expect(run(3)).toEqual(run(3));
    expect(run(3)).not.toEqual(run(4));
  });
  it('says ahead of time where the next passage starts, so a video can be sent there', () => {
    const p = new Passages(11, span, 0);
    for (let n = 0, t = 0; n < 6 && t < 300; t += 0.1) {
      const ahead = p.upcoming;
      const step = p.update(t);
      if (step === 'start') {
        expect(ahead).not.toBeNull();
        expect(p.current!.offset).toBeCloseTo(ahead!, 9);
        expect(p.upcoming).toBeNull();
        n++;
      }
    }
  });

  it('can be ended early, when the video got to the end of the passage first', () => {
    const p = new Passages(5, span, 0);
    let t = 0;
    while (p.update(t) !== 'start') t += 0.1;
    p.finish(t + 1);
    expect(p.current).toBeNull();
    expect(p.upcoming).not.toBeNull();
    // The next one still waits a rest first.
    let next = t + 1;
    while (p.update(next) !== 'start') next += 0.1;
    expect(next - (t + 1)).toBeGreaterThanOrEqual(span.interval * 0.55 - 0.2);
  });
});

describe('text pages', () => {
  it('split long text so no page is crowded, keeping every word in order', () => {
    const words = Array.from({ length: 230 }, (_, i) => `w${i}`);
    const pages = paginate(words.join(' '), 3);
    expect(pages.length).toBeGreaterThanOrEqual(Math.ceil(230 / 45));
    for (const page of pages) expect(page.split(' ').length).toBeLessThanOrEqual(45);
    expect(pages.join(' ').split(' ')).toEqual(words);
  });

  it('give the pages asked for, where there are words enough', () => {
    expect(paginate('a b c d e f', 4)).toEqual(['a', 'b c', 'd', 'e f']);
    expect(paginate('a b', 4)).toEqual(['a', 'b']);
    expect(paginate('   ', 3)).toEqual(['']);
  });
});
