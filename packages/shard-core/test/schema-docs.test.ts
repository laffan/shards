import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Recipe } from '../src/recipe/schema';
import { STYLE_SPECS } from '../src/styles/specs';

const doc = readFileSync(fileURLToPath(new URL('../../../docs/recipe-schema.md', import.meta.url)), 'utf8');

describe('docs/recipe-schema.md', () => {
  it('documents every top-level field', () => {
    const shape = (Recipe as unknown as { _def: { schema?: { shape: object } }; shape?: object });
    const keys = Object.keys((shape.shape ?? shape._def.schema?.shape ?? {}) as object);
    expect(keys.length).toBeGreaterThan(5);
    for (const k of keys) expect(doc, k).toContain(`\`${k}\``);
  });

  it('documents every style and its params', () => {
    for (const s of STYLE_SPECS) {
      expect(doc, s.id).toContain(`\`${s.id}\``);
      for (const p of s.params) expect(doc, `${s.id}.${p.key}`).toMatch(new RegExp(`\`${p.key}\``));
    }
  });
});
