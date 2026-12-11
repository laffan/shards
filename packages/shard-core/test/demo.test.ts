import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseIndex, parseRecipe, recipePath, serializeRecipe } from '../src/recipe/index';

const project = new URL('../../../examples/demo-project/', import.meta.url);
const read = (path: string) => JSON.parse(readFileSync(fileURLToPath(new URL(path, project)), 'utf8'));

describe('demo project', () => {
  it('has a valid index and recipes', () => {
    const index = parseIndex(read('shards/index.json'));
    expect(index.shards.length).toBeGreaterThan(0);
    for (const entry of index.shards) {
      const recipe = parseRecipe(read(`shards/${recipePath(entry)}`));
      expect(recipe.id).toBe(entry.id);
      // Every file the recipe points at exists.
      for (const asset of Object.values(recipe.assets)) {
        if (!asset.path) continue;
        const url = new URL(asset.path, new URL(`shards/${recipePath(entry)}`, project));
        expect(() => readFileSync(fileURLToPath(url))).not.toThrow();
      }
      // And it survives a round trip through the serializer.
      expect(parseRecipe(JSON.parse(serializeRecipe(recipe)))).toEqual(recipe);
    }
  });
});
