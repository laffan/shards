/**
 * Per-material tier: what every item's surface does on its own.
 *
 * - distortion: UV warp and vertex displacement, scaled by the item's
 *   `distortion` and driven by the shared camera uniforms;
 * - pixelation: item-level, here and never in post-processing;
 * - tearing: seeded tear lines through the surface that open and close as the
 *   camera moves;
 * - camera response: everything above is driven by `phase` × the item's
 *   `cameraResponse` × `camera.sensitivity`;
 * - bleed: when another item bleeds into this one, `sample` reads the
 *   pre-pass composite instead of this item's own image (see prepass/bleed.ts).
 *
 * All in TSL, so it compiles to WGSL on WebGPU and GLSL on the WebGL 2
 * fallback. No ShaderMaterial, no onBeforeCompile.
 */
import { Color, DoubleSide, MeshPhysicalNodeMaterial, Vector4 } from 'three/webgpu';
import {
  Discard,
  Fn,
  abs,
  cameraPosition,
  clamp,
  cross,
  dFdx,
  dFdy,
  dot,
  float,
  floor,
  frontFacing,
  length,
  max,
  mix,
  modelViewMatrix,
  modelWorldMatrix,
  modelWorldMatrixInverse,
  mx_fractal_noise_float,
  mx_fractal_noise_vec3,
  normalLocal,
  normalize,
  positionLocal,
  positionView,
  positionWorld,
  pow,
  saturate,
  select,
  sign,
  sin,
  smoothstep,
  step,
  attribute,
  uniform,
  uv,
  varying,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import type { Item } from '../recipe/schema';
import { createRng } from '../random';
import type { ShardUniforms, TSLNode } from '../render/uniforms';

/** Uniforms one item's materials share; updated in place when the recipe changes. */
export class ItemUniforms {
  readonly distortion = uniform(0.35);
  readonly response = uniform(0.5);
  readonly pixelate = uniform(0);
  readonly tear = uniform(0);
  /** A per-item float in [0, 512), so noise differs between items. */
  readonly seed = uniform(0);
  /** Three seeded tear lines: point (xy) and direction (zw) in UV space. */
  readonly tearLines = [uniform(new Vector4()), uniform(new Vector4()), uniform(new Vector4())];
  /** Editor selection highlight, 0..1. */
  readonly selected = uniform(0);
  /**
   * How far the item is into a passage of real playback (intermittent or
   * loop), 0..1: a video crossfades from its camera-picked frame to the
   * playing clip, a sound's shape follows the passage being heard.
   */
  readonly live = uniform(0);
  /**
   * How far the item's pieces (shattered, torn) are drawn back together,
   * 0..1: the view raises it while the item is hovered or the camera is on
   * it. Styles without pieces ignore it.
   */
  readonly gather = uniform(0);

  apply(item: Item, itemSeed: number): void {
    this.distortion.value = item.distortion;
    this.response.value = item.cameraResponse;
    this.pixelate.value = item.effects.pixelate;
    this.tear.value = item.effects.tear;
    this.seed.value = (itemSeed % 51200) / 100;
    const rng = createRng(itemSeed).fork('tear');
    for (const line of this.tearLines) {
      const angle = rng.range(0, Math.PI);
      (line.value as Vector4).set(rng.range(0.2, 0.8), rng.range(0.2, 0.8), Math.cos(angle), Math.sin(angle));
    }
  }
}

/** The camera's push on this item: phase × response × sensitivity. */
export function drive(shared: ShardUniforms, iu: ItemUniforms): TSLNode {
  return shared.phase.xyz.mul(iu.response).mul(shared.sensitivity);
}

/** How fast the camera is turning, as felt by this item. */
export function motion(shared: ShardUniforms, iu: ItemUniforms): TSLNode {
  return shared.angularSpeed.mul(iu.response).mul(shared.sensitivity);
}

/**
 * Turn a strip's UV so its text reads upright and left to right from wherever
 * it is seen: the strip's `along` and `across` attributes (see buildRibbon)
 * are taken into view space, and u or v is flipped where they point left or
 * down on screen. Seen from behind, this un-mirrors it; seen upside down, it
 * turns it round.
 */
export const readableUV = (uvIn: TSLNode): TSLNode => {
  const alongView = varying(modelViewMatrix.mul(vec4(attribute('along', 'vec3'), 0)).xyz);
  const acrossView = varying(modelViewMatrix.mul(vec4(attribute('across', 'vec3'), 0)).xyz);
  const u = select(alongView.x.lessThan(0), uvIn.x.negate(), uvIn.x);
  const v = select(acrossView.y.lessThan(0), float(1).sub(uvIn.y), uvIn.y);
  return vec2(u, v);
};

/**
 * Warp a UV by noise that the camera pushes around. `aspect` is how much
 * longer one unit of u is than one unit of v on the surface: a strip of text
 * whose u runs once through the whole text has an aspect of many letters, and
 * without it the warp would shift letters by whole words.
 */
export const warpUV = (uvIn: TSLNode, shared: ShardUniforms, iu: ItemUniforms, strength: TSLNode = float(1), aspect = 1): TSLNode => {
  const d = drive(shared, iu);
  const p = vec3(vec2(uvIn.x.mul(aspect), uvIn.y).mul(2.6), iu.seed).add(d.mul(1.4));
  const n = mx_fractal_noise_vec3(p, 3, 2.0, 0.5);
  const offset = n.xy.mul(iu.distortion).mul(0.07).mul(strength);
  return uvIn.add(vec2(offset.x.div(aspect), offset.y));
};

/** Item-level pixelation; the block size also breathes with the camera. Blocks are square on the surface (see warpUV for `aspect`). */
export const pixelateUV = (uvIn: TSLNode, shared: ShardUniforms, iu: ItemUniforms, aspect = 1): TSLNode => {
  const d = drive(shared, iu);
  const amount = pow(iu.pixelate, 0.55);
  const steps = mix(float(1400), float(5), amount).mul(float(1).add(d.x.mul(0.25)).add(d.y.mul(0.15)));
  const perUnit = vec2(steps.mul(aspect), steps);
  const snapped = floor(uvIn.mul(perUnit)).add(0.5).div(perUnit);
  return select(iu.pixelate.greaterThan(0.001), snapped, uvIn);
};

/**
 * Tear lines. Answers vec2(solid, fibre): `solid` is 0 inside a gap, `fibre`
 * is 1 on the torn paper fibres along the gap's edges.
 */
export const tearMask = (uvIn: TSLNode, shared: ShardUniforms, iu: ItemUniforms): TSLNode => {
  const d = drive(shared, iu);
  let solid: TSLNode = float(1);
  let fibre: TSLNode = float(0);
  iu.tearLines.forEach((line, i) => {
    const active = smoothstep(float(i * 0.3), float(i * 0.3 + 0.1), iu.tear);
    const rel = uvIn.sub(line.xy);
    const normal = vec2(line.w.negate(), line.z);
    const jag = mx_fractal_noise_float(vec3(uvIn.mul(14), iu.seed.add(i * 7.1)), 4, 2.1, 0.55).mul(0.03);
    const dist = abs(dot(rel, normal).add(jag));
    const along = dot(rel, vec2(line.z, line.w));
    // Open and close with the camera, differently for each tear.
    const open = sin(dot(d, vec3(2.1 + i, 1.3 - i * 0.4, 0.9 + i * 0.7)).add(i * 1.7)).mul(0.5).add(0.5);
    const taper = smoothstep(float(0.75), float(0.05), abs(along));
    const width = iu.tear.mul(0.045).mul(float(0.25).add(open.mul(0.75))).mul(taper).mul(active);
    solid = solid.mul(smoothstep(width, width.add(0.002), dist));
    fibre = max(fibre, smoothstep(width.add(0.02), width, dist).mul(active).mul(step(0.001, iu.tear)));
  });
  return vec2(solid, fibre);
};

/**
 * A view-space normal from screen derivatives of the displaced surface, turned
 * to face the eye. Used where a style bends geometry in the vertex stage, so
 * lighting follows the bend; derivative normals are flat per triangle, which
 * reads as the faceting of creased paper and broken glass.
 */
export const facetNormal = (): TSLNode => {
  const n = normalize(cross(dFdx(positionView), dFdy(positionView)));
  return n.mul(sign(dot(n, positionView.negate())).add(0.0001).sign());
};

/** The core's pull on a local-space position: nearer the core, drawn further in. */
const corePull = (shared: ShardUniforms, p: TSLNode): TSLNode => {
  const world = modelWorldMatrix.mul(vec4(p, 1)).xyz.toVar();
  const r = max(length(world), shared.coreRadius.mul(1.05));
  const fall = pow(shared.coreRadius.mul(1.6).div(r), 2.0);
  const pulled = world.sub(normalize(world).mul(shared.pull).mul(shared.coreRadius).mul(0.55).mul(fall));
  return modelWorldMatrixInverse.mul(vec4(pulled, 1)).xyz;
};

/**
 * Vertex displacement plus the core's pull, in local space.
 * - 'normal': noise pushes the surface along its normal (sheets, solids);
 * - 'wander': noise moves points in all three directions (strings, tapes,
 *   anything whose parts must move together whatever their normals).
 */
export const displace = (shared: ShardUniforms, iu: ItemUniforms, amplitude: number, mode: 'normal' | 'wander' = 'normal'): TSLNode =>
  Fn(() => {
    const d = drive(shared, iu);
    const p = positionLocal.toVar();
    const q = p.mul(2.1).add(vec3(iu.seed)).add(d.mul(1.1));
    if (mode === 'wander') {
      p.addAssign(mx_fractal_noise_vec3(q, 3, 2.0, 0.5).mul(iu.distortion).mul(amplitude));
    } else {
      p.addAssign(normalLocal.mul(mx_fractal_noise_float(q, 3, 2.0, 0.5)).mul(iu.distortion).mul(amplitude));
    }
    return corePull(shared, p);
  })();

/** Only the core's pull, for styles that move their own vertices. */
export const pullOnly = (shared: ShardUniforms, p: TSLNode): TSLNode => corePull(shared, p);

export interface SurfaceOptions {
  shared: ShardUniforms;
  iu: ItemUniforms;
  /** The image: a vec4 for a UV. Reads the bleed composite when there is one. */
  sample: (uv: TSLNode) => TSLNode;
  /** The UV the item uses (defaults to the geometry's). */
  uvNode?: TSLNode;
  /** Extra cut-out from the style (1 keeps), e.g. a torn piece's outline. */
  mask?: (uv: TSLNode) => TSLNode;
  /** Extra paper fibre along the style's own edges, 0..1. */
  fibre?: (uv: TSLNode) => TSLNode;
  /** What the back of the surface looks like. */
  back?: 'paper' | 'same' | 'dark';
  paper?: string;
  roughness?: number;
  metalness?: number;
  clearcoat?: number;
  /** How much core light shows through the surface from behind, 0..1. */
  backlight?: number;
  /** Vertex displacement at full distortion, in local units. */
  vertexAmplitude?: number;
  /** How vertices are displaced (see `displace`). */
  vertexMode?: 'normal' | 'wander';
  /** Below this alpha the image is cut away (text on a transparent strip). */
  alphaCut?: number;
  /**
   * Soft edges from the image's alpha via alpha-to-coverage (needs MSAA),
   * instead of a hard cut: keeps thin letters legible at a distance.
   */
  soft?: boolean;
  /** Extra emissive glow of the image itself, 0..1. */
  glow?: number;
  /** How strongly distortion warps the image (1 = the default; text wants less). */
  warp?: number;
  /** Length on the surface of one unit of u over one unit of v (see warpUV). */
  uvAspect?: number;
}

/**
 * A complete item surface material, double-sided, with every per-material
 * effect wired to the shared camera uniforms.
 */
export function createSurfaceMaterial(o: SurfaceOptions): MeshPhysicalNodeMaterial {
  const { shared, iu } = o;
  const m = new MeshPhysicalNodeMaterial({
    side: DoubleSide,
    roughness: o.roughness ?? 0.62,
    metalness: o.metalness ?? 0,
    clearcoat: o.clearcoat ?? 0,
    clearcoatRoughness: 0.35,
  });
  const paper = new Color(o.paper ?? '#ece5d6');
  const baseUV = o.uvNode ?? uv();
  const warped = pixelateUV(warpUV(baseUV, shared, iu, float(o.warp ?? 1), o.uvAspect ?? 1), shared, iu, o.uvAspect ?? 1);
  const tear = tearMask(baseUV, shared, iu);
  const styleMask = o.mask ? o.mask(baseUV) : float(1);
  const styleFibre = o.fibre ? o.fibre(baseUV) : float(0);

  const fibreNoise = mx_fractal_noise_float(vec3(baseUV.mul(90), iu.seed), 3, 2.2, 0.5).mul(0.5).add(0.5);
  const fibre = saturate(max(tear.y, styleFibre)).mul(smoothstep(0.25, 0.7, fibreNoise).mul(0.6).add(0.4));

  const image = o.sample(warped);
  const paperTone = vec3(paper.r, paper.g, paper.b).mul(fibreNoise.mul(0.15).add(0.88));
  const front = mix(image.rgb, paperTone, fibre);
  const backColor =
    o.back === 'same'
      ? front
      : o.back === 'dark'
        ? image.rgb.mul(0.08)
        : // The back of a print: paper, with a ghost of the image soaking through.
          mix(paperTone.mul(0.82), image.rgb, 0.12);

  const solid = tear.x.mul(styleMask).mul(image.a);
  if (o.soft) m.alphaToCoverage = true;
  m.colorNode = Fn(() => {
    Discard(solid.lessThan(o.alphaCut ?? 0.5));
    return vec4(select(frontFacing, front, backColor), o.soft ? saturate(solid.mul(1.6)) : 1);
  })();

  // Light from the core passing through the surface when the camera looks at
  // it with the core behind, plus the editor's selection glow.
  const backlight = float(o.backlight ?? 0.35);
  const toCore = normalize(positionWorld.negate());
  const toEye = normalize(cameraPosition.sub(positionWorld));
  const through = pow(saturate(dot(toEye, toCore.negate())), 2.0);
  const r = max(length(positionWorld), shared.coreRadius);
  const falloff = clamp(pow(shared.coreRadius.mul(2.2).div(r), 2.0), 0, 4);
  // Core light through paper: the image's colors, a little paper, and the
  // core's tint softened toward white so photos keep their own color.
  const transmitted = mix(image.rgb, paperTone, 0.2)
    .mul(mix(vec3(shared.coreColor), vec3(1), 0.55))
    .mul(shared.coreIntensity.mul(0.11))
    .mul(through)
    .mul(falloff)
    .mul(backlight);
  const glow = image.rgb.mul(float(o.glow ?? 0)).mul(0.9);
  const select_ = vec3(0.9, 0.75, 0.45).mul(iu.selected).mul(0.35);
  m.emissiveNode = transmitted.add(glow).add(select_);

  m.positionNode = displace(shared, iu, o.vertexAmplitude ?? 0.12, o.vertexMode ?? 'normal');
  return m;
}
