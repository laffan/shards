/**
 * Scene-wide tier: everything that acts on the whole frame, composed as nodes
 * in three's `RenderPipeline`. Bloom, depth of field, the core's gravitational
 * lensing, chromatic fringing, grain, vignette; tone mapping and the output
 * colour transform are the pipeline's own.
 *
 * Every effect that changes reads the same shared uniforms as the materials.
 * Grain is a fixed pattern offset by camera phase, not by time, so a still
 * camera gives a still frame.
 */
import { AgXToneMapping, ACESFilmicToneMapping, NeutralToneMapping, type PerspectiveCamera, RenderPipeline, type Scene, type WebGPURenderer } from 'three/webgpu';
import {
  Fn,
  convertToTexture,
  float,
  fract,
  length,
  max,
  mix,
  pass,
  screenUV,
  sin,
  smoothstep,
  step,
  uniform,
  vec2,
  vec3,
  vec4,
  dot,
} from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { dof } from 'three/addons/tsl/display/DepthOfFieldNode.js';
import { chromaticAberration } from 'three/addons/tsl/display/ChromaticAberrationNode.js';
import type { Recipe } from '../recipe/schema';
import type { ShardUniforms, TSLNode } from './uniforms';

export class ShardPost {
  readonly pipeline: RenderPipeline;
  private readonly u = {
    bloomStrength: uniform(0.9),
    bloomRadius: uniform(0.55),
    bloomThreshold: uniform(0.6),
    focus: uniform(4.6),
    range: uniform(2.4),
    bokeh: uniform(1.6),
    grain: uniform(0.18),
    vignette: uniform(0.45),
    chromatic: uniform(0.25),
    lensing: uniform(0.45),
    voidAmount: uniform(0.8),
  };
  private dofEnabled: boolean | null = null;
  /** The scene pass: new materials are compiled against its render target, where they will be drawn. */
  scenePass: ReturnType<typeof pass> | null = null;

  constructor(
    private readonly renderer: WebGPURenderer,
    private readonly scene: Scene,
    private readonly camera: PerspectiveCamera,
    private readonly shared: ShardUniforms,
  ) {
    this.pipeline = new RenderPipeline(renderer);
  }

  private build(dofOn: boolean): void {
    const { shared, u } = this;
    const scenePass = pass(this.scene, this.camera);
    this.scenePass = scenePass;
    const color = scenePass.getTextureNode('output');
    const viewZ = scenePass.getViewZNode();

    let image: TSLNode = color;
    if (dofOn) image = dof(color, viewZ, u.focus, u.range, u.bokeh);

    // Gravitational lensing about the core's place on screen: the source seen
    // at image radius θ lies at θ − θE²/θ (a point-mass lens), which pulls the
    // background into an Einstein ring at the void's edge.
    const lensTex = convertToTexture(image);
    const lensed = Fn(() => {
      const aspect = vec2(shared.aspect, 1);
      const d = screenUV.sub(shared.coreScreen).mul(aspect);
      const r = max(length(d), 1e-4);
      const thetaE = shared.coreScreenRadius.mul(u.lensing).mul(1.25);
      const src = r.sub(thetaE.mul(thetaE).div(r));
      const fade = smoothstep(shared.coreScreenRadius.mul(9), shared.coreScreenRadius.mul(2), r);
      // Only what lies behind the core is bent: items in front of it are not.
      const depth = viewZ.negate();
      const behind = smoothstep(shared.distance.sub(shared.coreRadius.mul(2)), shared.distance.add(shared.coreRadius), depth);
      const shifted = d.div(r).mul(mix(r, src, fade.mul(behind).mul(step(0.001, u.lensing)))).div(aspect).add(shared.coreScreen);
      return lensTex.sample(shifted);
    })();

    const glow = bloom(lensed, u.bloomStrength, u.bloomRadius, u.bloomThreshold);
    const combined = lensed.add(glow);

    // Fringing grows while the camera turns and settles when it stops.
    const caStrength = u.chromatic.mul(float(0.12).add(shared.angularSpeed.mul(0.9))).mul(2.2);
    const fringed: TSLNode = chromaticAberration(combined, caStrength, shared.coreScreen, float(1.08));

    const finish = Fn(() => {
      const c = fringed.toVar();
      // Grain: a fixed field, offset only by the camera.
      const p = screenUV.mul(vec2(1731.3, 1043.7)).add(shared.phase.xy.mul(91.7)).add(shared.phase.zw.mul(37.1));
      const n = fract(sin(dot(p, vec2(12.9898, 78.233))).mul(43758.5453)).sub(0.5);
      const lum = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));
      const grainAmt = u.grain.mul(0.09).mul(float(1).sub(smoothstep(0.0, 1.2, lum)).mul(0.6).add(0.4));
      const g = c.rgb.add(n.mul(grainAmt));
      const v = smoothstep(0.35, 1.05, length(screenUV.sub(0.5).mul(vec2(shared.aspect.mul(0.9), 1)).mul(1.35)));
      const vig = float(1).sub(v.mul(u.vignette).mul(0.85));
      return vec4(g.mul(vig), c.a);
    })();

    this.pipeline.outputNode = finish;
    this.pipeline.needsUpdate = true;
  }

  apply(recipe: Recipe): void {
    const p = recipe.post;
    const { u } = this;
    u.bloomStrength.value = p.bloom.strength;
    u.bloomRadius.value = p.bloom.radius;
    u.bloomThreshold.value = p.bloom.threshold;
    u.range.value = p.dof.range;
    u.bokeh.value = p.dof.bokeh;
    u.grain.value = p.grain;
    u.vignette.value = p.vignette;
    u.chromatic.value = p.chromatic;
    u.lensing.value = recipe.core.lensing;
    u.voidAmount.value = recipe.core.void;
    this.focusOffset = p.dof.focusOffset;
    this.renderer.toneMapping =
      p.toneMapping === 'aces' ? ACESFilmicToneMapping : p.toneMapping === 'neutral' ? NeutralToneMapping : AgXToneMapping;
    this.renderer.toneMappingExposure = p.exposure;
    if (this.dofEnabled !== p.dof.enabled) {
      this.dofEnabled = p.dof.enabled;
      this.build(p.dof.enabled);
    }
  }

  private focusOffset = 0;

  /**
   * Draw a frame. `focusAt` is the distance from the camera to what should be
   * sharp (the core's centre by default, a zoomed-in item while focused).
   */
  render(focusAt = this.camera.position.length(), focusOffsetWeight = 1): void {
    this.u.focus.value = Math.max(0.1, focusAt + this.focusOffset * focusOffsetWeight);
    this.pipeline.render();
  }

  dispose(): void {
    this.pipeline.dispose();
  }
}
