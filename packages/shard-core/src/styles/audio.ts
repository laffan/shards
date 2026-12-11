/**
 * Audio styles. The sound's loudness over time is built into the geometry;
 * the playhead is chosen by the camera, exactly as a video frame is, and the
 * part of the shape under the playhead lights up. The audio engine
 * (media/audio.ts) plays grains from the same position, so what is heard is
 * what is lit.
 */
import { Color, DoubleSide, Group, Mesh, MeshPhysicalNodeMaterial } from 'three/webgpu';
import { Fn, abs, attribute, float, fract, mix, select, sin, smoothstep, uv, vec3 } from 'three/tsl';
import { buildRibbon } from '../geometry/ribbon';
import { type V3, emptyArrays, sweepTube, v3 } from '../geometry/tubes';
import { ENVELOPE_BINS, waveformTexture } from '../media/loader';
import { type ImageSource, cameraTime, textureSource } from '../media/source';
import { createRng, mixSeed } from '../random';
import { playbackOf } from '../recipe/schema';
import { toBufferGeometry } from '../render/structure';
import type { TSLNode } from '../render/uniforms';
import { displace, drive } from '../tsl/surface';
import { styleSpec } from './specs';
import { type StyleContext, type StyleModule, memo, num, orbitRadius, str } from './types';

function envelopeOf(ctx: StyleContext): Float32Array {
  if (ctx.media.kind !== 'audio') throw new Error('audio styles need audio');
  return ctx.media.envelope;
}

/** Loudness at t (0..1 through the file), with the item's start/end applied. */
function loudness(ctx: StyleContext): (t: number) => number {
  const env = envelopeOf(ctx);
  const duration = ctx.media.kind === 'audio' ? ctx.media.duration || 1 : 1;
  const s0 = Math.min(1, (ctx.item.media?.start ?? 0) / duration);
  const s1 = Math.min(1, (ctx.item.media?.end ?? duration) / duration);
  return (t) => {
    const x = (s0 + (s1 - s0) * Math.min(1, Math.max(0, t))) * (ENVELOPE_BINS - 1);
    const i = Math.floor(x);
    const f = x - i;
    return env[i] * (1 - f) + env[Math.min(ENVELOPE_BINS - 1, i + 1)] * f;
  };
}

/** The waveform as an image: what audio looks like when it bleeds into something. */
function waveform(ctx: StyleContext): ImageSource {
  const tex = memo(ctx, 'waveform', () => ctx.track(waveformTexture(envelopeOf(ctx), str(ctx.params.color, '#e8d9c4'))));
  return textureSource(tex, 4);
}

/**
 * The playhead (0..1) for this item: where real playback is while a passage
 * plays (intermittent) or always (loop); otherwise where the camera puts it.
 */
export function playhead(ctx: StyleContext): TSLNode {
  const mode = playbackOf(ctx.item);
  if (mode === 'loop') return ctx.loopTime;
  const camera = cameraTime(ctx.shared, ctx.iu, 2, audioOffset(ctx.seed));
  return mode === 'intermittent' ? select(ctx.iu.live.greaterThan(0.01), ctx.loopTime, camera) : camera;
}

/** A per-item offset so two audio items are not always at the same moment. */
export const audioOffset = (seed: number): number => createRng(mixSeed(seed, 'clip')).next();

/** 1 at the playhead, falling off over `width` (in 0..1 of the clip), wrapping. */
const near = (time: TSLNode, head: TSLNode, width: number) =>
  smoothstep(float(width), float(0), abs(fract(time.sub(head).add(0.5)).sub(0.5)));

function soundMaterial(ctx: StyleContext, opts: { roughness: number; clearcoat: number; amplitude: number }): MeshPhysicalNodeMaterial {
  const { shared, iu } = ctx;
  const color = new Color(str(ctx.params.color, '#c9b8a6'));
  const glow = num(ctx.params.glow, 0.25);
  const m = new MeshPhysicalNodeMaterial({
    color,
    roughness: opts.roughness,
    clearcoat: opts.clearcoat,
    clearcoatRoughness: 0.3,
    side: DoubleSide,
  });
  const extra = attribute('extra', 'vec2');
  const head = playhead(ctx);
  // extra = (t along the part, time in the clip; < 0 for parts outside time).
  const timed = extra.y.greaterThanEqual(0);
  const lit = select(timed, near(extra.y, head, 0.035), float(0)).mul(ctx.iu.live.mul(0.8).add(1));
  const tip = smoothstep(0.5, 1.0, extra.x);
  const c = vec3(color.r, color.g, color.b);
  m.emissiveNode = c
    .mul(tip.mul(glow * 0.6).add(lit.mul(glow * 2.5 + 0.6)))
    .add(vec3(shared.coreColor).mul(lit).mul(shared.coreIntensity.mul(0.03)));
  m.positionNode = displace(shared, iu, opts.amplitude, 'wander');
  return m;
}

// ── Crown of thorns ──────────────────────────────────────────────────────

const thorns: StyleModule = {
  spec: styleSpec('audio.thorns')!,
  rebuildOnDistortion: true,
  source: waveform,
  create(ctx) {
    const { R } = ctx;
    const dist = ctx.item.distortion;
    const loud = loudness(ctx);
    const spikes = Math.round(num(ctx.params.spikes, 160));
    const reach = num(ctx.params.reach, 1.1) * R * ctx.item.placement.scale;
    const ring = Math.max(R * 1.08, num(ctx.params.ring, 1.05) * R + (ctx.item.placement.radius - 1.6) * R * 0.5);
    const rng = createRng(mixSeed(ctx.seed, 'crown'));
    const arrays = emptyArrays();
    for (let i = 0; i < spikes; i++) {
      const time = i / spikes;
      const a = time * Math.PI * 2 + rng.range(-0.3, 0.3) / spikes;
      const radial: V3 = [Math.cos(a), Math.sin(a), 0];
      const base: V3 = v3.add(v3.scale(radial, ring), [0, 0, rng.range(-0.12, 0.12) * R]);
      const lean = rng.range(-1, 1) * (0.25 + dist * 0.7);
      const dir = v3.norm(v3.add(radial, [0, 0, lean]));
      const side = v3.norm(v3.cross(dir, [0, 0, 1]));
      const length = reach * (0.06 + loud(time) * 0.94) * rng.range(0.85, 1.1);
      const bend = rng.range(-1, 1) * dist * 0.6;
      const kink = rng.range(-1, 1) * dist * 0.25;
      const points: V3[] = [];
      for (let k = 0; k <= 6; k++) {
        const s = k / 6;
        const curve = v3.add(v3.scale(side, bend * s * s * length), v3.scale([0, 0, 1], kink * Math.sin(s * 3.1) * length));
        points.push(v3.add(v3.add(base, v3.scale(dir, s * length)), curve));
      }
      const thick = R * (0.025 + loud(time) * 0.05);
      // The tube's tag is its moment in the clip: extra.y = time.
      sweepTube(arrays, points, (s) => thick * Math.pow(1 - s, 1.4) + R * 0.002, 5, time);
    }
    // The crown's band, outside time.
    const bandStart = arrays.extra.length;
    const band: V3[] = [];
    for (let k = 0; k <= 256; k++) {
      const a = (k / 256) * Math.PI * 2;
      band.push([Math.cos(a) * ring, Math.sin(a) * ring, Math.sin(a * 7) * R * 0.03]);
    }
    sweepTube(arrays, band, () => R * 0.03, 6, 0);
    // sweepTube writes (t along the tube, tag): tag = time for spikes; mark the band.
    for (let k = bandStart; k < arrays.extra.length; k += 2) arrays.extra[k + 1] = -1;
    const geometry = toBufferGeometry(arrays);
    const material = soundMaterial(ctx, { roughness: 0.38, clearcoat: 0.6, amplitude: R * 0.25 });
    const mesh = new Mesh(geometry, material);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    return { object: mesh, dispose: () => (geometry.dispose(), material.dispose()) };
  },
};

// ── Waveform bands ───────────────────────────────────────────────────────

const ring: StyleModule = {
  spec: styleSpec('audio.ring')!,
  rebuildOnDistortion: true,
  source: waveform,
  create(ctx) {
    const { R, shared, iu } = ctx;
    const dist = ctx.item.distortion;
    const loud = loudness(ctx);
    const bands = Math.round(num(ctx.params.bands, 3));
    const width = num(ctx.params.width, 0.25) * R * ctx.item.placement.scale;
    const amplitude = num(ctx.params.amplitude, 0.5);
    const rng = createRng(mixSeed(ctx.seed, 'bands'));
    const arrays = emptyArrays();
    const radius = orbitRadius(ctx);
    for (let b = 0; b < bands; b++) {
      const r = radius * (0.9 + b * 0.14);
      const tiltX = rng.range(-0.5, 0.5) * (0.4 + dist);
      const tiltY = rng.range(-0.5, 0.5) * (0.4 + dist);
      const tangle = Array.from({ length: 3 }, () => ({ f: Math.round(rng.range(2, 9)), p: rng.range(0, 6.28), a: rng.range(0.3, 1) * dist * R * 0.5 }));
      const points: V3[] = [];
      const n = 720;
      for (let k = 0; k <= n; k++) {
        const a = (k / n) * Math.PI * 2;
        let p: V3 = [Math.cos(a) * r, Math.sin(a) * r, 0];
        for (const t of tangle) p = v3.add(p, [0, 0, Math.sin(a * t.f + t.p) * t.a]);
        // Tilt the band's plane.
        p = [p[0], p[1] * Math.cos(tiltX) - p[2] * Math.sin(tiltX), p[1] * Math.sin(tiltX) + p[2] * Math.cos(tiltX)];
        p = [p[0] * Math.cos(tiltY) + p[2] * Math.sin(tiltY), p[1], -p[0] * Math.sin(tiltY) + p[2] * Math.cos(tiltY)];
        points.push(p);
      }
      const start = arrays.extra.length;
      const span = (t: number) => (b + t) / bands;
      buildRibbon(
        points,
        { facing: 'axis', width: (t) => width * (0.25 + loud(span(t)) * amplitude * 3) },
        arrays,
      );
      for (let k = start; k < arrays.extra.length; k += 2) arrays.extra[k + 1] = span(arrays.extra[k]);
    }
    const geometry = toBufferGeometry(arrays);
    const material = soundMaterial(ctx, { roughness: 0.25, clearcoat: 0.9, amplitude: R * 0.2 });
    // Grooves across the band, like a record's.
    const color = new Color(str(ctx.params.color, '#e8d9c4'));
    const d = drive(shared, iu);
    material.colorNode = Fn(() => {
      const groove = sin(uv().y.mul(40).add(d.x.mul(2))).mul(0.5).add(0.5);
      return vec3(color.r, color.g, color.b).mul(mix(float(0.35), float(1), groove));
    })();
    const mesh = new Mesh(geometry, material);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    const g = new Group();
    g.add(mesh);
    return { object: g, dispose: () => (geometry.dispose(), material.dispose()) };
  },
};

export const AUDIO_STYLES: StyleModule[] = [thorns, ring];
