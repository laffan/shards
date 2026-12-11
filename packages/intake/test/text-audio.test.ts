import { describe, expect, it } from 'vitest';
import { encodeWav, mergeTranscripts, pieces, resample, speechPieces, spreadText, transcriptLines } from '../src/audio';
import { cosine } from '../src/graph';
import { colorWords, digest, guessEntities, hashedEmbedding, normalizeName, tokenize } from '../src/text';

describe('text', () => {
  it('tokenizes without stop words', () => {
    expect(tokenize("The Eagle has landed, and it's quiet.")).toEqual(['eagle', 'landed', 'quiet']);
  });

  it('embeds similar wording closer than different wording', () => {
    const a = hashedEmbedding('The rocket lifted off from the launch pad at dawn, trailing fire.');
    const b = hashedEmbedding('At dawn the rockets lifted off the launch pad in a trail of fire.');
    const c = hashedEmbedding('My grandmother kept her recipes in a tin box above the stove.');
    expect(a.dims).toBe(256);
    expect(a.vector.length).toBe(256);
    expect(cosine(a.vector, b.vector)).toBeGreaterThan(0.5);
    expect(cosine(a.vector, c.vector)).toBeLessThan(0.2);
    expect(hashedEmbedding('same words')).toEqual(hashedEmbedding('same words'));
  });

  it('reads colours named in a text', () => {
    const p = colorWords('A grey morning over grey water, a red coat, and gold light on the hills.');
    expect(p[0]).toMatchObject({ name: 'grey', weight: 0.5 });
    expect(p.map((s) => s.name)).toEqual(['grey', 'gold', 'red']);
  });

  it('guesses names and dates', () => {
    const e = guessEntities(
      'On July 20, 1969 we watched at Aunt Ruth’s house in Dayton. Neil Armstrong stepped out. Later, Armstrong said little. Dayton was hot that summer.',
    );
    const names = e.map((x) => x.name);
    expect(names).toContain('July 20, 1969');
    expect(names).toContain('Neil Armstrong');
    expect(names).toContain('Dayton');
    expect(names).not.toContain('On');
    expect(names).not.toContain('Later');
    expect(e.find((x) => x.name === 'July 20, 1969')?.type).toBe('date');
  });

  it('normalises names for comparison', () => {
    expect(normalizeName('The Moon')).toBe('moon');
    expect(normalizeName('Café Müller’s')).toBe('cafe muller');
  });

  it('builds a digest from the analysis', () => {
    const d = digest({ summary: 'A letter.', entities: [{ name: 'Ruth', type: 'person', salience: 1, at: [] }], themes: ['home'], mood: undefined, transcript: undefined }, 'Dear Ruth');
    expect(d).toBe('A letter.\nNames: Ruth.\nThemes: home.\n\nDear Ruth');
  });
});

describe('audio', () => {
  it('cuts long sound into overlapping pieces of at most ten minutes', () => {
    expect(pieces(100)).toEqual([{ start: 0, end: 100 }]);
    const p = pieces(1500);
    expect(p).toEqual([
      { start: 0, end: 600 },
      { start: 599, end: 1199 },
      { start: 1198, end: 1500 },
    ]);
  });

  it('writes a valid 16-bit mono WAV header', () => {
    const wav = encodeWav(new Float32Array([0, 1, -1, 0.5]), 16000);
    const v = new DataView(wav.buffer);
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe('RIFF');
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe('WAVE');
    expect(v.getUint32(24, true)).toBe(16000);
    expect(v.getUint16(22, true)).toBe(1);
    expect(v.getUint32(40, true)).toBe(8);
    expect(v.getInt16(46, true)).toBe(32767);
    expect(v.getInt16(48, true)).toBe(-32768);
  });

  it('resamples to speech rate and keeps each piece under 25 MB', () => {
    expect(resample(new Float32Array(48000), 48000, 16000).length).toBe(16000);
    expect(resample(new Float32Array(8000), 8000, 16000).length).toBe(16000);
    const channels = [new Float32Array(44100 * 2), new Float32Array(44100 * 2)];
    const out = speechPieces(channels, 44100, 1.5);
    expect(out.map((p) => p.span)).toEqual([{ start: 0, end: 1.5 }, { start: 0.75, end: 2 }]);
    expect(out[0].wav.length).toBe(44 + 24000 * 2);
    // An overlap as long as the piece still moves forward.
    expect(pieces(3, 1, 1).length).toBe(5);
    // Ten minutes at 16 kHz, 16-bit mono:
    expect(44 + 600 * 16000 * 2).toBeLessThan(25 * 1024 * 1024);
  });

  it('merges piece transcripts on one timeline without the overlap twice', () => {
    const t = mergeTranscripts([
      { offset: 599, transcript: { model: 'm', text: '', timed: true, segments: [{ start: 0.2, end: 2, text: 'end of word' }, { start: 3, end: 5, text: 'next' }] } },
      { offset: 0, transcript: { model: 'm', text: '', timed: true, segments: [{ start: 597, end: 600, text: 'end of word' }] } },
    ])!;
    expect(t.segments.map((s) => s.start)).toEqual([597, 602]);
    expect(t.text).toBe('end of word next');
    expect(transcriptLines(t)).toBe('[597.0] end of word\n[602.0] next');
  });

  it('spreads untimed text over a span by sentence length', () => {
    const s = spreadText('One. Two two two.', { start: 0, end: 10 });
    expect(s.length).toBe(2);
    expect(s[0].start).toBe(0);
    expect(s[1].end).toBe(10);
    expect(s[0].end).toBeLessThan(s[1].end - s[1].start);
  });
});
