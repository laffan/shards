/**
 * Text helpers that need no network: tokens, a hashed bag-of-words embedding,
 * colours named in a text, and a rough guess at the names in it.
 *
 * These are the offline fallbacks. They let a project with no API keys still
 * get a palette, an embedding and some shared names, so the graph and the
 * layout have something to work with; an AI pass replaces the guesses.
 */
import { hashString } from '@shards/core/random';
import type { Analysis, Embedding, Entity, Swatch } from './schema';

const STOPWORDS = new Set(
  `a about above after again against all also am an and any are as at be because been before being below between
  both but by can could did do does doing down during each few for from further had has have having he her here hers
  herself him himself his how i if in into is it its itself just me more most my myself no nor not now of off on once
  only or other our ours ourselves out over own same she should so some such than that the their theirs them
  themselves then there these they this those through to too under until up very was we were what when where which
  while who whom why will with would you your yours yourself yourselves one two us said say says get got go went like
  will shall may might must its it's i'm i've i'd don't didn't can't won't isn't wasn't aren't there's that's what's
  let's oh yeah ok okay um uh`.split(/\s+/),
);

/** Lower-case words of two or more letters, stop words removed. */
export function tokenize(text: string): string[] {
  const words = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu);
  if (!words) return [];
  return words
    .map((w) => w.replace(/['’]s$/, '').replace(/['’-]+$/, ''))
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w));
}

/** A crude stem so "rockets" meets "rocket" and "walking" meets "walk". */
function stem(word: string): string {
  if (word.length > 5 && word.endsWith('ing')) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith('es') && !word.endsWith('ses')) return word.slice(0, -1);
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  if (word.length > 4 && word.endsWith('ed')) return word.slice(0, -2);
  return word;
}

export const HASHED_MODEL = 'local/hashed-256';

/**
 * Feature hashing of stemmed words and word pairs into `dims` signed buckets,
 * with sublinear term frequency, L2-normalised. Similar wording gives a high
 * cosine; it knows nothing of meaning (a synonym is a different word).
 */
export function hashedEmbedding(text: string, dims = 256): Embedding {
  const vector = new Array<number>(dims).fill(0);
  const tokens = tokenize(text).map(stem);
  const counts = new Map<string, number>();
  const add = (f: string, w: number) => counts.set(f, (counts.get(f) ?? 0) + w);
  tokens.forEach((t, i) => {
    add(t, 1);
    if (i > 0) add(`${tokens[i - 1]} ${t}`, 0.5);
  });
  for (const [feature, tf] of counts) {
    const h = hashString(feature);
    const sign = hashString(feature, 0x2545f491) & 1 ? 1 : -1;
    vector[h % dims] += sign * (1 + Math.log(tf));
  }
  const norm = Math.hypot(...vector) || 1;
  return {
    model: dims === 256 ? HASHED_MODEL : `local/hashed-${dims}`,
    dims,
    vector: vector.map((v) => Math.round((v / norm) * 1e4) / 1e4),
  };
}

/** Colours a text may name, with the swatch each stands for. */
export const COLOR_WORDS: Readonly<Record<string, string>> = {
  red: '#c0392b', crimson: '#a51c30', scarlet: '#d8261c', ruby: '#9b111e', blood: '#7a0a0a', maroon: '#6b1e23',
  burgundy: '#6d1a36', rose: '#e8a0a8', pink: '#f2a6c0', coral: '#f0806a', salmon: '#f4a080', peach: '#f7c6a0',
  orange: '#e8731c', amber: '#f0a020', rust: '#a4471c', copper: '#b87333', bronze: '#8c6239', ember: '#d0461b',
  fire: '#e2581d', gold: '#d4af37', golden: '#d4af37', honey: '#e2a640', saffron: '#f2b631', mustard: '#d0a020',
  yellow: '#f2d22e', lemon: '#f6e15a', cream: '#f3ead2', ivory: '#f6f1e1', beige: '#e3d5b8', sand: '#d8c39a',
  tan: '#c8a47a', khaki: '#b8ad7a', ochre: '#c7882b', sepia: '#704214', brown: '#6e4b2a', chocolate: '#4a2c17',
  coffee: '#5a3a22', olive: '#7a7a2a', moss: '#5f7a3a', green: '#3f8f3f', emerald: '#2a8a5a', jade: '#3a9a7a',
  mint: '#a8e0c0', teal: '#1f7a7a', turquoise: '#36c2c0', cyan: '#3ac8e0', sea: '#2e6f8e', ocean: '#1e4f7a',
  sky: '#8ec5ea', azure: '#3a8ee6', blue: '#2a5aa8', cobalt: '#1f47a8', navy: '#1a2a5a', indigo: '#3a2a7a',
  violet: '#7a4ab8', purple: '#6a3a9a', lilac: '#c8a8e0', lavender: '#b8a8e0', magenta: '#c0308a', black: '#0c0c0c',
  ink: '#141820', charcoal: '#2e2e30', smoke: '#7a7a78', ash: '#a8a6a0', slate: '#5a6470', grey: '#8a8a8a',
  gray: '#8a8a8a', silver: '#c0c0c8', white: '#f4f4f2', snow: '#fafafa', pale: '#e8e4dc',
};

/** A palette from the colour words in a text, weighted by how often each appears. */
export function colorWords(text: string): Swatch[] {
  const counts = new Map<string, number>();
  for (const word of tokenize(text)) {
    const w = COLOR_WORDS[word] ? word : COLOR_WORDS[stem(word)] ? stem(word) : null;
    if (w) counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  const total = [...counts.values()].reduce((a, b) => a + b, 0);
  return [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 8)
    .map(([name, n]) => ({ color: COLOR_WORDS[name], weight: Math.round((n / total) * 1000) / 1000, name }));
}

const MONTHS = 'January|February|March|April|May|June|July|August|September|October|November|December';
const DATE = new RegExp(`\\b(?:(?:${MONTHS})\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?|\\d{1,2}\\s+(?:${MONTHS})(?:\\s+\\d{4})?|(?:1[5-9]|20)\\d{2}s?)\\b`, 'g');
const NAME = /\b\p{Lu}[\p{L}'’-]+(?:\s+(?:(?:of|the|de|da|del|van|von|la|le)\s+)?\p{Lu}[\p{L}'’-]+)*/gu;
const NOT_NAMES = new Set(['I', 'The', 'A', 'An', 'It', 'He', 'She', 'We', 'They', 'You', 'This', 'That', 'There', 'Then', 'But', 'And', 'So', 'If', 'When', 'What', 'My', 'Our', 'His', 'Her', 'Their', 'In', 'On', 'At', 'Of', 'For', 'With', 'Yes', 'No', 'Oh', 'Okay', 'Well', 'Now']);

/**
 * Capitalised phrases and dates, as a stand-in for named-entity recognition
 * when no model is available. A capitalised word that starts a sentence counts
 * only if it also appears mid-sentence. Types are unknown (`other`) except dates.
 */
export function guessEntities(text: string, max = 24): Entity[] {
  const counts = new Map<string, { name: string; n: number; type: Entity['type'] }>();
  const bump = (name: string, type: Entity['type']) => {
    const key = normalizeName(name);
    if (!key) return;
    const e = counts.get(key) ?? { name, n: 0, type };
    e.n++;
    counts.set(key, e);
  };
  for (const m of text.matchAll(DATE)) bump(m[0], 'date');
  const midSentence = new Set<string>();
  const sentenceStarts: string[] = [];
  for (const m of text.matchAll(NAME)) {
    const before = text.slice(Math.max(0, (m.index ?? 0) - 3), m.index).trim();
    const starts = (m.index ?? 0) === 0 || /[.!?:"“”]$/.test(before) || /\n\s*$/.test(text.slice(0, m.index));
    let name = m[0];
    // Drop a leading sentence word such as "The" from "The Moon".
    const words = name.split(/\s+/);
    while (words.length > 1 && NOT_NAMES.has(words[0])) words.shift();
    name = words.join(' ');
    if (NOT_NAMES.has(name) || /^\d/.test(name)) continue;
    if (starts && words.length === 1) sentenceStarts.push(name);
    else {
      midSentence.add(normalizeName(name));
      bump(name, 'other');
    }
  }
  for (const name of sentenceStarts) if (midSentence.has(normalizeName(name))) bump(name, 'other');
  const list = [...counts.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)).slice(0, max);
  const top = list[0]?.n ?? 1;
  return list.map((e) => ({ name: e.name, type: e.type, salience: Math.round((0.3 + (0.6 * e.n) / top) * 100) / 100, at: [] }));
}

/** The comparable form of a name: lower case, no accents, no leading article, single spaces. */
export function normalizeName(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/['’]s\b/g, '')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/^\s*(the|a|an)\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The text an item is embedded by: what it is, its names, themes and mood,
 * then as much of its own words (text or transcript) as fits.
 */
export function digest(analysis: Pick<Analysis, 'name' | 'summary' | 'entities' | 'themes' | 'mood' | 'transcript'>, body = '', maxChars = 6000): string {
  const parts: string[] = [];
  if (analysis.summary) parts.push(analysis.summary);
  if (analysis.entities.length) parts.push(`Names: ${analysis.entities.map((e) => e.name).join(', ')}.`);
  if (analysis.themes.length) parts.push(`Themes: ${analysis.themes.join(', ')}.`);
  if (analysis.mood?.tags.length) parts.push(`Mood: ${analysis.mood.tags.join(', ')}.`);
  const words = body || analysis.transcript?.text || '';
  let out = parts.join('\n');
  if (words) out += `${out ? '\n\n' : ''}${words}`;
  if (!out && analysis.name) out = analysis.name;
  return out.length > maxChars ? out.slice(0, maxChars) : out;
}
