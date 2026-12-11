/**
 * The one set of uniforms that carries the camera's state to every material
 * (per-material tier), every pre-pass and the post-processing (scene-wide
 * tier). Nothing reads the camera directly for *change*: everything reads
 * these, so all three tiers always respond to the same state.
 *
 * Besides the camera there is one clock, `time`, for the shard's own motion
 * (strands swaying, dust floating, coloured lights circling). It advances
 * only while the view is animated, and every effect that reads it scales it
 * by `drift`, so a recipe with `atmosphere.drift` 0 still changes only with
 * the camera.
 */
import { Color, Vector2, Vector3, Vector4 } from 'three/webgpu';
import { uniform, uniformArray } from 'three/tsl';

/** The most extra lights a core can hold (`core.lights`). */
export const MAX_CORE_LIGHTS = 6;
import type { CameraPose, ResponseState } from '../camera/response';
import type { Recipe } from '../recipe/schema';

// TSL node objects are typed loosely in this package: the graphs are checked
// by compiling them on both backends, not by the type checker.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TSLNode = any;

export class ShardUniforms {
  /** Orbit angles and distance of the camera. */
  readonly azimuth = uniform(0);
  readonly elevation = uniform(0);
  readonly distance = uniform(5);
  /** The camera-response drive vector (see camera/response.ts). */
  readonly phase: TSLNode = uniform(new Vector4(1, 0, 0, 0));
  /** Radians per second the view is turning, smoothed. */
  readonly angularSpeed = uniform(0);
  readonly travel = uniform(0);
  /** `camera.sensitivity`. */
  readonly sensitivity = uniform(1);
  /** The core, in world units and colour. */
  readonly coreRadius = uniform(0.32);
  readonly coreColor: TSLNode = uniform(new Color('#ffd2a1'));
  readonly coreIntensity = uniform(6);
  readonly pull = uniform(0.4);
  /** Where the core's centre lands on screen (0..1) and its apparent radius there. */
  readonly coreScreen: TSLNode = uniform(new Vector2(0.5, 0.5));
  readonly coreScreenRadius = uniform(0.05);
  /** Screen aspect (width / height), for screen-space effects. */
  readonly aspect = uniform(1);
  /** Seconds of the shard's own motion; frozen while the view is not animated. */
  readonly time = uniform(0);
  /** `atmosphere.drift`: how much the shard moves on its own. */
  readonly drift = uniform(0.5);
  /**
   * The core's extra lights: colour × relative intensity, and the direction
   * from the centre each sits in now. Unused slots are black.
   */
  readonly lightColors: TSLNode = uniformArray(Array.from({ length: MAX_CORE_LIGHTS }, () => new Vector3()), 'vec3');
  readonly lightDirs: TSLNode = uniformArray(Array.from({ length: MAX_CORE_LIGHTS }, () => new Vector3(0, 1, 0)), 'vec3');

  private smoothedSpeed = 0;

  applyRecipe(recipe: Recipe): void {
    this.sensitivity.value = recipe.camera.sensitivity;
    this.coreRadius.value = recipe.core.radius;
    (this.coreColor.value as Color).set(recipe.core.color);
    this.coreIntensity.value = recipe.core.intensity;
    this.pull.value = recipe.core.pull;
    this.drift.value = recipe.atmosphere.drift;
    const colors = this.lightColors.array as Vector3[];
    const c = new Color();
    for (let i = 0; i < MAX_CORE_LIGHTS; i++) {
      const light = recipe.core.lights[i];
      if (light) {
        c.set(light.color);
        colors[i].set(c.r, c.g, c.b).multiplyScalar(light.intensity);
      } else {
        colors[i].set(0, 0, 0);
      }
    }
  }

  applyResponse(pose: CameraPose, state: ResponseState, dt: number): void {
    this.azimuth.value = pose.azimuth;
    this.elevation.value = pose.elevation;
    this.distance.value = pose.distance;
    (this.phase.value as Vector4).set(...state.phase);
    this.travel.value = state.travel;
    // Smoothed so motion effects ease out with the camera rather than snap.
    const k = 1 - Math.exp(-dt * 10);
    this.smoothedSpeed += (Math.min(state.angularSpeed, 8) - this.smoothedSpeed) * k;
    if (this.smoothedSpeed < 1e-4) this.smoothedSpeed = 0;
    this.angularSpeed.value = this.smoothedSpeed;
  }

  /** Whether motion-dependent effects are still settling. */
  get settling(): boolean {
    return this.smoothedSpeed > 0;
  }
}
