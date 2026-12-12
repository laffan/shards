/**
 * Edit requests: a sentence typed in the inspector ("tear the earthrise more,
 * and make the core colder") turned into recipe changes.
 *
 * The model sees a compact view of the shard (items, styles, parameters and
 * their ranges, what each item holds) and answers with a list of operations
 * in a small path grammar. Nothing it says is trusted: each operation is
 * checked against a whitelist of editable paths, clamped to its range,
 * applied, and validated with the recipe schema; anything else is rejected
 * with a reason the editor shows. Asset paths, ids and the seed are never
 * editable this way.
 */
import { type Item, type ParamSpec, type Recipe, STYLE_SPECS, parseRecipe, styleSpec } from '@shards/core/recipe';
import type { StructuredRequest } from './prompts';
import type { Analysis } from './schema';

export interface Operation {
  /** `item:<id>`, `link:<a>:<b>`, or one of `core`, `thorns`, `atmosphere`, `camera`, `post`, `shard`. */
  target: string;
  /** Dot path inside the target, e.g. `distortion`, `params.pieces`, `placement.radius`, `effects.bleed.<into>`. */
  path: string;
  /** The new value, JSON-encoded: `0.6`, `"#88aaff"`, `true`. */
  value: string;
}

export const ASSIST_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['reply', 'operations'],
  properties: {
    reply: { type: 'string', description: 'One or two sentences to the person: what you changed, or why you could not.' },
    operations: {
      type: 'array',
      description: 'Changes to make, in order.',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['target', 'path', 'value'],
        properties: {
          target: { type: 'string' },
          path: { type: 'string' },
          value: { type: 'string', description: 'JSON-encoded value.' },
        },
      },
    },
  },
};

const ITEM_PATHS = [
  'style', 'label', 'distortion', 'cameraResponse', 'hidden', 'reroll',
  'placement.azimuth', 'placement.elevation', 'placement.radius', 'placement.spin', 'placement.tilt', 'placement.scale', 'placement.facing',
  'effects.pixelate', 'effects.tear', 'media.playback', 'media.volume', 'media.interval', 'media.length',
];
const SECTION_PATHS: Record<string, string[]> = {
  core: ['radius', 'color', 'intensity', 'void', 'lensing', 'pull'],
  thorns: ['count', 'length.0', 'length.1', 'thickness', 'curl', 'barbs', 'roughness', 'color', 'strands', 'strandColor', 'strandTint'],
  atmosphere: ['background', 'dust', 'haze', 'reflections', 'drift'],
  camera: ['mode', 'sensitivity', 'fov', 'inertia', 'memory', 'autoRotate', 'distance.initial', 'distance.min', 'distance.max', 'initial.azimuth', 'initial.elevation'],
  post: [
    'grain', 'vignette', 'chromatic', 'exposure', 'toneMapping', 'bloom.strength', 'bloom.radius', 'bloom.threshold',
    'dof.enabled', 'dof.focusOffset', 'dof.range', 'dof.bokeh',
  ],
  shard: ['title', 'description'],
};

const GRAMMAR = `Operations (target, path, value):
- item:<id> with path ${ITEM_PATHS.map((p) => `"${p}"`).join(', ')}, "params.<key>" (the style's parameters listed below), or "effects.bleed.<other id>" (amount 0–1 of this item's image shown on the other; 0 removes it). Changing "style" resets params unless you also set them after it.
- link:<id>:<id> with path "strength" (0–1; 0 removes the tie).
${Object.entries(SECTION_PATHS)
  .map(([k, v]) => `- ${k} with path ${v.map((p) => `"${p}"`).join(', ')}`)
  .join('\n')}
Values are JSON: numbers, "#rrggbb" strings, true/false. Angles are radians. Sizes are in core radii. Amounts are 0–1.`;

const SYSTEM = `You edit a "shard": a 3D arrangement of memories (photos, texts, sounds, videos, 3D models) around a glowing core, held together by strands woven round everything (and, if wanted, thorns). Each item has a presentation style with parameters; "distortion" (0–1) is how distorted or fragmented it is and "cameraResponse" (0–1) how much it changes as the viewer orbits. A placement is spherical around the core: azimuth and elevation in radians, radius in core radii; "placement.scale" is the item's size (1 normal; larger takes more of the shard). "camera.autoRotate" (0–1) is how fast the shard turns on its own when left alone. Video and sound items play now and then ("media.playback" "intermittent": passages of about "media.length" seconds, about "media.interval" seconds apart), follow the camera ("scrub") or play continuously ("loop").

You are given the shard and a request. Answer with the smallest set of operations that does what was asked, and a short reply. Only use the paths in the grammar. If the request cannot be done with them, return no operations and say why. Refer to items by their id.

${GRAMMAR}`;

function paramLine(p: ParamSpec): string {
  switch (p.type) {
    case 'number':
    case 'int':
      return `${p.key} (${p.type} ${p.min}–${p.max})`;
    case 'enum':
      return `${p.key} (${p.options.join('|')})`;
    case 'boolean':
      return `${p.key} (true|false)`;
    case 'color':
      return `${p.key} (#rrggbb)`;
  }
}

/** The request sent for an edit. `selection` is the item ids selected in the editor. */
export function assistRequest(
  recipe: Recipe,
  request: string,
  options: { selection?: string[]; analyses?: ReadonlyMap<string, Analysis> } = {},
): StructuredRequest {
  const kinds = new Set(recipe.items.map((i) => recipe.assets[i.asset]?.kind));
  const styles = STYLE_SPECS.filter((s) => kinds.has(s.kind))
    .map((s) => `- ${s.id}: ${s.description} Distortion: ${s.distortion} Params: ${s.params.map(paramLine).join(', ')}`)
    .join('\n');
  const view = {
    title: recipe.title,
    core: recipe.core,
    thorns: recipe.thorns,
    atmosphere: recipe.atmosphere,
    camera: { mode: recipe.camera.mode, sensitivity: recipe.camera.sensitivity, fov: recipe.camera.fov, autoRotate: recipe.camera.autoRotate },
    post: recipe.post,
    items: recipe.items.map((i) => {
      const a = options.analyses?.get(i.asset);
      return {
        id: i.id,
        label: i.label,
        kind: recipe.assets[i.asset]?.kind,
        style: i.style,
        about: a?.summary || undefined,
        distortion: i.distortion,
        cameraResponse: i.cameraResponse,
        placement: i.placement,
        effects: i.effects,
        params: i.params,
        hidden: i.hidden || undefined,
      };
    }),
    links: recipe.links,
  };
  const selected = options.selection?.length ? `Selected items: ${options.selection.join(', ')}. "This" or "it" means the selection.\n\n` : '';
  return {
    feature: 'assist',
    system: SYSTEM,
    schemaName: 'shard_edit',
    schema: ASSIST_OUTPUT_SCHEMA,
    parts: [
      {
        type: 'text',
        text: `Styles in this shard:\n${styles}\n\nThe shard:\n${JSON.stringify(view)}\n\n${selected}Request: ${request}`,
      },
    ],
  };
}

export interface AssistReply {
  reply: string;
  operations: Operation[];
}

export function parseAssistReply(json: unknown): AssistReply {
  const r = (json && typeof json === 'object' ? json : {}) as Record<string, unknown>;
  const ops = Array.isArray(r.operations) ? r.operations : [];
  return {
    reply: typeof r.reply === 'string' ? r.reply : '',
    operations: ops
      .filter((o): o is Record<string, unknown> => !!o && typeof o === 'object')
      .map((o) => ({ target: String(o.target ?? ''), path: String(o.path ?? ''), value: String(o.value ?? '') })),
  };
}

export interface ApplyResult {
  recipe: Recipe;
  applied: Operation[];
  rejected: { op: Operation; reason: string }[];
}

/** Apply operations one by one; each that fails validation is rejected and the rest still apply. */
export function applyOperations(recipe: Recipe, operations: Operation[]): ApplyResult {
  let current = recipe;
  const applied: Operation[] = [];
  const rejected: { op: Operation; reason: string }[] = [];
  for (const op of operations) {
    try {
      current = applyOne(current, op);
      applied.push(op);
    } catch (e) {
      rejected.push({ op, reason: e instanceof Error ? e.message.split('\n').slice(0, 3).join(' ') : String(e) });
    }
  }
  return { recipe: current, applied, rejected };
}

function decode(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    // A bare word such as `serif` or `#ff0000` is taken as a string.
    return value;
  }
}

function applyOne(recipe: Recipe, op: Operation): Recipe {
  const value = decode(op.value);
  const draft = structuredClone(recipe) as Recipe;

  if (op.target.startsWith('item:')) {
    const id = op.target.slice(5);
    const item = draft.items.find((i) => i.id === id);
    if (!item) throw new Error(`no item ${id}`);
    applyToItem(draft, item, op.path, value);
  } else if (op.target.startsWith('link:')) {
    const [a, b] = op.target.slice(5).split(':');
    if (op.path !== 'strength') throw new Error('a link only has "strength"');
    const strength = clampUnit(value);
    const others = draft.links.filter((l) => !((l.a === a && l.b === b) || (l.a === b && l.b === a)));
    draft.links = strength > 0 ? [...others, { a, b, strength }] : others;
  } else {
    const paths = SECTION_PATHS[op.target];
    if (!paths) throw new Error(`unknown target ${op.target}`);
    if (!paths.includes(op.path)) throw new Error(`${op.target}.${op.path} cannot be edited`);
    const root = op.target === 'shard' ? (draft as unknown as Record<string, unknown>) : ((draft as unknown as Record<string, unknown>)[op.target] as Record<string, unknown>);
    setPath(root, op.path, value);
  }
  return parseRecipe(draft);
}

function applyToItem(recipe: Recipe, item: Item, path: string, value: unknown): void {
  if (path.startsWith('params.')) {
    const key = path.slice(7);
    const spec = styleSpec(item.style)?.params.find((p) => p.key === key);
    if (!spec) throw new Error(`${item.style} has no parameter ${key}`);
    item.params = { ...item.params, [key]: clampParam(spec, value) };
    return;
  }
  if (path.startsWith('effects.bleed.')) {
    const into = path.slice(14);
    if (!recipe.items.some((i) => i.id === into) || into === item.id) throw new Error(`no other item ${into}`);
    const amount = clampUnit(value);
    const others = item.effects.bleed.filter((b) => b.into !== into);
    item.effects = { ...item.effects, bleed: amount > 0 ? [...others, { into, amount }] : others };
    return;
  }
  if (!ITEM_PATHS.includes(path)) throw new Error(`item.${path} cannot be edited`);
  if (path === 'style') {
    const spec = styleSpec(String(value));
    const kind = recipe.assets[item.asset]?.kind;
    if (!spec || spec.kind !== kind) throw new Error(`${String(value)} is not a style for ${kind}`);
    if (spec.id !== item.style) item.params = {};
    item.style = spec.id;
    return;
  }
  if (path.startsWith('media.') && !item.media) item.media = { playback: 'intermittent', volume: 0.8, start: 0, interval: 14, length: 6 };
  if (['distortion', 'cameraResponse', 'effects.pixelate', 'effects.tear', 'media.volume'].includes(path)) value = clampUnit(value);
  setPath(item as unknown as Record<string, unknown>, path, value);
}

function setPath(root: Record<string, unknown>, path: string, value: unknown): void {
  const keys = path.split('.');
  let node: Record<string, unknown> | unknown[] = root;
  for (const k of keys.slice(0, -1)) {
    const next: unknown = Array.isArray(node) ? node[Number(k)] : node[k];
    if (!next || typeof next !== 'object') throw new Error(`no ${path}`);
    node = next as Record<string, unknown>;
  }
  const last = keys[keys.length - 1];
  if (Array.isArray(node)) node[Number(last)] = value;
  else node[last] = value;
}

const clampUnit = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error('expected a number from 0 to 1');
  return Math.min(1, Math.max(0, v));
};

function clampParam(spec: ParamSpec, v: unknown): number | string | boolean {
  switch (spec.type) {
    case 'number':
    case 'int': {
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${spec.key} needs a number`);
      const c = Math.min(spec.max, Math.max(spec.min, v));
      return spec.type === 'int' ? Math.round(c) : c;
    }
    case 'enum':
      if (typeof v !== 'string' || !spec.options.includes(v)) throw new Error(`${spec.key} is one of ${spec.options.join(', ')}`);
      return v;
    case 'boolean':
      if (typeof v !== 'boolean') throw new Error(`${spec.key} is true or false`);
      return v;
    case 'color':
      if (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v)) throw new Error(`${spec.key} is a #rrggbb colour`);
      return v.toLowerCase();
  }
}
