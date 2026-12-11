/** Small DOM helpers and shared controls: the editor is plain TypeScript, no framework. */
import { type IconName, icon } from './icons';

type Attrs = Record<string, string | number | boolean | null | undefined | EventListener | Partial<CSSStyleDeclaration>>;
type Child = Node | string | number | null | undefined | false | Child[];

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined) continue;
    // `false` sets a DOM property (draggable, disabled, hidden…); as an attribute it means absent.
    if (v === false && !(k in el)) continue;
    if (k.startsWith('on') && typeof v === 'function') {
      el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
    } else if (k === 'style' && typeof v === 'object') {
      Object.assign(el.style, v);
    } else if (k === 'class') {
      el.className = String(v);
    } else if (k in el && typeof v !== 'string') {
      (el as unknown as Record<string, unknown>)[k] = v;
    } else if (v === true) {
      el.setAttribute(k, '');
    } else {
      el.setAttribute(k, String(v));
    }
  }
  append(el, children);
  return el;
}

function append(el: Node, children: Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
}

export function clear(el: Element, ...children: Child[]): void {
  el.replaceChildren();
  append(el, children);
}

export function $(selector: string, root: ParentNode = document): HTMLElement {
  const el = root.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`missing ${selector}`);
  return el;
}

export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ── buttons ─────────────────────────────────────────────────────────────────

/** A text button, with an optional leading icon. */
export function button(label: string, onClick: (e: MouseEvent) => void, attrs: Attrs = {}, iconName?: IconName): HTMLButtonElement {
  return h('button', { type: 'button', ...attrs, onclick: onClick as EventListener }, iconName ? icon(iconName) : null, iconName ? h('span', {}, label) : label);
}

/** An icon-only button; `label` is its accessible name and tooltip. */
export function iconButton(name: IconName, label: string, onClick: (e: MouseEvent) => void, attrs: Attrs = {}): HTMLButtonElement {
  const cls = ['icon', attrs.class].filter(Boolean).join(' ');
  return h('button', { type: 'button', title: label, 'aria-label': label, ...attrs, class: cls, onclick: onClick as EventListener }, icon(name));
}

// ── inputs ──────────────────────────────────────────────────────────────────

const defaultFormat = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));

/** A range input with its value beside it; the track fills up to the thumb. */
export function rangeInput(options: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  format?: (v: number) => string;
  onInput: (v: number) => void;
  onCommit?: (v: number) => void;
}): HTMLElement {
  const step = options.step ?? (options.max - options.min) / 200;
  const fmt = options.format ?? defaultFormat;
  const out = h('output', {}, fmt(options.value));
  const input = h('input', { type: 'range', min: options.min, max: options.max, step, value: String(options.value), 'aria-label': options.label });
  const fill = () => {
    const span = options.max - options.min || 1;
    const p = ((Number(input.value) - options.min) / span) * 100;
    input.style.setProperty('--p', `${Math.min(100, Math.max(0, p))}%`);
  };
  fill();
  input.addEventListener('input', () => {
    const v = Number(input.value);
    out.textContent = fmt(v);
    fill();
    options.onInput(v);
  });
  input.addEventListener('change', () => options.onCommit?.(Number(input.value)));
  return h('div', { class: 'range' }, input, out);
}

/** A labelled slider; reports while dragging and once when released. */
export function slider(options: Parameters<typeof rangeInput>[0] & { help?: string }): HTMLElement {
  return h('label', { class: 'field slider', title: options.help ?? '' }, h('span', {}, options.label), rangeInput(options));
}

export function selectInput(options: { label: string; value: string; options: readonly (string | [string, string])[]; onChange: (v: string) => void }): HTMLSelectElement {
  const sel = h(
    'select',
    { 'aria-label': options.label, onchange: () => options.onChange(sel.value) },
    options.options.map((o) => {
      const [value, text] = Array.isArray(o) ? o : [o, o];
      return h('option', { value, selected: value === options.value }, text);
    }),
  );
  return sel;
}

export function select(options: { label: string; value: string; options: readonly (string | [string, string])[]; onChange: (v: string) => void; help?: string }): HTMLElement {
  return h('label', { class: 'field', title: options.help ?? '' }, h('span', {}, options.label), selectInput(options));
}

/** Wraps a checkbox as a switch. */
export function switchWrap(input: HTMLInputElement): HTMLElement {
  input.classList.add('switch-input');
  input.setAttribute('role', 'switch');
  return h('span', { class: 'switch' }, input, h('span', { class: 'switch-track', 'aria-hidden': 'true' }));
}

export function switchInput(options: { label: string; checked: boolean; onChange: (v: boolean) => void }): HTMLElement {
  const input = h('input', { type: 'checkbox', checked: options.checked, 'aria-label': options.label, onchange: () => options.onChange(input.checked) });
  return switchWrap(input);
}

/** A labelled switch. */
export function checkbox(options: { label: string; checked: boolean; onChange: (v: boolean) => void; help?: string }): HTMLElement {
  const input = h('input', { type: 'checkbox', checked: options.checked, onchange: () => options.onChange(input.checked) });
  return h('label', { class: 'field check', title: options.help ?? '' }, h('span', {}, options.label), switchWrap(input));
}

/** A row of mutually exclusive choices. */
export function segmented<T extends string>(options: { label: string; value: T; options: readonly [T, string][]; onChange: (v: T) => void }): HTMLElement {
  const root = h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': options.label });
  const buttons = options.options.map(([value, text]) => {
    const b = h('button', { type: 'button', role: 'radio', 'aria-checked': String(value === options.value), class: value === options.value ? 'on' : '' }, text);
    b.onclick = () => {
      for (const o of buttons) {
        o.classList.toggle('on', o === b);
        o.setAttribute('aria-checked', String(o === b));
      }
      options.onChange(value);
    };
    return b;
  });
  root.append(...buttons);
  return root;
}

export function colorInput(options: { label: string; value: string; onChange: (v: string) => void; onInput?: (v: string) => void }): HTMLElement {
  const input = h('input', { type: 'color', value: options.value, 'aria-label': options.label });
  const hex = h('code', {}, options.value);
  input.addEventListener('input', () => {
    hex.textContent = input.value;
    options.onInput?.(input.value);
  });
  input.addEventListener('change', () => options.onChange(input.value));
  return h('label', { class: 'field color' }, h('span', {}, options.label), h('span', { class: 'color-control' }, input, hex));
}

export function textInput(options: { label: string; value: string; placeholder?: string; type?: string; onChange: (v: string) => void; multiline?: boolean }): HTMLElement {
  const input = options.multiline
    ? h('textarea', { rows: 3, placeholder: options.placeholder ?? '' }, options.value)
    : h('input', { type: options.type ?? 'text', value: options.value, placeholder: options.placeholder ?? '', autocomplete: 'off', spellcheck: false });
  input.addEventListener('change', () => options.onChange(input.value));
  return h('label', { class: `field text${options.multiline ? ' multiline' : ''}` }, h('span', {}, options.label), input);
}

// ── structure ───────────────────────────────────────────────────────────────

/** A collapsible group whose open state is remembered. */
export function group(key: string, title: string, body: Child[], openByDefault = false): HTMLElement {
  const stored = localStorage.getItem(`shards.group.${key}`);
  const d = h('details', { class: 'group', open: stored === null ? openByDefault : stored === '1' }, h('summary', {}, title), h('div', { class: 'group-body' }, body));
  d.addEventListener('toggle', () => localStorage.setItem(`shards.group.${key}`, d.open ? '1' : '0'));
  return d;
}

/** A small rounded label. */
export function pill(text: string, tone: '' | 'ok' | 'warn' | 'error' | 'accent' = ''): HTMLElement {
  return h('span', { class: `pill${tone ? ` ${tone}` : ''}` }, text);
}
