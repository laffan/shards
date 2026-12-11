/**
 * Text styles: a knotted string of words around the core, a twisting paper
 * ribbon, a ticker tape spiralling out of the core, and loose torn pages.
 */
import {
  BufferGeometry,
  Color,
  DoubleSide,
  Group,
  Mesh,
  MeshPhysicalNodeMaterial,
  PlaneGeometry,
} from 'three/webgpu';
import { Fn, abs, float, fract, mx_fractal_noise_float, mx_noise_float, normalLocal, positionLocal, smoothstep, uv, vec2, vec3 } from 'three/tsl';
import { BufferAttribute } from 'three/webgpu';
import { type Ribbon, buildRibbon, torusKnot } from '../geometry/ribbon';
import { type V3, emptyArrays, sweepTube, v3 } from '../geometry/tubes';
import { paginate, textPage, textStrip } from '../media/loader';
import { type ImageSource, stripSource, textureSource } from '../media/source';
import { createRng, mixSeed } from '../random';
import { toBufferGeometry } from '../render/structure';
import type { TSLNode } from '../render/uniforms';
import { createSurfaceMaterial, displace, drive, facetNormal, readableUV } from '../tsl/surface';
import { styleSpec } from './specs';
import { type StyleContext, type StyleModule, memo, num, orbitRadius, str } from './types';

function textOf(ctx: StyleContext): string {
  if (ctx.media.kind !== 'text') throw new Error('text styles need text');
  return ctx.media.text;
}

/** The text as one strip (u: 0..1 once through), shared by source and create. */
function strip(ctx: StyleContext, paper: string | null, font = str(ctx.params.font, 'serif')) {
  return memo(ctx, `strip:${font}:${paper}`, () => {
    const s = textStrip(textOf(ctx), { font, ink: str(ctx.params.ink, '#f3e6cf'), paper, height: 128 });
    ctx.track(s.texture);
    return s;
  });
}

/** Read an image whose u keeps counting past 1 (text written along a path). */
const wrapped = (image: ImageSource) => (u: TSLNode) => image.sample(vec2(fract(u.x), u.y));

/** Text along a strip, turned to read upright and left to right from wherever it is seen. */
const legible = (image: ImageSource) => (u: TSLNode) => wrapped(image)(readableUV(u));

/** A ribbon's geometry with the directions `readableUV` needs. */
function ribbonGeometry(r: Ribbon): BufferGeometry {
  const g = toBufferGeometry(r);
  g.setAttribute('along', new BufferAttribute(new Float32Array(r.along), 3));
  g.setAttribute('across', new BufferAttribute(new Float32Array(r.across), 3));
  return g;
}

/** A small seeded wobble, so curves are hand-made rather than mathematical. */
function wobble(seed: number, amplitude: number) {
  const rng = createRng(seed);
  const terms = Array.from({ length: 3 }, () => ({
    f: rng.range(1.5, 7.5),
    phase: [rng.range(0, 6.283), rng.range(0, 6.283), rng.range(0, 6.283)] as V3,
    a: rng.range(0.4, 1),
  }));
  return (t: number): V3 => {
    const out: V3 = [0, 0, 0];
    for (const term of terms) {
      for (let k = 0; k < 3; k++) out[k] += Math.sin(term.f * t + term.phase[k]) * term.a * amplitude;
    }
    return out;
  };
}

function group(...meshes: Mesh[]): Group {
  const g = new Group();
  for (const m of meshes) {
    m.castShadow = true;
    m.receiveShadow = true;
    g.add(m);
  }
  return g;
}

function disposeAll(...things: { dispose(): void }[]) {
  return () => things.forEach((t) => t.dispose());
}

// ── Knotted string ─────────────────────────────────────────────────────────

const knot: StyleModule = {
  spec: styleSpec('text.knot')!,
  rebuildOnDistortion: true,
  source: (ctx) => {
    const s = strip(ctx, null);
    return stripSource(s.texture, s.aspect, 1);
  },
  create(ctx, image) {
    const { R, shared, iu } = ctx;
    const p = Math.round(num(ctx.params.p, 2));
    const q = Math.round(num(ctx.params.q, 3));
    const dist = ctx.item.distortion;
    const s = strip(ctx, null);
    const width = num(ctx.params.height, 0.35) * R * 1.6 * ctx.item.placement.scale;
    const textLength = width * s.aspect;

    // Tighter than other core styles: a knot tied close around the core.
    const major = R * Math.max(1.6, ctx.item.placement.radius * 0.8);
    const minor = Math.max(major * 0.15, Math.min(major * 0.45, major - R * 1.3));
    let knotLength = 0;
    let prev = torusKnot(p, q, major, minor, 0);
    for (let i = 1; i <= 2048; i++) {
      const next = torusKnot(p, q, major, minor, (i / 2048) * Math.PI * 2);
      knotLength += v3.len(v3.sub(next, prev));
      prev = next;
    }
    // The string runs round the knot as many times as the text needs, up to
    // ten laps; past that the letters are set narrower.
    const wanted = (num(ctx.params.repeats, 2) * textLength) / knotLength;
    const laps = Math.min(10, Math.max(1, wanted));
    const squeeze = Math.max(1, wanted / 10);
    const shake = wobble(mixSeed(ctx.seed, 'knot'), dist * R * 0.55);
    const fray = wobble(mixSeed(ctx.seed, 'fray'), dist * dist * R * 0.9);

    const samples = Math.ceil(laps * 720);
    const points: V3[] = [];
    for (let k = 0; k <= samples; k++) {
      const sLap = (k / samples) * laps;
      const t = sLap * Math.PI * 2;
      // Successive laps sit side by side, so the loops read as one wound string.
      const coil = (sLap - laps / 2) * width * 1.35;
      const base = torusKnot(p, q, major + coil, minor, t);
      points.push(v3.add(v3.add(base, shake(t)), fray(t * 2.7)));
    }
    const ends = 0.015 / laps;
    const ribbon = buildRibbon(points, {
      facing: 'radial',
      width: (t) => width * smooth(0, ends, t) * smooth(1, 1 - ends, t),
      uLength: textLength * squeeze,
    });
    const letters = ribbonGeometry(ribbon);

    // The thread the letters hang on, along their baseline.
    const threadPoints: V3[] = [];
    for (let i = 0; i < ribbon.positions.length / 6; i++) {
      const a: V3 = [ribbon.positions[i * 6], ribbon.positions[i * 6 + 1], ribbon.positions[i * 6 + 2]];
      const b: V3 = [ribbon.positions[i * 6 + 3], ribbon.positions[i * 6 + 4], ribbon.positions[i * 6 + 5]];
      if (i % 3 === 0) threadPoints.push(v3.add(a, v3.scale(v3.sub(b, a), 0.18)));
    }
    const threadArrays = emptyArrays();
    sweepTube(threadArrays, threadPoints, () => width * 0.03, 5, 0);
    const thread = toBufferGeometry(threadArrays);

    const ink = new Color(str(ctx.params.ink, '#f3e6cf'));
    const glow = num(ctx.params.glow, 0.15);
    const lettersMaterial = createSurfaceMaterial({
      shared,
      iu,
      sample: legible(image),
      warp: 0.35,
      uvAspect: s.aspect * squeeze,
      back: 'same',
      glow,
      backlight: 0.12,
      // Matt, so the core's lights do not glint off the letters.
      roughness: 0.8,
      vertexAmplitude: R * 0.3,
      vertexMode: 'wander',
      alphaCut: 0.04,
      soft: true,
    });
    const threadMaterial = new MeshPhysicalNodeMaterial({
      color: ink.clone().multiplyScalar(0.3),
      roughness: 0.75,
      side: DoubleSide,
    });
    threadMaterial.emissiveNode = vec3(ink.r, ink.g, ink.b).mul(glow * 0.25);
    threadMaterial.positionNode = displace(shared, iu, R * 0.3, 'wander');

    return {
      object: group(new Mesh(letters, lettersMaterial), new Mesh(thread, threadMaterial)),
      dispose: disposeAll(letters, thread, lettersMaterial, threadMaterial),
    };
  },
};

const smooth = (edge0: number, edge1: number, x: number) => {
  if (edge0 === edge1) return 1;
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};

// ── Ribbon ─────────────────────────────────────────────────────────────────

/** Ragged, crinkled paper along a strip whose v runs 0..1 across it. */
/** A paper tape printed with a strip of text; `aspect` is the strip's (see warpUV). */
function paperStrip(ctx: StyleContext, image: ImageSource, geometry: BufferGeometry, width: number, crinkle: number, aspect: number) {
  const { shared, iu, R } = ctx;
  const dist = ctx.item.distortion;
  const material = createSurfaceMaterial({
    shared,
    iu,
    sample: legible(image),
    warp: 0.35,
    uvAspect: aspect,
    paper: str(ctx.params.paper, '#e9e0cf'),
    backlight: 0.25,
    roughness: 0.78,
    vertexAmplitude: R * 0.2,
    vertexMode: 'wander',
    mask: (u) => {
      // Ragged edges, more so with distortion.
      const n = mx_fractal_noise_float(vec3(u.x.mul(18), u.y.mul(2), iu.seed), 3, 2.0, 0.5).mul(0.5).add(0.5);
      const bite = n.mul(dist * 0.22 + 0.02);
      return smoothstep(bite, bite.add(0.01), u.y).mul(smoothstep(bite, bite.add(0.01), float(1).sub(u.y)));
    },
    fibre: (u) => {
      const edge = u.y.min(float(1).sub(u.y));
      return smoothstep(float(dist * 0.25 + 0.06), float(dist * 0.2), edge);
    },
  });
  const d = drive(shared, iu);
  material.positionNode = Fn(() => {
    const p = displace(shared, iu, R * 0.2, 'wander').toVar();
    // Crinkles across the paper, which the camera flexes.
    const c = mx_noise_float(vec3(uv().x.mul(60), uv().y.mul(3), iu.seed).add(d.mul(0.6)));
    p.addAssign(normalLocal.mul(abs(c).sub(0.3)).mul(width * crinkle));
    return p;
  })();
  material.normalNode = facetNormal();
  return material;
}

const ribbon: StyleModule = {
  spec: styleSpec('text.ribbon')!,
  rebuildOnDistortion: true,
  source: (ctx) => {
    const s = strip(ctx, str(ctx.params.paper, '#e9e0cf'), str(ctx.params.font, 'serif'));
    return stripSource(s.texture, s.aspect, 1);
  },
  create(ctx, image) {
    const { R } = ctx;
    const s = strip(ctx, str(ctx.params.paper, '#e9e0cf'), str(ctx.params.font, 'serif'));
    const width = num(ctx.params.width, 0.7) * R * ctx.item.placement.scale;
    const sweep = num(ctx.params.sweep, 0.6) * Math.PI * 2;
    const twists = num(ctx.params.twist, 1.5);
    const radius = orbitRadius(ctx);
    const dist = ctx.item.distortion;
    const shake = wobble(mixSeed(ctx.seed, 'ribbon'), R * (0.15 + dist * 0.4));
    const lift = createRng(mixSeed(ctx.seed, 'lift')).range(-0.4, 0.4);
    const n = 400;
    const points: V3[] = [];
    for (let i = 0; i <= n; i++) {
      const a = (i / n - 0.5) * sweep;
      // An arc through the placement direction (local +z), rising as it goes.
      const r = radius * (1 + 0.08 * Math.sin(a * 3.1 + lift * 5));
      points.push(v3.add([Math.sin(a) * r, a * lift * R, Math.cos(a) * r], shake(a * 2)));
    }
    const arrays = buildRibbon(points, {
      facing: 'radial',
      width: () => width,
      twist: (t) => t * twists * Math.PI * 2,
      uLength: width * s.aspect,
    });
    const geometry = ribbonGeometry(arrays);
    const material = paperStrip(ctx, image, geometry, width, 0.05 + dist * 0.12, s.aspect);
    return { object: group(new Mesh(geometry, material)), dispose: disposeAll(geometry, material) };
  },
};

// ── Ticker tape ───────────────────────────────────────────────────────────

/**
 * A tape coiling round the core and out from it, its printed face turned
 * outward (so it reads from outside the coil, like a label on a can). Coils
 * are spaced at least a tape width apart so the lines do not hide each other.
 */
const ticker: StyleModule = {
  spec: styleSpec('text.ticker')!,
  rebuildOnDistortion: true,
  source: (ctx) => {
    const s = strip(ctx, str(ctx.params.paper, '#efe9d8'), 'mono');
    return stripSource(s.texture, s.aspect, 1);
  },
  create(ctx, image) {
    const { R } = ctx;
    const s = strip(ctx, str(ctx.params.paper, '#efe9d8'), 'mono');
    const width = num(ctx.params.width, 0.45) * R * ctx.item.placement.scale;
    const turns = num(ctx.params.turns, 2.2);
    const pitch = width * (1.15 + num(ctx.params.rise, 0.7));
    const dist = ctx.item.distortion;
    const rng = createRng(mixSeed(ctx.seed, 'ticker'));
    const inner = R * 1.6;
    const outer = Math.max(inner + width * 2, orbitRadius(ctx) * 1.1);
    // Kinks: a few places where the tape folds sharply.
    const kinks = Array.from({ length: 1 + Math.round(dist * 4) }, () => ({ at: rng.range(0.2, 0.95), dir: rng.onSphere(), size: rng.range(0.3, 1) }));
    const unspool = wobble(mixSeed(ctx.seed, 'unspool'), R * 0.6 * dist);
    const n = Math.ceil(turns * 260);
    const points: V3[] = [];
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const a = t * turns * Math.PI * 2;
      const r = inner + (outer - inner) * Math.sqrt(t);
      let p: V3 = [Math.cos(a) * r, Math.sin(a) * r, (t - 0.5) * turns * pitch];
      // The free end unspools: the further out, the looser.
      p = v3.add(p, v3.scale(unspool(a), t * t));
      for (const k of kinks) {
        const w = Math.exp(-(((t - k.at) / 0.012) ** 2));
        p = v3.add(p, v3.scale(k.dir, w * k.size * R * 0.3 * dist));
      }
      points.push(p);
    }
    const arrays = buildRibbon(points, {
      facing: 'radial',
      width: () => width,
      twist: (t) => Math.sin(t * 9) * dist * 0.35,
      uLength: width * s.aspect,
    });
    const geometry = ribbonGeometry(arrays);
    const material = paperStrip(ctx, image, geometry, width, 0.02 + dist * 0.04, s.aspect);
    return { object: group(new Mesh(geometry, material)), dispose: disposeAll(geometry, material) };
  },
};

// ── Pages ─────────────────────────────────────────────────────────────────

const PAGE_ASPECT = 1 / 1.3;

const pages: StyleModule = {
  spec: styleSpec('text.pages')!,
  rebuildOnDistortion: false,
  source: (ctx) => {
    const tex = memo(ctx, 'page:0', () =>
      ctx.track(
        textPage(paginate(textOf(ctx), Math.round(num(ctx.params.pages, 6)))[0], {
          font: str(ctx.params.font, 'serif'),
          ink: str(ctx.params.ink, '#20160f'),
          paper: str(ctx.params.paper, '#ebe3d2'),
        }),
      ),
    );
    return textureSource(tex, PAGE_ASPECT);
  },
  create(ctx, image) {
    const { R, shared, iu } = ctx;
    const count = Math.round(num(ctx.params.pages, 6));
    const chunks = paginate(textOf(ctx), count);
    const height = num(ctx.params.size, 2.2) * R * ctx.item.placement.scale;
    const width = height * PAGE_ASPECT;
    const spread = num(ctx.params.spread, 0.4);
    const rng = createRng(mixSeed(ctx.seed, 'pages'));
    const g = new Group();
    const disposables: { dispose(): void }[] = [];
    const d = drive(shared, iu);
    chunks.forEach((chunk, i) => {
      // The first page carries any bleed composite; the rest their own text.
      const own =
        i === 0
          ? image
          : textureSource(
              ctx.track(
                textPage(chunk, {
                  font: str(ctx.params.font, 'serif'),
                  ink: str(ctx.params.ink, '#20160f'),
                  paper: str(ctx.params.paper, '#ebe3d2'),
                }),
              ),
              PAGE_ASPECT,
            );
      const geometry = new PlaneGeometry(width, height, 18, 24);
      const pageSeed = rng.range(0, 50);
      const material = createSurfaceMaterial({
        shared,
        iu,
        sample: own.sample,
        warp: 0.3,
        paper: str(ctx.params.paper, '#ebe3d2'),
        backlight: 0.4,
        roughness: 0.82,
        vertexAmplitude: R * 0.08,
        mask: (u) => {
          // Torn edges: deeper bites with distortion.
          const n = mx_fractal_noise_float(vec3(u.mul(9), iu.seed.add(pageSeed)), 3, 2.0, 0.5).mul(0.5).add(0.5);
          const bite = n.mul(iu.distortion.mul(0.14).add(0.01));
          const edge = u.x.min(float(1).sub(u.x)).min(u.y).min(float(1).sub(u.y));
          return smoothstep(bite, bite.add(0.006), edge);
        },
        fibre: (u) => {
          const edge = u.x.min(float(1).sub(u.x)).min(u.y).min(float(1).sub(u.y));
          return smoothstep(iu.distortion.mul(0.16).add(0.03), iu.distortion.mul(0.1), edge);
        },
      });
      const curl = rng.range(-1, 1);
      material.positionNode = Fn(() => {
        const p = displace(shared, iu, R * 0.08).toVar();
        // Crumpled: ridged noise; curled: a bend across the page.
        const ridge = abs(mx_noise_float(vec3(uv().mul(vec2(3.2, 4.1)), iu.seed.add(pageSeed)).add(d.mul(0.4)))).sub(0.35);
        p.z.addAssign(ridge.mul(iu.distortion).mul(height * 0.08));
        const x = positionLocal.x.div(width);
        p.z.addAssign(x.mul(x).mul(curl * height * 0.18));
        return p;
      })();
      material.normalNode = facetNormal();
      const mesh = new Mesh(geometry, material);
      // Laid out like leaves dropped in a loose spiral: overlapping at the
      // edges, each face turned only a little, so every page can be read.
      const angle = i * 2.39996 + rng.range(-0.3, 0.3);
      const reach = Math.sqrt(i) * height * (0.35 + spread * 0.5);
      mesh.position.set(Math.cos(angle) * reach * 1.15, Math.sin(angle) * reach * 0.8, rng.range(-0.5, 0.5) * spread * R + i * R * 0.03);
      mesh.rotation.set(rng.range(-0.35, 0.35) * spread, rng.range(-0.45, 0.45) * spread, rng.range(-0.3, 0.3) * (0.4 + spread));
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      g.add(mesh);
      disposables.push(geometry, material);
    });
    return { object: g, dispose: disposeAll(...disposables) };
  },
};

export const TEXT_STYLES: StyleModule[] = [knot, ribbon, ticker, pages];
