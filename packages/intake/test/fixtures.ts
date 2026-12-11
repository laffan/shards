import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { type Recipe, parseRecipe } from '@shards/core/recipe';
import { ANALYSIS_SCHEMA, type Analysis, type AnalysisInput, Analysis as AnalysisSchema } from '../src/schema';
import { hashedEmbedding } from '../src/text';

export const hash = (c: string) => c.repeat(64).slice(0, 64);

export function analysis(c: string, kind: Analysis['kind'], extra: Partial<AnalysisInput> & { text?: string } = {}): Analysis {
  const { text, ...rest } = extra;
  return AnalysisSchema.parse({
    schema: ANALYSIS_SCHEMA,
    hash: hash(c),
    kind,
    updatedAt: '2026-12-11T00:00:00.000Z',
    ...(text ? { embedding: hashedEmbedding(text) } : {}),
    ...rest,
  });
}

export function demoRecipe(): Recipe {
  const url = new URL('../../../examples/demo-project/shards/first-light/recipe.json', import.meta.url);
  return parseRecipe(JSON.parse(readFileSync(fileURLToPath(url), 'utf8')));
}

/** Analyses for the demo shard's assets, written by hand to resemble what the AI step returns. */
export function demoAnalyses(recipe: Recipe): Map<string, Analysis> {
  const moon = { name: 'Moon', type: 'place' as const, salience: 0.8 };
  const apollo = { name: 'Apollo 11', type: 'event' as const, salience: 0.9 };
  const grey = [{ color: '#6f6b66', weight: 0.6 }, { color: '#1a1a1a', weight: 0.4 }];
  const by: Record<string, Partial<AnalysisInput> & { text?: string }> = {
    footprint: { entities: [moon, apollo, { name: 'bootprint', type: 'object', salience: 0.9 }], palette: grey, mood: { valence: 0.3, arousal: 0.3, tags: ['still', 'awed'] }, text: 'A bootprint in grey lunar dust, Apollo 11 on the Moon.' },
    earthrise: { entities: [moon, { name: 'Earth', type: 'place', salience: 0.9 }, apollo], palette: [{ color: '#2a4a8a', weight: 0.3 }, ...grey], mood: { valence: 0.6, arousal: 0.4, tags: ['awed'] }, text: 'Earth rising over the grey Moon horizon seen from lunar orbit.' },
    marble: { entities: [{ name: 'Earth', type: 'place', salience: 1 }, { name: 'Africa', type: 'place', salience: 0.6 }], palette: [{ color: '#2a5aa8', weight: 0.5 }, { color: '#f4f4f2', weight: 0.3 }, { color: '#000000', weight: 0.2 }], mood: { valence: 0.7, arousal: 0.3, tags: ['calm'] }, text: 'The whole Earth, blue ocean and white cloud, Africa visible.' },
    broadcast: { entities: [apollo, { name: 'Saturn V', type: 'object', salience: 0.8 }], palette: [{ color: '#d8c39a', weight: 0.5 }, { color: '#1a1a1a', weight: 0.5 }], mood: { valence: 0.4, arousal: 0.8, tags: ['tense', 'awed'] }, themes: ['launch', 'archival footage'], text: 'Archival footage of the Saturn V launch of Apollo 11.' },
    voice: { entities: [apollo, { name: 'Houston', type: 'place', salience: 0.6 }], mood: { valence: 0.3, arousal: 0.6, tags: ['tense'] }, text: 'Radio voices from Houston during the Apollo 11 landing.' },
    letter: { entities: [moon, { name: 'Ruth', type: 'person', salience: 0.9 }], palette: [{ color: '#d4af37', weight: 1 }], mood: { valence: 0.5, arousal: 0.2, tags: ['wistful'] }, stats: { chars: 120 }, text: 'A short letter to Ruth about watching the Moon.' },
    shell: { entities: [{ name: 'seashell', type: 'object', salience: 1 }], palette: [{ color: '#f3ead2', weight: 0.8 }, { color: '#c8a47a', weight: 0.2 }], mood: { valence: 0.4, arousal: 0.1, tags: ['calm'] }, text: 'A pale spiral seashell.' },
  };
  const chars = 'abcdef0123456789';
  const out = new Map<string, Analysis>();
  recipe.items.forEach((item, i) => {
    const kind = recipe.assets[item.asset].kind;
    out.set(item.asset, analysis(chars[i], kind, by[item.id] ?? {}));
  });
  return out;
}
