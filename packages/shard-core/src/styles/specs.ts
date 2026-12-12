/**
 * What each presentation style is and which parameters it takes, as plain
 * data. The renderer's style modules implement these; the editor's inspector,
 * the AI request step and `docs/recipe-schema.md` read them. Nothing here
 * imports three.js, so the editor can show controls before a renderer exists.
 */
import type { MediaKind, ParamValue } from '../recipe/schema';

export type ParamSpec =
  | {
      key: string;
      label: string;
      type: 'number';
      min: number;
      max: number;
      step?: number;
      default: number;
      help?: string;
    }
  | { key: string; label: string; type: 'int'; min: number; max: number; default: number; help?: string }
  | { key: string; label: string; type: 'enum'; options: readonly string[]; default: string; help?: string }
  | { key: string; label: string; type: 'boolean'; default: boolean; help?: string }
  | { key: string; label: string; type: 'color'; default: string; help?: string };

export interface StyleSpec {
  id: string;
  kind: MediaKind;
  label: string;
  description: string;
  /**
   * Where the renderer puts the item: 'item' at its placement point, turned
   * by its facing; 'core' centred on the core, circling it, its local z
   * turned toward the placement direction (rings, knots, crowns).
   */
  anchor: 'item' | 'core';
  /** Whether another item's bleed shows on this style's surface. */
  takesBleed: boolean;
  /** What the item's `distortion` slider does in this style. */
  distortion: string;
  params: readonly ParamSpec[];
}

const num = (
  key: string,
  label: string,
  min: number,
  max: number,
  def: number,
  help?: string,
): ParamSpec => ({ key, label, type: 'number', min, max, default: def, help });
const int = (key: string, label: string, min: number, max: number, def: number, help?: string): ParamSpec => ({
  key,
  label,
  type: 'int',
  min,
  max,
  default: def,
  help,
});
const pick = (key: string, label: string, options: readonly string[], def: string, help?: string): ParamSpec => ({
  key,
  label,
  type: 'enum',
  options,
  default: def,
  help,
});
const color = (key: string, label: string, def: string, help?: string): ParamSpec => ({
  key,
  label,
  type: 'color',
  default: def,
  help,
});

const FONTS = ['serif', 'mono', 'hand'] as const;

export const STYLE_SPECS: readonly StyleSpec[] = [
  // ── text ────────────────────────────────────────────────────────────────
  {
    id: 'text.knot',
    kind: 'text',
    anchor: 'core',
    takesBleed: true,
    label: 'Knotted string',
    description: 'One looping line of text that circles the core and ties itself in a knot.',
    distortion: 'How loose and tangled the knot is; high values fray the string into loose loops.',
    params: [
      int('p', 'Knot winds (p)', 1, 7, 2, 'Times the string winds around the knot’s axis.'),
      int('q', 'Knot turns (q)', 1, 9, 3, 'Times the string turns through the core’s hole.'),
      num('repeats', 'Text repeats', 1, 8, 2, 'Times the whole text runs along the string; a short text repeats until the knot closes.'),
      num('height', 'Letter height', 0.1, 1.2, 0.45, 'In core radii.'),
      pick('font', 'Font', FONTS, 'serif'),
      color('ink', 'Ink', '#f3e6cf'),
      num('glow', 'Glow', 0, 1, 0.15),
    ],
  },
  {
    id: 'text.ribbon',
    kind: 'text',
    anchor: 'core',
    takesBleed: true,
    label: 'Ribbon',
    description: 'Text printed along a twisting paper ribbon that wraps part of the shard.',
    distortion: 'How crinkled the ribbon is and how ragged its edges tear.',
    params: [
      num('width', 'Ribbon width', 0.2, 2, 0.7, 'In core radii.'),
      num('twist', 'Twists', 0, 6, 1.5),
      num('sweep', 'Sweep', 0.15, 1, 0.6, 'Fraction of a full turn the ribbon covers.'),
      pick('font', 'Font', FONTS, 'serif'),
      color('paper', 'Paper', '#e9e0cf'),
      color('ink', 'Ink', '#1b1510'),
    ],
  },
  {
    id: 'text.ticker',
    kind: 'text',
    anchor: 'core',
    takesBleed: true,
    label: 'Ticker tape',
    description: 'A narrow paper tape, typed in monospace, coiling round the core and out from it.',
    distortion: 'How far the tape unspools and kinks.',
    params: [
      num('turns', 'Turns', 0.5, 6, 2.2),
      num('width', 'Tape width', 0.1, 1, 0.45, 'In core radii.'),
      num('rise', 'Rise', 0, 2, 0.7, 'How far the coil climbs per turn, in tape widths.'),
      color('paper', 'Paper', '#efe9d8'),
      color('ink', 'Ink', '#141414'),
    ],
  },
  {
    id: 'text.pages',
    kind: 'text',
    anchor: 'item',
    takesBleed: true,
    label: 'Pages',
    description: 'The text split across torn pages scattered round the item like leaves.',
    distortion: 'How crumpled and torn the pages are.',
    params: [
      int('pages', 'Pages', 1, 24, 6),
      num('size', 'Page height', 0.4, 4, 2.2, 'In core radii.'),
      num('spread', 'Spread', 0, 1, 0.4),
      pick('font', 'Font', FONTS, 'serif'),
      color('paper', 'Paper', '#ebe3d2'),
      color('ink', 'Ink', '#20160f'),
    ],
  },
  // ── photo ───────────────────────────────────────────────────────────────
  {
    id: 'photo.torn',
    kind: 'photo',
    anchor: 'item',
    takesBleed: true,
    label: 'Torn pieces',
    description: 'The print torn into pieces with white fibrous edges, pasted together as a loose assemblage.',
    distortion: 'How fragmented: more, smaller pieces pulled further apart.',
    params: [
      int('pieces', 'Pieces', 1, 24, 6),
      num('spread', 'Spread', 0, 1, 0.35, 'How far pieces drift from where they were torn.'),
      num('curl', 'Curl', 0, 1, 0.35),
      num('edge', 'Paper edge', 0, 1, 0.5, 'Width of the white torn fibre along each edge.'),
      num('gloss', 'Gloss', 0, 1, 0.3),
      num('backlight', 'Backlight', 0, 1, 0.45, 'How much core light shows through the paper.'),
    ],
  },
  {
    id: 'photo.crumpled',
    kind: 'photo',
    anchor: 'item',
    takesBleed: true,
    label: 'Crumpled',
    description: 'The print crumpled into a ball and half flattened again.',
    distortion: 'How deep the creases are.',
    params: [
      int('creases', 'Creases', 2, 48, 16),
      num('gloss', 'Gloss', 0, 1, 0.45),
      num('backlight', 'Backlight', 0, 1, 0.3),
      num('fold', 'Fold', 0, 1, 0.3, 'How far the sheet is folded over on itself.'),
    ],
  },
  {
    id: 'photo.glitch',
    kind: 'photo',
    anchor: 'item',
    takesBleed: true,
    label: 'Digital distortion',
    description: 'Sliced into strips and blocks that slip, with channels pulled apart, assembled in layers.',
    distortion: 'How far slices and blocks slip.',
    params: [
      int('slices', 'Slices', 2, 64, 18),
      num('blocks', 'Block size', 0, 1, 0.4),
      num('split', 'Channel split', 0, 1, 0.35),
      num('scanlines', 'Scanlines', 0, 1, 0.25),
      pick('arrangement', 'Assemblage', ['stack', 'fan', 'scatter'], 'stack'),
    ],
  },
  // ── video ───────────────────────────────────────────────────────────────
  {
    id: 'video.glass',
    kind: 'video',
    anchor: 'item',
    takesBleed: true,
    label: 'Shattered screen',
    description: 'The video on a screen that has shattered: each shard carries its own piece of the frame, and the pieces hang a little apart.',
    distortion: 'How shattered the screen is: more shards, further apart.',
    params: [
      int('shards', 'Shards', 3, 48, 14),
      num('spread', 'Spread', 0, 1, 0.45, 'How far the pieces have come apart.'),
      num('thickness', 'Thickness', 0.01, 0.3, 0.06),
      num('glow', 'Brightness', 0, 2, 1, 'How bright the screen shines.'),
      num('roughness', 'Frost', 0, 1, 0.12, 'Frost on the glass over the picture.'),
      color('tint', 'Glass', '#dfeef0', 'Color of the broken edges.'),
    ],
  },
  {
    id: 'video.distressed',
    kind: 'video',
    anchor: 'item',
    takesBleed: true,
    label: 'Distressed projection',
    description: 'Projected onto torn fragments and damaged like old film: scratches, burns, gate weave.',
    distortion: 'How damaged the image and the fragments are.',
    params: [
      int('fragments', 'Fragments', 1, 24, 5),
      num('scratches', 'Scratches', 0, 1, 0.5),
      num('burn', 'Burn', 0, 1, 0.3),
      num('weave', 'Gate weave', 0, 1, 0.4, 'Frame jitter; driven by the camera, not by time.'),
      pick('grade', 'Grade', ['warm', 'cold', 'bleach'], 'warm'),
    ],
  },
  // ── audio ───────────────────────────────────────────────────────────────
  {
    id: 'audio.thorns',
    kind: 'audio',
    anchor: 'core',
    takesBleed: false,
    label: 'Crown of thorns',
    description: 'The waveform as a crown of thorns: the loudness of each moment becomes a spike’s length.',
    distortion: 'How jagged and bent the spikes are.',
    params: [
      int('spikes', 'Spikes', 16, 512, 160),
      num('reach', 'Reach', 0.1, 3, 1.1, 'Longest spike, in core radii.'),
      num('ring', 'Ring radius', 0.2, 3, 1.05),
      color('color', 'Color', '#c9b8a6'),
      num('glow', 'Glow', 0, 1, 0.25),
    ],
  },
  {
    id: 'audio.ring',
    kind: 'audio',
    anchor: 'core',
    takesBleed: false,
    label: 'Waveform band',
    description: 'Bands of the waveform orbiting the core like a damaged record groove.',
    distortion: 'How tangled the bands are.',
    params: [
      int('bands', 'Bands', 1, 6, 3),
      num('width', 'Band width', 0.04, 1.2, 0.25, 'In core radii; loud passages widen it.'),
      num('amplitude', 'Amplitude', 0, 1.5, 0.5),
      color('color', 'Color', '#e8d9c4'),
      num('glow', 'Glow', 0, 1, 0.6),
    ],
  },
  // ── models ──────────────────────────────────────────────────────────────
  {
    id: 'model.repeat',
    kind: 'model',
    anchor: 'core',
    takesBleed: false,
    label: 'Repeated',
    description: 'The model repeated around the core in a ring, a helix or a scatter.',
    distortion: 'How much each copy differs from the others.',
    params: [
      int('copies', 'Copies', 2, 48, 9),
      pick('arrangement', 'Arrangement', ['ring', 'helix', 'scatter'], 'ring'),
      num('falloff', 'Scale falloff', 0, 1, 0.4),
    ],
  },
  {
    id: 'model.distort',
    kind: 'model',
    anchor: 'item',
    takesBleed: false,
    label: 'Distorted',
    description: 'Stretched toward the core, melted and displaced by noise.',
    distortion: 'Displacement and melt.',
    params: [
      num('stretch', 'Stretch', 0, 1, 0.4),
      num('melt', 'Melt', 0, 1, 0.3),
      num('scale', 'Noise scale', 0.2, 8, 2),
      pick('surface', 'Surface', ['original', 'clay', 'chrome', 'glass'], 'original'),
    ],
  },
  {
    id: 'model.invert',
    kind: 'model',
    anchor: 'item',
    takesBleed: false,
    label: 'Inverted',
    description: 'Turned inside out: mirrored, its inner faces shown and its colors negated.',
    distortion: 'How much of the surface is turned inside out.',
    params: [
      pick('mirror', 'Mirror', ['x', 'y', 'z', 'xyz'], 'x'),
      num('negative', 'Negative', 0, 1, 0.7),
      num('hollow', 'Hollow', 0, 1, 0.6),
    ],
  },
  {
    id: 'model.shatter',
    kind: 'model',
    anchor: 'item',
    takesBleed: false,
    label: 'Shattered',
    description: 'Cut into slices that drift apart from one another.',
    distortion: 'How far the slices drift.',
    params: [
      int('slices', 'Slices', 2, 24, 7),
      pick('axis', 'Cut', ['radial', 'planar'], 'planar'),
      num('gap', 'Gap', 0, 1, 0.35),
    ],
  },
];

export const STYLE_IDS = STYLE_SPECS.map((s) => s.id);

const byId = new Map(STYLE_SPECS.map((s) => [s.id, s]));

export function styleSpec(id: string): StyleSpec | undefined {
  return byId.get(id);
}

export function stylesFor(kind: MediaKind): StyleSpec[] {
  return STYLE_SPECS.filter((s) => s.kind === kind);
}

/** The first style listed for a kind: what an item arrives as. */
export function defaultStyle(kind: MediaKind): string {
  return stylesFor(kind)[0].id;
}

/**
 * Resolve an item's params against its style: defaults filled in, numbers
 * clamped to range, enums checked. Unknown keys are dropped from the result
 * (they stay in the recipe untouched).
 */
export function resolveParams(styleId: string, params: Record<string, ParamValue>): Record<string, ParamValue> {
  const spec = byId.get(styleId);
  const out: Record<string, ParamValue> = {};
  if (!spec) return out;
  for (const p of spec.params) {
    const v = params[p.key];
    switch (p.type) {
      case 'number':
      case 'int': {
        const n = typeof v === 'number' && Number.isFinite(v) ? v : p.default;
        const c = Math.min(p.max, Math.max(p.min, n));
        out[p.key] = p.type === 'int' ? Math.round(c) : c;
        break;
      }
      case 'enum':
        out[p.key] = typeof v === 'string' && p.options.includes(v) ? v : p.default;
        break;
      case 'boolean':
        out[p.key] = typeof v === 'boolean' ? v : p.default;
        break;
      case 'color':
        out[p.key] = typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v) ? v : p.default;
        break;
    }
  }
  return out;
}
