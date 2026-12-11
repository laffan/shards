/**
 * The right-hand panel: the selected item's controls, or the shard's when
 * nothing is selected, and the AI request box under either.
 *
 * Sliders show their effect live (`live`, not recorded) and record one undo
 * step when released (`commit`).
 */
import { type Item, type ParamSpec, type Recipe, STYLE_SPECS, resolveParams, styleSpec, stylesFor } from '@shards/core';
import type { Analysis } from '@shards/intake';
import { button, checkbox, clear, colorInput, group, h, iconButton, select, slider, textInput } from './dom';
import { type IconName, icon } from './icons';

export interface InspectorContext {
  recipe: Recipe;
  selected: string | null;
  /** By asset id. */
  analyses: Map<string, Analysis>;
  analysing: boolean;
  isDefault: boolean;
  /** The last AI reply for this shard, kept across re-renders. */
  lastReply: { text: string; error: boolean } | null;
  live(recipe: Recipe): void;
  commit(recipe: Recipe): void;
  select(id: string | null): void;
  removeItem(id: string): void;
  reanalyze(hash: string): void;
  relayout(): void;
  makeDefault(): void;
  ask(text: string): Promise<string>;
}

const PI = Math.PI;
const deg = (v: number) => `${Math.round((v * 180) / PI)}°`;
const KIND_ICON: Record<string, IconName> = { text: 'text', photo: 'photo', video: 'video', audio: 'audio', model: 'model' };

/** A copy of `obj` with `path` (dot-separated) set to `value`. */
export function setIn<T>(obj: T, path: string, value: unknown): T {
  const [head, ...rest] = path.split('.');
  const src = obj as unknown as Record<string, unknown>;
  const copy: Record<string, unknown> = Array.isArray(obj) ? ([...(obj as unknown[])] as unknown as Record<string, unknown>) : { ...src };
  copy[head] = rest.length ? setIn(src[head] ?? {}, rest.join('.'), value) : value;
  return copy as T;
}

function getIn(obj: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), obj);
}

export function renderInspector(root: HTMLElement, ctx: InspectorContext): void {
  const focusKey = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-key]')?.dataset.key;
  const item = ctx.selected ? ctx.recipe.items.find((i) => i.id === ctx.selected) : undefined;
  clear(root, item ? itemPanel(ctx, item) : shardPanel(ctx), assistBox(ctx, item));
  if (focusKey) root.querySelector<HTMLElement>(`[data-key="${CSS.escape(focusKey)}"] input, [data-key="${CSS.escape(focusKey)}"] select`)?.focus();
}

// ── fields bound to a recipe path ───────────────────────────────────────────

function num(ctx: InspectorContext, base: Recipe, path: string, label: string, min: number, max: number, o: { step?: number; help?: string; format?: (v: number) => string; int?: boolean } = {}) {
  const value = Number(getIn(base, path) ?? min);
  const apply = (v: number) => setIn(base, path, o.int ? Math.round(v) : v);
  const el = slider({ label, value, min, max, step: o.step ?? (o.int ? 1 : undefined), help: o.help, format: o.format ?? (o.int ? (v) => String(Math.round(v)) : undefined), onInput: (v) => ctx.live(apply(v)), onCommit: (v) => ctx.commit(apply(v)) });
  el.dataset.key = path;
  return el;
}

function color(ctx: InspectorContext, base: Recipe, path: string, label: string) {
  const el = colorInput({ label, value: String(getIn(base, path)), onInput: (v) => ctx.live(setIn(base, path, v)), onChange: (v) => ctx.commit(setIn(base, path, v)) });
  el.dataset.key = path;
  return el;
}

function choice(ctx: InspectorContext, base: Recipe, path: string, label: string, options: readonly string[]) {
  const el = select({ label, value: String(getIn(base, path)), options, onChange: (v) => ctx.commit(setIn(base, path, v)) });
  el.dataset.key = path;
  return el;
}

function flag(ctx: InspectorContext, base: Recipe, path: string, label: string) {
  const el = checkbox({ label, checked: Boolean(getIn(base, path)), onChange: (v) => ctx.commit(setIn(base, path, v)) });
  el.dataset.key = path;
  return el;
}

// ── an item ────────────────────────────────────────────────────────────────

function itemPanel(ctx: InspectorContext, item: Item): HTMLElement {
  const r = ctx.recipe;
  const index = r.items.findIndex((i) => i.id === item.id);
  const p = `items.${index}`;
  const asset = r.assets[item.asset];
  const spec = styleSpec(item.style);
  const kind = asset?.kind ?? 'photo';
  const analysis = ctx.analyses.get(item.asset);

  const styleField = select({
    label: 'Style',
    value: item.style,
    options: stylesFor(kind).map((s) => [s.id, s.label] as [string, string]),
    help: spec?.description,
    onChange: (v) => {
      // A new style starts from its own defaults; bleeds into a style that cannot show them go.
      const takes = styleSpec(v)?.takesBleed ?? true;
      let next = setIn(r, `${p}.style`, v);
      next = setIn(next, `${p}.params`, {});
      if (!takes) next = { ...next, items: next.items.map((i) => ({ ...i, effects: { ...i.effects, bleed: i.effects.bleed.filter((b) => b.into !== item.id) } })) };
      ctx.commit(next);
    },
  });

  const params = resolveParams(item.style, item.params);
  const paramFields = (spec?.params ?? []).map((ps) => paramField(ctx, r, `${p}.params.${ps.key}`, ps, params[ps.key]));

  const others = r.items.filter((i) => i.id !== item.id);
  const bleedTargets = others.filter((i) => styleSpec(i.style)?.takesBleed && !item.effects.bleed.some((b) => b.into === i.id));
  const bleeds = item.effects.bleed.map((b, j) =>
    h(
      'div',
      { class: 'row' },
      num(ctx, r, `${p}.effects.bleed.${j}.amount`, `→ ${labelOf(r, b.into)}`, 0, 1),
      iconButton('close', 'Remove this bleed', () => ctx.commit(setIn(r, `${p}.effects.bleed`, item.effects.bleed.filter((_, k) => k !== j)))),
    ),
  );
  const links = r.links
    .map((l, j) => ({ l, j }))
    .filter(({ l }) => l.a === item.id || l.b === item.id)
    .map(({ l, j }) =>
      h(
        'div',
        { class: 'row' },
        num(ctx, r, `links.${j}.strength`, `↔ ${labelOf(r, l.a === item.id ? l.b : l.a)}`, 0, 1),
        iconButton('close', 'Remove this link', () => ctx.commit({ ...r, links: r.links.filter((_, k) => k !== j) })),
      ),
    );
  const linkable = others.filter((o) => !r.links.some((l) => (l.a === item.id && l.b === o.id) || (l.b === item.id && l.a === o.id)));

  return h(
    'div',
    { class: 'panel-body' },
    h(
      'header',
      { class: 'inspector-head' },
      h('div', { class: 'kind' }, icon(KIND_ICON[kind] ?? 'photo'), kind),
      h('h2', {}, item.label || asset?.name || item.id),
      button('Shard', () => ctx.select(null), { class: 'ghost', title: 'Back to the shard settings (Esc)' }, 'arrowLeft'),
    ),
    textInput({ label: 'Label', value: item.label ?? '', onChange: (v) => ctx.commit(setIn(r, `${p}.label`, v || undefined)) }),
    styleField,
    num(ctx, r, `${p}.distortion`, 'Distortion', 0, 1, { help: spec?.distortion }),
    num(ctx, r, `${p}.cameraResponse`, 'Camera response', 0, 1, { help: 'How much this item changes as the camera turns' }),
    group('item.params', `${spec?.label ?? 'Style'} settings`, paramFields.length ? paramFields : [h('p', { class: 'muted' }, 'This style has no settings of its own.')], true),
    group('item.placement', 'Placement', [
      num(ctx, r, `${p}.placement.azimuth`, 'Around', -PI, PI, { format: deg }),
      num(ctx, r, `${p}.placement.elevation`, 'Up / down', -PI / 2, PI / 2, { format: deg }),
      num(ctx, r, `${p}.placement.radius`, 'Distance', 0.5, 8, { help: 'In core radii' }),
      num(ctx, r, `${p}.placement.spin`, 'Spin', -PI, PI, { format: deg }),
      num(ctx, r, `${p}.placement.tilt`, 'Tilt', -PI, PI, { format: deg }),
      num(ctx, r, `${p}.placement.scale`, 'Scale', 0.1, 4),
      choice(ctx, r, `${p}.placement.facing`, 'Faces', ['outward', 'core', 'tangent']),
    ]),
    group('item.effects', 'Effects', [
      num(ctx, r, `${p}.effects.pixelate`, 'Pixelate', 0, 1),
      num(ctx, r, `${p}.effects.tear`, 'Tears', 0, 1, { help: 'Seeded tears that open as the camera moves' }),
      h('h4', {}, 'Bleeds into'),
      bleeds.length ? bleeds : h('p', { class: 'muted' }, 'Nothing.'),
      bleedTargets.length && item.effects.bleed.length < 8
        ? select({
            label: 'Add',
            value: '',
            options: [['', 'Bleed into…'], ...bleedTargets.map((i) => [i.id, labelOf(r, i.id)] as [string, string])],
            onChange: (v) => v && ctx.commit(setIn(r, `${p}.effects.bleed`, [...item.effects.bleed, { into: v, amount: 0.35 }])),
          })
        : null,
      h('h4', {}, 'Tied to'),
      links.length ? links : h('p', { class: 'muted' }, 'Nothing.'),
      linkable.length
        ? select({
            label: 'Add',
            value: '',
            options: [['', 'Tie to…'], ...linkable.map((i) => [i.id, labelOf(r, i.id)] as [string, string])],
            onChange: (v) => v && ctx.commit({ ...r, links: [...r.links, { a: item.id, b: v, strength: 0.5 }] }),
          })
        : null,
    ]),
    kind === 'video' || kind === 'audio'
      ? group('item.media', kind === 'video' ? 'Playback' : 'Sound', [
          choice(ctx, r, `${p}.media.playback`, 'Playback', ['scrub', 'loop']),
          num(ctx, r, `${p}.media.volume`, 'Volume', 0, 1),
          num(ctx, r, `${p}.media.start`, 'Starts at', 0, Math.max(1, asset?.meta?.duration ?? analysis?.stats.duration ?? 60), { format: (v) => `${v.toFixed(1)} s` }),
        ])
      : null,
    h(
      'div',
      { class: 'actions' },
      flag(ctx, r, `${p}.hidden`, 'Hidden'),
      h(
        'div',
        { class: 'actions-buttons' },
        button('Reroll', () => ctx.commit(setIn(r, `${p}.reroll`, item.reroll + 1)), { title: 'New procedural detail for this item only', class: 'small' }, 'dice'),
        button('Remove from shard', () => ctx.removeItem(item.id), { class: 'small danger', title: 'Remove from this shard (Delete)' }, 'trash'),
      ),
    ),
    analysisBlock(ctx, analysis, asset?.hash),
  );
}

function paramField(ctx: InspectorContext, r: Recipe, path: string, ps: ParamSpec, value: unknown): HTMLElement {
  switch (ps.type) {
    case 'number':
      return num(ctx, setIn(r, path, value), path, ps.label, ps.min, ps.max, { step: ps.step, help: ps.help });
    case 'int':
      return num(ctx, setIn(r, path, value), path, ps.label, ps.min, ps.max, { int: true, help: ps.help });
    case 'enum':
      return choice(ctx, setIn(r, path, value), path, ps.label, ps.options);
    case 'boolean':
      return flag(ctx, setIn(r, path, value), path, ps.label);
    case 'color':
      return color(ctx, setIn(r, path, value), path, ps.label);
  }
}

function labelOf(r: Recipe, id: string): string {
  const i = r.items.find((x) => x.id === id);
  return i?.label || (i && r.assets[i.asset]?.name) || id;
}

function analysisBlock(ctx: InspectorContext, a: Analysis | undefined, hash: string | undefined): HTMLElement {
  const again = hash ? button(ctx.analysing ? 'Analysing…' : a ? 'Analyse again' : 'Analyse', () => ctx.reanalyze(hash), { disabled: ctx.analysing, class: 'small' }, 'sparkle') : null;
  if (!a) return group('item.analysis', 'Analysis', [h('p', { class: 'muted' }, ctx.analysing ? 'Being analysed…' : 'Not analysed yet.'), again], true);
  const steps = a.steps.filter((s) => !s.ok);
  return group(
    'item.analysis',
    'Analysis',
    [
      a.summary ? h('p', { class: 'summary' }, a.summary) : null,
      a.palette.length ? h('div', { class: 'swatches' }, a.palette.map((s) => h('span', { class: 'swatch', title: `${s.name ?? s.color} ${(s.weight * 100).toFixed(0)}%`, style: { background: s.color, flexGrow: String(Math.max(0.05, s.weight)) } }))) : null,
      a.entities.length ? h('div', { class: 'chips' }, a.entities.slice(0, 16).map((e) => h('span', { class: `chip ${e.type}`, title: e.type }, e.name))) : null,
      a.mood || a.themes.length || a.faces?.count
        ? h(
            'dl',
            { class: 'facts' },
            a.mood ? [h('dt', {}, 'Mood'), h('dd', {}, `${a.mood.tags.join(', ') || '—'}`, h('span', { class: 'muted' }, ` · valence ${a.mood.valence.toFixed(2)}, arousal ${a.mood.arousal.toFixed(2)}`))] : null,
            a.themes.length ? [h('dt', {}, 'Themes'), h('dd', {}, a.themes.join(', '))] : null,
            a.faces?.count ? [h('dt', {}, 'Faces'), h('dd', {}, `${a.faces.count}. ${a.faces.notes}`)] : null,
          )
        : null,
      a.transcript?.text ? h('details', {}, h('summary', {}, 'Transcript'), h('p', { class: 'transcript' }, a.transcript.text.slice(0, 2000))) : null,
      steps.length ? h('p', { class: 'warn' }, `Skipped: ${steps.map((s) => `${s.step} (${s.error ?? 'failed'})`).join('; ')}`) : null,
      h('p', { class: 'models-used' }, a.steps.filter((s) => s.ok && s.model).map((s) => `${s.step}: ${s.model}`).join(' · ')),
      again,
    ],
    true,
  );
}

// ── the shard ───────────────────────────────────────────────────────────────

function shardPanel(ctx: InspectorContext): HTMLElement {
  const r = ctx.recipe;
  return h(
    'div',
    { class: 'panel-body' },
    h('header', { class: 'inspector-head' }, h('div', { class: 'kind' }, icon('shard'), 'shard'), h('h2', {}, r.title)),
    textInput({ label: 'Title', value: r.title, onChange: (v) => ctx.commit({ ...r, title: v || 'Untitled shard' }) }),
    textInput({ label: 'Description', value: r.description ?? '', multiline: true, onChange: (v) => ctx.commit({ ...r, description: v || undefined }) }),
    h(
      'div',
      { class: 'actions-buttons' },
      button('Lay out again', () => ctx.relayout(), { title: 'Place every item again from the connection graph', class: 'small' }, 'layout'),
      button(ctx.isDefault ? 'Shown first on the site' : 'Show first on the site', () => ctx.makeDefault(), { disabled: ctx.isDefault, class: 'small' }, 'star'),
    ),
    group('shard.core', 'Core', [
      num(ctx, r, 'core.radius', 'Size', 0.05, 2),
      color(ctx, r, 'core.color', 'Light'),
      num(ctx, r, 'core.intensity', 'Brightness', 0, 40),
      num(ctx, r, 'core.void', 'Emptiness', 0, 1, { help: '0 a solid glow, 1 a black hole ringed with light' }),
      num(ctx, r, 'core.lensing', 'Lensing', 0, 1),
      num(ctx, r, 'core.pull', 'Pull', 0, 1, { help: 'How strongly items are drawn toward the core' }),
    ], true),
    group('shard.thorns', 'Thorns and strands', [
      num(ctx, r, 'thorns.count', 'Thorns', 0, 600, { int: true }),
      num(ctx, r, 'thorns.length.0', 'Shortest', 0.1, 12),
      num(ctx, r, 'thorns.length.1', 'Longest', 0.1, 12),
      num(ctx, r, 'thorns.thickness', 'Thickness', 0.005, 0.5),
      num(ctx, r, 'thorns.curl', 'Curl', 0, 1),
      num(ctx, r, 'thorns.barbs', 'Barbs', 0, 1),
      num(ctx, r, 'thorns.roughness', 'Roughness', 0, 1),
      color(ctx, r, 'thorns.color', 'Colour'),
      num(ctx, r, 'thorns.strands', 'Strands', 0, 400, { int: true }),
    ]),
    group('shard.atmosphere', 'Atmosphere', [
      color(ctx, r, 'atmosphere.background', 'Background'),
      num(ctx, r, 'atmosphere.dust', 'Dust', 0, 1),
      num(ctx, r, 'atmosphere.haze', 'Haze', 0, 1),
      num(ctx, r, 'atmosphere.reflections', 'Reflections', 0, 1),
    ]),
    group('shard.camera', 'Camera', [
      choice(ctx, r, 'camera.mode', 'Response', ['pose', 'accumulate']),
      num(ctx, r, 'camera.sensitivity', 'Sensitivity', 0, 4),
      num(ctx, r, 'camera.fov', 'Field of view', 10, 100, { format: (v) => `${v.toFixed(0)}°` }),
      num(ctx, r, 'camera.distance.initial', 'Distance', r.camera.distance.min, r.camera.distance.max),
      num(ctx, r, 'camera.distance.min', 'Nearest', 0.5, r.camera.distance.initial),
      num(ctx, r, 'camera.distance.max', 'Farthest', r.camera.distance.initial, 40),
      num(ctx, r, 'camera.inertia', 'Inertia', 0, 1),
      r.camera.mode === 'accumulate' ? num(ctx, r, 'camera.memory', 'Memory', 0, 1, { help: 'Fraction of change kept per radian travelled' }) : null,
    ]),
    group('shard.post', 'Lens and film', [
      num(ctx, r, 'post.bloom.strength', 'Bloom', 0, 4),
      num(ctx, r, 'post.bloom.radius', 'Bloom radius', 0, 1),
      num(ctx, r, 'post.bloom.threshold', 'Bloom threshold', 0, 4),
      flag(ctx, r, 'post.dof.enabled', 'Depth of field'),
      num(ctx, r, 'post.dof.focusOffset', 'Focus', -10, 10),
      num(ctx, r, 'post.dof.range', 'Sharp range', 0.1, 20),
      num(ctx, r, 'post.dof.bokeh', 'Bokeh', 0, 8),
      num(ctx, r, 'post.grain', 'Grain', 0, 1),
      num(ctx, r, 'post.vignette', 'Vignette', 0, 1),
      num(ctx, r, 'post.chromatic', 'Fringing', 0, 1),
      num(ctx, r, 'post.exposure', 'Exposure', 0.05, 8),
      choice(ctx, r, 'post.toneMapping', 'Tone mapping', ['agx', 'aces', 'neutral']),
    ]),
    group('shard.seed', 'Seed', [
      h('p', { class: 'muted' }, `Seed ${r.seed}. Every procedural choice (thorns, tears, item detail) follows from it.`),
      h('div', { class: 'actions-buttons' }, button('New seed', () => ctx.commit({ ...r, seed: (Math.random() * 0xffffffff) >>> 0 }), { class: 'small' }, 'dice')),
    ]),
    h('p', { class: 'shard-stats' }, `${r.items.length} item${r.items.length === 1 ? '' : 's'} · ${r.links.length} link${r.links.length === 1 ? '' : 's'} · ${STYLE_SPECS.length} styles available`),
  );
}

// ── AI requests ─────────────────────────────────────────────────────────────

function assistBox(ctx: InspectorContext, item: Item | undefined): HTMLElement {
  const input = h('textarea', {
    rows: 2,
    placeholder: item ? `Ask for a change to “${item.label || item.id}”…` : 'Ask for a change to the shard…',
    'aria-label': 'AI request',
  });
  const out = h('div', { class: `assist-reply${ctx.lastReply?.error ? ' error' : ''}`, 'aria-live': 'polite' }, ctx.lastReply?.text ?? '');
  const go = h('button', { type: 'button', class: 'primary', title: 'Ask (⌘↵)' }, icon('arrowUp'), h('span', {}, 'Ask'));
  const run = async () => {
    const text = input.value.trim();
    if (!text) return;
    go.disabled = true;
    out.classList.remove('error');
    out.classList.add('busy');
    out.textContent = 'Asking…';
    // The panel is usually redrawn by the change itself; the app keeps the reply.
    await ctx.ask(text).catch(() => undefined);
    out.classList.remove('busy');
    go.disabled = false;
  };
  go.onclick = () => void run();
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void run();
  });
  return h(
    'section',
    { class: 'assist' },
    h('h3', {}, icon('sparkle'), 'AI request'),
    out,
    h('div', { class: 'assist-box' }, input, h('div', { class: 'assist-foot' }, h('kbd', {}, '⌘↵'), h('span', { class: 'spacer' }), go)),
  );
}
