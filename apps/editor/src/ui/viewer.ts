/**
 * The library viewer: a file shown large in a modal, with what is known
 * about it (its analysis), the shards it is in, and what can be done with it.
 * ← and → step through the library; Esc closes.
 */
import { ModelPreview } from '@shards/core';
import type { Analysis } from '@shards/intake';
import type { LibraryEntry } from '../backend/types';
import type { Session } from '../session';
import { button, clear, h, iconButton, message } from './dom';
import { icon } from './icons';

export interface ViewerContext {
  session: Session;
  shardId: string | null;
  openShard(id: string): void;
  addToShard(shardId: string, hashes: string[]): void;
  analyze(hash: string): void;
  removeFile(hash: string): void;
}

/** What a shown file holds on to while it is on screen. */
interface Stage {
  element: HTMLElement;
  dispose(): void;
}

let open: HTMLDialogElement | null = null;

export function openViewer(hash: string, ctx: ViewerContext): void {
  open?.close();
  // The dialog itself holds focus, so ← and → keep working as its contents are redrawn.
  const d = h('dialog', { class: 'modal viewer', 'aria-label': 'Library file', tabindex: -1 });
  document.body.append(d);
  open = d;
  let current = hash;
  let stage: Stage | null = null;
  const files = () => ctx.session.library;

  const close = () => d.close();
  const step = (by: number) => {
    const list = files();
    const at = list.findIndex((f) => f.hash === current);
    if (at < 0 || list.length < 2) return;
    current = list[(at + by + list.length) % list.length].hash;
    draw();
  };

  const draw = () => {
    const file = files().find((f) => f.hash === current);
    stage?.dispose();
    stage = null;
    if (!file) return close();
    stage = mediaStage(file, ctx.session);
    const analysis = ctx.session.analyses.get(file.hash);
    const uses = ctx.session.shardsUsing(file.hash);
    const several = files().length > 1;
    clear(
      d,
      h(
        'header',
        { class: 'modal-head' },
        h('span', { class: 'viewer-kind' }, icon(file.kind)),
        h('h2', { title: file.name }, file.name),
        several ? iconButton('arrowLeft', 'Previous file (←)', () => step(-1)) : null,
        several ? iconButton('arrowRight', 'Next file (→)', () => step(1)) : null,
        iconButton('close', 'Close (Esc)', close),
      ),
      h(
        'div',
        { class: 'viewer-body' },
        h('div', { class: `viewer-stage ${file.kind}` }, stage.element),
        h('aside', { class: 'viewer-info' }, info(file, analysis, ctx.session.analysing.has(file.hash)), usesList(uses, ctx, close)),
      ),
      h(
        'footer',
        { class: 'modal-foot' },
        button('Remove from library', () => ctx.removeFile(file.hash), { class: 'danger' }, 'trash'),
        h('span', { class: 'spacer' }),
        button(analysis ? 'Analyse again' : 'Analyse', () => ctx.analyze(file.hash), { disabled: ctx.session.analysing.has(file.hash) }, 'sparkle'),
        ctx.shardId ? button(uses.some((u) => u.id === ctx.shardId) ? 'Add another copy' : 'Add to this shard', () => ctx.addToShard(ctx.shardId!, [file.hash]), { class: 'primary' }, 'plus') : null,
      ),
    );
    // A button that had focus was just replaced.
    if (d.open && !d.contains(document.activeElement)) d.focus();
  };

  // Redraw when the library or the shards change (an analysis lands, the file is removed).
  const off = ctx.session.on(() => {
    if (!files().some((f) => f.hash === current)) return close();
    const aside = d.querySelector('.viewer-info');
    if (!aside) return;
    const file = files().find((f) => f.hash === current)!;
    aside.replaceWith(
      h('aside', { class: 'viewer-info' }, info(file, ctx.session.analyses.get(file.hash), ctx.session.analysing.has(file.hash)), usesList(ctx.session.shardsUsing(file.hash), ctx, close)),
    );
  });

  d.addEventListener('keydown', (e) => {
    if ((e.target as HTMLElement).closest('input, textarea, audio, video')) return;
    if (e.key === 'ArrowLeft') step(-1);
    else if (e.key === 'ArrowRight') step(1);
    else return;
    e.preventDefault();
  });
  d.addEventListener('click', (e) => {
    // A click on the backdrop (outside the box) closes.
    if (e.target === d) {
      const r = d.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) close();
    }
  });
  d.addEventListener('close', () => {
    off();
    stage?.dispose();
    stage = null;
    if (open === d) open = null;
    d.remove();
  });
  draw();
  d.showModal();
  d.focus();
}

function size(n: number): string {
  return n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n > 1e3 ? `${Math.round(n / 1e3)} KB` : `${n} B`;
}

function duration(s: number): string {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.round(s % 60)).padStart(2, '0')}`;
}

function info(file: LibraryEntry, a: Analysis | undefined, busy: boolean): HTMLElement {
  const facts: string[] = [file.kind, file.ext.toUpperCase(), size(file.size)];
  if (a?.stats.width && a.stats.height) facts.push(`${a.stats.width} × ${a.stats.height}`);
  if (a?.stats.duration) facts.push(duration(a.stats.duration));
  if (a?.stats.chars) facts.push(`${a.stats.chars.toLocaleString()} characters`);
  const added = new Date(file.addedAt);
  return h(
    'div',
    { class: 'viewer-facts' },
    h('p', { class: 'muted small' }, facts.join(' · ')),
    Number.isFinite(added.getTime()) ? h('p', { class: 'muted small' }, `Added ${added.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}`) : null,
    busy ? h('p', { class: 'muted' }, 'Analysing…') : a?.summary ? h('p', {}, a.summary) : h('p', { class: 'muted' }, 'Not analysed yet.'),
    a?.palette.length ? h('div', { class: 'viewer-swatches' }, a.palette.map((p) => h('i', { style: { background: p.color }, title: p.name ? `${p.name} ${p.color}` : p.color }))) : null,
    a?.themes.length ? h('div', { class: 'viewer-tags' }, a.themes.slice(0, 8).map((t) => h('span', { class: 'tag' }, t))) : null,
    a?.mood?.tags.length ? h('div', { class: 'viewer-tags' }, a.mood.tags.map((t) => h('span', { class: 'tag mood' }, t))) : null,
  );
}

function usesList(uses: ReturnType<Session['shardsUsing']>, ctx: ViewerContext, close: () => void): HTMLElement {
  return h(
    'div',
    { class: 'viewer-uses' },
    h('h3', {}, 'In shards'),
    uses.length
      ? h(
          'div',
          { class: 'lib-uses' },
          uses.map((u) =>
            h(
              'button',
              {
                type: 'button',
                class: `use-chip${u.id === ctx.shardId ? ' current' : ''}`,
                title: u.id === ctx.shardId ? 'The open shard' : `Open ${u.title}`,
                onclick: () => {
                  close();
                  if (u.id !== ctx.shardId) ctx.openShard(u.id);
                },
              },
              icon('shard'),
              h('span', {}, u.title),
              u.count > 1 ? h('span', { class: 'n' }, `×${u.count}`) : null,
            ),
          ),
        )
      : h('p', { class: 'muted small' }, 'Not in any shard yet.'),
  );
}

/** The file itself: a picture, a player, the text, or a model on a turntable. */
function mediaStage(file: LibraryEntry, session: Session): Stage {
  const url = session.url(file.path);
  switch (file.kind) {
    case 'photo': {
      const img = h('img', { src: url, alt: file.name, draggable: false, decoding: 'async' });
      return { element: img, dispose: () => img.removeAttribute('src') };
    }
    case 'video': {
      const video = h('video', { src: url, controls: true, autoplay: true, playsInline: true, preload: 'auto' });
      return { element: video, dispose: () => stopMedia(video) };
    }
    case 'audio':
      return audioStage(url, file.name);
    case 'text': {
      const pre = h('div', { class: 'viewer-text' }, h('p', { class: 'muted' }, 'Loading…'));
      session.backend
        .readText(session.project.id, file.path)
        .then((text) => clear(pre, ...(text ?? '').split(/\n{2,}/).map((para) => h('p', {}, para))))
        .catch((e) => clear(pre, h('p', { class: 'muted' }, `It could not be read: ${message(e)}`)));
      return { element: pre, dispose: () => {} };
    }
    case 'model': {
      const canvas = h('canvas', { class: 'viewer-model', 'aria-label': `${file.name}, drag to turn` });
      const wrap = h('div', { class: 'viewer-model-wrap' }, canvas, h('p', { class: 'muted small viewer-hint' }, 'Drag to turn, scroll to come closer.'));
      let preview: ModelPreview | null = null;
      let gone = false;
      // Wait a frame so the canvas has its size in the dialog.
      requestAnimationFrame(() => {
        if (gone) return;
        ModelPreview.create(canvas, url, file.path)
          .then((p) => (gone ? p.dispose() : (preview = p)))
          .catch((e) => !gone && wrap.replaceChildren(h('p', { class: 'muted' }, `The model could not be shown: ${message(e)}`)));
      });
      return {
        element: wrap,
        dispose: () => {
          gone = true;
          preview?.dispose();
        },
      };
    }
  }
}

function stopMedia(el: HTMLMediaElement): void {
  el.pause();
  el.removeAttribute('src');
  el.load();
}

/** A sound: its waveform (click to seek), with the player under it. */
function audioStage(url: string, name: string): Stage {
  const canvas = h('canvas', { class: 'viewer-wave', 'aria-hidden': 'true' });
  const audio = h('audio', { src: url, controls: true, autoplay: true, preload: 'auto', 'aria-label': name });
  const wrap = h('div', { class: 'viewer-audio' }, icon('audio'), canvas, audio);
  let peaks: Float32Array | null = null;
  let frame = 0;
  let gone = false;
  const draw = () => {
    frame = 0;
    const w = canvas.clientWidth;
    const hgt = canvas.clientHeight;
    if (!w || !hgt) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(hgt * dpr);
    const g = canvas.getContext('2d')!;
    g.scale(dpr, dpr);
    const style = getComputedStyle(canvas);
    const played = audio.duration ? audio.currentTime / audio.duration : 0;
    const bars = Math.max(1, Math.floor(w / 3));
    for (let i = 0; i < bars; i++) {
      const v = peaks ? peaks[Math.floor((i / bars) * peaks.length)] : 0.04;
      const bh = Math.max(2, v * hgt * 0.92);
      g.fillStyle = i / bars <= played ? style.getPropertyValue('--wave-played') || '#e8b77a' : style.getPropertyValue('--wave') || '#77706a';
      g.fillRect(i * 3, (hgt - bh) / 2, 2, bh);
    }
    if (!audio.paused && !gone) frame = requestAnimationFrame(draw);
  };
  const redraw = () => {
    if (!frame && !gone) frame = requestAnimationFrame(draw);
  };
  audio.addEventListener('play', redraw);
  audio.addEventListener('timeupdate', redraw);
  audio.addEventListener('seeked', redraw);
  canvas.addEventListener('click', (e) => {
    if (!audio.duration) return;
    const r = canvas.getBoundingClientRect();
    audio.currentTime = ((e.clientX - r.left) / r.width) * audio.duration;
  });
  fetch(url)
    .then((r) => r.arrayBuffer())
    .then((bytes) => new OfflineAudioContext(1, 1, 44100).decodeAudioData(bytes))
    .then((buffer) => {
      const data = buffer.getChannelData(0);
      const n = 600;
      const out = new Float32Array(n);
      const per = Math.max(1, Math.floor(data.length / n));
      let top = 1e-6;
      for (let i = 0; i < n; i++) {
        let peak = 0;
        for (let j = i * per; j < Math.min(data.length, (i + 1) * per); j += 4) peak = Math.max(peak, Math.abs(data[j]));
        out[i] = peak;
        top = Math.max(top, peak);
      }
      for (let i = 0; i < n; i++) out[i] = Math.pow(out[i] / top, 0.8);
      peaks = out;
      redraw();
    })
    .catch(() => redraw());
  requestAnimationFrame(redraw);
  return {
    element: wrap,
    dispose: () => {
      gone = true;
      cancelAnimationFrame(frame);
      stopMedia(audio);
    },
  };
}
