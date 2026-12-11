/**
 * 3D model styles (glb, gltf, fbx). A loaded model is flattened once: every
 * mesh's transform is baked into a copy of its geometry and the whole is
 * centred and scaled to a unit box, so the styles' shaders can work in one
 * frame (the item's) whatever the model's own hierarchy was. Materials are
 * rebuilt as node materials so the camera uniforms can reach them.
 */
import {
  Box3,
  BufferGeometry,
  Color,
  DoubleSide,
  Group,
  Material,
  Matrix4,
  Mesh,
  MeshPhysicalNodeMaterial,
  type Object3D,
  type Texture,
  Vector3,
} from 'three/webgpu';
import {
  Discard,
  Fn,
  abs,
  atan,
  dot,
  float,
  floor,
  fract,
  frontFacing,
  mix,
  mx_fractal_noise_float,
  normalLocal,
  positionGeometry,
  positionLocal,
  select,
  sin,
  smoothstep,
  texture,
  uv,
  vec3,
  vec4,
} from 'three/tsl';
import { solidSource } from '../media/source';
import { createRng, mixSeed } from '../random';
import type { TSLNode } from '../render/uniforms';
import { displace, drive, pullOnly } from '../tsl/surface';
import { styleSpec } from './specs';
import { type StyleContext, type StyleModule, num, orbitRadius, str } from './types';

interface FlatPart {
  geometry: BufferGeometry;
  source: Material;
}

const flattened = new WeakMap<Object3D, FlatPart[]>();

/** Bake a model into parts in a unit box centred on the origin (cached per model). */
export function flattenModel(scene: Object3D): FlatPart[] {
  const cached = flattened.get(scene);
  if (cached) return cached;
  scene.updateMatrixWorld(true);
  const rootInverse = new Matrix4().copy(scene.matrixWorld).invert();
  const parts: FlatPart[] = [];
  scene.traverse((o) => {
    const mesh = o as Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const g = mesh.geometry.clone();
    g.applyMatrix4(new Matrix4().multiplyMatrices(rootInverse, mesh.matrixWorld));
    if (!g.getAttribute('normal')) g.computeVertexNormals();
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    if (materials.length > 1 && g.groups.length) {
      for (const group of g.groups) {
        const sub = g.clone();
        sub.clearGroups();
        sub.setDrawRange(group.start, group.count);
        parts.push({ geometry: sub, source: materials[group.materialIndex ?? 0] ?? materials[0] });
      }
    } else {
      parts.push({ geometry: g, source: materials[0] });
    }
  });
  const box = new Box3();
  for (const p of parts) {
    p.geometry.computeBoundingBox();
    box.union(p.geometry.boundingBox!);
  }
  const size = box.getSize(new Vector3());
  const centre = box.getCenter(new Vector3());
  const s = 1 / Math.max(size.x, size.y, size.z, 1e-6);
  const fit = new Matrix4().makeScale(s, s, s).multiply(new Matrix4().makeTranslation(-centre.x, -centre.y, -centre.z));
  for (const p of parts) {
    p.geometry.applyMatrix4(fit);
    p.geometry.computeBoundingSphere();
  }
  flattened.set(scene, parts);
  return parts;
}

type AnyMaterial = Material & {
  color?: Color;
  map?: Texture | null;
  normalMap?: Texture | null;
  roughness?: number;
  roughnessMap?: Texture | null;
  metalness?: number;
  metalnessMap?: Texture | null;
  emissive?: Color;
  emissiveMap?: Texture | null;
  emissiveIntensity?: number;
  shininess?: number;
  vertexColors?: boolean;
  alphaTest?: number;
};

/** A node material carrying over what matters from a loaded material. */
function convert(source: Material, surface: string): MeshPhysicalNodeMaterial {
  const s = source as AnyMaterial;
  const m = new MeshPhysicalNodeMaterial({ side: DoubleSide });
  if (s.color) m.color.copy(s.color);
  m.map = s.map ?? null;
  m.normalMap = s.normalMap ?? null;
  m.roughnessMap = s.roughnessMap ?? null;
  m.metalnessMap = s.metalnessMap ?? null;
  m.emissiveMap = s.emissiveMap ?? null;
  if (s.emissive) m.emissive.copy(s.emissive);
  m.emissiveIntensity = s.emissiveIntensity ?? 1;
  m.vertexColors = !!s.vertexColors;
  m.transparent = s.transparent;
  m.opacity = s.opacity;
  m.alphaTest = s.alphaTest ?? 0;
  // Phong (FBX) has shininess, not roughness.
  m.roughness = s.roughness ?? (s.shininess !== undefined ? Math.sqrt(2 / (s.shininess + 2)) : 0.6);
  m.metalness = s.metalness ?? 0;
  if (surface === 'clay') {
    m.map = null;
    m.color.set('#b8aa98');
    m.roughness = 0.95;
    m.metalness = 0;
    m.normalMap = null;
  } else if (surface === 'chrome') {
    m.map = null;
    m.color.set('#e8e6e2');
    m.roughness = 0.06;
    m.metalness = 1;
  } else if (surface === 'glass') {
    m.map = null;
    m.color.set('#f2f6f5');
    m.roughness = 0.04;
    m.metalness = 0;
    m.transmission = 1;
    m.thickness = 0.4;
    m.ior = 1.5;
    m.side = DoubleSide;
  }
  return m;
}

/** The material's base colour as a node (colour × map), for styles that recolour. */
function baseColor(m: MeshPhysicalNodeMaterial): TSLNode {
  const c = vec3(m.color.r, m.color.g, m.color.b);
  return m.map ? texture(m.map, uv()).rgb.mul(c) : c;
}

function modelOf(ctx: StyleContext): FlatPart[] {
  if (ctx.media.kind !== 'model') throw new Error('model styles need a model');
  return flattenModel(ctx.media.scene);
}

/** Models cannot be sampled as an image yet; they bleed as their average colour. */
function modelSource(ctx: StyleContext) {
  const parts = modelOf(ctx);
  const c = new Color(0, 0, 0);
  for (const p of parts) c.add((p.source as AnyMaterial).color ?? new Color(0.6, 0.6, 0.6));
  c.multiplyScalar(1 / Math.max(1, parts.length));
  return solidSource(c.r, c.g, c.b);
}

/** Build the model's meshes with converted materials, `prepare` adding the style's nodes. */
function buildModel(
  ctx: StyleContext,
  surface: string,
  prepare: (m: MeshPhysicalNodeMaterial) => void,
): { group: Group; materials: MeshPhysicalNodeMaterial[] } {
  const group = new Group();
  const materials: MeshPhysicalNodeMaterial[] = [];
  for (const part of modelOf(ctx)) {
    const m = convert(part.source, surface);
    prepare(m);
    materials.push(m);
    const mesh = new Mesh(part.geometry, m);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  }
  return { group, materials };
}

/** Core light on the inside of a model, where its surface is open. */
const innerGlow = (ctx: StyleContext) => vec3(ctx.shared.coreColor).mul(ctx.shared.coreIntensity.mul(0.05));

// ── Repeated ─────────────────────────────────────────────────────────────

const repeat: StyleModule = {
  spec: styleSpec('model.repeat')!,
  anchor: 'core',
  rebuildOnDistortion: true,
  source: modelSource,
  create(ctx) {
    const { R, shared, iu } = ctx;
    const dist = ctx.item.distortion;
    const copies = Math.round(num(ctx.params.copies, 9));
    const arrangement = str(ctx.params.arrangement, 'ring');
    const falloff = num(ctx.params.falloff, 0.4);
    const radius = orbitRadius(ctx);
    const size = R * 1.15 * ctx.item.placement.scale;
    const { group: template, materials } = buildModel(ctx, 'original', (m) => {
      m.positionNode = displace(shared, iu, 0.12);
    });
    const rng = createRng(mixSeed(ctx.seed, 'copies'));
    const root = new Group();
    for (let k = 0; k < copies; k++) {
      const copy = k === 0 ? template : template.clone();
      const t = k / copies;
      let pos: Vector3;
      if (arrangement === 'helix') {
        const a = t * Math.PI * 3;
        pos = new Vector3(Math.cos(a) * radius, Math.sin(a) * radius, (t - 0.5) * radius * 1.4);
      } else if (arrangement === 'scatter') {
        const [x, y, z] = rng.onSphere();
        pos = new Vector3(x, y, z).multiplyScalar(radius * rng.range(0.8, 1.35));
      } else {
        const a = t * Math.PI * 2;
        pos = new Vector3(Math.cos(a) * radius, Math.sin(a) * radius, 0);
      }
      copy.position.copy(pos);
      copy.lookAt(pos.clone().multiplyScalar(2));
      copy.rotateZ(rng.range(-Math.PI, Math.PI) * dist);
      copy.rotateX(rng.range(-0.8, 0.8) * dist);
      const s = size * (1 - falloff * t * 0.85) * (1 + rng.range(-0.45, 0.45) * dist);
      copy.scale.setScalar(s);
      root.add(copy);
    }
    return { object: root, dispose: () => materials.forEach((m) => m.dispose()) };
  },
};

// ── Distorted ────────────────────────────────────────────────────────────

const distort: StyleModule = {
  spec: styleSpec('model.distort')!,
  anchor: 'item',
  rebuildOnDistortion: false,
  source: modelSource,
  create(ctx) {
    const { R, shared, iu } = ctx;
    const stretch = num(ctx.params.stretch, 0.4);
    const melt = num(ctx.params.melt, 0.3);
    const freq = num(ctx.params.scale, 2);
    const surface = str(ctx.params.surface, 'original');
    const size = R * 1.9 * ctx.item.placement.scale;
    const d = drive(shared, iu);
    const { group, materials } = buildModel(ctx, surface, (m) => {
      m.positionNode = Fn(() => {
        // In the unit box; the item faces outward, so the core is toward −z.
        const p = positionLocal.toVar();
        const towardCore = smoothstep(0.5, -0.5, p.z);
        const t2 = towardCore.mul(towardCore);
        p.z.subAssign(t2.mul(stretch * 1.2).mul(iu.distortion.add(0.4)));
        p.xy.mulAssign(float(1).sub(t2.mul(stretch * 0.55)));
        const n = mx_fractal_noise_float(vec3(p.mul(freq)).add(iu.seed).add(d.mul(0.8)), 3, 2.0, 0.5);
        // Melt: drips toward the core.
        p.z.subAssign(smoothstep(-0.1, 0.6, n).mul(melt * 0.45).mul(iu.distortion.add(0.2)).mul(towardCore.add(0.3)));
        p.addAssign(normalLocal.mul(n).mul(iu.distortion).mul(0.12));
        return pullOnly(shared, p);
      })();
    });
    group.scale.setScalar(size);
    return { object: group, dispose: () => materials.forEach((m) => m.dispose()) };
  },
};

// ── Inverted ─────────────────────────────────────────────────────────────

const invert: StyleModule = {
  spec: styleSpec('model.invert')!,
  anchor: 'item',
  rebuildOnDistortion: false,
  source: modelSource,
  create(ctx) {
    const { R, shared, iu } = ctx;
    const negative = num(ctx.params.negative, 0.7);
    const hollow = num(ctx.params.hollow, 0.6);
    const mirror = str(ctx.params.mirror, 'x');
    const size = R * 1.9 * ctx.item.placement.scale;
    const d = drive(shared, iu);
    const glow = innerGlow(ctx);
    const { group, materials } = buildModel(ctx, 'original', (m) => {
      const base = baseColor(m);
      const inverted = mix(base, float(1).sub(base), negative);
      m.colorNode = Fn(() => {
        // Holes open in the outer surface, revealing the inside.
        const n = mx_fractal_noise_float(positionGeometry.mul(3.2).add(iu.seed).add(d.mul(0.7)), 3, 2.0, 0.5).mul(0.5).add(0.5);
        Discard(frontFacing.and(n.lessThan(iu.distortion.mul(hollow).mul(0.85))));
        const c: TSLNode = select(frontFacing, inverted, inverted.mul(0.25));
        return vec4(c, 1);
      })();
      m.emissiveNode = select(frontFacing, vec3(0), glow.mul(float(1).sub(base).mul(0.6).add(0.4)));
      m.positionNode = displace(shared, iu, 0.08);
      m.map = null;
    });
    const sx = mirror.includes('x') || mirror === 'xyz' ? -1 : 1;
    const sy = mirror.includes('y') || mirror === 'xyz' ? -1 : 1;
    const sz = mirror.includes('z') || mirror === 'xyz' ? -1 : 1;
    group.scale.set(size * sx, size * sy, size * sz);
    return { object: group, dispose: () => materials.forEach((m) => m.dispose()) };
  },
};

// ── Shattered ────────────────────────────────────────────────────────────

const shatter: StyleModule = {
  spec: styleSpec('model.shatter')!,
  anchor: 'item',
  rebuildOnDistortion: false,
  source: modelSource,
  create(ctx) {
    const { R, shared, iu } = ctx;
    const slices = Math.round(num(ctx.params.slices, 7));
    const radial = str(ctx.params.axis, 'planar') === 'radial';
    const gap = num(ctx.params.gap, 0.35);
    const size = R * 1.9 * ctx.item.placement.scale;
    const [ax, ay, az] = createRng(mixSeed(ctx.seed, 'cut')).onSphere();
    const axis = vec3(ax, ay, az);
    const d = drive(shared, iu);
    const glow = innerGlow(ctx);
    // Which slice a point of the unit-box model is in, and where in it (0..1).
    const coordOf = (p: TSLNode) =>
      radial ? atan(p.y, p.x).div(Math.PI * 2).add(0.5) : dot(p, axis).add(0.5);
    const hash = (x: TSLNode) => fract(sin(x.mul(91.7).add(17.3)).mul(43758.5453));
    const { group, materials } = buildModel(ctx, 'original', (m) => {
      m.positionNode = Fn(() => {
        const p = positionLocal.toVar();
        const slice = floor(coordOf(positionGeometry).mul(slices));
        const centred = slice.sub((slices - 1) / 2);
        const away = radial ? vec3(p.xy.normalize(), 0) : axis;
        const drift = iu.distortion.mul(gap).mul(0.35);
        p.addAssign(away.mul(centred.mul(radial ? 0 : 1).add(radial ? 1 : 0)).mul(drift));
        // Each slice also slides and turns with the camera.
        const r = hash(slice.add(iu.seed));
        p.addAssign(vec3(sin(d.x.mul(2).add(r.mul(6.28))), sin(d.y.mul(2).add(r.mul(4.1))), sin(d.z.mul(2).add(r.mul(2.3)))).mul(drift.mul(0.4)));
        return pullOnly(shared, p);
      })();
      m.colorNode = Fn(() => {
        const f = fract(coordOf(positionGeometry).mul(slices));
        const cut = gap * 0.06;
        Discard(abs(f.sub(0.5)).greaterThan(0.5 - cut).and(iu.distortion.greaterThan(0.02)));
        const base = baseColor(m);
        const c: TSLNode = select(frontFacing, base, base.mul(0.2));
        return vec4(c, 1);
      })();
      m.emissiveNode = select(frontFacing, vec3(0), glow);
    });
    group.scale.setScalar(size);
    return { object: group, dispose: () => materials.forEach((m) => m.dispose()) };
  },
};

export const MODEL_STYLES: StyleModule[] = [repeat, distort, invert, shatter];
