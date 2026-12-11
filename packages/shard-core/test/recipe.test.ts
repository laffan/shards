import { describe, expect, it } from 'vitest';
import { RECIPE_SCHEMA, RecipeError, addItem, newRecipe, parseRecipe, removeItem, serializeRecipe } from '../src/recipe';
import { STYLE_SPECS, resolveParams } from '../src/styles/specs';

const base = { schema: RECIPE_SCHEMA, id: 'demo', seed: 42 };

describe('recipe schema', () => {
  it('fills every default from a minimal recipe', () => {
    const r = parseRecipe(base);
    expect(r.title).toBe('Untitled shard');
    expect(r.core.radius).toBeGreaterThan(0);
    expect(r.camera.mode).toBe('pose');
    expect(r.items).toEqual([]);
    expect(r.post.toneMapping).toBe('agx');
  });

  it('rejects a style that cannot present the asset kind', () => {
    expect(() =>
      parseRecipe({
        ...base,
        assets: { a: { kind: 'photo', path: 'x.jpg' } },
        items: [{ id: 'i', asset: 'a', style: 'video.glass' }],
      }),
    ).toThrow(RecipeError);
  });

  it('lists every problem with its path', () => {
    try {
      parseRecipe({ ...base, seed: -1, items: [{ id: 'i', asset: 'missing', style: 'photo.torn' }] });
      expect.unreachable();
    } catch (e) {
      const paths = (e as RecipeError).issues.map((i) => i.path);
      expect(paths).toContain('seed');
    }
  });

  it('rejects bleeds and links that do not name another item', () => {
    const r = addItem(newRecipe('s', 'S', 7), 'a', { kind: 'text', text: 'hello', meta: {} });
    const id = r.items[0].id;
    expect(() => parseRecipe({ ...r, links: [{ a: id, b: id, strength: 0.5 }] })).toThrow(/link/);
    expect(() =>
      parseRecipe({
        ...r,
        items: [{ ...r.items[0], effects: { ...r.items[0].effects, bleed: [{ into: 'nope', amount: 1 }] } }],
      }),
    ).toThrow(/bleed/);
  });

  it('adds items deterministically and removes them with their references', () => {
    let a = newRecipe('s', 'S', 99);
    a = addItem(a, 'p', { kind: 'photo', path: 'p.jpg', meta: {} });
    a = addItem(a, 't', { kind: 'text', text: 'words', meta: {} });
    let b = newRecipe('s', 'S', 99);
    b = addItem(b, 'p', { kind: 'photo', path: 'p.jpg', meta: {} });
    b = addItem(b, 't', { kind: 'text', text: 'words', meta: {} });
    expect(serializeRecipe(a)).toBe(serializeRecipe(b));
    expect(a.items[0].style).toBe('photo.torn');
    const [p, t] = a.items;
    const linked = parseRecipe({
      ...a,
      items: [{ ...p, effects: { ...p.effects, bleed: [{ into: t.id, amount: 0.4 }] } }, t],
      links: [{ a: p.id, b: t.id, strength: 0.5 }],
    });
    const removed = removeItem(linked, t.id);
    expect(removed.items).toHaveLength(1);
    expect(removed.items[0].effects.bleed).toEqual([]);
    expect(removed.links).toEqual([]);
    expect(Object.keys(removed.assets)).toEqual(['p']);
  });

  it('serialises with stable key order', () => {
    const r = newRecipe('s', 'S', 1);
    const text = serializeRecipe(r);
    expect(text.indexOf('"schema"')).toBeLessThan(text.indexOf('"id"'));
    expect(text.indexOf('"seed"')).toBeLessThan(text.indexOf('"assets"'));
    expect(parseRecipe(JSON.parse(text))).toEqual(r);
  });
});

describe('style params', () => {
  it('every style has unique param keys and sane defaults', () => {
    for (const spec of STYLE_SPECS) {
      const keys = spec.params.map((p) => p.key);
      expect(new Set(keys).size, spec.id).toBe(keys.length);
      const resolved = resolveParams(spec.id, {});
      for (const p of spec.params) expect(resolved[p.key], `${spec.id}.${p.key}`).toEqual(p.default);
    }
  });

  it('clamps numbers, rounds ints and checks enums', () => {
    const r = resolveParams('photo.torn', { pieces: 99.6, spread: -3, junk: 1 });
    expect(r.pieces).toBe(24);
    expect(r.spread).toBe(0);
    expect(r.junk).toBeUndefined();
    expect(resolveParams('photo.glitch', { arrangement: 'sideways' }).arrangement).toBe('stack');
  });
});
