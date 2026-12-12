/**
 * NetworkMap: the shard network drawn as a schematic. Shards are small rings
 * with their titles; the strands between them are fine curves with dust
 * drifting along them. In the editor (`editable`) shards are dragged to new
 * places; on the site, choosing a shard travels to it.
 *
 * Plain DOM and a 2D canvas, no WebGL: it is shown over a shard that already
 * has the GPU busy. Each shard is a button (focusable, named by its title),
 * so the map works from the keyboard and with a screen reader.
 */
import type { MapPoint, ShardIndex } from '../recipe/project';
import { createRng } from '../random';
import { linkShards, shardNetwork, type NetworkLink, type NetworkNode } from './layout';

type RGB = readonly [number, number, number];

export interface NetworkMapOptions {
  container: HTMLElement;
  /** Shards can be dragged (and nudged with the arrow keys) to new places. */
  editable?: boolean;
  /** A small overview: dots and strands, no labels, no input of its own. */
  mini?: boolean;
  /** A shard was chosen (click, Enter). */
  onOpen?: (id: string) => void;
  /** Shards were moved: every shard's place, so the layout holds from then on. */
  onMove?: (places: Record<string, MapPoint>) => void;
  colors?: { fg?: RGB; accent?: RGB };
}

interface Strand {
  link: NetworkLink;
  /** How far the curve bows, as a fraction of its length (signed). */
  sag: number;
  fibres: { sag: number; alpha: number }[];
}

interface Mote {
  strand: number;
  t: number;
  speed: number;
  wobble: number;
  size: number;
  phase: number;
}

interface Drift {
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  phase: number;
}

const STYLE_ID = 'shard-network-style';
const CSS = `
.shard-network{position:relative;overflow:hidden;touch-action:none;-webkit-user-select:none;user-select:none;font:10.5px/1.25 ui-monospace,'SF Mono',SFMono-Regular,Menlo,Consolas,monospace;color:rgba(236,228,214,.86)}
.shard-network>canvas{position:absolute;inset:0;width:100%;height:100%;display:block}
.shard-network .net-node{position:absolute;left:0;top:0;width:30px;height:30px;margin:-15px 0 0 -15px;padding:0;border:0;border-radius:50%;background:transparent;color:inherit;font:inherit;cursor:pointer}
.shard-network.editable .net-node{cursor:grab}
.shard-network.editable .net-node.dragging{cursor:grabbing}
.shard-network .net-node:focus{outline:none}
.shard-network .net-node:focus-visible{box-shadow:0 0 0 1px rgba(var(--net-accent),.9)}
.shard-network .net-label{position:absolute;left:37px;top:50%;transform:translateY(-50%);white-space:nowrap;letter-spacing:.14em;text-transform:uppercase;opacity:.58;pointer-events:none;text-shadow:0 0 8px #000,0 0 2px #000;transition:opacity .2s}
.shard-network .net-label i{font-style:normal;opacity:.55;margin-right:.7em}
.shard-network .net-node:hover .net-label,.shard-network .net-node:focus-visible .net-label,.shard-network .net-node.current .net-label{opacity:1}
.shard-network .net-node.current .net-label{color:rgb(var(--net-accent))}
.shard-network .net-hud{position:absolute;pointer-events:none;letter-spacing:.16em;text-transform:uppercase;opacity:.42;font-variant-numeric:tabular-nums}
.shard-network .net-hud.tl{left:16px;top:14px}
.shard-network .net-hud.bl{left:16px;bottom:14px}
`;

const FG: RGB = [236, 228, 214];
const ACCENT: RGB = [240, 178, 122];
const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const rgba = (c: RGB, a: number) => `rgba(${c[0]},${c[1]},${c[2]},${Math.max(0, Math.min(1, a)).toFixed(3)})`;

export class NetworkMap {
  readonly element: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private readonly layer: HTMLElement;
  private readonly hudTop: HTMLElement | null = null;
  private readonly hudBottom: HTMLElement | null = null;
  private readonly fg: RGB;
  private readonly accent: RGB;
  private readonly resizeObserver: ResizeObserver;

  private nodes: NetworkNode[] = [];
  private strands: Strand[] = [];
  private motes: Mote[] = [];
  private drift: Drift[] = [];
  private buttons = new Map<string, HTMLButtonElement>();
  private current: string | null = null;
  private hovered: string | null = null;
  private dragging: string | null = null;

  /** Pixels per map unit, and the map point at the centre of the canvas. */
  private scale = 120;
  private cx = 0;
  private cy = 0;
  /** Whether the person has panned or zoomed: then a change of shards does not refit. */
  private framed = false;
  private width = 1;
  private height = 1;
  private dpr = 1;
  private visible = false;
  private frame = 0;
  private time = 0;
  private last = 0;

  constructor(private readonly options: NetworkMapOptions) {
    this.fg = options.colors?.fg ?? FG;
    this.accent = options.colors?.accent ?? ACCENT;
    if (!document.getElementById(STYLE_ID)) {
      const style = document.createElement('style');
      style.id = STYLE_ID;
      style.textContent = CSS;
      document.head.append(style);
    }
    const el = document.createElement('div');
    el.className = `shard-network${options.editable ? ' editable' : ''}${options.mini ? ' mini' : ''}`;
    el.style.setProperty('--net-accent', this.accent.join(','));
    this.element = el;
    this.canvas = document.createElement('canvas');
    this.canvas.setAttribute('aria-hidden', 'true');
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('No 2D canvas for the network map');
    this.ctx = ctx;
    this.layer = document.createElement('div');
    this.layer.setAttribute('role', 'group');
    this.layer.setAttribute('aria-label', 'Shards');
    el.append(this.canvas, this.layer);
    if (!options.mini) {
      this.hudTop = Object.assign(document.createElement('div'), { className: 'net-hud tl' });
      this.hudBottom = Object.assign(document.createElement('div'), { className: 'net-hud bl' });
      this.hudBottom.setAttribute('aria-hidden', 'true');
      el.append(this.hudTop, this.hudBottom);
      this.bindPanZoom();
    }
    options.container.append(el);
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(el);
    this.resize();
  }

  /** Show these shards, with `current` marked. Keeps the framing once the person has moved it. */
  set(index: Pick<ShardIndex, 'shards'>, current: string | null): void {
    if (this.dragging) return;
    this.current = current;
    const net = shardNetwork(index);
    this.nodes = net.nodes;
    this.setLinks(net.links);
    this.syncButtons();
    if (!this.framed) this.fit();
    this.place();
    this.draw();
  }

  setCurrent(id: string | null): void {
    this.current = id;
    for (const [bid, b] of this.buttons) b.classList.toggle('current', bid === id);
    this.draw();
  }

  /** Frame every shard. */
  fit(): void {
    this.framed = false;
    const pad = this.options.mini ? 12 : 90;
    if (!this.nodes.length) return;
    const xs = this.nodes.map((n) => n.x);
    const ys = this.nodes.map((n) => n.y);
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    this.cx = (x0 + x1) / 2;
    this.cy = (y0 + y1) / 2;
    // Titles run to the right of their shards: leave them room.
    const labelRoom = this.options.mini ? 0 : 120;
    const sx = (this.width - 2 * pad - labelRoom) / Math.max(1e-6, x1 - x0);
    const sy = (this.height - 2 * pad) / Math.max(1e-6, y1 - y0);
    const [lo, hi] = this.options.mini ? [4, 40] : [50, 220];
    this.scale = Math.max(lo, Math.min(hi, Math.min(sx, sy)));
    if (!this.options.mini) this.cx += labelRoom / 2 / this.scale;
    this.place();
    this.draw();
  }

  /** Animate while shown; stop when hidden. */
  show(on: boolean): void {
    this.visible = on;
    if (on) {
      this.resize();
      this.last = performance.now();
      this.loop();
    } else {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
    }
  }

  focusCurrent(): void {
    (this.buttons.get(this.current ?? '') ?? this.buttons.values().next().value)?.focus();
  }

  dispose(): void {
    this.show(false);
    this.resizeObserver.disconnect();
    this.element.remove();
  }

  // ── layout ──────────────────────────────────────────────────────────────

  private setLinks(links: NetworkLink[]): void {
    this.strands = links.map((link) => {
      const rng = createRng(link.seed);
      const sag = rng.range(-0.16, 0.16);
      const fibres = [
        { sag, alpha: 1 },
        { sag: sag + rng.range(0.02, 0.06), alpha: 0.45 },
        { sag: sag - rng.range(0.02, 0.05), alpha: 0.3 },
      ];
      return { link, sag, fibres };
    });
    const motes: Mote[] = [];
    if (!this.options.mini) {
      this.strands.forEach((s, i) => {
        const rng = createRng(s.link.seed ^ 0x5bd1e995);
        const count = Math.round(3 + 9 * s.link.strength * Math.min(2, s.link.length));
        for (let k = 0; k < count; k++) {
          motes.push({
            strand: i,
            t: rng.next(),
            speed: rng.range(0.012, 0.045) * (rng.next() < 0.5 ? -1 : 1),
            wobble: rng.range(-1, 1),
            size: rng.range(0.5, 1.5),
            phase: rng.range(0, Math.PI * 2),
          });
        }
      });
    }
    this.motes = motes;
  }

  private syncButtons(): void {
    const keep = new Set(this.nodes.map((n) => n.id));
    for (const [id, b] of this.buttons) {
      if (!keep.has(id)) {
        b.remove();
        this.buttons.delete(id);
      }
    }
    if (this.options.mini) return;
    this.nodes.forEach((n, i) => {
      let b = this.buttons.get(n.id);
      if (!b) {
        b = document.createElement('button');
        b.type = 'button';
        b.className = 'net-node';
        b.dataset.id = n.id;
        b.append(Object.assign(document.createElement('span'), { className: 'net-label' }));
        this.bindNode(b, n.id);
        this.layer.append(b);
        this.buttons.set(n.id, b);
      }
      const label = b.firstElementChild as HTMLElement;
      const title = n.title || n.id;
      label.replaceChildren(Object.assign(document.createElement('i'), { textContent: String(i + 1).padStart(2, '0') }), title);
      b.setAttribute('aria-label', this.options.editable ? `${title}: open, or drag to move` : title);
      b.classList.toggle('current', n.id === this.current);
      if (n.id === this.current) b.setAttribute('aria-current', 'true');
      else b.removeAttribute('aria-current');
    });
    if (this.hudTop) this.hudTop.textContent = `Network · ${String(this.nodes.length).padStart(2, '0')} ${this.nodes.length === 1 ? 'shard' : 'shards'}`;
  }

  private toScreen(x: number, y: number): [number, number] {
    return [this.width / 2 + (x - this.cx) * this.scale, this.height / 2 + (y - this.cy) * this.scale];
  }

  private toMap(sx: number, sy: number): [number, number] {
    return [this.cx + (sx - this.width / 2) / this.scale, this.cy + (sy - this.height / 2) / this.scale];
  }

  private place(): void {
    for (const n of this.nodes) {
      const b = this.buttons.get(n.id);
      if (!b) continue;
      const [x, y] = this.toScreen(n.x, n.y);
      b.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
    }
  }

  private resize(): void {
    const w = Math.max(1, this.element.clientWidth);
    const h = Math.max(1, this.element.clientHeight);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (w === this.width && h === this.height && dpr === this.dpr) return;
    this.width = w;
    this.height = h;
    this.dpr = dpr;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.drift = this.options.mini ? [] : makeDrift(w, h);
    if (!this.framed) this.fit();
    this.place();
    this.draw();
  }

  // ── input ───────────────────────────────────────────────────────────────

  private bindNode(b: HTMLButtonElement, id: string): void {
    b.addEventListener('pointerenter', () => {
      this.hovered = id;
      this.draw();
    });
    b.addEventListener('pointerleave', () => {
      if (this.hovered === id) this.hovered = null;
      this.draw();
    });
    b.addEventListener('focus', () => {
      this.hovered = id;
      this.draw();
    });
    b.addEventListener('blur', () => {
      if (this.hovered === id) this.hovered = null;
      this.draw();
    });
    b.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      if (!this.options.editable) return;
      e.preventDefault();
      b.focus({ preventScroll: true });
      const node = this.nodes.find((n) => n.id === id);
      if (!node) return;
      b.setPointerCapture(e.pointerId);
      const box = this.element.getBoundingClientRect();
      const [mx, my] = this.toMap(e.clientX - box.left, e.clientY - box.top);
      const grab = { x: node.x - mx, y: node.y - my };
      const x0 = e.clientX;
      const y0 = e.clientY;
      let moved = false;
      this.dragging = id;
      b.classList.add('dragging');
      const move = (ev: PointerEvent) => {
        if (!moved && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return;
        moved = true;
        const [px, py] = this.toMap(ev.clientX - box.left, ev.clientY - box.top);
        node.x = px + grab.x;
        node.y = py + grab.y;
        node.placed = true;
        this.relink();
        this.place();
        this.draw();
      };
      const up = () => {
        b.removeEventListener('pointermove', move);
        b.removeEventListener('pointerup', up);
        b.removeEventListener('pointercancel', up);
        b.classList.remove('dragging');
        this.dragging = null;
        if (moved) this.options.onMove?.(this.places());
        else this.options.onOpen?.(id);
      };
      b.addEventListener('pointermove', move);
      b.addEventListener('pointerup', up);
      b.addEventListener('pointercancel', up);
    });
    // Without editing, a click (or Enter, Space) chooses the shard; with it, a press without a drag does.
    b.addEventListener('click', (e) => {
      if (this.options.editable && e.detail !== 0) return;
      this.options.onOpen?.(id);
    });
    b.addEventListener('keydown', (e) => {
      if (!this.options.editable) return;
      const step = e.shiftKey ? 0.5 : 0.1;
      const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
      const node = this.nodes.find((n) => n.id === id);
      if (!d || !node) return;
      e.preventDefault();
      node.x += d[0];
      node.y += d[1];
      node.placed = true;
      this.relink();
      this.place();
      this.draw();
      this.options.onMove?.(this.places());
    });
  }

  private relink(): void {
    const before = this.strands.map((s) => `${s.link.a} ${s.link.b}`).join('|');
    const links = linkShards(this.nodes);
    const after = links.map((l) => `${l.a} ${l.b}`).join('|');
    if (before === after) {
      // The same strands, new lengths: keep the dust where it is.
      links.forEach((l, i) => (this.strands[i].link = l));
    } else {
      this.setLinks(links);
    }
  }

  private places(): Record<string, MapPoint> {
    const out: Record<string, MapPoint> = {};
    for (const n of this.nodes) out[n.id] = { x: Math.round(n.x * 1000) / 1000, y: Math.round(n.y * 1000) / 1000 };
    return out;
  }

  private bindPanZoom(): void {
    const el = this.element;
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target !== this.canvas) return;
      el.setPointerCapture(e.pointerId);
      let lx = e.clientX;
      let ly = e.clientY;
      const move = (ev: PointerEvent) => {
        this.cx -= (ev.clientX - lx) / this.scale;
        this.cy -= (ev.clientY - ly) / this.scale;
        lx = ev.clientX;
        ly = ev.clientY;
        this.framed = true;
        this.place();
        this.draw();
      };
      const up = () => {
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerup', up);
        el.removeEventListener('pointercancel', up);
      };
      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
    });
    el.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const box = el.getBoundingClientRect();
        const sx = e.clientX - box.left;
        const sy = e.clientY - box.top;
        const [mx, my] = this.toMap(sx, sy);
        const k = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));
        this.scale = Math.max(30, Math.min(400, this.scale * k));
        // Keep the point under the pointer where it is.
        this.cx = mx - (sx - this.width / 2) / this.scale;
        this.cy = my - (sy - this.height / 2) / this.scale;
        this.framed = true;
        this.place();
        this.draw();
      },
      { passive: false },
    );
    el.addEventListener('pointermove', (e) => {
      if (!this.hudBottom) return;
      const box = el.getBoundingClientRect();
      const [x, y] = this.toMap(e.clientX - box.left, e.clientY - box.top);
      const f = (v: number) => `${v < 0 ? '−' : '+'}${Math.abs(v).toFixed(2)}`;
      this.hudBottom.textContent = `x ${f(x)}  y ${f(-y)}`;
    });
  }

  // ── drawing ─────────────────────────────────────────────────────────────

  private loop = (): void => {
    if (!this.visible) return;
    const now = performance.now();
    const dt = Math.min(0.1, (now - this.last) / 1000);
    this.last = now;
    if (!reducedMotion()) {
      this.time += dt;
      for (const m of this.motes) m.t = (((m.t + m.speed * dt * (this.isLit(m.strand) ? 2.2 : 1)) % 1) + 1) % 1;
      for (const d of this.drift) {
        d.x = (d.x + d.vx * dt + this.width) % this.width;
        d.y = (d.y + d.vy * dt + this.height) % this.height;
      }
    }
    this.draw();
    this.frame = requestAnimationFrame(this.loop);
  };

  /** Whether a strand touches the shard under the pointer, or the current one. */
  private isLit(strand: number): boolean {
    const l = this.strands[strand]?.link;
    if (!l) return false;
    const focus = this.hovered ?? this.dragging;
    return !!focus && (l.a === focus || l.b === focus);
  }

  private curve(s: Strand, sag: number): { p0: [number, number]; c: [number, number]; p1: [number, number]; n: [number, number] } | null {
    const a = this.nodes.find((n) => n.id === s.link.a);
    const b = this.nodes.find((n) => n.id === s.link.b);
    if (!a || !b) return null;
    const p0 = this.toScreen(a.x, a.y);
    const p1 = this.toScreen(b.x, b.y);
    const dx = p1[0] - p0[0];
    const dy = p1[1] - p0[1];
    const len = Math.hypot(dx, dy) || 1;
    const n: [number, number] = [-dy / len, dx / len];
    const c: [number, number] = [(p0[0] + p1[0]) / 2 + n[0] * sag * len, (p0[1] + p1[1]) / 2 + n[1] * sag * len];
    return { p0, c, p1, n };
  }

  private draw(): void {
    const { ctx, dpr, width: w, height: h, fg, accent } = this;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const mini = !!this.options.mini;

    if (!mini) this.drawGrid();

    // Strands: a few fine fibres each, brighter where they touch the shard in hand.
    ctx.lineCap = 'round';
    this.strands.forEach((s, i) => {
      const lit = this.isLit(i);
      const base = mini ? 0.3 : 0.08 + 0.2 * s.link.strength;
      for (const f of s.fibres) {
        const g = this.curve(s, f.sag);
        if (!g) continue;
        ctx.strokeStyle = rgba(lit ? accent : fg, base * f.alpha * (lit ? 2.4 : 1));
        ctx.lineWidth = mini ? 0.75 : f.alpha === 1 ? 0.8 : 0.5;
        ctx.beginPath();
        ctx.moveTo(g.p0[0], g.p0[1]);
        ctx.quadraticCurveTo(g.c[0], g.c[1], g.p1[0], g.p1[1]);
        ctx.stroke();
        if (mini) break;
      }
    });

    // Dust along the strands.
    for (const m of this.motes) {
      const s = this.strands[m.strand];
      if (!s) continue;
      const g = this.curve(s, s.sag);
      if (!g) continue;
      const t = m.t;
      const u = 1 - t;
      const off = m.wobble * 3.5 * Math.sin(this.time * 0.8 + m.phase);
      const x = u * u * g.p0[0] + 2 * u * t * g.c[0] + t * t * g.p1[0] + g.n[0] * off;
      const y = u * u * g.p0[1] + 2 * u * t * g.c[1] + t * t * g.p1[1] + g.n[1] * off;
      // Fainter near the shards, where the strand is anchored.
      const ends = Math.min(1, Math.min(t, u) * 6);
      const flicker = 0.55 + 0.45 * Math.sin(this.time * 2.1 + m.phase * 3);
      const lit = this.isLit(m.strand);
      ctx.fillStyle = rgba(lit ? accent : fg, (0.25 + 0.5 * s.link.strength) * flicker * ends * (lit ? 1.3 : 1));
      ctx.beginPath();
      ctx.arc(x, y, m.size, 0, Math.PI * 2);
      ctx.fill();
    }

    // Loose dust in the field.
    for (const d of this.drift) {
      ctx.fillStyle = rgba(fg, 0.05 + 0.07 * (0.5 + 0.5 * Math.sin(this.time * 0.9 + d.phase)));
      ctx.fillRect(d.x, d.y, d.size, d.size);
    }

    // The shards.
    for (const n of this.nodes) {
      const [x, y] = this.toScreen(n.x, n.y);
      const current = n.id === this.current;
      const hot = n.id === this.hovered || n.id === this.dragging;
      if (mini) {
        ctx.fillStyle = rgba(current ? accent : fg, current ? 1 : 0.7);
        ctx.beginPath();
        ctx.arc(x, y, current ? 3 : 1.8, 0, Math.PI * 2);
        ctx.fill();
        continue;
      }
      const color = current ? accent : fg;
      const r = current ? 8 : hot ? 7 : 6;
      // A dark disc first, so strands stop at the ring.
      ctx.fillStyle = 'rgba(0,0,0,0.85)';
      ctx.beginPath();
      ctx.arc(x, y, r + 1.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = rgba(color, current || hot ? 0.95 : 0.7);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.stroke();
      ctx.fillStyle = rgba(color, 0.95);
      ctx.beginPath();
      ctx.arc(x, y, current ? 2.2 : 1.5, 0, Math.PI * 2);
      ctx.fill();
      if (current) {
        // A slow pulse, and four ticks turning round it.
        const p = (this.time * 0.5) % 1;
        ctx.strokeStyle = rgba(accent, 0.5 * (1 - p));
        ctx.beginPath();
        ctx.arc(x, y, r + 3 + p * 14, 0, Math.PI * 2);
        ctx.stroke();
        ctx.strokeStyle = rgba(accent, 0.8);
        const a0 = this.time * 0.4;
        for (let k = 0; k < 4; k++) {
          const a = a0 + (k * Math.PI) / 2;
          ctx.beginPath();
          ctx.arc(x, y, r + 5, a - 0.22, a + 0.22);
          ctx.stroke();
        }
      }
    }
  }

  private drawGrid(): void {
    const { ctx, width: w, height: h, fg } = this;
    // A step that lands 40–90 px apart on screen.
    let step = 0.25;
    while (step * this.scale < 40) step *= 2;
    const [x0, y0] = this.toMap(0, 0);
    const [x1, y1] = this.toMap(w, h);
    ctx.fillStyle = rgba(fg, 0.1);
    for (let gx = Math.floor(x0 / step) * step; gx <= x1; gx += step) {
      for (let gy = Math.floor(y0 / step) * step; gy <= y1; gy += step) {
        const [sx, sy] = this.toScreen(gx, gy);
        ctx.fillRect(Math.round(sx), Math.round(sy), 1, 1);
      }
    }
    // A faint cross at the map's origin.
    const [ox, oy] = this.toScreen(0, 0);
    ctx.strokeStyle = rgba(fg, 0.08);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(ox - 8, oy + 0.5);
    ctx.lineTo(ox + 8, oy + 0.5);
    ctx.moveTo(ox + 0.5, oy - 8);
    ctx.lineTo(ox + 0.5, oy + 8);
    ctx.stroke();
  }
}

function makeDrift(w: number, h: number): Drift[] {
  const rng = createRng(0x2545f491);
  const count = Math.round(Math.min(120, (w * h) / 9000));
  return Array.from({ length: count }, () => ({
    x: rng.next() * w,
    y: rng.next() * h,
    vx: rng.range(-4, 4),
    vy: rng.range(-3, 3),
    size: rng.next() < 0.85 ? 1 : 1.5,
    phase: rng.range(0, Math.PI * 2),
  }));
}
