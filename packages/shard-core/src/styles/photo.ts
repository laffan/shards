/**
 * Photo styles: torn pieces, crumpled print, digital distortion. The torn
 * assemblage is shared with `video.distressed`.
 */
import { BufferAttribute, BufferGeometry, Mesh, PlaneGeometry, Vector2 } from 'three/webgpu';
import {
  Fn,
  Loop,
  abs,
  attribute,
  mix,
  distance,
  dot,
  float,
  floor,
  fract,
  mx_fractal_noise_vec3,
  mx_noise_float,
  normalize,
  pow,
  select,
  sin,
  smoothstep,
  uniformArray,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import { tearPieces } from '../geometry/paper';
import type { ImageSource } from '../media/source';
import { textureSource } from '../media/source';
import { mixSeed, createRng } from '../random';
import type { TSLNode } from '../render/uniforms';
import { createSurfaceMaterial, drive, displace, facetNormal, type SurfaceOptions } from '../tsl/surface';
import { styleSpec } from './specs';
import { type StyleContext, type StyleInstance, type StyleModule, num, str } from './types';

function photoSource(ctx: StyleContext): ImageSource {
  if (ctx.media.kind !== 'photo') throw new Error('photo styles need a photo');
  return textureSource(ctx.media.texture, ctx.media.aspect);
}

/** Item size in world units for an image of this aspect. */
export function imageSize(ctx: StyleContext, aspect: number, base = 2.0): [number, number] {
  const long = ctx.R * base * ctx.item.placement.scale;
  return aspect >= 1 ? [long, long / aspect] : [long * aspect, long];
}

/** How far toward their places in the untorn image the pieces go when gathered. */
const TORN_GATHER = 0.65;

/**
 * Torn assemblage: the image torn into Voronoi pieces with jagged, fibrous
 * edges, the pieces drifting and curling apart. One merged mesh, one draw.
 */
export function tornAssemblage(
  ctx: StyleContext,
  image: ImageSource,
  opts: { pieces: number; spread: number; curl: number; edge: number; gloss: number; backlight: number; sample?: SurfaceOptions['sample'] },
): StyleInstance {
  const { shared, iu } = ctx;
  const [W, H] = imageSize(ctx, image.aspect);
  const pieces = tearPieces(mixSeed(ctx.seed, 'pieces'), opts.pieces, opts.spread, opts.curl);

  const positions: number[] = [];
  const uvs: number[] = [];
  const data: number[] = [];
  /** Where each vertex is in the untorn image: pieces gather toward it. */
  const homes: number[] = [];
  const indices: number[] = [];
  pieces.forEach((piece, index) => {
    const segX = 22;
    const segY = 22;
    const base = positions.length / 3;
    const cosR = Math.cos(piece.rotation);
    const sinR = Math.sin(piece.rotation);
    const cx = (piece.site[0] - 0.5) * W;
    const cy = (piece.site[1] - 0.5) * H;
    for (let y = 0; y <= segY; y++) {
      for (let x = 0; x <= segX; x++) {
        const u = piece.min[0] + ((piece.max[0] - piece.min[0]) * x) / segX;
        const v = piece.min[1] + ((piece.max[1] - piece.min[1]) * y) / segY;
        const px = (u - 0.5) * W - cx;
        const py = (v - 0.5) * H - cy;
        positions.push(
          cx + px * cosR - py * sinR + piece.offset[0] * W,
          cy + px * sinR + py * cosR + piece.offset[1] * H,
          piece.offset[2] * ctx.R + index * ctx.R * 0.004,
        );
        uvs.push(u, v);
        homes.push((u - 0.5) * W, (v - 0.5) * H, index * ctx.R * 0.004);
        data.push(index, piece.curl, cx + piece.offset[0] * W, cy + piece.offset[1] * H);
      }
    }
    for (let y = 0; y < segY; y++) {
      for (let x = 0; x < segX; x++) {
        const a = base + y * (segX + 1) + x;
        const b = a + segX + 1;
        indices.push(a, a + 1, b, b, a + 1, b + 1);
      }
    }
  });
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
  geometry.setAttribute('normal', new BufferAttribute(new Float32Array((positions.length / 3) * 3).map((_, i) => (i % 3 === 2 ? 1 : 0)), 3));
  geometry.setAttribute('uv', new BufferAttribute(new Float32Array(uvs), 2));
  geometry.setAttribute('piece', new BufferAttribute(new Float32Array(data), 4));
  geometry.setAttribute('home', new BufferAttribute(new Float32Array(homes), 3));
  geometry.setIndex(indices);
  geometry.computeBoundingSphere();

  const sites: TSLNode = uniformArray(
    pieces.map((p) => new Vector2(p.site[0], p.site[1])),
    'vec2',
  );
  const count = pieces.length;
  const pieceAttr = attribute('piece', 'vec4');
  const edge = float(opts.edge);

  // Which piece a UV belongs to, with the boundary jagged by a domain warp.
  const margin = (uvNode: TSLNode) =>
    Fn(() => {
      const warp = mx_fractal_noise_vec3(vec3(uvNode.mul(7), iu.seed), 4, 2.1, 0.55).xy.mul(0.022);
      const fine = mx_fractal_noise_vec3(vec3(uvNode.mul(55), iu.seed.add(9)), 2, 2.0, 0.5).xy.mul(0.004);
      const p = uvNode.add(warp).add(fine);
      const own = pieceAttr.x.add(0.5).toInt();
      const dOwn = distance(p, sites.element(own)).toVar();
      const dOther = float(10).toVar();
      Loop(count, ({ i }: { i: TSLNode }) => {
        const d = distance(p, sites.element(i));
        dOther.assign(select(i.equal(own), dOther, d.min(dOther)));
      });
      // Distance from the tear, in UV units (positive inside this piece).
      return dOther.sub(dOwn).mul(0.5);
    })();

  const material = createSurfaceMaterial({
    shared,
    iu,
    sample: opts.sample ?? image.sample,
    roughness: 0.72 - opts.gloss * 0.5,
    clearcoat: opts.gloss * 0.8,
    backlight: opts.backlight,
    vertexAmplitude: ctx.R * 0.05,
    mask: (u) => (count > 1 ? smoothstep(0.0, 0.0015, margin(u)) : float(1)),
    fibre: (u) => {
      // Torn paper shows its white core along the tear, wider in places.
      const width = edge.mul(0.016).mul(mx_noise_float(vec3(u.mul(23), iu.seed)).mul(0.6).add(0.8));
      const outer = smoothstep(width, width.mul(0.3), margin(u)).mul(count > 1 ? 1 : 0);
      // The image's own outer edge, torn too.
      const rim = u.x.min(float(1).sub(u.x)).min(u.y).min(float(1).sub(u.y));
      return outer.max(smoothstep(width, float(0), rim).mul(edge));
    },
  });

  // Curl each piece away from its plane, and let pieces drift apart and
  // back as the camera orbits. Gathering (hover, or the camera on the item)
  // flattens them and draws them back toward their places in the image.
  const d = drive(shared, iu);
  const loose = float(1).sub(iu.gather);
  const home = attribute('home', 'vec3');
  material.positionNode = Fn(() => {
    const p = displace(shared, iu, ctx.R * 0.05).toVar();
    const centre = vec2(pieceAttr.z, pieceAttr.w);
    const rel = p.xy.sub(centre);
    const r2 = dot(rel, rel).div(ctx.R * ctx.R);
    const curl = pieceAttr.y.mul(ctx.R).mul(0.35).mul(float(1).add(d.x.mul(0.3))).mul(loose.mul(0.6).add(0.4));
    p.z.addAssign(r2.mul(curl));
    const dir = normalize(centre.add(vec2(1e-4, 0)));
    const sway = sin(dot(d, vec3(1.3, 0.7, 2.1)).add(pieceAttr.x.mul(1.7))).mul(iu.distortion).mul(ctx.R).mul(0.18).mul(loose);
    p.xy.addAssign(dir.mul(sway));
    p.z.addAssign(sway.mul(0.4));
    return mix(p, home, iu.gather.mul(TORN_GATHER));
  })();
  // Curling bends the surface; derive the normal from it so light falls right.
  material.normalNode = facetNormal();

  const mesh = new Mesh(geometry, material);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return {
    object: mesh,
    dispose: () => {
      geometry.dispose();
      material.dispose();
    },
  };
}

const torn: StyleModule = {
  spec: styleSpec('photo.torn')!,
  rebuildOnDistortion: true,
  gathers: true,
  source: photoSource,
  create(ctx, image) {
    const p = ctx.params;
    const dist = ctx.item.distortion;
    return tornAssemblage(ctx, image, {
      pieces: num(p.pieces, 6) * (0.5 + dist * 1.3),
      spread: num(p.spread, 0.35) * (0.3 + dist * 1.4),
      curl: num(p.curl, 0.35),
      edge: num(p.edge, 0.5),
      gloss: num(p.gloss, 0.3),
      backlight: num(p.backlight, 0.45),
    });
  },
};

/**
 * Crumpled: Voronoi facets, each a tilted plane, so creases fall along the
 * facet boundaries the way they do in real paper. Facet normals come from
 * screen derivatives, which is exactly the flat-faceted look of crumpled paper.
 */
const crumpled: StyleModule = {
  spec: styleSpec('photo.crumpled')!,
  rebuildOnDistortion: false,
  source: photoSource,
  create(ctx, image) {
    const { shared, iu } = ctx;
    const [W, H] = imageSize(ctx, image.aspect, 1.8);
    const geometry = new PlaneGeometry(W, H, 120, Math.max(24, Math.round(120 / image.aspect)));
    const creases = Math.round(num(ctx.params.creases, 16));
    const rng = createRng(mixSeed(ctx.seed, 'crumple'));
    const facets: TSLNode = uniformArray(
      Array.from({ length: creases }, () => new Vector2(rng.next(), rng.next())),
      'vec2',
    );
    const slopes: TSLNode = uniformArray(
      Array.from({ length: creases }, () => new Vector2(rng.range(-1, 1), rng.range(-1, 1))),
      'vec2',
    );
    const foldRng = createRng(mixSeed(ctx.seed, 'fold'));
    const foldAngle = foldRng.range(0, Math.PI);
    const foldOffset = foldRng.range(-0.15, 0.15);
    const fold = num(ctx.params.fold, 0.3);
    const material = createSurfaceMaterial({
      shared,
      iu,
      sample: image.sample,
      roughness: 0.8 - num(ctx.params.gloss, 0.45) * 0.55,
      clearcoat: num(ctx.params.gloss, 0.45) * 0.7,
      backlight: num(ctx.params.backlight, 0.3),
      vertexAmplitude: ctx.R * 0.02,
    });
    const d = drive(shared, iu);
    material.positionNode = Fn(() => {
      const p = displace(shared, iu, ctx.R * 0.02).toVar();
      const u = uv();
      const best = float(10).toVar();
      const height = float(0).toVar();
      Loop(creases, ({ i }: { i: TSLNode }) => {
        const site = facets.element(i);
        const dd = distance(u, site);
        const slope = slopes.element(i);
        const breathe = sin(dot(d, vec3(slope.x, slope.y, 0.7)).mul(2.0).add(float(i).mul(1.3))).mul(0.25).add(1);
        const h = dot(u.sub(site), slope).mul(breathe);
        height.assign(select(dd.lessThan(best), h, height));
        best.assign(dd.min(best));
      });
      p.z.addAssign(height.mul(iu.distortion).mul(ctx.R).mul(1.1));
      // One fold across the sheet.
      const axis = vec2(Math.cos(foldAngle), Math.sin(foldAngle));
      const across = dot(u.sub(0.5), vec2(axis.y.negate(), axis.x)).sub(foldOffset);
      const bend = smoothstep(0.0, 0.25, across).mul(fold).mul(float(1).add(d.y.mul(0.2)));
      p.z.addAssign(bend.mul(across).mul(W).mul(0.9));
      return p;
    })();
    material.normalNode = facetNormal();
    const mesh = new Mesh(geometry, material);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    return { object: mesh, dispose: () => (geometry.dispose(), material.dispose()) };
  },
};

/**
 * Digital distortion: strips that slip sideways, blocks displaced, channels
 * pulled apart, scanlines; the strips are layered as a stack, a fan or a
 * scatter.
 */
const glitch: StyleModule = {
  spec: styleSpec('photo.glitch')!,
  rebuildOnDistortion: false,
  source: photoSource,
  create(ctx, image) {
    const { shared, iu } = ctx;
    const [W, H] = imageSize(ctx, image.aspect, 1.9);
    const slices = Math.round(num(ctx.params.slices, 18));
    const arrangement = str(ctx.params.arrangement, 'stack');
    const rng = createRng(mixSeed(ctx.seed, 'slices'));
    const positions: number[] = [];
    const uvs: number[] = [];
    const data: number[] = [];
    const indices: number[] = [];
    for (let s = 0; s < slices; s++) {
      const v0 = s / slices;
      const v1 = (s + 1) / slices;
      const shift = rng.gauss() * 0.12;
      const depth = arrangement === 'scatter' ? rng.range(-0.6, 0.6) * ctx.R : s * ctx.R * 0.006;
      const fanAngle = arrangement === 'fan' ? (s / slices - 0.5) * 1.1 : 0;
      const lift = arrangement === 'scatter' ? rng.range(-0.15, 0.15) * H : 0;
      const base = positions.length / 3;
      const seg = 16;
      for (let row = 0; row <= 1; row++) {
        for (let x = 0; x <= seg; x++) {
          const u = x / seg;
          const v = row === 0 ? v0 : v1;
          let px = (u - 0.5 + shift * 0) * W;
          let py = (v - 0.5) * H + lift;
          if (fanAngle) {
            const ox = px + W * 0.5;
            px = Math.cos(fanAngle) * ox - W * 0.5;
            py += Math.sin(fanAngle) * ox * 0.6;
          }
          positions.push(px, py, depth);
          uvs.push(u, v);
          data.push(s, shift, rng.next(), 0);
        }
      }
      for (let x = 0; x < seg; x++) {
        const a = base + x;
        const b = a + seg + 1;
        indices.push(a, a + 1, b, b, a + 1, b + 1);
      }
    }
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
    geometry.setAttribute('normal', new BufferAttribute(new Float32Array(positions.length).map((_, i) => (i % 3 === 2 ? 1 : 0)), 3));
    geometry.setAttribute('uv', new BufferAttribute(new Float32Array(uvs), 2));
    geometry.setAttribute('slice', new BufferAttribute(new Float32Array(data), 4));
    geometry.setIndex(indices);

    const slice = attribute('slice', 'vec4');
    const d = drive(shared, iu);
    const blocks = num(ctx.params.blocks, 0.4);
    const split = num(ctx.params.split, 0.35);
    const scan = num(ctx.params.scanlines, 0.25);
    const sample = (u: TSLNode) =>
      Fn(() => {
        // Each strip slips by its own amount, pushed by the camera.
        const slip = slice.y.add(sin(dot(d, vec3(1.7, 0.9, 1.3)).add(slice.z.mul(6.28))).mul(0.06)).mul(iu.distortion);
        const q = vec2(u.x.add(slip), u.y).toVar();
        // Blocks displaced.
        const cells = float(6).add(float(blocks).mul(26));
        const cell = floor(q.mul(cells));
        const h = fract(sin(dot(cell.add(slice.x), vec2(12.9898, 78.233))).mul(43758.5453));
        const on = h.greaterThan(float(1).sub(iu.distortion.mul(blocks).mul(0.5)));
        q.x.addAssign(select(on, h.sub(0.5).mul(0.25), float(0)));
        const off = vec2(float(split).mul(0.012).mul(float(1).add(d.x.mul(0.6))), 0);
        const r = image.sample(q.add(off)).r;
        const g = image.sample(q).g;
        const b = image.sample(q.sub(off)).b;
        const lines = float(1).sub(pow(abs(sin(u.y.mul(H / ctx.R).mul(260))), 8).mul(scan).mul(0.5));
        return vec4(vec3(r, g, b).mul(lines), 1);
      })();
    const material = createSurfaceMaterial({ shared, iu, sample, roughness: 0.35, back: 'dark', backlight: 0.15, glow: 0.12, vertexAmplitude: ctx.R * 0.03 });
    material.positionNode = Fn(() => {
      const p = displace(shared, iu, ctx.R * 0.03).toVar();
      const jump = sin(dot(d, vec3(0.9, 1.9, 1.1)).add(slice.z.mul(12.0))).mul(iu.distortion).mul(ctx.R).mul(0.12);
      p.x.addAssign(jump);
      p.z.addAssign(jump.mul(0.3));
      return p;
    })();
    const mesh = new Mesh(geometry, material);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    return { object: mesh, dispose: () => (geometry.dispose(), material.dispose()) };
  },
};

export const PHOTO_STYLES: StyleModule[] = [torn, crumpled, glitch];
