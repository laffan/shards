import { describe, expect, it } from 'vitest';
import { applyOperations, assistRequest, parseAssistReply } from '../src/assist';
import { type IntakeHost, analysisCost, analysisPath, analyzeItem } from '../src/pipeline';
import { ANALYSIS_OUTPUT_SCHEMA, FEATURES, parseModelAnalysis, textRequest, videoRequest } from '../src/prompts';
import { ASSIST_OUTPUT_SCHEMA } from '../src/assist';
import { demoRecipe, hash } from './fixtures';

/** Walk a JSON Schema and check it stays inside what both providers' structured outputs accept. */
function checkPortable(schema: unknown, path = '$'): string[] {
  const problems: string[] = [];
  if (!schema || typeof schema !== 'object') return problems;
  const s = schema as Record<string, unknown>;
  for (const k of ['minimum', 'maximum', 'multipleOf', 'minLength', 'maxLength', 'pattern', 'maxItems', 'minItems'])
    if (k in s) problems.push(`${path}: ${k}`);
  if (s.type === 'object') {
    if (s.additionalProperties !== false) problems.push(`${path}: additionalProperties must be false`);
    const props = Object.keys((s.properties ?? {}) as object);
    const req = (s.required ?? []) as string[];
    for (const p of props) if (!req.includes(p)) problems.push(`${path}.${p}: not required`);
    for (const [k, v] of Object.entries((s.properties ?? {}) as object)) problems.push(...checkPortable(v, `${path}.${k}`));
  }
  if (s.type === 'array') problems.push(...checkPortable(s.items, `${path}[]`));
  return problems;
}

describe('prompts', () => {
  it('uses only portable JSON Schema', () => {
    expect(checkPortable(ANALYSIS_OUTPUT_SCHEMA)).toEqual([]);
    expect(checkPortable(ASSIST_OUTPUT_SCHEMA)).toEqual([]);
  });

  it('reads model replies leniently', () => {
    const m = parseModelAnalysis(
      {
        summary: ' A photo. ',
        entities: [
          { name: 'Moon', type: 'place', salience: 3, at: [] },
          { name: 'the moon', type: 'place', salience: 0.2, at: [4, 999] },
          { name: '', type: 'person', salience: 1, at: [] },
          { name: 'Thing', type: 'gadget', salience: 0.5, at: [] },
        ],
        palette: [{ color: '#ABC', weight: 2, name: 'x' }, { color: 'blue', weight: 0.5, name: '' }, { color: '#000000', weight: 1, name: '' }],
        mood: { valence: -4, arousal: 0.5, tags: ['calm', ''] },
        themes: ['a', 'a', 'b'],
        timestamps: [{ at: 5, label: 'b' }, { at: 1, label: 'a' }, { at: 50, label: 'too late' }],
        faces: { count: 1.6, notes: [] },
      },
      10,
    );
    expect(m.summary).toBe('A photo.');
    expect(m.entities).toEqual([
      { name: 'Moon', type: 'place', salience: 1, at: [4] },
      { name: 'Thing', type: 'other', salience: 0.5, at: [] },
    ]);
    expect(m.palette.map((p) => p.color)).toEqual(['#aabbcc', '#000000']);
    expect(m.palette[0].weight + m.palette[1].weight).toBeCloseTo(1, 3);
    expect(m.mood).toEqual({ valence: -1, arousal: 0.5, tags: ['calm'] });
    expect(m.themes).toEqual(['a', 'b']);
    expect(m.timestamps).toEqual([{ at: 1, label: 'a' }, { at: 5, label: 'b' }]);
    expect(m.faces).toEqual({ count: 2, notes: [] });
    expect(() => parseModelAnalysis('nope')).toThrow();
  });

  it('builds requests per kind', () => {
    const t = textRequest({ kind: 'text', name: 'letter.txt' }, 'Dear Ruth');
    expect(t.feature).toBe('analysis.text');
    expect(t.parts[0]).toMatchObject({ type: 'text' });
    expect((t.parts[0] as { text: string }).text).toContain('letter.txt');
    const v = videoRequest({ kind: 'video', duration: 10 }, [{ at: 1, image: { type: 'image', path: 'x.jpg' } }], '[0.0] hello');
    expect(v.feature).toBe('analysis.vision');
    expect(v.parts.map((p) => p.type)).toEqual(['text', 'image', 'text']);
    expect(FEATURES.map((f) => f.id)).toEqual(['analysis.text', 'analysis.vision', 'transcription', 'embedding', 'assist']);
  });
});

function fakeHost(overrides: Partial<IntakeHost> = {}): IntakeHost & { calls: string[]; logs: string[] } {
  const calls: string[] = [];
  const logs: string[] = [];
  const px = (r: number, g: number, b: number) => ({ data: new Uint8ClampedArray(Array.from({ length: 64 * 4 }, (_, i) => [r, g, b, 255][i % 4])), width: 8, height: 8 });
  return {
    calls,
    logs,
    async readText() {
      return 'A grey morning in Dayton. Ruth wrote to Neil Armstrong about the Moon.';
    },
    async pixels() {
      return px(120, 118, 110);
    },
    async encodedImage() {
      return { mediaType: 'image/jpeg', data: 'AAAA' };
    },
    async frames(times) {
      return times.map((at) => ({ at, image: { mediaType: 'image/jpeg' as const, data: 'AAAA' }, pixels: px(200, 180, 120) }));
    },
    async views(count) {
      return Array.from({ length: count }, () => ({ image: { mediaType: 'image/png' as const, data: 'AAAA' }, pixels: px(240, 230, 210) }));
    },
    async sound() {
      return { channels: [new Float32Array(16000 * 3)], rate: 16000 };
    },
    async duration() {
      return 3;
    },
    async structured(req) {
      calls.push(req.feature);
      return {
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        costUsd: 0.01,
        json: {
          summary: 'A memory.',
          entities: [{ name: 'Moon', type: 'place', salience: 0.9, at: [] }],
          palette: [{ color: '#223344', weight: 1, name: 'night' }],
          mood: { valence: 0.2, arousal: 0.3, tags: ['quiet'] },
          themes: ['night'],
          timestamps: [{ at: 1.5, label: 'a word' }],
          faces: { count: 0, notes: [] },
        },
      };
    },
    async transcribe() {
      calls.push('transcription');
      return { provider: 'openai', model: 'whisper-1', costUsd: 0.0003, transcript: { model: 'openai/whisper-1', text: 'Hello Moon.', segments: [{ start: 0.5, end: 1.6, text: 'Hello Moon.' }], timed: true } };
    },
    async embed(texts) {
      calls.push('embedding');
      return { provider: 'openai', model: 'text-embedding-3-small', costUsd: 0.000001, vectors: texts.map(() => [0.6, 0.8, 0]) };
    },
    log(level, message) {
      logs.push(`${level}: ${message}`);
    },
    ...overrides,
  };
}

const now = () => new Date('2026-12-11T12:00:00Z');

describe('analyzeItem', () => {
  it('works offline: local palette, guessed names, hashed embedding', async () => {
    const host = fakeHost();
    const a = await analyzeItem(host, { hash: hash('a'), kind: 'text', name: 'letter.txt' }, { ai: { text: false, vision: false, transcription: false, embedding: false }, now });
    expect(host.calls).toEqual([]);
    expect(a.palette[0].name).toBe('grey');
    expect(a.entities.map((e) => e.name)).toEqual(expect.arrayContaining(['Dayton', 'Neil Armstrong', 'Moon']));
    expect(a.embedding?.model).toBe('local/hashed-256');
    expect(a.stats.chars).toBeGreaterThan(20);
  });

  it('keeps the pixel palette for photos and takes the rest from the vision model', async () => {
    const host = fakeHost();
    const a = await analyzeItem(host, { hash: hash('b'), kind: 'photo' }, { now });
    expect(host.calls).toEqual(['analysis.vision', 'embedding']);
    expect(a.palette[0].color).not.toBe('#223344');
    expect(a.summary).toBe('A memory.');
    expect(a.embedding).toEqual({ model: 'openai/text-embedding-3-small', dims: 3, vector: [0.6, 0.8, 0] });
    expect(analysisCost([a])).toBeCloseTo(0.010001, 6);
  });

  it('transcribes audio then analyses the transcript', async () => {
    const host = fakeHost();
    const a = await analyzeItem(host, { hash: hash('c'), kind: 'audio' }, { now });
    expect(host.calls).toEqual(['transcription', 'analysis.text', 'embedding']);
    expect(a.transcript?.segments[0]).toEqual({ start: 0.5, end: 1.6, text: 'Hello Moon.' });
    expect(a.timestamps).toEqual([{ at: 1.5, label: 'a word' }]);
    expect(a.stats.duration).toBe(3);
  });

  it('samples video frames and sound', async () => {
    const host = fakeHost();
    const a = await analyzeItem(host, { hash: hash('d'), kind: 'video' }, { now });
    expect(host.calls).toEqual(['transcription', 'analysis.vision', 'embedding']);
    expect(a.palette.length).toBeGreaterThan(0);
    expect(a.transcript?.text).toBe('Hello Moon.');
  });

  it('records a failing step and carries on', async () => {
    const host = fakeHost({
      async structured() {
        throw new Error('no model assigned to analysis.vision');
      },
    });
    const a = await analyzeItem(host, { hash: hash('e'), kind: 'model', name: 'seashell.glb' }, { now });
    const failed = a.steps.find((s) => !s.ok);
    expect(failed).toMatchObject({ step: 'analysis.vision', error: 'no model assigned to analysis.vision' });
    expect(a.palette.length).toBeGreaterThan(0);
    expect(a.embedding).toBeDefined();
    expect(host.logs.some((l) => l.startsWith('warn:'))).toBe(true);
  });

  it('stops when aborted', async () => {
    const c = new AbortController();
    c.abort();
    await expect(analyzeItem(fakeHost(), { hash: hash('f'), kind: 'text' }, { signal: c.signal })).rejects.toThrow();
  });

  it('names analysis files after the content hash', () => {
    expect(analysisPath(hash('ab'))).toBe('library/analysis/abababababababab.json');
  });
});

describe('assist', () => {
  const recipe = demoRecipe();

  it('describes the shard and the grammar', () => {
    const r = assistRequest(recipe, 'tear the footprint more', { selection: ['footprint'] });
    expect(r.feature).toBe('assist');
    const text = (r.parts[0] as { text: string }).text;
    expect(text).toContain('photo.torn');
    expect(text).toContain('Selected items: footprint');
    expect(r.system).toContain('effects.bleed');
  });

  it('applies valid operations, clamps ranges, and rejects the rest', () => {
    const reply = parseAssistReply({
      reply: 'Done.',
      operations: [
        { target: 'item:footprint', path: 'distortion', value: '1.7' },
        { target: 'item:footprint', path: 'params.pieces', value: '99' },
        { target: 'core', path: 'color', value: '"#88aaff"' },
        { target: 'item:earthrise', path: 'effects.bleed.marble', value: '0.5' },
        { target: 'link:letter:marble', path: 'strength', value: '0.4' },
        { target: 'item:footprint', path: 'asset', value: '"x"' },
        { target: 'shard', path: 'seed', value: '1' },
        { target: 'item:nope', path: 'distortion', value: '0.1' },
        { target: 'item:voice', path: 'style', value: '"photo.torn"' },
        { target: 'item:marble', path: 'params.arrangement', value: 'scatter' },
      ],
    });
    const { recipe: out, applied, rejected } = applyOperations(recipe, reply.operations);
    const item = (id: string) => out.items.find((i) => i.id === id)!;
    expect(applied.length).toBe(6);
    expect(rejected.map((r) => r.op.path)).toEqual(['asset', 'seed', 'distortion', 'style']);
    expect(item('footprint').distortion).toBe(1);
    expect(item('footprint').params.pieces).toBe(24);
    expect(out.core.color).toBe('#88aaff');
    expect(item('earthrise').effects.bleed).toContainEqual({ into: 'marble', amount: 0.5 });
    expect(out.links).toContainEqual({ a: 'letter', b: 'marble', strength: 0.4 });
    expect(item('marble').params.arrangement).toBe('scatter');
    // Removing: a zero bleed and a zero link.
    const removed = applyOperations(out, [
      { target: 'item:earthrise', path: 'effects.bleed.marble', value: '0' },
      { target: 'link:marble:letter', path: 'strength', value: '0' },
    ]).recipe;
    expect(removed.items.find((i) => i.id === 'earthrise')!.effects.bleed.some((b) => b.into === 'marble')).toBe(false);
    expect(removed.links.some((l) => l.a === 'letter' && l.b === 'marble')).toBe(false);
  });
});
