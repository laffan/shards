/**
 * What intake asks a language or vision model, and how it reads the answer.
 *
 * The prompts and the output schema live here, in TypeScript, so they are
 * tested and shared; the editor hands them to its Rust side, which holds the
 * API keys, picks the provider and model assigned to the feature, and makes
 * the call. The schema is written to the subset both providers' structured
 * output modes accept: every object closed (`additionalProperties: false`),
 * every property required, no numeric or string-length constraints (ranges
 * are stated in descriptions and enforced by `parseModelAnalysis`).
 */
import type { MediaKind } from '@shards/core/recipe';
import { normalizeHex } from './color';
import { type Entity, ENTITY_TYPES, type Faces, type Moment, type Mood, type Swatch } from './schema';
import { normalizeName } from './text';

/** Content parts of a request. Images are base64 (from the webview) or a project-relative path (read by Rust). */
export type Part =
  | { type: 'text'; text: string }
  | { type: 'image'; mediaType: 'image/jpeg' | 'image/png' | 'image/webp'; data: string }
  | { type: 'image'; path: string };

/** The AI features a model is assigned to in Settings → AI. */
export const FEATURES = [
  { id: 'analysis.text', label: 'Text analysis', needs: 'text', help: 'Texts and transcripts: names, colours, mood, moments.' },
  { id: 'analysis.vision', label: 'Image analysis', needs: 'vision', help: 'Photos, video frames and renders of 3D models.' },
  { id: 'transcription', label: 'Transcription', needs: 'audio', help: 'Speech in audio and video, with timestamps where the model gives them.' },
  { id: 'embedding', label: 'Embeddings', needs: 'embedding', help: 'Vectors for similarity between items.' },
  { id: 'assist', label: 'Edit requests', needs: 'text', help: 'Requests typed in the inspector, turned into recipe changes.' },
] as const;
export type FeatureId = (typeof FEATURES)[number]['id'];

export interface StructuredRequest {
  feature: FeatureId;
  system: string;
  parts: Part[];
  /** JSON Schema for the reply. */
  schema: Record<string, unknown>;
  /** Short identifier for the schema (OpenAI requires one). */
  schemaName: string;
  maxTokens?: number;
}

const str = (description: string) => ({ type: 'string', description });
const num = (description: string) => ({ type: 'number', description });
const obj = (properties: Record<string, unknown>, description?: string) => ({
  type: 'object',
  ...(description ? { description } : {}),
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});
const arr = (items: unknown, description: string) => ({ type: 'array', description, items });

/** The reply every analysis request asks for. */
export const ANALYSIS_OUTPUT_SCHEMA: Record<string, unknown> = obj({
  summary: str('One or two plain sentences: what this is and what it holds.'),
  entities: arr(
    obj({
      name: str('The name as the material gives it, e.g. "Neil Armstrong", "Tranquility Base", "1969".'),
      type: { type: 'string', enum: [...ENTITY_TYPES] },
      salience: num('0 to 1: how central it is to the item.'),
      at: arr({ type: 'number' }, 'Seconds where it is seen or mentioned; empty when the item has no timeline.'),
    }),
    'People, places, objects, organisations, events, dates and ideas in the item, most central first, at most 24.',
  ),
  palette: arr(
    obj({
      color: str('#rrggbb'),
      weight: num('0 to 1: share of the item this colour covers or how strongly the text evokes it.'),
      name: str('A short name for the colour, e.g. "lunar grey".'),
    }),
    'Three to eight colours: those that dominate the image, or that a text names or evokes.',
  ),
  mood: obj({
    valence: num('-1 (unpleasant) to 1 (pleasant).'),
    arousal: num('0 (calm) to 1 (intense).'),
    tags: arr({ type: 'string' }, 'Two to five words for the mood, e.g. "wistful", "awed".'),
  }),
  themes: arr({ type: 'string' }, 'Three to eight short themes, e.g. "first steps", "distance from home".'),
  timestamps: arr(
    obj({ at: num('Seconds from the start.'), label: str('What happens there, a few words.') }),
    'Notable moments in time-based media, at most 12; empty for a photo, text or model.',
  ),
  faces: obj(
    {
      count: { type: 'integer', description: 'Visible human faces; 0 when there are none or the item has no images.' },
      notes: arr({ type: 'string' }, 'Expression and position of each face, without saying who it is.'),
    },
    'Faces seen in the images.',
  ),
});

const SYSTEM = `You analyse one piece of a personal collection of memories. Each piece is a text, a photograph, a 3D model, a sound recording or a video. Your description is used to find connections between pieces (shared people, places, colours, moods) and to arrange them, so be concrete and literal.

Rules:
- Report what the material shows or says. Do not invent details.
- Never identify a person from their face or body. Name a person only when the material itself names them: a caption, visible text, spoken words, or the file name.
- Name a place only when landmarks, signs, captions or speech support it; lower the salience when you are unsure.
- Colours are hex values. For images, the colours that cover the most area. For text and speech, colours named or strongly evoked.
- Moments ("timestamps") use seconds taken from the frame times or transcript times you are given.
- Use English for the summary, themes and tags. Keep names in the language the material uses.`;

export interface ItemInfo {
  kind: MediaKind;
  /** The file's original name. */
  name?: string;
  /** Seconds, for audio and video. */
  duration?: number;
}

const header = (info: ItemInfo, what: string) =>
  `${what}${info.name ? ` The file is named "${info.name}".` : ''}${info.duration ? ` It runs ${info.duration.toFixed(1)} s.` : ''}`;

/** Most characters of a text sent for analysis; longer texts are cut with a note. */
export const MAX_TEXT_CHARS = 60_000;

function clip(text: string): string {
  if (text.length <= MAX_TEXT_CHARS) return text;
  return `${text.slice(0, MAX_TEXT_CHARS)}\n[… ${text.length - MAX_TEXT_CHARS} more characters not shown]`;
}

export function textRequest(info: ItemInfo, text: string): StructuredRequest {
  return {
    feature: 'analysis.text',
    system: SYSTEM,
    schemaName: 'shard_item_analysis',
    schema: ANALYSIS_OUTPUT_SCHEMA,
    parts: [{ type: 'text', text: `${header(info, 'A text.')}\n\n<text>\n${clip(text)}\n</text>` }],
  };
}

export function photoRequest(info: ItemInfo, image: Part): StructuredRequest {
  return {
    feature: 'analysis.vision',
    system: SYSTEM,
    schemaName: 'shard_item_analysis',
    schema: ANALYSIS_OUTPUT_SCHEMA,
    parts: [image, { type: 'text', text: `${header(info, 'A photograph.')} Describe it.` }],
  };
}

export function modelRequest(info: ItemInfo, views: Part[]): StructuredRequest {
  return {
    feature: 'analysis.vision',
    system: SYSTEM,
    schemaName: 'shard_item_analysis',
    schema: ANALYSIS_OUTPUT_SCHEMA,
    parts: [
      ...views,
      {
        type: 'text',
        text: `${header(info, `${views.length} renders of one 3D model, from different angles on a transparent background.`)} Describe the object: what it is, its materials, colours and the themes it suggests.`,
      },
    ],
  };
}

/** Audio is analysed through its transcript. */
export function audioRequest(info: ItemInfo, transcript: string): StructuredRequest {
  return {
    feature: 'analysis.text',
    system: SYSTEM,
    schemaName: 'shard_item_analysis',
    schema: ANALYSIS_OUTPUT_SCHEMA,
    parts: [
      {
        type: 'text',
        text: `${header(info, 'A sound recording, given as its transcript; each line starts with its time in seconds.')}\n\n<transcript>\n${clip(transcript || '(no speech found)')}\n</transcript>`,
      },
    ],
  };
}

/** Video is analysed from sampled frames (each labelled with its time) and its transcript. */
export function videoRequest(info: ItemInfo, frames: { at: number; image: Part }[], transcript: string): StructuredRequest {
  const parts: Part[] = [];
  for (const f of frames) {
    parts.push({ type: 'text', text: `Frame at ${f.at.toFixed(1)} s:` }, f.image);
  }
  parts.push({
    type: 'text',
    text: `${header(info, `A video, given as ${frames.length} frames and the transcript of its sound; transcript lines start with their time in seconds.`)}\n\n<transcript>\n${clip(transcript || '(no speech found)')}\n</transcript>`,
  });
  return { feature: 'analysis.vision', system: SYSTEM, schemaName: 'shard_item_analysis', schema: ANALYSIS_OUTPUT_SCHEMA, parts };
}

export interface ModelAnalysis {
  summary: string;
  entities: Entity[];
  palette: Swatch[];
  mood?: Mood;
  themes: string[];
  timestamps: Moment[];
  faces?: Faces;
}

const clamp = (v: unknown, lo: number, hi: number, d: number) =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d;
const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const record = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

/**
 * Read a model's reply leniently: clamp numbers into range, drop entries that
 * cannot be repaired, merge entities that name the same thing, and cap list
 * lengths. Never throws on a well-formed object; throws on anything else.
 */
export function parseModelAnalysis(json: unknown, duration?: number): ModelAnalysis {
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error('the model did not return an object');
  const r = record(json);
  const maxT = duration && duration > 0 ? duration : Number.POSITIVE_INFINITY;

  const entities = new Map<string, Entity>();
  for (const raw of list(r.entities)) {
    const e = record(raw);
    const name = text(e.name);
    const key = normalizeName(name);
    if (!key) continue;
    const type = (ENTITY_TYPES as readonly string[]).includes(e.type as string) ? (e.type as Entity['type']) : 'other';
    const at = list(e.at)
      .filter((t): t is number => typeof t === 'number' && Number.isFinite(t) && t >= 0 && t <= maxT)
      .slice(0, 16);
    const salience = clamp(e.salience, 0, 1, 0.5);
    const prev = entities.get(key);
    if (prev) {
      prev.salience = Math.max(prev.salience, salience);
      prev.at = [...new Set([...prev.at, ...at])].sort((a, b) => a - b);
    } else entities.set(key, { name, type, salience, at });
  }

  const palette: Swatch[] = [];
  for (const raw of list(r.palette)) {
    const s = record(raw);
    const color = normalizeHex(text(s.color));
    if (!color) continue;
    palette.push({ color, weight: clamp(s.weight, 0, 1, 0.2), ...(text(s.name) ? { name: text(s.name) } : {}) });
  }
  const total = palette.reduce((a, s) => a + s.weight, 0);
  if (total > 1) for (const s of palette) s.weight = Math.round((s.weight / total) * 1000) / 1000;

  const m = record(r.mood);
  const mood =
    typeof m.valence === 'number' || typeof m.arousal === 'number'
      ? {
          valence: clamp(m.valence, -1, 1, 0),
          arousal: clamp(m.arousal, 0, 1, 0.5),
          tags: list(m.tags).map(text).filter(Boolean).slice(0, 8),
        }
      : undefined;

  const timestamps = list(r.timestamps)
    .map(record)
    .filter((t) => typeof t.at === 'number' && Number.isFinite(t.at) && (t.at as number) >= 0 && (t.at as number) <= maxT)
    .map((t) => ({ at: t.at as number, label: text(t.label) }))
    .filter((t) => t.label)
    .sort((a, b) => a.at - b.at)
    .slice(0, 24);

  const f = record(r.faces);
  const faces =
    typeof f.count === 'number'
      ? { count: Math.max(0, Math.round(f.count)), notes: list(f.notes).map(text).filter(Boolean).slice(0, 16) }
      : undefined;

  return {
    summary: text(r.summary),
    entities: [...entities.values()].sort((a, b) => b.salience - a.salience).slice(0, 32),
    palette: palette.sort((a, b) => b.weight - a.weight).slice(0, 8),
    mood,
    themes: [...new Set(list(r.themes).map(text).filter(Boolean))].slice(0, 12),
    timestamps,
    faces,
  };
}
