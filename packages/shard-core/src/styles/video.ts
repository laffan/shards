/**
 * Video styles. At rest, frames come from a pre-extracted atlas and are
 * chosen by the camera, so the video moves only when the view does. With
 * `intermittent` playback (the default) the item's own <video> plays a
 * passage now and then and the image crossfades to it (`iu.live`); `loop`
 * plays it all the time; `scrub` never plays it.
 */
import { BufferAttribute, Color, FrontSide, Mesh, MeshPhysicalNodeMaterial } from 'three/webgpu';
import {
  Fn,
  abs,
  attribute,
  cameraPosition,
  clamp,
  cross,
  dot,
  float,
  floor,
  fract,
  luminance,
  max,
  mix,
  modelWorldMatrix,
  mx_fractal_noise_float,
  normalize,
  positionLocal,
  positionWorld,
  pow,
  rotate,
  saturate,
  sin,
  smoothstep,
  step,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import { extrudeShards, shatterPane } from '../geometry/glass';
import { type ImageSource, videoSource } from '../media/source';
import { createRng, mixSeed } from '../random';
import { toBufferGeometry } from '../render/structure';
import type { TSLNode } from '../render/uniforms';
import { drive, facetNormal, pixelateUV, pullOnly, warpUV } from '../tsl/surface';
import { imageSize, tornAssemblage } from './photo';
import { styleSpec } from './specs';
import { type StyleContext, type StyleModule, num, str } from './types';

function clip(ctx: StyleContext): ImageSource {
  if (ctx.media.kind !== 'video') throw new Error('video styles need a video');
  const duration = ctx.media.duration || 1;
  const m = ctx.item.media;
  const span: [number, number] = [
    Math.min(1, Math.max(0, (m?.start ?? 0) / duration)),
    Math.min(1, Math.max(0, (m?.end ?? duration) / duration)),
  ];
  return videoSource(ctx.media.atlas, ctx.shared, ctx.iu, {
    span,
    live: ctx.player?.texture ?? null,
    offset: createRng(mixSeed(ctx.seed, 'clip')).next(),
  });
}

const hash = (p: TSLNode) => fract(sin(p.mul(127.1).add(311.7)).mul(43758.5453));

// ── Glass shards ──────────────────────────────────────────────────────────

/**
 * The frame is projected from the core outward, through a pane of glass that
 * has broken into shards. Each shard is real glass (transmission, IOR,
 * frost); the projection lights it from inside, brighter where it is frosted.
 * The shards turn a little on their own centres as the camera moves.
 */
const glass: StyleModule = {
  spec: styleSpec('video.glass')!,
  rebuildOnDistortion: true,
  source: clip,
  create(ctx, image) {
    const { R, shared, iu } = ctx;
    const dist = ctx.item.distortion;
    const [W, H] = imageSize(ctx, image.aspect, 1.9);
    const count = Math.round(num(ctx.params.shards, 14) * (0.6 + dist * 0.9));
    const pane = shatterPane(mixSeed(ctx.seed, 'pane'), count, W, H);
    const rng = createRng(mixSeed(ctx.seed, 'scatter'));
    const placed = pane.map((shard) => {
      const out = Math.hypot(shard.centroid[0] / W, shard.centroid[1] / H);
      return {
        shard,
        offset: [
          shard.centroid[0] * dist * rng.range(0.1, 0.5),
          shard.centroid[1] * dist * rng.range(0.1, 0.5),
          rng.range(-1, 1) * dist * R * 0.9 + out * dist * R * 0.6,
        ] as [number, number, number],
        rotation: [rng.range(-0.6, 0.6) * dist, rng.range(-0.6, 0.6) * dist, rng.range(-0.3, 0.3) * dist] as [number, number, number],
      };
    });
    const thickness = num(ctx.params.thickness, 0.06) * R;
    const arrays = extrudeShards(placed, W, H, thickness, mixSeed(ctx.seed, 'edges'));
    const geometry = toBufferGeometry(arrays);
    geometry.setAttribute('shard', new BufferAttribute(new Float32Array(arrays.shard), 4));

    const tint = new Color(str(ctx.params.tint, '#dfeef0'));
    const frost = num(ctx.params.roughness, 0.12);
    const spread = num(ctx.params.throw, 0.9);
    const material = new MeshPhysicalNodeMaterial({
      color: tint,
      metalness: 0,
      roughness: frost,
      transmission: 1,
      thickness: thickness * 2,
      ior: num(ctx.params.ior, 1.45),
      side: FrontSide,
      specularIntensity: 1,
    });
    const shard = attribute('shard', 'vec4');
    const d = drive(shared, iu);
    material.positionNode = Fn(() => {
      // Each shard turns about its own centre with the camera.
      const centre = shard.xyz;
      const r = shard.w.sub(0.5).mul(2);
      const angles = vec3(sin(d.x.mul(1.7).add(r.mul(5))), sin(d.y.mul(1.3).add(r.mul(9))), sin(d.z.mul(1.1).add(r.mul(3))))
        .mul(iu.distortion)
        .mul(0.35);
      const turned = rotate(positionLocal.sub(centre), angles).add(centre);
      const drift = normalize(centre.add(vec3(0, 0, 1e-3))).mul(r.mul(d.x.add(d.y)).mul(iu.distortion).mul(R * 0.15));
      return pullOnly(shared, turned.add(drift));
    })();
    material.normalNode = facetNormal();

    // The projector: at the core, pointing at the pane.
    const centreWorld = modelWorldMatrix.mul(vec4(0, 0, 0, 1)).xyz;
    const forward = normalize(centreWorld);
    const right = normalize(cross(vec3(0, 1, 0), forward).add(vec3(1e-4, 0, 0)));
    const up = cross(forward, right);
    const depth = max(dot(positionWorld, forward), shared.coreRadius.mul(0.5));
    const reach = ctx.item.placement.radius * R;
    const projected = vec2(dot(positionWorld, right).div(W * spread), dot(positionWorld, up).div(H * spread))
      .mul(reach)
      .div(depth)
      .add(0.5);
    const p = pixelateUV(warpUV(projected, shared, iu), shared, iu);
    const inside = step(0, p.x).mul(step(p.x, 1)).mul(step(0, p.y)).mul(step(p.y, 1));
    const frame = image.sample(p).rgb.mul(inside);
    // Frosted glass catches the projection; clear glass mostly lets it pass.
    const catchLight = float(0.3 + frost * 1.4);
    const falloff = clamp(pow(shared.coreRadius.mul(2.4).div(max(length3(positionWorld), shared.coreRadius)), 2), 0, 1.5);
    const edges = attribute('extra', 'vec2').x;
    const toEye = normalize(cameraPosition.sub(positionWorld));
    const glint = pow(float(1).sub(saturate(abs(dot(toEye, forward)))), 3).mul(0.15);
    material.emissiveNode = frame
      .mul(vec3(tint.r, tint.g, tint.b))
      .mul(catchLight)
      .mul(shared.coreIntensity.mul(0.05))
      .mul(falloff)
      .add(vec3(shared.coreColor).mul(edges.mul(0.35).add(glint)).mul(shared.coreIntensity.mul(0.04)));
    material.colorNode = mix(vec3(tint.r, tint.g, tint.b), frame.add(vec3(tint.r, tint.g, tint.b).mul(0.4)), 0.5);

    const mesh = new Mesh(geometry, material);
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    return { object: mesh, dispose: () => (geometry.dispose(), material.dispose()) };
  },
};

const length3 = (v: TSLNode) => v.length();

// ── Distressed projection ───────────────────────────────────────────────────

/**
 * Old film: gate weave, scratches, dust, burns through the frame, a grade and
 * a flicker, all driven by the camera rather than the clock.
 */
function filmDamage(ctx: StyleContext, image: ImageSource): (uv: TSLNode) => TSLNode {
  const { shared, iu } = ctx;
  const scratches = num(ctx.params.scratches, 0.5);
  const burn = num(ctx.params.burn, 0.3);
  const weave = num(ctx.params.weave, 0.4);
  const grade = str(ctx.params.grade, 'warm');
  return (u) =>
    Fn(() => {
      const d = drive(shared, iu);
      const jolt = vec2(sin(d.x.mul(13.1).add(d.y.mul(7.3))), sin(d.y.mul(11.7).add(d.z.mul(5.1))));
      const q = u.add(jolt.mul(weave * 0.012).mul(iu.distortion.add(0.3)));
      let c: TSLNode = image.sample(q).rgb;
      if (grade === 'warm') c = c.mul(vec3(1.08, 0.97, 0.8)).add(vec3(0.03, 0.015, 0));
      else if (grade === 'cold') c = c.mul(vec3(0.84, 0.97, 1.1));
      else c = mix(c, vec3(luminance(c)), 0.6).sub(0.5).mul(1.3).add(0.5);
      // Scratches: thin vertical lines, which jump as the camera moves.
      const lanes = float(110);
      const lane = floor(q.x.mul(lanes)).add(floor(d.x.mul(4)).mul(17)).add(floor(d.y.mul(3)).mul(5));
      const on = step(float(1 - scratches * 0.12), hash(lane));
      const across = abs(fract(q.x.mul(lanes)).sub(hash(lane.add(3)).mul(0.6).add(0.2)));
      const scratch = smoothstep(0.06, 0.0, across).mul(on).mul(hash(lane.add(7)).mul(0.5).add(0.5));
      c = c.add(scratch.mul(0.55));
      // Dust: dark specks.
      const speck = mx_fractal_noise_float(vec3(q.mul(140), iu.seed.add(floor(d.z.mul(5)))), 2, 2.0, 0.5);
      c = c.mul(float(1).sub(smoothstep(0.55, 0.75, speck).mul(scratches * 0.8)));
      // Burns: holes through the frame, charred and glowing at the rim.
      const field = mx_fractal_noise_float(vec3(q.mul(2.6), iu.seed.add(4)).add(d.mul(0.15)), 4, 2.0, 0.55).mul(0.5).add(0.5);
      const threshold = float(1).sub(iu.distortion.mul(0.5).add(0.2).mul(burn));
      const hole = smoothstep(threshold, threshold.add(0.01), field);
      const rim = smoothstep(threshold.sub(0.07), threshold, field).mul(float(1).sub(hole));
      c = mix(c, vec3(0.06, 0.03, 0.015), rim.mul(0.85));
      c = c.add(vec3(1.0, 0.45, 0.12).mul(smoothstep(threshold.sub(0.015), threshold, field)).mul(float(1).sub(hole)).mul(0.9));
      // Flicker with the camera.
      c = c.mul(float(0.92).add(sin(d.x.mul(23).add(d.y.mul(17))).mul(0.06)));
      return vec4(c, float(1).sub(hole));
    })();
}

const distressed: StyleModule = {
  spec: styleSpec('video.distressed')!,
  rebuildOnDistortion: true,
  source: clip,
  create(ctx, image) {
    const dist = ctx.item.distortion;
    return tornAssemblage(ctx, image, {
      pieces: num(ctx.params.fragments, 5) * (0.6 + dist),
      spread: 0.15 + dist * 0.5,
      curl: 0.2 + dist * 0.3,
      edge: 0.25,
      gloss: 0.6,
      backlight: 0.7,
      sample: filmDamage(ctx, image),
    });
  },
};

export const VIDEO_STYLES: StyleModule[] = [glass, distressed];
