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
  dot,
  float,
  floor,
  fract,
  luminance,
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
  uv,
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

// ── Shattered screen ──────────────────────────────────────────────────────

/** How far toward their places in the unbroken screen the pieces go when gathered. */
const GATHER = 0.7;

/**
 * A screen that has shattered. The picture belongs to the pane: each shard
 * shows the part of the frame that was there before the break, upright and
 * at the video's own aspect, lit from within like a screen (dimly from
 * behind). The shards hang a little apart, pushed out from where the screen
 * broke and tilted a little, and sway with the camera; hovering over the
 * item or flying to it draws them back together (`iu.gather`).
 */
const glass: StyleModule = {
  spec: styleSpec('video.glass')!,
  rebuildOnDistortion: true,
  gathers: true,
  source: clip,
  create(ctx, image) {
    const { R, shared, iu } = ctx;
    const dist = ctx.item.distortion;
    const spread = num(ctx.params.spread, 0.45);
    const [W, H] = imageSize(ctx, image.aspect, 1.9);
    const count = Math.round(num(ctx.params.shards, 14) * (0.6 + dist * 0.9));
    const pane = shatterPane(mixSeed(ctx.seed, 'pane'), count, W, H);
    const rng = createRng(mixSeed(ctx.seed, 'scatter'));
    // How broken apart, 0..1: the spread, more of it the more shattered.
    const burst = spread * (0.35 + dist * 0.65);
    const size = Math.max(W, H);
    const placed = pane.map((shard) => {
      const [cx, cy] = shard.centroid;
      const out = Math.hypot(cx / W, cy / H);
      const away = Math.hypot(cx, cy) || 1;
      // Outward from the middle, further for the outer pieces, and a little off the plane.
      const push = burst * size * (0.05 + out * 0.35) * rng.range(0.6, 1.2);
      return {
        shard,
        offset: [(cx / away) * push, (cy / away) * push, (rng.range(-1, 1) * 0.35 + out * 0.3) * burst * R] as [number, number, number],
        rotation: [rng.range(-0.35, 0.35) * burst, rng.range(-0.35, 0.35) * burst, rng.range(-0.15, 0.15) * burst] as [number, number, number],
      };
    });
    const thickness = num(ctx.params.thickness, 0.06) * R;
    const arrays = extrudeShards(placed, W, H, thickness, mixSeed(ctx.seed, 'edges'));
    const geometry = toBufferGeometry(arrays);
    geometry.setAttribute('shard', new BufferAttribute(new Float32Array(arrays.shard), 4));
    geometry.setAttribute('home', new BufferAttribute(new Float32Array(arrays.home), 3));
    geometry.setAttribute('face', new BufferAttribute(new Float32Array(arrays.face), 1));

    const tint = new Color(str(ctx.params.tint, '#dfeef0'));
    const glassTint = vec3(tint.r, tint.g, tint.b);
    const frost = num(ctx.params.roughness, 0.12);
    const glow = num(ctx.params.glow, 1);
    const material = new MeshPhysicalNodeMaterial({
      color: new Color(0x050506),
      metalness: 0,
      roughness: 0.18 + frost * 0.6,
      // A little gloss on the glass, not enough to wash the picture out.
      clearcoat: 0.45,
      clearcoatRoughness: 0.08 + frost * 0.45,
      side: FrontSide,
      specularIntensity: 0.5,
    });
    const shard = attribute('shard', 'vec4');
    const home = attribute('home', 'vec3');
    const face = attribute('face', 'float');
    const loose = float(1).sub(iu.gather);
    const d = drive(shared, iu);
    material.positionNode = Fn(() => {
      // Each shard sways about its own centre with the camera, less when gathered.
      const centre = shard.xyz;
      const r = shard.w.sub(0.5).mul(2);
      const sway = iu.distortion.mul(0.1 + spread * 0.3).mul(loose);
      const angles = vec3(sin(d.x.mul(1.7).add(r.mul(5))), sin(d.y.mul(1.3).add(r.mul(9))), sin(d.z.mul(1.1).add(r.mul(3)))).mul(sway);
      const turned = rotate(positionLocal.sub(centre), angles).add(centre);
      const drift = normalize(centre.add(vec3(0, 0, 1e-3))).mul(r.mul(d.x.add(d.y)).mul(sway).mul(R * 0.25));
      // Gathering: back toward its place in the unbroken screen.
      return pullOnly(shared, mix(turned.add(drift), home, iu.gather.mul(GATHER)));
    })();
    material.normalNode = facetNormal();

    // The picture: the pane's own UV, barely warped, so the pieces still make one frame.
    const warp = loose.mul(0.3);
    const p = pixelateUV(warpUV(uv(), shared, iu, warp, W / H), shared, iu, W / H);
    const frame = image.sample(p).rgb;
    const front = step(0.5, face);
    const back = step(0.5, face.negate());
    const edge = float(1).sub(front).sub(back);
    const toEye = normalize(cameraPosition.sub(positionWorld));
    const forward = normalize(modelWorldMatrix.mul(vec4(0, 0, 0, 1)).xyz);
    const glint = pow(float(1).sub(saturate(abs(dot(toEye, forward)))), 3).mul(0.15);
    const edgeLight = glassTint
      .mul(frame.mul(0.35).add(0.05))
      .add(vec3(shared.coreColor).mul(glint.add(0.12)).mul(shared.coreIntensity.mul(0.04)));
    material.emissiveNode = frame
      .mul(glow * 1.3)
      .mul(front)
      .add(frame.mul(glow * 0.22).mul(back))
      .add(edgeLight.mul(edge));
    // The screen is black where the picture is dark; the broken edges are glass.
    material.colorNode = mix(frame.mul(0.06).add(0.012), glassTint.mul(0.55), edge);
    // Flat, the picture itself: bright in front, dim behind, glass at the edges.
    material.userData.flatColor = frame.mul(front.add(back.mul(0.3))).add(glassTint.mul(0.55).mul(edge));

    const mesh = new Mesh(geometry, material);
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    return { object: mesh, dispose: () => (geometry.dispose(), material.dispose()) };
  },
};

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
  gathers: true,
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
