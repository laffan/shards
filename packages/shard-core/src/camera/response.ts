/**
 * How camera movement becomes change in the shard.
 *
 * The shard never changes on its own; it changes because the camera moved.
 * Exactly *how* the camera's state maps to change is isolated here, behind
 * `CameraResponse`, so the two modes can be compared and others added without
 * touching a material.
 *
 * - `PoseResponse` (the default): a pure function of the pose. The same
 *   viewpoint always produces the same shard. Azimuth enters only as its sine
 *   and cosine, so a full turn comes back to exactly where it began.
 * - `AccumulateResponse`: change builds up with the distance the camera
 *   travels and does not come back when the camera does.
 *
 * Both write the same `ResponseState`, which the renderer copies into the one
 * set of shared uniforms every material and the post-processing read.
 *
 * No three.js here: this is plain arithmetic, tested on its own.
 */

export interface CameraPose {
  /** Radians around the vertical axis. Any real number; wraps. */
  azimuth: number;
  /** Radians above the horizon, −π/2..π/2. */
  elevation: number;
  /** World units from the core's centre. */
  distance: number;
}

export interface ResponseState {
  /**
   * The drive vector every material reads. Components are smooth, bounded
   * (−1..1 for x,y,z; w is unbounded but slowly varying) and continuous in
   * the camera's movement.
   */
  phase: [number, number, number, number];
  /** Radians per second the view is turning (for motion-dependent effects). */
  angularSpeed: number;
  /** Total radians travelled (accumulate mode; 0 in pose mode). */
  travel: number;
}

export interface CameraResponse {
  readonly mode: 'pose' | 'accumulate';
  /** Start (or restart) from a pose, as when a shard loads. */
  reset(pose: CameraPose): void;
  /** Called each frame with the current pose and seconds since the last frame. */
  update(pose: CameraPose, dt: number): ResponseState;
  /** The current state without advancing. */
  readonly state: ResponseState;
}

export interface ResponseOptions {
  /** Distance limits, used to normalise distance into −1..1. */
  minDistance: number;
  maxDistance: number;
  /** Accumulate mode: share of accumulated phase kept per radian travelled (1 keeps all). */
  memory?: number;
}

function normDistance(d: number, o: ResponseOptions): number {
  const span = Math.max(1e-6, o.maxDistance - o.minDistance);
  return Math.max(-1, Math.min(1, ((d - o.minDistance) / span) * 2 - 1));
}

/** Angular distance between two poses on the view sphere (great-circle). */
export function angleBetween(a: CameraPose, b: CameraPose): number {
  const ax = Math.cos(a.elevation) * Math.cos(a.azimuth);
  const ay = Math.sin(a.elevation);
  const az = Math.cos(a.elevation) * Math.sin(a.azimuth);
  const bx = Math.cos(b.elevation) * Math.cos(b.azimuth);
  const by = Math.sin(b.elevation);
  const bz = Math.cos(b.elevation) * Math.sin(b.azimuth);
  // atan2 of |a×b| and a·b: exact near zero, where acos loses precision.
  const cx = ay * bz - az * by;
  const cy = az * bx - ax * bz;
  const cz = ax * by - ay * bx;
  return Math.atan2(Math.hypot(cx, cy, cz), ax * bx + ay * by + az * bz);
}

/** The pure pose mapping on its own, for tests and for tools that want it. */
export function posePhase(pose: CameraPose, o: ResponseOptions): [number, number, number, number] {
  return [Math.cos(pose.azimuth), Math.sin(pose.azimuth), Math.sin(pose.elevation), normDistance(pose.distance, o)];
}

export class PoseResponse implements CameraResponse {
  readonly mode = 'pose' as const;
  private last: CameraPose | null = null;
  private current: ResponseState = { phase: [1, 0, 0, 0], angularSpeed: 0, travel: 0 };

  constructor(private readonly options: ResponseOptions) {}

  reset(pose: CameraPose): void {
    this.last = { ...pose };
    this.current = { phase: posePhase(pose, this.options), angularSpeed: 0, travel: 0 };
  }

  update(pose: CameraPose, dt: number): ResponseState {
    const moved = this.last ? angleBetween(this.last, pose) : 0;
    this.last = { ...pose };
    this.current = {
      phase: posePhase(pose, this.options),
      angularSpeed: dt > 0 ? moved / dt : 0,
      travel: 0,
    };
    return this.current;
  }

  get state(): ResponseState {
    return this.current;
  }
}

/**
 * Accumulating mapping. Each frame the camera's movement on the view sphere is
 * integrated into a 3D drift that rotates with travel, so going back the way
 * you came does not undo the change — the path, not the position, is what is
 * remembered. `memory` < 1 lets older change fade with further travel (never
 * with time: a still camera keeps the shard still).
 */
export class AccumulateResponse implements CameraResponse {
  readonly mode = 'accumulate' as const;
  private last: CameraPose | null = null;
  private drift: [number, number, number] = [0, 0, 0];
  private travelled = 0;
  private current: ResponseState = { phase: [0, 0, 0, 0], angularSpeed: 0, travel: 0 };

  constructor(private readonly options: ResponseOptions) {}

  reset(pose: CameraPose): void {
    this.last = { ...pose };
    this.drift = [0, 0, 0];
    this.travelled = 0;
    this.current = this.compose(pose, 0);
  }

  update(pose: CameraPose, dt: number): ResponseState {
    if (!this.last) this.reset(pose);
    const prev = this.last!;
    const step = angleBetween(prev, pose);
    if (step > 1e-7) {
      // Direction of travel on the sphere, in (azimuth, elevation) terms.
      let dAz = pose.azimuth - prev.azimuth;
      dAz = Math.atan2(Math.sin(dAz), Math.cos(dAz));
      const dEl = pose.elevation - prev.elevation;
      const len = Math.hypot(dAz, dEl) || 1;
      // The drift axis turns with total travel, so retracing a path keeps
      // adding rather than cancelling.
      const t = this.travelled;
      const ux = Math.cos(t * 0.73) * (dAz / len) - Math.sin(t * 0.41) * (dEl / len);
      const uy = Math.sin(t * 0.59) * (dAz / len) + Math.cos(t * 0.37) * (dEl / len);
      const uz = Math.cos(t * 0.29 + 1.3);
      const keep = Math.pow(Math.max(0, Math.min(1, this.options.memory ?? 1)), step);
      this.drift = [this.drift[0] * keep + ux * step, this.drift[1] * keep + uy * step, this.drift[2] * keep + uz * step];
      this.travelled += step;
    }
    this.last = { ...pose };
    this.current = this.compose(pose, dt > 0 ? step / dt : 0);
    return this.current;
  }

  private compose(pose: CameraPose, angularSpeed: number): ResponseState {
    // Bounded, smooth drive values from an unbounded drift.
    const [dx, dy, dz] = this.drift;
    return {
      phase: [Math.sin(dx * 1.7), Math.sin(dy * 1.7), Math.sin(dz * 1.3), this.travelled * 0.25 + normDistance(pose.distance, this.options) * 0.15],
      angularSpeed,
      travel: this.travelled,
    };
  }

  get state(): ResponseState {
    return this.current;
  }
}

export function createCameraResponse(mode: 'pose' | 'accumulate', options: ResponseOptions): CameraResponse {
  return mode === 'accumulate' ? new AccumulateResponse(options) : new PoseResponse(options);
}
