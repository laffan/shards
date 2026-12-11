/**
 * The left sidebar: the project's shards on top, the library below. Library
 * files are dragged onto a shard (in the list or in the viewport) with
 * pointer events, so a finger works as well as a mouse; each also has an
 * "add to the open shard" button.
 */
import type { Analysis } from '@shards/intake';
import type { LibraryEntry } from '../backend/types';
import type { Session } from '../session';
import { button, clear, h } from './dom';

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

const ICON: Record<LibraryEntry['kind'], string> = { text: '¶', photo: '◧', video: '▶', audio: '∿', model: '◆' };

function size(n: number): string {
  return n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n > 1e3 ? `${Math.round(n / 1e3)} KB` : `${n} B`;
}

export function renderShards(root: HTMLElement, ctx: SidebarContext): void {
  const s = ctx.session;
  clear(
    root,
    h('header', { class: 'panel-head' }, h('h3', {}, 'Shards'), button('+', () => ctx.createShard(), { class: 'icon', title: 'New shard', 'aria-label': 'New shard' })),
    h(
      'ul',
      { class: 'shard-list' },
      s.index.shards.map((e) => {
        const r = s.recipes.get(e.id);
        return h(
          'li',
          { class: e.id === ctx.shardId ? 'current' : '', 'data-drop-shard': e.id },
          h('button', { type: 'button', class: 'open', onclick: () => ctx.openShard(e.id) }, h('span', {}, e.title || e.id), h('small', {}, `${r?.items.length ?? 0} item${r?.items.length === 1 ? '' : 's'}${s.index.default === e.id ? ' · first' : ''}`)),
          button('×', () => ctx.deleteShard(e.id), { class: 'icon ghost', title: 'Delete shard', 'aria-label': `Delete ${e.title}` }),
        );
      }),
      s.index.shards.length ? null : h('li', { class: 'muted' }, 'No shards. Make one with +.'),
    ),
  );
}

export function renderLibrary(root: HTMLElement, ctx: SidebarContext): void {
  const s = ctx.session;
  const inShard = new Set(ctx.shardId ? Object.values(s.recipes.get(ctx.shardId)?.assets ?? {}).map((a) => a.hash) : []);
  const used = new Set([...s.recipes.values()].flatMap((r) => Object.values(r.assets).map((a) => a.hash)));
  const items = s.library.map((f) => {
    const a: Analysis | undefined = s.analyses.get(f.hash);
    const busy = s.analysing.has(f.hash);
    const thumb =
      f.kind === 'photo'
        ? h('img', { src: s.url(f.path), alt: '', loading: 'lazy', draggable: false })
        : h('span', { class: `glyph ${f.kind}` }, ICON[f.kind]);
    const li = h(
      'li',
      { class: `lib-item${inShard.has(f.hash) ? ' in-shard' : ''}`, 'data-hash': f.hash, title: a?.summary || f.name },
      h('div', { class: 'thumb' }, thumb),
      h(
        'div',
        { class: 'meta' },
        h('span', { class: 'name-row' }, inShard.has(f.hash) ? h('i', { class: 'in-shard-dot', title: 'In this shard' }) : null, h('span', { class: 'name' }, f.name)),
        h('small', {}, `${f.kind} · ${size(f.size)}${busy ? ' · analysing…' : a ? '' : ' · not analysed'}`),
        a?.palette.length ? h('span', { class: 'mini-swatches' }, a.palette.slice(0, 5).map((p) => h('i', { style: { background: p.color } }))) : null,
      ),
      h(
        'div',
        { class: 'lib-actions' },
        ctx.shardId ? button('Add', () => ctx.addToShard(ctx.shardId!, [f.hash]), { title: 'Add to the open shard', class: 'small' }) : null,
        h(
          'details',
          { class: 'more' },
          h('summary', { 'aria-label': 'More' }, '⋯'),
          h(
            'div',
            { class: 'menu' },
            button(a ? 'Analyse again' : 'Analyse', () => ctx.analyze(f.hash), { disabled: busy }),
            button('Remove from library', () => ctx.removeFile(f.hash), { class: 'danger', disabled: used.has(f.hash), title: used.has(f.hash) ? 'In a shard' : '' }),
          ),
        ),
      ),
    );
    dragSource(li, f.hash, ctx);
    return li;
  });

  const list = h('ul', { class: 'library-list' }, items.length ? items : h('li', { class: 'muted drop-hint' }, 'Drop text, photos, video, sound or 3D models (glb, fbx) here.'));
  const panel = h(
    'div',
    { class: 'library-panel' },
    h(
      'header',
      { class: 'panel-head' },
      h('h3', {}, 'Library'),
      h('small', { class: 'muted' }, `${s.library.length}`),
      button('+', () => ctx.pickFiles(), { class: 'icon', title: 'Add files', 'aria-label': 'Add files' }),
    ),
    list,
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
    if ((down.target as HTMLElement).closest('button, summary, details .menu')) return;
    if (down.button !== 0) return;
    let ghost: HTMLElement | null = null;
    let over: HTMLElement | null = null;
    const startX = down.clientX;
    const startY = down.clientY;
    const target = (x: number, y: number) => (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>('[data-drop-shard]') ?? null;
    const move = (e: PointerEvent) => {
      if (!ghost) {
        if (Math.hypot(e.clientX - startX, e.clientY - startY) < 6) return;
        ghost = h('div', { class: 'drag-ghost' }, el.querySelector('.name')?.textContent ?? 'file');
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
