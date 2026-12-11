/**
 * Pre-pass tier: bleeding one item into another.
 *
 * A fragment shader can only sample the textures bound to it, so when item A
 * bleeds into item B, both images are composited into a render target first
 * and B's material samples that target instead of its own image. The
 * composite is driven by the shared camera uniforms like everything else, so
 * it is re-rendered each frame the view renders (and only then: the view
 * renders on demand, when the camera moves).
 */
import { HalfFloatType, LinearFilter, NodeMaterial, QuadMesh, RenderTarget, type WebGPURenderer } from 'three/webgpu';
import { float, mix, mx_fractal_noise_float, mx_fractal_noise_vec3, smoothstep, texture, uniform, uv, vec3, vec4 } from 'three/tsl';
import type { ImageSource } from '../media/source';
import type { ItemUniforms } from '../tsl/surface';
import { drive } from '../tsl/surface';
import type { ShardUniforms, TSLNode } from './uniforms';

export interface BleedInput {
  source: ImageSource;
  amount: number;
  /** Seed for this pair's seep pattern. */
  seed: number;
}

export class BleedComposite {
  readonly target: RenderTarget;
  private readonly quad: QuadMesh;
  private readonly material: NodeMaterial;
  readonly amounts: ReturnType<typeof uniform>[] = [];

  constructor(
    base: ImageSource,
    inputs: BleedInput[],
    shared: ShardUniforms,
    iu: ItemUniforms,
    size = 1024,
  ) {
    // About size² pixels whatever the shape, so a long strip of text keeps
    // its letters legible.
    const w = Math.max(32, Math.min(8192, Math.round(size * Math.sqrt(base.aspect))));
    const h = Math.max(32, Math.min(8192, Math.round(w / base.aspect)));
    this.target = new RenderTarget(w, h, { type: HalfFloatType, generateMipmaps: true });
    this.target.texture.minFilter = LinearFilter;

    const d = drive(shared, iu);
    const p = uv();
    let color: TSLNode = base.sample(p);
    inputs.forEach((input, i) => {
      const amount = uniform(input.amount);
      this.amounts.push(amount);
      const s = float((input.seed % 997) / 7.3);
      // Where the other image seeps in: a fractal stain whose edge the camera
      // pushes around, growing with `amount`.
      const field = mx_fractal_noise_float(vec3(p.mul(2.2), s).add(d.mul(0.9)), 4, 2.0, 0.55).mul(0.5).add(0.5);
      const reach = amount.mul(1.15);
      const stain = smoothstep(float(1).sub(reach), float(1).sub(reach).add(0.18), field.add(amount.mul(0.25)));
      // The seeping image arrives smeared along the flow, not pasted.
      const flow = mx_fractal_noise_vec3(vec3(p.mul(1.4), s.add(3.3)).add(d.mul(0.5)), 3, 2.0, 0.5).xy;
      const other = input.source.sample(p.add(flow.mul(0.12).mul(amount.add(0.3))));
      // Ink-like: darker where the two meet, as wet media do.
      const edge = stain.mul(float(1).sub(stain)).mul(4);
      const mixed = mix(color.rgb, other.rgb, stain.mul(amount.mul(0.6).add(0.4))).mul(float(1).sub(edge.mul(0.25)));
      color = vec4(mixed, color.a.max(stain.mul(other.a)));
    });
    // The render target holds linear values for the material to read back
    // through `texture()`, so write the composite as-is.
    this.material = new NodeMaterial();
    this.material.fragmentNode = color;
    this.quad = new QuadMesh(this.material);
  }

  /** The composite, as a texture the target item's material samples. */
  get texture() {
    return this.target.texture;
  }

  sampleNode(uvNode: TSLNode): TSLNode {
    return texture(this.target.texture, uvNode);
  }

  setAmounts(amounts: number[]): void {
    amounts.forEach((a, i) => {
      if (this.amounts[i]) this.amounts[i].value = a;
    });
  }

  render(renderer: WebGPURenderer): void {
    const previous = renderer.getRenderTarget();
    renderer.setRenderTarget(this.target);
    this.quad.render(renderer);
    renderer.setRenderTarget(previous);
  }

  dispose(): void {
    this.target.dispose();
    this.material.dispose();
  }
}
