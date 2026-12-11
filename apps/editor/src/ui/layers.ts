/**
 * The layers panel at the bottom of the right column: every item in the open
 * shard. A row opens the item's inspector; its name renames the item (double
 * click, or F2 on a focused row); the eye hides it in the editor only, for
 * the moment (nothing is saved, and the published shard still shows it); the
 * target flies the camera to it.
 */
import type { Recipe } from '@shards/core';
import { clear, h, iconButton } from './dom';
import { type IconName, icon } from './icons';

export interface LayersContext {
  recipe: Recipe | null;
  selected: string | null;
  /** Hidden in the editor only. */
  hidden: ReadonlySet<string>;
  /** The item the camera is on, if any. */
  focused: string | null;
  select(id: string): void;
  rename(id: string, label: string): void;
  toggleHidden(id: string): void;
  focus(id: string): void;
}

const KIND_ICON: Record<string, IconName> = { text: 'text', photo: 'photo', video: 'video', audio: 'audio', model: 'model' };

export function renderLayers(root: HTMLElement, ctx: LayersContext): void {
  const r = ctx.recipe;
  const scrollTop = root.querySelector('.layer-list')?.scrollTop ?? 0;
  const editing = root.querySelector<HTMLInputElement>('.layer-name-input');
  if (editing && document.activeElement === editing) return; // don't interrupt a rename
  const items = r?.items ?? [];
  const tempCount = items.filter((i) => ctx.hidden.has(i.id)).length;
  const list = h(
    'ul',
    { class: 'layer-list', role: 'listbox', 'aria-label': 'Items in this shard' },
    items.map((item) => {
      const asset = r!.assets[item.asset];
      const name = item.label || asset?.name || item.id;
      const temp = ctx.hidden.has(item.id);
      const label = h('span', { class: 'layer-name', title: 'Double-click to rename' }, name);
      const row = h(
        'li',
        {
          class: ['layer', item.id === ctx.selected ? 'selected' : '', temp ? 'temp-hidden' : '', item.hidden ? 'saved-hidden' : '', item.id === ctx.focused ? 'focused' : '']
            .filter(Boolean)
            .join(' '),
          role: 'option',
          tabindex: 0,
          'aria-selected': String(item.id === ctx.selected),
          'data-id': item.id,
        },
        h('span', { class: 'layer-kind' }, icon(KIND_ICON[asset?.kind ?? 'photo'] ?? 'photo')),
        label,
        item.hidden ? h('span', { class: 'layer-tag', title: 'Hidden in the shard (its Hidden switch is on)' }, 'hidden') : null,
        h(
          'span',
          { class: 'layer-actions' },
          iconButton('target', `Fly to ${name}`, (e) => {
            e.stopPropagation();
            ctx.focus(item.id);
          }, { class: 'small', disabled: item.hidden || temp }),
          iconButton(temp ? 'eyeOff' : 'eye', temp ? `Show ${name}` : `Hide ${name} while editing`, (e) => {
            e.stopPropagation();
            ctx.toggleHidden(item.id);
          }, { class: `small eye${temp ? ' off' : ''}`, 'aria-pressed': String(temp) }),
        ),
      );
      const rename = () => startRename(label, name, (v) => ctx.rename(item.id, v));
      row.addEventListener('click', () => ctx.select(item.id));
      label.addEventListener('dblclick', (e) => {
        e.stopPropagation();
        ctx.select(item.id);
        // The select redraws the panel: rename in the new row.
        requestAnimationFrame(() => {
          const fresh = root.querySelector<HTMLElement>(`.layer[data-id="${CSS.escape(item.id)}"] .layer-name`);
          if (fresh) startRename(fresh, name, (v) => ctx.rename(item.id, v));
          else rename();
        });
      });
      row.addEventListener('keydown', (e) => {
        if (e.target !== row) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          ctx.select(item.id);
        } else if (e.key === 'F2') {
          e.preventDefault();
          rename();
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          const next = (e.key === 'ArrowDown' ? row.nextElementSibling : row.previousElementSibling) as HTMLElement | null;
          next?.focus();
        }
      });
      return row;
    }),
  );
  clear(
    root,
    h(
      'header',
      { class: 'panel-head' },
      h('h3', {}, 'Layers'),
      h('span', { class: 'count' }, items.length ? String(items.length) : ''),
      h('span', { class: 'spacer' }),
      tempCount
        ? h('button', { type: 'button', class: 'ghost small show-all', title: 'Show every item hidden while editing', onclick: () => items.forEach((i) => ctx.hidden.has(i.id) && ctx.toggleHidden(i.id)) }, `Show all (${tempCount})`)
        : null,
    ),
    items.length ? list : h('div', { class: 'list-empty' }, icon('layers'), h('span', {}, r ? 'Nothing in this shard yet. Drag files from the library onto it.' : 'No shard open.')),
  );
  list.scrollTop = scrollTop;
  if (ctx.selected) {
    const row = list.querySelector<HTMLElement>(`.layer[data-id="${CSS.escape(ctx.selected)}"]`);
    if (row) requestAnimationFrame(() => row.scrollIntoView({ block: 'nearest' }));
  }
}

/** Swap a name for a text field; Enter or leaving it saves, Escape cancels. */
function startRename(label: HTMLElement, current: string, commit: (v: string) => void): void {
  const input = h('input', { type: 'text', class: 'layer-name-input', value: current, spellcheck: false, autocomplete: 'off', 'aria-label': 'Name' });
  let done = false;
  const finish = (save: boolean) => {
    if (done) return;
    done = true;
    const v = input.value.trim();
    input.replaceWith(label);
    if (save && v !== current) commit(v);
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') finish(true);
    else if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('dblclick', (e) => e.stopPropagation());
  label.replaceWith(input);
  input.focus();
  input.select();
}
