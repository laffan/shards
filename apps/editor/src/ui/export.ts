/**
 * The viewport's Export button (top left) and its panel: a picture at a size
 * of the person's choosing, or a few seconds of 1080p video, of the part of
 * the view inside a crop frame.
 *
 * The frame is laid over the viewport while the panel is open. Its corners
 * resize it (keeping the output's shape, unless the size is "Free"); its
 * edges move it; inside it the shard still turns as usual.
 */
import type { RenderMode, ShardView, ViewRegion } from '@shards/core';
import type { Backend } from '../backend/types';
import { MAX_PIXELS, MAX_SIDE, canRecord, captureStill, exportName, recordView, withinLimits, type Recording } from '../capture';
import { button, checkbox, clear, h, message, rangeInput, segmented } from './dom';
import { icon } from './icons';

export interface ExportHost {
  /** The viewport element the crop frame goes in. */
  root: HTMLElement;
  /** The toolbar the button goes in. */
  toolbar: HTMLElement;
  view(): ShardView | null;
  backend: Backend;
  /** The shard's title, for file names. */
  title(): string | undefined;
  renderMode(): RenderMode;
  flash(text: string): void;
  /** Called as the panel opens: other viewport panels close. */
  opening?(): void;
}

type Kind = 'picture' | 'video';
type Preset = 'screen' | 'hd' | '4k' | 'square' | 'tall' | 'custom' | 'free';
type Shape = 'wide' | 'square' | 'tall';

const PRESETS: [Preset, string, number, number][] = [
  ['screen', 'The viewport, sharp (2×)', 0, 0],
  ['hd', 'HD · 1920 × 1080', 1920, 1080],
  ['4k', '4K · 3840 × 2160', 3840, 2160],
  ['square', 'Square · 2048 × 2048', 2048, 2048],
  ['tall', 'Tall · 2160 × 3840', 2160, 3840],
  ['custom', 'Custom', 0, 0],
  ['free', 'Free crop', 0, 0],
];
const SHAPES: Record<Shape, [number, number]> = { wide: [1920, 1080], square: [1080, 1080], tall: [1080, 1920] };
const MIN_FRAME = 48;
const STORE = 'shards.export';

interface Settings {
  kind: Kind;
  preset: Preset;
  width: number;
  height: number;
  type: 'png' | 'jpeg';
  shape: Shape;
  seconds: number;
  sound: boolean;
}

const DEFAULTS: Settings = { kind: 'picture', preset: 'hd', width: 1920, height: 1080, type: 'png', shape: 'wide', seconds: 10, sound: true };

function loadSettings(): Settings {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE) ?? '{}') as Partial<Settings>;
    return { ...DEFAULTS, ...raw };
  } catch {
    return { ...DEFAULTS };
  }
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export class ExportPanel {
  private readonly button: HTMLButtonElement;
  private readonly panel: HTMLElement;
  private readonly crop: HTMLElement;
  private readonly frame: HTMLElement;
  private readonly label: HTMLElement;
  private readonly status: HTMLElement;
  private s = loadSettings();
  /** The crop, as fractions of the viewport. */
  private region: ViewRegion = { x: 0, y: 0, width: 1, height: 1 };
  private isOpen = false;
  /** Whether the frame has been placed yet: it keeps its place between openings. */
  private placed = false;
  private recording: Recording | null = null;
  private busy = false;
  private readonly resizeObserver: ResizeObserver;

  constructor(private readonly host: ExportHost) {
    const wrap = h('div', { class: 'export-wrap' });
    this.button = h(
      'button',
      { type: 'button', id: 'export-btn', title: 'Export a picture or a video of the shard', 'aria-expanded': 'false', 'aria-haspopup': 'dialog' },
      icon('export'),
      h('span', {}, 'Export'),
    );
    this.button.onclick = () => (this.recording ? this.recording.stop() : this.toggle());
    this.panel = h('div', { class: 'export-panel', role: 'dialog', 'aria-label': 'Export', hidden: true });
    this.status = h('div', { class: 'export-status', role: 'status', 'aria-live': 'polite' });
    wrap.append(this.button, this.panel);
    host.toolbar.append(wrap);

    this.label = h('span', { class: 'crop-label' });
    this.frame = h(
      'div',
      { class: 'crop-frame' },
      h('i', { class: 'crop-thirds', 'aria-hidden': 'true' }),
      ...(['top', 'right', 'bottom', 'left'] as const).map((side) => h('div', { class: `crop-edge ${side}`, title: 'Drag to move the frame' })),
      ...(['nw', 'ne', 'sw', 'se'] as const).map((c) => h('div', { class: `crop-handle ${c}`, 'data-corner': c, title: 'Drag to resize the frame' })),
      this.label,
    );
    this.crop = h('div', { class: 'crop', hidden: true, 'aria-hidden': 'true' }, this.frame);
    host.root.append(this.crop);
    this.bindFrame();

    this.resizeObserver = new ResizeObserver(() => {
      if (!this.isOpen) return;
      if (this.s.kind === 'picture' && this.s.preset === 'screen') this.applyPreset('screen');
      else this.refit();
      this.layoutFrame();
    });
    this.resizeObserver.observe(host.root);

    window.addEventListener(
      'keydown',
      (e) => {
        if (e.key !== 'Escape' || !this.isOpen || this.recording) return;
        e.stopPropagation();
        this.toggle(false);
      },
      true,
    );
  }

  get open(): boolean {
    return this.isOpen;
  }

  toggle(open = !this.isOpen): void {
    if (this.recording || open === this.isOpen) return;
    if (open) this.host.opening?.();
    this.isOpen = open;
    this.button.setAttribute('aria-expanded', String(open));
    this.button.classList.toggle('on', open);
    this.panel.hidden = !open;
    this.crop.hidden = !open;
    if (open) {
      if (this.s.kind === 'picture' && (this.s.preset === 'screen' || this.s.preset === 'free')) this.applyPreset(this.s.preset);
      if (this.placed) this.refit();
      else this.fitWhole();
      this.placed = true;
      this.render();
    }
  }

  /** Called when the project closes. */
  stop(): void {
    this.recording?.cancel();
    this.toggle(false);
  }

  /** Called when another shard is shown: a recording is of one shard. */
  cancelRecording(): void {
    this.recording?.cancel();
  }

  // ── sizes and shapes ─────────────────────────────────────────────────────

  private viewportSize(): { w: number; h: number } {
    return { w: Math.max(1, this.host.root.clientWidth), h: Math.max(1, this.host.root.clientHeight) };
  }

  /** The output size for what is chosen now. */
  private output(): { width: number; height: number } {
    if (this.s.kind === 'video') {
      const [width, height] = SHAPES[this.s.shape];
      return { width, height };
    }
    return { width: this.s.width, height: this.s.height };
  }

  /** The shape the crop frame keeps, or null when it is free. */
  private lockedAspect(): number | null {
    if (this.s.kind === 'picture' && this.s.preset === 'free') return null;
    const o = this.output();
    return o.width / o.height;
  }

  private applyPreset(preset: Preset): void {
    this.s.preset = preset;
    const found = PRESETS.find((p) => p[0] === preset);
    if (preset === 'screen') {
      const { w, h } = this.viewportSize();
      const size = withinLimits(w * 2, h * 2);
      this.s.width = size.width;
      this.s.height = size.height;
      this.region = { x: 0, y: 0, width: 1, height: 1 };
    } else if (found && found[2]) {
      this.s.width = found[2];
      this.s.height = found[3];
    } else if (preset === 'free') {
      this.syncFreeHeight();
    }
  }

  /** In a free crop the height follows from the width and the frame's shape. */
  private syncFreeHeight(): void {
    const { w, h } = this.viewportSize();
    const aspect = (this.region.width * w) / Math.max(1e-6, this.region.height * h);
    const size = withinLimits(this.s.width, this.s.width / aspect);
    this.s.width = size.width;
    this.s.height = size.height;
  }

  /** The largest frame of the output's shape, centred. */
  private fitWhole(): void {
    const aspect = this.lockedAspect();
    if (aspect === null) {
      this.region = { x: 0, y: 0, width: 1, height: 1 };
      this.syncFreeHeight();
      return;
    }
    const { w, h } = this.viewportSize();
    let fw = w;
    let fh = w / aspect;
    if (fh > h) {
      fh = h;
      fw = h * aspect;
    }
    this.region = { x: (w - fw) / 2 / w, y: (h - fh) / 2 / h, width: fw / w, height: fh / h };
  }

  /** Give the frame the output's shape again, keeping its centre and about its area. */
  private refit(): void {
    const aspect = this.lockedAspect();
    if (aspect === null) {
      this.syncFreeHeight();
      return;
    }
    const { w, h } = this.viewportSize();
    const r = this.region;
    const area = r.width * w * r.height * h;
    let fh = Math.sqrt(area / aspect);
    let fw = fh * aspect;
    const s = Math.min(1, w / fw, h / fh);
    fw *= s;
    fh *= s;
    const cx = (r.x + r.width / 2) * w;
    const cy = (r.y + r.height / 2) * h;
    const x = clamp(cx - fw / 2, 0, w - fw);
    const y = clamp(cy - fh / 2, 0, h - fh);
    this.region = { x: x / w, y: y / h, width: fw / w, height: fh / h };
  }

  /** The frame's size, as a fraction of the largest frame of its shape. */
  private frameScale(): number {
    const { w, h } = this.viewportSize();
    const fw = this.region.width * w;
    const fh = this.region.height * h;
    return clamp(fw / Math.min(w, (h * fw) / Math.max(1e-6, fh)), 0, 1);
  }

  /** Resize the frame about its centre, keeping its shape. */
  private setFrameScale(k: number): void {
    const { w, h } = this.viewportSize();
    const r = this.region;
    const aspect = (r.width * w) / Math.max(1e-6, r.height * h);
    const fw = Math.max(MIN_FRAME, Math.min(w, h * aspect) * k);
    const fh = fw / aspect;
    const cx = (r.x + r.width / 2) * w;
    const cy = (r.y + r.height / 2) * h;
    const x = clamp(cx - fw / 2, 0, Math.max(0, w - fw));
    const y = clamp(cy - fh / 2, 0, Math.max(0, h - fh));
    this.region = { x: x / w, y: y / h, width: fw / w, height: fh / h };
    if (this.s.kind === 'picture' && this.s.preset === 'screen') {
      this.s.preset = 'custom';
      this.syncSizeInputs();
    }
    this.layoutFrame();
  }

  private save(): void {
    localStorage.setItem(STORE, JSON.stringify(this.s));
  }

  // ── the frame on the viewport ───────────────────────────────────────────

  private layoutFrame(): void {
    const { w, h } = this.viewportSize();
    const r = this.region;
    Object.assign(this.frame.style, { left: `${r.x * w}px`, top: `${r.y * h}px`, width: `${r.width * w}px`, height: `${r.height * h}px` });
    const o = this.output();
    this.label.textContent = `${o.width} × ${o.height}`;
    const input = this.scaleRange?.querySelector('input');
    const out = this.scaleRange?.querySelector('output');
    if (input && document.activeElement !== input) {
      const k = Math.round(this.frameScale() * 100);
      input.value = String(k);
      input.style.setProperty('--p', `${((k - 20) / 80) * 100}%`);
      if (out) out.textContent = `${k}%`;
    }
  }

  private bindFrame(): void {
    const start = (e: PointerEvent, mode: 'move' | 'nw' | 'ne' | 'sw' | 'se') => {
      if (this.recording || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const target = e.currentTarget as HTMLElement;
      target.setPointerCapture(e.pointerId);
      const { w, h } = this.viewportSize();
      const r0 = { x: this.region.x * w, y: this.region.y * h, w: this.region.width * w, h: this.region.height * h };
      const box = this.host.root.getBoundingClientRect();
      const x0 = e.clientX;
      const y0 = e.clientY;
      const aspect = this.lockedAspect();
      // The corner that stays put while resizing.
      const dirX = mode === 'ne' || mode === 'se' ? 1 : -1;
      const dirY = mode === 'sw' || mode === 'se' ? 1 : -1;
      const ax = dirX > 0 ? r0.x : r0.x + r0.w;
      const ay = dirY > 0 ? r0.y : r0.y + r0.h;
      const move = (ev: PointerEvent) => {
        let x = r0.x;
        let y = r0.y;
        let fw = r0.w;
        let fh = r0.h;
        if (mode === 'move') {
          x = clamp(r0.x + ev.clientX - x0, 0, w - r0.w);
          y = clamp(r0.y + ev.clientY - y0, 0, h - r0.h);
        } else {
          const px = ev.clientX - box.left;
          const py = ev.clientY - box.top;
          const maxW = dirX > 0 ? w - ax : ax;
          const maxH = dirY > 0 ? h - ay : ay;
          fw = Math.max(0, (px - ax) * dirX);
          fh = Math.max(0, (py - ay) * dirY);
          if (aspect !== null) {
            fw = Math.max(fw, fh * aspect, MIN_FRAME, MIN_FRAME * aspect);
            if (fw > maxW) fw = maxW;
            fh = fw / aspect;
            if (fh > maxH) {
              fh = maxH;
              fw = fh * aspect;
            }
          } else {
            fw = clamp(fw, Math.min(MIN_FRAME, maxW), maxW);
            fh = clamp(fh, Math.min(MIN_FRAME, maxH), maxH);
          }
          x = dirX > 0 ? ax : ax - fw;
          y = dirY > 0 ? ay : ay - fh;
        }
        this.region = { x: x / w, y: y / h, width: fw / w, height: fh / h };
        if (this.s.kind === 'picture' && this.s.preset === 'screen' && mode !== 'move') this.s.preset = 'custom';
        if (this.s.kind === 'picture' && this.s.preset === 'free') this.syncFreeHeight();
        this.layoutFrame();
        this.syncSizeInputs();
      };
      const up = () => {
        target.removeEventListener('pointermove', move);
        target.removeEventListener('pointerup', up);
        target.removeEventListener('pointercancel', up);
        this.save();
      };
      target.addEventListener('pointermove', move);
      target.addEventListener('pointerup', up);
      target.addEventListener('pointercancel', up);
    };
    for (const edge of this.frame.querySelectorAll<HTMLElement>('.crop-edge')) edge.addEventListener('pointerdown', (e) => start(e, 'move'));
    for (const handle of this.frame.querySelectorAll<HTMLElement>('.crop-handle')) {
      const corner = handle.dataset.corner as 'nw' | 'ne' | 'sw' | 'se';
      handle.addEventListener('pointerdown', (e) => start(e, corner));
    }
  }

  // ── the panel ───────────────────────────────────────────────────────────

  private scaleRange: HTMLElement | null = null;
  private widthInput: HTMLInputElement | null = null;
  private heightInput: HTMLInputElement | null = null;
  private presetInput: HTMLSelectElement | null = null;

  private syncSizeInputs(): void {
    if (this.widthInput) this.widthInput.value = String(this.s.width);
    if (this.heightInput) this.heightInput.value = String(this.s.height);
    if (this.presetInput) this.presetInput.value = this.s.preset;
  }

  private render(): void {
    const s = this.s;
    const kind = segmented<Kind>({
      label: 'What to export',
      value: s.kind,
      options: [
        ['picture', 'Picture'],
        ['video', 'Video'],
      ],
      onChange: (v) => {
        s.kind = v;
        this.refit();
        this.save();
        this.render();
      },
    });
    this.scaleRange = rangeInput({
      label: 'Frame size',
      value: Math.round(this.frameScale() * 100),
      min: 20,
      max: 100,
      step: 1,
      format: (v) => `${Math.round(v)}%`,
      onInput: (v) => this.setFrameScale(v / 100),
      onCommit: () => this.save(),
    });
    const frameSize = h('label', { class: 'field slider', title: 'The crop frame’s size, about its centre' }, h('span', {}, 'Frame'), this.scaleRange);
    const flat = this.host.renderMode() === 'flat' ? h('p', { class: 'export-note' }, 'Flat shading is on: switch the viewport to Rendered for the finished look.') : null;
    clear(
      this.panel,
      h('header', {}, h('strong', {}, 'Export'), kind),
      s.kind === 'picture' ? this.pictureFields() : this.videoFields(),
      frameSize,
      flat,
      h('p', { class: 'export-hint' }, 'Drag the frame’s corners to crop and its edges to move it. Inside it, the shard turns as usual.'),
      this.status,
      h(
        'footer',
        {},
        button('Whole view', () => {
          this.fitWhole();
          this.layoutFrame();
          this.syncSizeInputs();
        }),
        s.kind === 'picture'
          ? button('Save picture', () => void this.savePicture(), { class: 'primary', disabled: this.busy })
          : button(`Record ${s.seconds} s`, () => this.startRecording(), { class: 'primary', disabled: this.busy || !canRecord() }),
      ),
    );
    this.layoutFrame();
  }

  private pictureFields(): HTMLElement {
    const s = this.s;
    const preset = h(
      'select',
      { 'aria-label': 'Size' },
      ...PRESETS.map(([value, text]) => h('option', { value, selected: value === s.preset }, text)),
    );
    preset.onchange = () => {
      this.applyPreset(preset.value as Preset);
      if (s.preset !== 'screen') this.refit();
      this.save();
      this.render();
    };
    const sizeInput = (value: number, label: string, readOnly: boolean) =>
      h('input', { type: 'number', min: '16', max: String(MAX_SIDE), step: '1', value: String(value), 'aria-label': label, readOnly, class: 'export-num' });
    const width = sizeInput(s.width, 'Width in pixels', false);
    const height = sizeInput(s.height, 'Height in pixels', s.preset === 'free');
    const commit = () => {
      const wv = clamp(Math.round(Number(width.value) || s.width), 16, MAX_SIDE);
      const hv = clamp(Math.round(Number(height.value) || s.height), 16, MAX_SIDE);
      if (s.preset === 'free') {
        s.width = wv;
        this.syncFreeHeight();
      } else {
        const size = withinLimits(wv, hv);
        s.width = size.width;
        s.height = size.height;
        s.preset = PRESETS.find((p) => p[2] === s.width && p[3] === s.height)?.[0] ?? 'custom';
        this.refit();
      }
      this.save();
      this.syncSizeInputs();
      this.layoutFrame();
    };
    width.onchange = commit;
    height.onchange = commit;
    this.widthInput = width;
    this.heightInput = height;
    this.presetInput = preset;
    const type = segmented<'png' | 'jpeg'>({
      label: 'Format',
      value: s.type,
      options: [
        ['png', 'PNG'],
        ['jpeg', 'JPEG'],
      ],
      onChange: (v) => {
        s.type = v;
        this.save();
      },
    });
    const limit = Math.round(Math.sqrt(MAX_PIXELS));
    return h(
      'div',
      { class: 'export-fields' },
      h('label', { class: 'field' }, h('span', {}, 'Size'), preset),
      h(
        'div',
        { class: 'field', title: `Up to ${MAX_SIDE} pixels a side, and ${limit} × ${limit} pixels in all` },
        h('span', {}, 'Pixels'),
        h('div', { class: 'export-size' }, width, h('span', { class: 'times' }, '×'), height),
      ),
      h('div', { class: 'field' }, h('span', {}, 'Format'), type),
    );
  }

  private videoFields(): HTMLElement {
    const s = this.s;
    const shape = segmented<Shape>({
      label: 'Shape',
      value: s.shape,
      options: [
        ['wide', 'Wide'],
        ['square', 'Square'],
        ['tall', 'Tall'],
      ],
      onChange: (v) => {
        s.shape = v;
        this.refit();
        this.save();
        this.layoutFrame();
        size.textContent = `${SHAPES[v][0]} × ${SHAPES[v][1]}, 30 frames a second`;
      },
    });
    const size = h('span', { class: 'export-sub' }, `${SHAPES[s.shape][0]} × ${SHAPES[s.shape][1]}, 30 frames a second`);
    const seconds = h('input', { type: 'number', min: '1', max: '120', step: '1', value: String(s.seconds), 'aria-label': 'Seconds', class: 'export-num' });
    seconds.onchange = () => {
      s.seconds = clamp(Math.round(Number(seconds.value) || s.seconds), 1, 120);
      seconds.value = String(s.seconds);
      this.save();
      const record = this.panel.querySelector<HTMLButtonElement>('footer .primary');
      if (record) record.textContent = `Record ${s.seconds} s`;
    };
    const sound = checkbox({
      label: 'With sound',
      checked: s.sound,
      help: 'The shard’s own sound, even with the viewport’s sound off',
      onChange: (v) => {
        s.sound = v;
        this.save();
      },
    });
    return h(
      'div',
      { class: 'export-fields' },
      h('div', { class: 'field' }, h('span', {}, 'Shape'), shape),
      h('div', { class: 'field' }, h('span', {}, ''), size),
      h('label', { class: 'field' }, h('span', {}, 'Length'), h('div', { class: 'export-inline' }, seconds, h('span', { class: 'export-sub' }, 'seconds'))),
      sound,
      canRecord() ? null : h('p', { class: 'export-note' }, 'This system has no video encoder (WebCodecs), so video cannot be recorded here.'),
    );
  }

  private setStatus(text: string, tone: '' | 'error' = ''): void {
    this.status.textContent = text;
    this.status.className = `export-status ${tone}`;
  }

  // ── doing it ────────────────────────────────────────────────────────────

  private async savePicture(): Promise<void> {
    const view = this.host.view();
    if (!view || this.busy) return;
    this.busy = true;
    this.setStatus('Drawing…');
    try {
      const bytes = await captureStill(view, { width: this.s.width, height: this.s.height, region: this.region, type: this.s.type });
      const name = exportName(this.host.title(), this.s.type === 'jpeg' ? 'jpg' : 'png');
      this.setStatus('Saving…');
      const where = await this.host.backend.saveExport(name, bytes);
      this.setStatus(where ? `Saved ${shortPath(where)}` : '');
      if (where) this.host.flash(`Saved ${shortPath(where)}`);
    } catch (e) {
      this.setStatus(`Could not export: ${message(e)}`, 'error');
    } finally {
      this.busy = false;
    }
  }

  private startRecording(): void {
    const view = this.host.view();
    if (!view || this.busy || this.recording) return;
    const [width, height] = SHAPES[this.s.shape];
    const seconds = this.s.seconds;
    this.busy = true;
    const recording = recordView(view, {
      width,
      height,
      region: this.region,
      seconds,
      sound: this.s.sound,
      onProgress: (t) => this.showProgress(t, seconds),
    });
    this.recording = recording;
    this.host.root.classList.add('recording');
    this.crop.hidden = true;
    this.button.classList.add('rec');
    this.button.title = 'Stop recording and save what there is';
    this.showProgress(0, seconds);
    clear(
      this.panel,
      h('header', {}, h('strong', {}, 'Recording')),
      h('div', { class: 'export-progress' }, h('i', {})),
      this.status,
      h('footer', {}, button('Cancel', () => recording.cancel()), button('Stop and save', () => recording.stop(), { class: 'primary' })),
    );
    this.setStatus(`0.0 of ${seconds} s`);
    void recording.done
      .then(async (done) => {
        this.endRecording();
        this.setStatus('Saving…');
        const where = await this.host.backend.saveExport(exportName(this.host.title(), done.extension), done.bytes);
        const notes = [done.sound ? '' : this.s.sound ? 'without sound (no audio encoder for it here)' : '', done.dropped ? `${done.dropped} frames dropped` : ''].filter(Boolean).join(', ');
        this.setStatus(where ? `Saved ${shortPath(where)}${notes ? ` (${notes})` : ''}` : '');
        if (where) this.host.flash(`Saved ${shortPath(where)}`);
      })
      .catch((e: unknown) => {
        this.endRecording();
        if (e instanceof DOMException && e.name === 'AbortError') this.setStatus('Recording thrown away.');
        else this.setStatus(`Could not record: ${message(e)}`, 'error');
      })
      .finally(() => {
        this.busy = false;
        const record = this.panel.querySelector<HTMLButtonElement>('footer .primary');
        if (record) record.disabled = false;
      });
  }

  private showProgress(t: number, seconds: number): void {
    const bar = this.panel.querySelector<HTMLElement>('.export-progress i');
    if (bar) bar.style.width = `${Math.min(100, (t / seconds) * 100)}%`;
    if (this.recording) this.setStatus(`${t.toFixed(1)} of ${seconds} s`);
    const label = this.button.querySelector('span');
    if (label && this.recording) label.textContent = `${Math.floor(t)} / ${seconds} s`;
  }

  private endRecording(): void {
    this.recording = null;
    this.host.root.classList.remove('recording');
    this.button.classList.remove('rec');
    this.button.title = 'Export a picture or a video of the shard';
    const label = this.button.querySelector('span');
    if (label) label.textContent = 'Export';
    const status = this.status.textContent;
    const tone = this.status.className;
    this.crop.hidden = !this.isOpen;
    if (this.isOpen) this.render();
    this.status.textContent = status;
    this.status.className = tone;
  }
}

/** The last two parts of a path: enough to recognise it. */
function shortPath(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : path;
}
