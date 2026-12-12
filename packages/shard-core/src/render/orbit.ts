/**
 * Orbit controls: drag to turn the shard, wheel or pinch to come closer.
 * Mouse, pen and touch through pointer events; nothing desktop-only, so the
 * same controls work on an iPad. Arrow keys turn it too.
 */
import type { CameraPose } from '../camera/response';

export interface OrbitLimits {
  minDistance: number;
  maxDistance: number;
  /** How long a flick keeps turning after release, 0..1. */
  inertia: number;
}

const MAX_ELEVATION = 1.45;

export class OrbitControls {
  readonly pose: CameraPose = { azimuth: 0, elevation: 0, distance: 5 };
  enabled = true;
  /** Turn rate (radians per pixel). */
  speed = 0.0055;
  /** Called when a drag starts (e.g. to start audio, which needs a gesture). */
  onGesture: (() => void) | null = null;
  /** Called for a click that did not turn the view (pointer up without a drag). */
  onTap: ((x: number, y: number) => void) | null = null;

  private limits: OrbitLimits = { minDistance: 1.6, maxDistance: 12, inertia: 0.55 };
  private velocity = { az: 0, el: 0 };
  private zoomTarget = 5;
  private pointers = new Map<number, { x: number; y: number }>();
  private pinch = 0;
  private dragged = 0;
  private lastMove = 0;
  /** A drag turned the view since the last update. */
  private turned = false;
  /** When someone last touched the view (pointer, wheel or key). */
  private lastInput = performance.now();
  private readonly cleanup: (() => void)[] = [];

  constructor(private readonly element: HTMLElement) {
    element.style.touchAction = 'none';
    const on = <K extends keyof HTMLElementEventMap>(type: K, fn: (e: HTMLElementEventMap[K]) => void, opts?: AddEventListenerOptions) => {
      element.addEventListener(type, fn as EventListener, opts);
      this.cleanup.push(() => element.removeEventListener(type, fn as EventListener));
    };
    on('pointerdown', (e) => this.down(e));
    on('pointermove', (e) => this.move(e));
    on('pointerup', (e) => this.up(e));
    on('pointercancel', (e) => this.up(e));
    on('wheel', (e) => this.wheel(e), { passive: false });
    on('keydown', (e) => this.key(e));
    if (!element.hasAttribute('tabindex')) element.tabIndex = 0;
  }

  setLimits(limits: OrbitLimits): void {
    this.limits = limits;
    this.pose.distance = clamp(this.pose.distance, limits.minDistance, limits.maxDistance);
    this.zoomTarget = clamp(this.zoomTarget, limits.minDistance, limits.maxDistance);
  }

  setPose(pose: CameraPose): void {
    this.pose.azimuth = pose.azimuth;
    this.pose.elevation = clamp(pose.elevation, -MAX_ELEVATION, MAX_ELEVATION);
    this.pose.distance = pose.distance;
    this.zoomTarget = pose.distance;
    this.velocity.az = this.velocity.el = 0;
  }

  /** Advance inertia and zoom easing. Returns whether the pose changed. */
  update(dt: number): boolean {
    let changed = this.turned;
    this.turned = false;
    if (this.pointers.size === 0) {
      const decay = Math.exp(-dt / (0.02 + this.limits.inertia * 0.45));
      if (Math.abs(this.velocity.az) + Math.abs(this.velocity.el) > 1e-4) {
        this.turn(this.velocity.az * dt, this.velocity.el * dt);
        this.velocity.az *= decay;
        this.velocity.el *= decay;
        changed = true;
      } else {
        this.velocity.az = this.velocity.el = 0;
      }
    }
    const dz = this.zoomTarget - this.pose.distance;
    if (Math.abs(dz) > 1e-4) {
      this.pose.distance += dz * (1 - Math.exp(-dt * 12));
      changed = true;
    } else if (dz !== 0) {
      this.pose.distance = this.zoomTarget;
      changed = true;
    }
    return changed;
  }

  /** Seconds since someone last touched the view. */
  get idleFor(): number {
    return this.pointers.size > 0 ? 0 : (performance.now() - this.lastInput) / 1000;
  }

  /** Whether a pointer is down on the view now. */
  get dragging(): boolean {
    return this.pointers.size > 0;
  }

  get active(): boolean {
    return this.pointers.size > 0 || Math.abs(this.velocity.az) + Math.abs(this.velocity.el) > 1e-4 || this.zoomTarget !== this.pose.distance;
  }

  private turn(dAz: number, dEl: number): void {
    this.pose.azimuth -= dAz;
    this.pose.elevation = clamp(this.pose.elevation + dEl, -MAX_ELEVATION, MAX_ELEVATION);
  }

  private down(e: PointerEvent): void {
    if (!this.enabled) return;
    this.lastInput = performance.now();
    this.element.setPointerCapture?.(e.pointerId);
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    this.velocity.az = this.velocity.el = 0;
    this.dragged = 0;
    if (this.pointers.size === 2) this.pinch = this.spread();
    this.onGesture?.();
  }

  private move(e: PointerEvent): void {
    const p = this.pointers.get(e.pointerId);
    if (!p || !this.enabled) return;
    this.lastInput = performance.now();
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    p.x = e.clientX;
    p.y = e.clientY;
    this.dragged += Math.abs(dx) + Math.abs(dy);
    const now = performance.now();
    const dt = Math.max(1, now - this.lastMove) / 1000;
    this.lastMove = now;
    if (this.pointers.size === 1) {
      const s = this.speed * (e.pointerType === 'touch' ? 1.3 : 1);
      this.turn(dx * s, dy * s);
      if (dx || dy) this.turned = true;
      // Velocity for inertia, smoothed over recent moves.
      this.velocity.az = this.velocity.az * 0.6 + ((dx * s) / dt) * 0.4;
      this.velocity.el = this.velocity.el * 0.6 + ((dy * s) / dt) * 0.4;
    } else if (this.pointers.size === 2) {
      const spread = this.spread();
      if (this.pinch > 0) this.zoomBy(this.pinch / spread);
      this.pinch = spread;
    }
  }

  private up(e: PointerEvent): void {
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.delete(e.pointerId);
    this.element.releasePointerCapture?.(e.pointerId);
    if (this.pointers.size < 2) this.pinch = 0;
    if (performance.now() - this.lastMove > 80) this.velocity.az = this.velocity.el = 0;
    if (this.pointers.size === 0 && this.dragged < 4) {
      this.velocity.az = this.velocity.el = 0;
      this.onTap?.(e.clientX, e.clientY);
    }
  }

  private wheel(e: WheelEvent): void {
    if (!this.enabled) return;
    e.preventDefault();
    this.lastInput = performance.now();
    const lines = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    this.zoomBy(Math.exp(e.deltaY * lines * 0.0012));
  }

  private key(e: KeyboardEvent): void {
    if (!this.enabled) return;
    this.lastInput = performance.now();
    const step = 0.09;
    if (e.key === 'ArrowLeft') this.velocity.az = -step * 12;
    else if (e.key === 'ArrowRight') this.velocity.az = step * 12;
    else if (e.key === 'ArrowUp') this.velocity.el = step * 8;
    else if (e.key === 'ArrowDown') this.velocity.el = -step * 8;
    else if (e.key === '+' || e.key === '=') this.zoomBy(0.85);
    else if (e.key === '-') this.zoomBy(1.18);
    else return;
    e.preventDefault();
  }

  private zoomBy(factor: number): void {
    this.zoomTarget = clamp(this.zoomTarget * factor, this.limits.minDistance, this.limits.maxDistance);
  }

  private spread(): number {
    const [a, b] = [...this.pointers.values()];
    return Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
  }

  dispose(): void {
    for (const c of this.cleanup) c();
  }
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
