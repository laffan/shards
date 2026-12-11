/**
 * An item's image as a TSL sampling function, whatever the media. Styles and
 * the bleed pre-pass read images only through these, so a video frame, a
 * photo, a line of text and a waveform can all bleed into one another.
 */
import type { Texture } from 'three/webgpu';
import { atan, clamp, float, floor, fract, mix, mod, texture, vec2, vec4 } from 'three/tsl';
import type { ShardUniforms, TSLNode } from '../render/uniforms';
import type { ItemUniforms } from '../tsl/surface';
import type { VideoAtlas } from './loader';

export interface ImageSource {
  /** vec4 colour (alpha 1 where there is image) for a UV in 0..1 over the image. */
  sample(uv: TSLNode): TSLNode;
  /** Width / height. */
  aspect: number;
  /** The texture, where there is exactly one. */
  texture?: Texture;
}

export function textureSource(tex: Texture, aspect: number): ImageSource {
  return {
    aspect,
    texture: tex,
    sample: (uv) => texture(tex, clamp(uv, 0.0005, 0.9995)),
  };
}

/** Repeat a strip along u (text written along a path). */
export function stripSource(tex: Texture, aspect: number, repeats: number): ImageSource {
  return {
    aspect,
    texture: tex,
    sample: (uv) => texture(tex, vec2(fract(uv.x.mul(repeats)), clamp(uv.y, 0.002, 0.998))),
  };
}

/**
 * Where in a clip (0..1) the camera has put this item: one orbit sweeps the
 * clip `cycles` times (scaled by the item's response), elevation and distance
 * nudge it. A pure function of the shared uniforms, like everything else.
 */
export function cameraTime(shared: ShardUniforms, iu: ItemUniforms, cycles = 2, offset = 0): TSLNode {
  const azFrac = atan(shared.phase.y, shared.phase.x).div(Math.PI * 2);
  return fract(
    azFrac
      .mul(cycles)
      .mul(iu.response.mul(shared.sensitivity).add(0.25))
      .add(shared.phase.z.mul(0.2))
      .add(shared.phase.w.mul(0.12))
      .add(offset),
  );
}

/** `cameraTime` on the CPU, for the audio engine, which must agree with what is drawn. */
export function cameraTimeCPU(
  phase: readonly number[],
  response: number,
  sensitivity: number,
  cycles = 2,
  offset = 0,
): number {
  const azFrac = Math.atan2(phase[1], phase[0]) / (Math.PI * 2);
  const v = azFrac * cycles * (response * sensitivity + 0.25) + phase[2] * 0.2 + phase[3] * 0.12 + offset;
  return v - Math.floor(v);
}

/**
 * A video as a frame atlas, with the frame chosen by the camera (see
 * `cameraTime`). Neighbouring frames are blended so scrubbing is smooth.
 * With a `live` texture (the item's own playing <video>), the image
 * crossfades to it by the item's `live` uniform while a passage plays.
 */
export function videoSource(
  atlas: VideoAtlas,
  shared: ShardUniforms,
  iu: ItemUniforms,
  opts: { cycles?: number; offset?: number; loopTime?: TSLNode; span?: [number, number]; live?: Texture | null } = {},
): ImageSource {
  const { cols, rows, frames } = atlas;
  const [s0, s1] = opts.span ?? [0, 1];
  const t = opts.loopTime ?? cameraTime(shared, iu, opts.cycles ?? 2, opts.offset ?? 0);
  const pos = mix(float(s0), float(s1), t).mul(frames - 1);
  const f0 = floor(pos);
  const f1 = mod(f0.add(1), float(frames));
  const blend = fract(pos);
  const cell = (f: TSLNode, uv: TSLNode) => {
    const c = mod(f, float(cols));
    const r = floor(f.div(cols));
    const u = clamp(uv.x, 0.002, 0.998);
    const v = clamp(uv.y, 0.002, 0.998);
    return vec2(c.add(u).div(cols), float(rows).sub(r).sub(1).add(v).div(rows));
  };
  return {
    aspect: atlas.aspect,
    texture: atlas.texture,
    sample: (uv) => {
      const a = texture(atlas.texture, cell(f0, uv));
      const b = texture(atlas.texture, cell(f1, uv));
      const still = mix(a.rgb, b.rgb, blend);
      if (!opts.live) return vec4(still, 1);
      const playing = texture(opts.live, vec2(clamp(uv.x, 0.001, 0.999), clamp(uv.y, 0.001, 0.999))).rgb;
      return vec4(mix(still, playing, iu.live), 1);
    },
  };
}

/** A flat colour, for items with nothing to sample (models as bleed targets). */
export function solidSource(r: number, g: number, b: number): ImageSource {
  return { aspect: 1, sample: () => vec4(r, g, b, 1) };
}
