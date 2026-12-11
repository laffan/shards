/**
 * The left sidebar: the project's shards on top, the library below. Library
 * files are dragged onto a shard (in the list or in the viewport) with
 * pointer events, so a finger works as well as a mouse; each also has an
 * "add to the open shard" button.
 */
import type { Analysis } from '@shards/intake';
import type { LibraryEntry } from '../backend/types';
import type { Session } from '../session';
import { clear, h, iconButton } from './dom';
import { type IconName, icon } from './icons';
import { openMenu } from './menu';

export interface SidebarContext {
  session: Session;
  shardId: string | null;
  openShard(id: string): void;
  createShard(): void;
  deleteShard(id: string): void;
  addToShard(shardId: string, hashes: string[]): void;
  pickFiles(): void;
  importDropped(files: File[]): void;
  removeFile(hash: string): void;
  analyze(hash: string): void;
}

const KIND_ICON: Record<LibraryEntry['kind'], IconName> = { text: 'text', photo: 'photo', video: 'video', audio: 'audio', model: 'model' };

function size(n: number): string {
  return n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n > 1e3 ? `${Math.round(n / 1e3)} KB` : `${n} B`;
}

export function renderShards(root: HTMLElement, ctx: SidebarContext): void {
  const s = ctx.session;
  clear(
    root,
    h(
      'header',
      { class: 'panel-head' },
      h('h3', {}, 'Shards'),
      h('span', { class: 'count' }, s.index.shards.length ? String(s.index.shards.length) : ''),
      h('span', { class: 'spacer' }),
      iconButton('plus', 'New shard', () => ctx.createShard()),
    ),
    h(
      'ul',
      { class: 'shard-list' },
      s.index.shards.map((e) => {
        const r = s.recipes.get(e.id);
        const n = r?.items.length ?? 0;
        const first = s.index.default === e.id || (!s.index.default && s.index.shards[0]?.id === e.id);
        return h(
          'li',
          { class: e.id === ctx.shardId ? 'current' : '', 'data-drop-shard': e.id },
          h(
            'button',
            { type: 'button', class: 'row-open', onclick: () => ctx.openShard(e.id), 'aria-current': e.id === ctx.shardId ? 'true' : null },
            h('span', { class: 'tile' }, icon('shard')),
            h('span', { class: 'row-text' }, h('span', { class: 'row-title' }, e.title || e.id), h('span', { class: 'row-meta' }, `${n} item${n === 1 ? '' : 's'}${first ? ' · shown first' : ''}`)),
          ),
          h('div', { class: 'row-actions' }, iconButton('trash', `Delete ${e.title || 'shard'}`, () => ctx.deleteShard(e.id), { class: 'danger' })),
        );
      }),
    ),
    s.index.shards.length ? null : h('div', { class: 'list-empty' }, icon('shard'), h('span', {}, 'No shards yet. Make one with +.')),
  );
}

export function renderLibrary(root: HTMLElement, ctx: SidebarContext): void {
  const s = ctx.session;
  const inShard = new Set(ctx.shardId ? Object.values(s.recipes.get(ctx.shardId)?.assets ?? {}).map((a) => a.hash) : []);
  const used = new Set([...s.recipes.values()].flatMap((r) => Object.values(r.assets).map((a) => a.hash)));
  const items = s.library.map((f) => {
    const a: Analysis | undefined = s.analyses.get(f.hash);
    const busy = s.analysing.has(f.hash);
    const here = inShard.has(f.hash);
    const thumb = h(
      'div',
      { class: `thumb ${f.kind}` },
      f.kind === 'photo' ? h('img', { src: s.url(f.path), alt: '', loading: 'lazy', draggable: false }) : icon(KIND_ICON[f.kind]),
      here ? h('span', { class: 'in-shard-badge', title: 'In this shard' }, icon('check')) : null,
    );
    const more = iconButton('more', 'More', () =>
      openMenu(more, [
        { label: a ? 'Analyse again' : 'Analyse', icon: 'sparkle', disabled: busy, run: () => ctx.analyze(f.hash) },
        ctx.shardId ? { label: here ? 'Add another copy to this shard' : 'Add to this shard', icon: 'plus', run: () => ctx.addToShard(ctx.shardId!, [f.hash]) } : null,
        null,
        { label: 'Remove from library', icon: 'trash', danger: true, disabled: used.has(f.hash), title: used.has(f.hash) ? 'It is in a shard; remove it there first' : '', run: () => ctx.removeFile(f.hash) },
      ]),
      { class: 'small', 'aria-haspopup': 'menu' },
    );
    const li = h(
      'li',
      { class: `lib-item${here ? ' in-shard' : ''}${busy ? ' busy' : !a ? ' unanalysed' : ''}`, 'data-hash': f.hash, title: a?.summary || f.name },
      thumb,
      h(
        'div',
        { class: 'meta' },
        h('span', { class: 'name-row' }, h('span', { class: 'name' }, f.name)),
        h('small', {}, `${f.kind} · ${size(f.size)}${busy ? ' · analysing…' : a ? '' : ' · not analysed'}`),
        a?.palette.length ? h('span', { class: 'mini-swatches' }, a.palette.slice(0, 6).map((p) => h('i', { style: { background: p.color } }))) : null,
      ),
      h(
        'div',
        { class: 'lib-actions' },
        ctx.shardId ? iconButton('plus', 'Add to the open shard', () => ctx.addToShard(ctx.shardId!, [f.hash]), { class: 'small accent' }) : null,
        more,
      ),
    );
    dragSource(li, f.hash, ctx);
    return li;
  });

  const panel = h(
    'div',
    { class: 'library-panel' },
    h(
      'header',
      { class: 'panel-head' },
      h('h3', {}, 'Library'),
      h('span', { class: 'count' }, s.library.length ? String(s.library.length) : ''),
      h('span', { class: 'spacer' }),
      iconButton('plus', 'Add files', () => ctx.pickFiles()),
    ),
    items.length
      ? h('ul', { class: 'library-list' }, items)
      : h('div', { class: 'list-empty drop-hint' }, icon('download'), h('span', {}, 'Drop text, photos, video, sound or 3D models (glb, fbx) here, or press +.')),
  );
  // Files from a browser drop (the app gets file drops as paths instead).
  panel.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types.includes('Files')) {
      e.preventDefault();
      panel.classList.add('drop-over');
    }
  });
  panel.addEventListener('dragleave', () => panel.classList.remove('drop-over'));
  panel.addEventListener('drop', (e) => {
    panel.classList.remove('drop-over');
    if (!e.dataTransfer?.files.length) return;
    e.preventDefault();
    ctx.importDropped([...e.dataTransfer.files]);
  });
  clear(root, panel);
}

/** Pointer-driven drag of a library file onto a shard row or the viewport. */
function dragSource(el: HTMLElement, hash: string, ctx: SidebarContext): void {
  el.addEventListener('pointerdown', (down) => {
    if ((down.target as HTMLElement).closest('button, .menu')) return;
    if (down.button !== 0) return;
    let ghost: HTMLElement | null = null;
    let over: HTMLElement | null = null;
    const startX = down.clientX;
    const startY = down.clientY;
    const target = (x: number, y: number) => (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>('[data-drop-shard]') ?? null;
    const move = (e: PointerEvent) => {
      if (!ghost) {
        if (Math.hypot(e.clientX - startX, e.clientY - startY) < 6) return;
        ghost = h('div', { class: 'drag-ghost' }, icon('plus'), el.querySelector('.name')?.textContent ?? 'file');
        document.body.append(ghost);
        document.body.classList.add('dragging-file');
        el.setPointerCapture(e.pointerId);
      }
      ghost.style.transform = `translate(${e.clientX + 12}px, ${e.clientY + 8}px)`;
      const t = target(e.clientX, e.clientY);
      if (t !== over) {
        over?.classList.remove('drop-over');
        t?.classList.add('drop-over');
        over = t;
      }
    };
    const up = (e: PointerEvent) => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', cancel);
      document.body.classList.remove('dragging-file');
      over?.classList.remove('drop-over');
      if (ghost) {
        ghost.remove();
        const t = target(e.clientX, e.clientY);
        const shard = t?.dataset.dropShard === 'current' ? ctx.shardId : t?.dataset.dropShard;
        if (shard) ctx.addToShard(shard, [hash]);
      }
    };
    const cancel = () => {
      ghost?.remove();
      over?.classList.remove('drop-over');
      document.body.classList.remove('dragging-file');
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', cancel);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', cancel);
  });
}
