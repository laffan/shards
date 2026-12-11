import { parseRecipe } from '@shards/core/recipe';
import { describe, expect, it } from 'vitest';
import { buildGraph, entitySimilarity, neighbours, similarity } from '../src/graph';
import { angleBetween, layoutShard, suggestStyle, toAngles, toVec } from '../src/layout';
import { parseGraph } from '../src/schema';
import { analysis, demoAnalyses, demoRecipe, hash } from './fixtures';

describe('similarity', () => {
  it('matches shared and partial names by salience', () => {
    const a = analysis('a', 'text', { entities: [{ name: 'Neil Armstrong', type: 'person', salience: 1 }, { name: 'the Moon', type: 'place', salience: 0.5 }] });
    const b = analysis('b', 'photo', { entities: [{ name: 'Armstrong', type: 'person', salience: 0.8 }, { name: 'Moon', type: 'place', salience: 0.5 }] });
    const c = analysis('c', 'photo', { entities: [{ name: 'Armstrong', type: 'place', salience: 1 }] });
    const ab = entitySimilarity(a, b)!;
    expect(ab.shared).toEqual(['Neil Armstrong', 'the Moon']);
    expect(ab.score).toBeCloseTo((0.8 + 0.5) / (1 + 0.5), 6);
    // A person and a place called Armstrong are not the same thing.
    expect(entitySimilarity(a, c)!.score).toBe(0);
  });

  it('uses only the signals both items have, renormalised', () => {
    const a = analysis('a', 'photo', { palette: [{ color: '#ff0000', weight: 1 }] });
    const b = analysis('b', 'photo', { palette: [{ color: '#ff0000', weight: 1 }] });
    const s = similarity(a, b);
    expect(Object.keys(s.signals)).toEqual(['palette']);
    expect(s.weight).toBe(1);
    expect(similarity(analysis('a', 'photo'), analysis('b', 'photo')).weight).toBe(0);
  });

  it('never compares embeddings from different models', () => {
    const a = analysis('a', 'text', { text: 'the same words exactly' });
    const b = analysis('b', 'text', { embedding: { model: 'openai/text-embedding-3-small', dims: 256, vector: a.embedding!.vector } });
    expect(similarity(a, b).signals.embedding).toBeUndefined();
  });
});

describe('graph', () => {
  const recipe = demoRecipe();
  const analyses = [...demoAnalyses(recipe).values()];

  it('connects related items and explains why, deterministically', () => {
    const g = buildGraph(analyses);
    expect(parseGraph(JSON.parse(JSON.stringify(g)))).toEqual(g);
    expect(buildGraph([...analyses].reverse())).toEqual(g);
    for (const e of g.edges) expect(e.a < e.b).toBe(true);
    const fp = analyses[0].hash; // footprint
    const er = analyses[1].hash; // earthrise
    const top = neighbours(g, fp)[0];
    expect(top.hash).toBe(er);
    expect(top.edge.shared).toEqual(expect.arrayContaining(['Moon', 'Apollo 11']));
  });

  it('keeps at most perNode edges per node unless the other end keeps it', () => {
    const g = buildGraph(analyses, { perNode: 1, minWeight: 0 });
    const counts = new Map<string, number>();
    for (const e of g.edges) for (const h of [e.a, e.b]) counts.set(h, (counts.get(h) ?? 0) + 1);
    expect(g.edges.length).toBeLessThanOrEqual(analyses.length);
    expect(g.nodes.length).toBe(analyses.length);
  });
});

describe('layout', () => {
  const recipe = demoRecipe();
  const analyses = demoAnalyses(recipe);

  it('is deterministic and valid', () => {
    const a = layoutShard(recipe, analyses);
    const b = layoutShard(recipe, analyses);
    expect(a.recipe).toEqual(b.recipe);
    expect(parseRecipe(JSON.parse(JSON.stringify(a.recipe)))).toEqual(a.recipe);
    expect(a.notes.length).toBeGreaterThan(0);
  });

  it('puts related items nearer each other than unrelated ones', () => {
    const { recipe: out } = layoutShard(recipe, analyses, { styles: false });
    const dir = (id: string) => {
      const p = out.items.find((i) => i.id === id)!.placement;
      return toVec(p.azimuth, p.elevation);
    };
    const related = angleBetween(dir('footprint'), dir('earthrise'));
    const unrelated = angleBetween(dir('footprint'), dir('shell'));
    expect(related).toBeLessThan(unrelated);
    // Round the core, not bunched on one side.
    const mean = out.items.map((i) => dir(i.id)).reduce((m, v) => [m[0] + v[0] / 7, m[1] + v[1] / 7, m[2] + v[2] / 7], [0, 0, 0]);
    expect(Math.hypot(...mean)).toBeLessThan(0.3);
    // Spread out: no two items in the same direction.
    for (const a of out.items) for (const b of out.items) if (a !== b) expect(angleBetween(dir(a.id), dir(b.id))).toBeGreaterThan(0.2);
  });

  it('leaves fixed items, and links among them, alone', () => {
    const fixed = recipe.items.filter((i) => i.id !== 'shell').map((i) => i.id);
    const { recipe: out } = layoutShard(recipe, analyses, { fixed });
    for (const id of fixed) expect(out.items.find((i) => i.id === id)!.placement).toEqual(recipe.items.find((i) => i.id === id)!.placement);
    for (const l of recipe.links.filter((x) => fixed.includes(x.a) && fixed.includes(x.b))) expect(out.links).toContainEqual(l);
    // The input recipe is not changed.
    expect(recipe).toEqual(demoRecipe());
  });

  it('writes bleeds only into styles that show them, and links between related items', () => {
    const { recipe: out } = layoutShard(recipe, analyses);
    const style = new Map(out.items.map((i) => [i.id, i.style]));
    let bleeds = 0;
    for (const it of out.items) {
      for (const b of it.effects.bleed) {
        bleeds++;
        expect(['text', 'photo', 'video']).toContain(style.get(b.into)!.split('.')[0]);
      }
    }
    expect(bleeds).toBeGreaterThan(0);
    expect(out.links.length).toBeGreaterThan(0);
    for (const l of out.links) expect(l.strength).toBeGreaterThan(0.3);
  });

  it('suggests styles from analyses', () => {
    expect(suggestStyle(analysis('a', 'text', { stats: { chars: 80 } }))).toBe('text.knot');
    expect(suggestStyle(analysis('a', 'text', { stats: { chars: 5000 } }))).toBe('text.pages');
    expect(suggestStyle(analysis('a', 'photo', { faces: { count: 2 } }))).toBe('photo.crumpled');
    expect(suggestStyle(analysis('a', 'video', { themes: ['archival footage'] }))).toBe('video.distressed');
    expect(suggestStyle(analysis('a', 'audio', { mood: { valence: 0, arousal: 0.2 } }))).toBe('audio.ring');
  });

  it('agrees with the renderer about directions', () => {
    const v = toVec(1.2, 0.3);
    const { azimuth, elevation } = toAngles(v);
    expect(azimuth).toBeCloseTo(1.2, 9);
    expect(elevation).toBeCloseTo(0.3, 9);
    expect(toVec(0, 0)).toEqual([0, 0, 1]);
    expect(hash('a').length).toBe(64);
  });
});
