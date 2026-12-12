/**
 * The flat view: every surface drawn unlit, in its own color, with a cheap
 * shade from how squarely it faces the camera so forms still read. No lights,
 * shadows, reflections, transmission or post-processing, and no motion of
 * the shard's own, so editing stays quick on modest hardware.
 *
 * A flat material reuses the full material's color and vertex nodes, so an
 * item has the same shape, image, tears and pixelation in both views; only
 * the lighting differs.
 */
import { type Material, MeshBasicNodeMaterial, type Mesh, type Object3D } from 'three/webgpu';
import { Fn, abs, float, mix, normalView, positionViewDirection, saturate, dot, vec3, vec4 } from 'three/tsl';
import type { TSLNode } from './uniforms';

type AnyMaterial = Material & {
  isNodeMaterial?: boolean;
  colorNode?: TSLNode | null;
  positionNode?: TSLNode | null;
  opacityNode?: TSLNode | null;
  emissiveNode?: TSLNode | null;
  color?: { r: number; g: number; b: number };
  map?: unknown;
  alphaToCoverage?: boolean;
};

const flatOf = new WeakMap<Material, Material>();

/** The flat counterpart of a material (made once, then reused). */
export function flatMaterial(source: Material): Material {
  const cached = flatOf.get(source);
  if (cached) return cached;
  const s = source as AnyMaterial;
  const m = new MeshBasicNodeMaterial();
  m.name = `${source.name || source.type}:flat`;
  m.side = s.side;
  m.transparent = s.transparent;
  m.depthWrite = s.depthWrite;
  m.depthTest = s.depthTest;
  m.blending = s.blending;
  m.alphaTest = s.alphaTest;
  m.opacity = s.opacity;
  m.alphaToCoverage = !!s.alphaToCoverage;
  m.toneMapped = false;
  // Facing ratio: 0.55 edge-on, 1 face-on. Not lighting, just enough to read form.
  const facing = saturate(abs(dot(normalView, positionViewDirection)));
  const shade = mix(float(0.55), float(1), facing);
  let base: TSLNode;
  // A material can say what it looks like flat (a screen, black when unlit, shows its picture).
  const flatColor = (source.userData as { flatColor?: TSLNode }).flatColor;
  if (flatColor) {
    base = vec4(flatColor, 1);
  } else if (s.isNodeMaterial && s.colorNode) {
    base = vec4(s.colorNode);
  } else {
    const c = s.color ?? { r: 0.8, g: 0.8, b: 0.8 };
    if (s.map) m.map = s.map as MeshBasicNodeMaterial['map'];
    base = vec4(c.r, c.g, c.b, 1);
  }
  // Surfaces that show themselves by glowing (sound shapes) keep a little of it.
  const glow: TSLNode = !flatColor && s.isNodeMaterial && s.emissiveNode ? vec3(s.emissiveNode).mul(0.25) : vec3(0);
  m.colorNode = Fn(() => {
    const c = base.toVar();
    return vec4(c.rgb.mul(shade).add(glow).min(vec3(1.5)), c.a);
  })();
  if (s.isNodeMaterial && s.positionNode) m.positionNode = s.positionNode;
  if (s.isNodeMaterial && s.opacityNode) m.opacityNode = s.opacityNode;
  flatOf.set(source, m);
  source.addEventListener('dispose', () => {
    m.dispose();
    flatOf.delete(source);
  });
  return m;
}

/** Every mesh under `root` whose material can be swapped. */
export function meshesOf(root: Object3D): Mesh[] {
  const out: Mesh[] = [];
  root.traverse((o) => {
    const mesh = o as Mesh;
    if (mesh.isMesh && mesh.material && !Array.isArray(mesh.material)) out.push(mesh);
  });
  return out;
}

/**
 * Put every mesh under `root` into the flat or the full view. The full
 * material is kept on the mesh (`userData.fullMaterial`) while flat.
 */
export function applyView(root: Object3D, flat: boolean): void {
  for (const mesh of meshesOf(root)) {
    const full = (mesh.userData.fullMaterial as Material | undefined) ?? (mesh.material as Material);
    if (flat) {
      mesh.userData.fullMaterial = full;
      mesh.material = flatMaterial(full);
    } else {
      mesh.material = full;
      delete mesh.userData.fullMaterial;
    }
  }
}
