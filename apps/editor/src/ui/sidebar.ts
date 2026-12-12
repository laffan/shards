/**
 * The left sidebar: the project's shards on top, the library below. Library
 * files are dragged onto a shard (in the list or in the viewport) with
 * pointer events, so a finger works as well as a mouse; each also has an
 * "add to the open shard" button. Clicking a file opens it in the viewer;
 * the shards it is in are listed under its name.
 */
import type { Analysis } from '@shards/intake';
import type { LibraryEntry } from '../backend/types';
import type { AnalysisProgress, ImportRow, Session } from '../session';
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
  /** Show a library file in the viewer. */
  viewFile(hash: string): void;
}

const KIND_ICON: Record<LibraryEntry['kind'], IconName> = { text: 'text', photo: 'photo', video: 'video', audio: 'audio', model: 'model' };

/** What each analysis step is called in the library. */
const STEP_LABEL: Record<string, string> = {
  waiting: 'Waiting to analyse',
  'read text': 'Reading',
  palette: 'Reading colors',
  'encode image': 'Preparing',
  'render views': 'Rendering views',
  duration: 'Opening',
  'sample frames': 'Sampling frames',
  'decode sound': 'Decoding sound',
  'analysis.text': 'Describing',
  'analysis.vision': 'Describing',
  embedding: 'Indexing',
};

function stepLabel(p: AnalysisProgress): string {
  const piece = /^transcription(?: (\d+\/\d+))?$/.exec(p.step);
  if (piece) return piece[1] ? `Transcribing ${piece[1]}` : 'Transcribing';
  return STEP_LABEL[p.step] ?? p.step;
}

/** A progress line: label and bar. `fraction` null draws a bar that only moves. */
function progressLine(key: string, label: string, fraction: number | null): HTMLElement {
  const line = h('span', { class: 'lib-progress', 'data-progress': key }, h('span', { class: 'lib-progress-label' }), h('span', { class: 'lib-progress-bar' }, h('i')));
  setProgress(line, label, fraction);
  return line;
}

function setProgress(line: HTMLElement, label: string, fraction: number | null): void {
  const text = fraction === null ? label : `${label} · ${Math.round(fraction * 100)}%`;
  const labelEl = line.querySelector<HTMLElement>('.lib-progress-label')!;
  if (labelEl.textContent !== text) labelEl.textContent = text;
  line.classList.toggle('indeterminate', fraction === null);
  line.querySelector<HTMLElement>('.lib-progress-bar i')!.style.width = fraction === null ? '' : `${Math.max(2, fraction * 100)}%`;
}

function analysisFraction(p: AnalysisProgress): number | null {
  return p.total > 0 ? p.done / p.total : null;
}

function importRow(row: ImportRow, ctx: SidebarContext): HTMLElement {
  const failed = row.step === 'Failed';
  return h(
    'li',
    { class: `lib-item importing${failed ? ' failed' : ''}`, title: row.error ?? row.name, 'aria-busy': failed ? null : 'true' },
    h('div', { class: `thumb ${row.kind}` }, icon(KIND_ICON[row.kind])),
    h(
      'div',
      { class: 'meta' },
      h('span', { class: 'name-row' }, h('span', { class: 'name' }, row.name)),
      failed ? h('small', { class: 'error' }, `Not imported: ${row.error ?? 'failed'}`) : progressLine(`import:${row.key}`, row.step, row.progress),
    ),
    failed ? h('div', { class: 'lib-actions shown' }, iconButton('close', 'Dismiss', () => ctx.session.dismissImport(row.key), { class: 'small' })) : null,
  );
}

/** Bring every progress line in the library up to date, without redrawing it. */
export function updateLibraryProgress(root: HTMLElement, session: Session): void {
  for (const line of root.querySelectorAll<HTMLElement>('[data-progress]')) {
    const key = line.dataset.progress!;
    if (key.startsWith('import:')) {
      const row = session.imports.get(key.slice(7));
      if (row && row.step !== 'Failed') setProgress(line, row.step, row.progress);
    } else if (key.startsWith('analysis:')) {
      const p = session.analysisProgress.get(key.slice(9));
      if (p) setProgress(line, stepLabel(p), analysisFraction(p));
    }
  }
}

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
  const items = s.library.map((f) => {
    const a: Analysis | undefined = s.analyses.get(f.hash);
    const busy = s.analysing.has(f.hash);
    const uses = s.shardsUsing(f.hash);
    const here = uses.some((u) => u.id === ctx.shardId);
    const thumb = h(
      'div',
      { class: `thumb ${f.kind}` },
      f.kind === 'photo' ? thumbnail(f.hash, s.url(f.path)) : icon(KIND_ICON[f.kind]),
      here ? h('span', { class: 'in-shard-badge', title: 'In this shard' }, icon('check')) : null,
    );
    const more = iconButton('more', 'More', () =>
      openMenu(more, [
        { label: a ? 'Analyse again' : 'Analyse', icon: 'sparkle', disabled: busy, run: () => ctx.analyze(f.hash) },
        ctx.shardId ? { label: here ? 'Add another copy to this shard' : 'Add to this shard', icon: 'plus', run: () => ctx.addToShard(ctx.shardId!, [f.hash]) } : null,
        null,
        {
          label: 'Remove from library',
          icon: 'trash',
          danger: true,
          title: uses.length ? `Also takes it out of ${uses.length === 1 ? 'the shard' : `the ${uses.length} shards`} it is in` : '',
          run: () => ctx.removeFile(f.hash),
        },
      ]),
      { class: 'small', 'aria-haspopup': 'menu' },
    );
    const li = h(
      'li',
      {
        class: `lib-item${here ? ' in-shard' : ''}${busy ? ' busy' : !a ? ' unanalysed' : ''}`,
        'data-hash': f.hash,
        title: a?.summary || f.name,
        tabindex: 0,
        'aria-label': `${f.name}, ${f.kind}. Enter to view.`,
      },
      thumb,
      h(
        'div',
        { class: 'meta' },
        h('span', { class: 'name-row' }, h('span', { class: 'name' }, f.name)),
        h('small', {}, `${f.kind} · ${size(f.size)}${busy || a ? '' : ' · not analysed'}`),
        busy ? progressLine(`analysis:${f.hash}`, stepLabel(s.analysisProgress.get(f.hash) ?? { step: 'waiting', done: 0, total: 0 }), analysisFraction(s.analysisProgress.get(f.hash) ?? { step: 'waiting', done: 0, total: 0 })) : null,
        a?.palette.length ? h('span', { class: 'mini-swatches' }, a.palette.slice(0, 6).map((p) => h('i', { style: { background: p.color } }))) : null,
        uses.length
          ? h(
              'span',
              { class: 'lib-uses', 'aria-label': 'In shards' },
              uses.map((u) =>
                h(
                  'button',
                  {
                    type: 'button',
                    class: `use-chip${u.id === ctx.shardId ? ' current' : ''}`,
                    title: u.id === ctx.shardId ? `In this shard${u.count > 1 ? ` (${u.count} items)` : ''}` : `Open ${u.title}`,
                    onclick: () => u.id !== ctx.shardId && ctx.openShard(u.id),
                  },
                  icon('shard'),
                  h('span', {}, u.title),
                  u.count > 1 ? h('span', { class: 'n' }, `×${u.count}`) : null,
                ),
              ),
            )
          : null,
      ),
      h(
        'div',
        { class: 'lib-actions' },
        ctx.shardId ? iconButton('plus', 'Add to the open shard', () => ctx.addToShard(ctx.shardId!, [f.hash]), { class: 'small accent' }) : null,
        more,
      ),
    );
    dragSource(li, f.hash, ctx);
    li.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button, .menu, input')) return;
      // The click that ends a drag within the row is not a request to view.
      if (performance.now() - lastDragEnd < 300) return;
      ctx.viewFile(f.hash);
    });
    li.addEventListener('keydown', (e) => {
      if (e.target !== li || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      ctx.viewFile(f.hash);
    });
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
    items.length || s.imports.size
      ? h('ul', { class: 'library-list' }, items, [...s.imports.values()].map((row) => importRow(row, ctx)))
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
  // Files just dropped: bring their rows into view.
  const fresh = [...s.imports.keys()].filter((k) => !seenImports.has(k));
  for (const k of s.imports.keys()) seenImports.add(k);
  if (fresh.length) root.querySelector(`[data-progress="import:${fresh[0]}"]`)?.closest('li')?.scrollIntoView({ block: 'nearest' });
}

/** Import rows already shown once. */
const seenImports = new Set<string>();

/** The drag under way, if any: a new one (or a stray state) ends it first. */
let endDrag: (() => void) | null = null;
/** When the last drag ended, so its closing click does not open the viewer. */
let lastDragEnd = 0;

/**
 * Pointer-driven drag of a library file onto a shard row or the viewport.
 * Listens on the window, not the row: the library is redrawn while files are
 * analysed, and a drag must survive its row being replaced. Every way a drag
 * can end (release, cancel, Escape, the window losing focus, a release
 * outside the window) removes the ghost.
 */
function dragSource(el: HTMLElement, hash: string, ctx: SidebarContext): void {
  // The browser's own drag (of the thumbnail or a text selection) would steal the pointer.
  el.addEventListener('dragstart', (e) => e.preventDefault());
  el.addEventListener('pointerdown', (down) => {
    if ((down.target as HTMLElement).closest('button, .menu, input')) return;
    if (down.button !== 0 || !down.isPrimary) return;
    endDrag?.();
    const name = el.querySelector('.name')?.textContent ?? 'file';
    const id = down.pointerId;
    let ghost: HTMLElement | null = null;
    let over: HTMLElement | null = null;
    const target = (x: number, y: number) => (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>('[data-drop-shard]') ?? null;

    const finish = (at: { x: number; y: number } | null) => {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', cancel, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('blur', cancel);
      endDrag = null;
      over?.classList.remove('drop-over');
      document.body.classList.remove('dragging-file');
      const dragged = !!ghost;
      if (dragged) lastDragEnd = performance.now();
      ghost?.remove();
      ghost = null;
      if (!dragged || !at) return;
      const t = target(at.x, at.y);
      const shard = t?.dataset.dropShard === 'current' ? ctx.shardId : t?.dataset.dropShard;
      // Let the ghost disappear on screen before the (possibly long) work starts.
      if (shard) requestAnimationFrame(() => setTimeout(() => ctx.addToShard(shard, [hash]), 0));
    };
    const move = (e: PointerEvent) => {
      if (e.pointerId !== id) return;
      // Released outside the window: no pointerup came.
      if (e.pointerType === 'mouse' && e.buttons === 0) return finish(null);
      if (!ghost) {
        if (Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) < 6) return;
        ghost = h('div', { class: 'drag-ghost' }, icon('plus'), name);
        document.body.append(ghost);
        document.body.classList.add('dragging-file');
        window.getSelection()?.removeAllRanges();
      }
      e.preventDefault();
      ghost.style.transform = `translate(${e.clientX + 12}px, ${e.clientY + 8}px)`;
      const t = target(e.clientX, e.clientY);
      if (t !== over) {
        over?.classList.remove('drop-over');
        t?.classList.add('drop-over');
        over = t;
      }
    };
    const up = (e: PointerEvent) => e.pointerId === id && finish({ x: e.clientX, y: e.clientY });
    const cancel = () => finish(null);
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      finish(null);
    };
    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', cancel, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('blur', cancel);
    endDrag = () => finish(null);
  });
}

/** Small thumbnails, made once per file: the library is redrawn often, and full-size photos are slow to decode. */
const thumbs = new Map<string, string>();
const THUMB = 96;

function thumbnail(hash: string, url: string): HTMLImageElement {
  const cached = thumbs.get(hash);
  const img = h('img', { alt: '', draggable: false, decoding: 'async', loading: 'lazy' });
  if (cached) {
    img.src = cached;
    return img;
  }
  img.src = url;
  img.addEventListener(
    'load',
    () => {
      if (thumbs.has(hash) || !img.naturalWidth) return;
      try {
        const k = Math.min(1, (THUMB * 2) / Math.max(img.naturalWidth, img.naturalHeight));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.naturalWidth * k));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * k));
        canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
        thumbs.set(hash, canvas.toDataURL('image/jpeg', 0.82));
      } catch {
        // A file the canvas may not read: keep using it as it is.
        thumbs.set(hash, url);
      }
    },
    { once: true },
  );
  return img;
}
