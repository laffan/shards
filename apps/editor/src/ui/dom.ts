/** Small DOM helpers: the editor is plain TypeScript, no framework. */

type Attrs = Record<string, string | number | boolean | null | undefined | EventListener | Partial<CSSStyleDeclaration>>;
type Child = Node | string | number | null | undefined | false | Child[];

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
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

/** A slider with its number beside it; reports while dragging and once when released. */
export function slider(options: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  help?: string;
  format?: (v: number) => string;
  onInput: (v: number) => void;
  onCommit?: (v: number) => void;
}): HTMLElement {
  const step = options.step ?? (options.max - options.min) / 200;
  const fmt = options.format ?? ((v: number) => (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2)));
  const out = h('output', {}, fmt(options.value));
  const input = h('input', { type: 'range', min: options.min, max: options.max, step, value: String(options.value), 'aria-label': options.label });
  input.addEventListener('input', () => {
    const v = Number(input.value);
    out.textContent = fmt(v);
    options.onInput(v);
  });
  input.addEventListener('change', () => options.onCommit?.(Number(input.value)));
  return h('label', { class: 'field slider', title: options.help ?? '' }, h('span', {}, options.label), input, out);
}

export function select(options: { label: string; value: string; options: readonly (string | [string, string])[]; onChange: (v: string) => void; help?: string }): HTMLElement {
  const sel = h(
    'select',
    { 'aria-label': options.label, onchange: () => options.onChange(sel.value) },
    options.options.map((o) => {
      const [value, text] = Array.isArray(o) ? o : [o, o];
      return h('option', { value, selected: value === options.value }, text);
    }),
  );
  return h('label', { class: 'field', title: options.help ?? '' }, h('span', {}, options.label), sel);
}

export function checkbox(options: { label: string; checked: boolean; onChange: (v: boolean) => void; help?: string }): HTMLElement {
  const input = h('input', { type: 'checkbox', checked: options.checked, onchange: () => options.onChange(input.checked) });
  return h('label', { class: 'field check', title: options.help ?? '' }, input, h('span', {}, options.label));
}

export function colorInput(options: { label: string; value: string; onChange: (v: string) => void; onInput?: (v: string) => void }): HTMLElement {
  const input = h('input', { type: 'color', value: options.value });
  input.addEventListener('input', () => options.onInput?.(input.value));
  input.addEventListener('change', () => options.onChange(input.value));
  return h('label', { class: 'field' }, h('span', {}, options.label), input);
}

export function textInput(options: { label: string; value: string; placeholder?: string; type?: string; onChange: (v: string) => void; multiline?: boolean }): HTMLElement {
  const input = options.multiline
    ? h('textarea', { rows: 3, placeholder: options.placeholder ?? '' }, options.value)
    : h('input', { type: options.type ?? 'text', value: options.value, placeholder: options.placeholder ?? '', autocomplete: 'off', spellcheck: false });
  input.addEventListener('change', () => options.onChange(input.value));
  return h('label', { class: 'field text' }, h('span', {}, options.label), input);
}

/** A collapsible group whose open state is remembered. */
export function group(key: string, title: string, body: Child[], openByDefault = false): HTMLElement {
  const stored = localStorage.getItem(`shards.group.${key}`);
  const d = h('details', { class: 'group', open: stored === null ? openByDefault : stored === '1' }, h('summary', {}, title), h('div', { class: 'group-body' }, body));
  d.addEventListener('toggle', () => localStorage.setItem(`shards.group.${key}`, d.open ? '1' : '0'));
  return d;
}

export function button(label: string, onClick: (e: MouseEvent) => void, attrs: Attrs = {}): HTMLButtonElement {
  return h('button', { type: 'button', ...attrs, onclick: onClick as EventListener }, label);
}
