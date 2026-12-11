/**
 * The shard's own body, independent of any media: the glowing empty core, the
 * thorns that grow from it and skewer the items, the threads that tie things
 * together, and the dust the core lights.
 */
import {
  AdditiveBlending,
  BackSide,
  BufferAttribute,
  BufferGeometry,
  Color,
  Group,
  InstancedBufferAttribute,
  Mesh,
  MeshBasicNodeMaterial,
  MeshPhysicalNodeMaterial,
  PointLight,
  SphereGeometry,
  Sprite,
  SpriteNodeMaterial,
} from 'three/webgpu';
import {
  attribute,
  bumpMap,
  dot,
  exp,
  float,
  instancedBufferAttribute,
  length,
  mix,
  mx_fractal_noise_float,
  mx_noise_float,
  normalLocal,
  normalView,
  positionLocal,
  positionViewDirection,
  pow,
  saturate,
  smoothstep,
  uniform,
  uv,
  vec3,
  vec4,
} from 'three/tsl';
import { type MeshArrays, buildDust, buildStrands, buildThorns, type StrandEnd, type ThornTarget, type V3 } from '../geometry/tubes';
import type { Recipe } from '../recipe/schema';
import type { ShardUniforms, TSLNode } from './uniforms';

export function toBufferGeometry(a: MeshArrays): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(a.positions), 3));
  g.setAttribute('normal', new BufferAttribute(new Float32Array(a.normals), 3));
  g.setAttribute('uv', new BufferAttribute(new Float32Array(a.uvs), 2));
  g.setAttribute('extra', new BufferAttribute(new Float32Array(a.extra), 2));
  const count = a.positions.length / 3;
  g.setIndex(count > 65535 ? new BufferAttribute(new Uint32Array(a.indices), 1) : new BufferAttribute(new Uint16Array(a.indices), 1));
  g.computeBoundingSphere();
  return g;
}

export class ShardStructure {
  readonly group = new Group();
  readonly light: PointLight;
  private thorns: Mesh | null = null;
  private strands: Mesh | null = null;
  private dust: Sprite | null = null;
  private readonly voidMesh: Mesh;
  private readonly corona: Mesh;
  private readonly halo: Sprite;
  private readonly thornMaterial: MeshPhysicalNodeMaterial;
  private readonly strandMaterial: MeshPhysicalNodeMaterial;
  private readonly dustMaterial: SpriteNodeMaterial;
  private readonly thornColor: TSLNode = uniform(new Color('#1a1412'));
  private readonly voidAmount = uniform(0.8);
  private readonly haze = uniform(0.2);
  private lastStructureKey = '';
  private lastDustKey = '';

  constructor(private readonly shared: ShardUniforms) {
    this.group.name = 'shard-structure';

    // ── the core ─────────────────────────────────────────────────────────
    // A black occluder: the empty centre.
    const voidMat = new MeshBasicNodeMaterial({ color: 0x000000 });
    this.voidMesh = new Mesh(new SphereGeometry(1, 64, 48), voidMat);
    this.voidMesh.name = 'core-void';
    this.voidMesh.castShadow = false;
    this.group.add(this.voidMesh);

    // The corona: light pouring off the rim of the void, with filaments the
    // camera pushes around.
    const corona = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: AdditiveBlending, side: BackSide });
    const fres = float(1).sub(saturate(dot(normalView, positionViewDirection).abs()));
    const filaments = mx_fractal_noise_float(normalLocal.mul(3.2).add(shared.phase.xyz.mul(0.8)), 4, 2.0, 0.55)
      .mul(0.5)
      .add(0.75);
    const rim = pow(fres, 2.2).mul(filaments);
    const fill = float(1).sub(this.voidAmount).mul(0.35);
    corona.colorNode = vec4(vec3(shared.coreColor).mul(shared.coreIntensity).mul(rim.add(fill)).mul(0.22), 1);
    this.corona = new Mesh(new SphereGeometry(1, 96, 64), corona);
    this.corona.name = 'core-corona';
    this.corona.castShadow = false;
    this.corona.renderOrder = 2;
    this.group.add(this.corona);

    // Haze: the glow scattered in the air around the core.
    const halo = new SpriteNodeMaterial({ transparent: true, depthWrite: false, blending: AdditiveBlending });
    const r = length(uv().sub(0.5)).mul(2);
    // Scattered light falls off fast and is gone before the sprite's edge.
    const scatter = exp(r.mul(-7.5)).sub(exp(-7.5)).max(0).mul(this.haze.mul(0.9).add(0.1));
    halo.colorNode = vec4(vec3(shared.coreColor).mul(shared.coreIntensity).mul(scatter).mul(0.035), 1);
    this.halo = new Sprite(halo);
    this.halo.name = 'core-haze';
    this.halo.renderOrder = 3;
    this.group.add(this.halo);

    this.light = new PointLight(0xffffff, 10, 0, 2);
    this.light.castShadow = true;
    this.light.shadow.mapSize.set(1024, 1024);
    this.light.shadow.bias = -0.002;
    this.light.shadow.normalBias = 0.02;
    this.group.add(this.light);

    // ── thorns ───────────────────────────────────────────────────────────
    const t = attribute('extra', 'vec2').x;
    const tm = new MeshPhysicalNodeMaterial({ roughness: 0.3, clearcoat: 0.55, clearcoatRoughness: 0.25, sheen: 0.4, sheenRoughness: 0.6 });
    const grain = mx_fractal_noise_float(positionLocal.mul(38), 3, 2.0, 0.5);
    tm.colorNode = mix(vec3(this.thornColor), vec3(this.thornColor).mul(2.8).add(vec3(0.09, 0.06, 0.04)), pow(t, 2.5)).mul(
      grain.mul(0.18).add(0.92),
    );
    tm.normalNode = bumpMap(mx_noise_float(positionLocal.mul(vec3(60, 60, 60))).mul(0.5).add(grain.mul(0.5)), float(0.6));
    // The thorns shift with the camera too: tips more than roots.
    const sway = mx_fractal_noise_float(positionLocal.mul(0.9).add(shared.phase.xyz.mul(0.65)), 2, 2.0, 0.5);
    tm.positionNode = positionLocal.add(normalLocal.mul(0.012).mul(t)).add(
      vec3(sway, sway.mul(0.7), sway.mul(-0.6)).mul(pow(t, 2)).mul(shared.coreRadius.mul(0.35)).mul(shared.sensitivity),
    );
    // Embers where the thorns meet the core.
    tm.emissiveNode = vec3(shared.coreColor).mul(shared.coreIntensity).mul(pow(float(1).sub(t), 10)).mul(0.08);
    this.thornMaterial = tm;

    const sm = new MeshPhysicalNodeMaterial({ roughness: 0.55, sheen: 1, sheenRoughness: 0.4, color: new Color('#d8c7ae') });
    sm.emissiveNode = vec3(shared.coreColor).mul(0.08);
    this.strandMaterial = sm;

    // ── dust ─────────────────────────────────────────────────────────────
    this.dustMaterial = new SpriteNodeMaterial({ transparent: true, depthWrite: false, blending: AdditiveBlending });
  }

  /** Rebuild what changed. Items' positions decide where skewering thorns and strands go. */
  update(recipe: Recipe, items: StrandEnd[], links: { a: V3; b: V3; key: string }[]): void {
    const R = recipe.core.radius;
    this.voidMesh.scale.setScalar(R * (0.35 + 0.55 * recipe.core.void));
    this.corona.scale.setScalar(R);
    this.halo.scale.setScalar(R * 11);
    this.voidAmount.value = recipe.core.void;
    this.haze.value = recipe.atmosphere.haze;
    this.light.color.set(recipe.core.color);
    this.light.intensity = recipe.core.intensity * 1.1;
    this.light.shadow.camera.near = R * 0.5;
    this.light.shadow.camera.far = R * 40;
    (this.thornColor.value as Color).set(recipe.thorns.color);
    this.thornMaterial.roughness = recipe.thorns.roughness;

    const key = JSON.stringify([recipe.seed, recipe.core.radius, recipe.thorns, items, links]);
    if (key !== this.lastStructureKey) {
      this.lastStructureKey = key;
      const targets: ThornTarget[] = items;
      this.replace('thorns', new Mesh(toBufferGeometry(buildThorns(recipe, targets)), this.thornMaterial));
      this.replace('strands', new Mesh(toBufferGeometry(buildStrands(recipe, items, links)), this.strandMaterial));
    }
    const dustKey = JSON.stringify([recipe.seed, recipe.core.radius, recipe.atmosphere.dust]);
    if (dustKey !== this.lastDustKey) {
      this.lastDustKey = dustKey;
      this.rebuildDust(recipe);
    }
  }

  private replace(which: 'thorns' | 'strands', mesh: Mesh): void {
    const old = this[which];
    if (old) {
      this.group.remove(old);
      old.geometry.dispose();
    }
    mesh.name = which;
    mesh.castShadow = which === 'thorns';
    mesh.receiveShadow = true;
    this[which] = mesh;
    this.group.add(mesh);
  }

  private rebuildDust(recipe: Recipe): void {
    if (this.dust) {
      this.group.remove(this.dust);
    }
    const data = buildDust(recipe);
    const count = data.length / 4;
    if (count === 0) {
      this.dust = null;
      return;
    }
    const attr: TSLNode = instancedBufferAttribute(new InstancedBufferAttribute(data, 4));
    const R = recipe.core.radius;
    const m = this.dustMaterial;
    m.positionNode = attr.xyz;
    const dist = length(attr.xyz);
    const lit = pow(float(R * 2.2).div(dist), 1.6);
    // Motes catch the light as the camera moves past them.
    const glint = smoothstep(0.35, 0.95, mx_noise_float(attr.xyz.mul(3.1).add(this.shared.phase.xyz.mul(1.3))).mul(0.5).add(0.5));
    const round = smoothstep(0.5, 0.15, length(uv().sub(0.5)));
    m.colorNode = vec4(vec3(this.shared.coreColor).mul(lit).mul(glint.mul(0.9).add(0.1)).mul(round).mul(attr.w.mul(0.6).add(0.4)).mul(0.9), 1);
    m.scaleNode = float(R * 0.03).mul(attr.w.mul(0.7).add(0.3));
    m.needsUpdate = true;
    const sprite = new Sprite(m);
    sprite.count = count;
    sprite.frustumCulled = false;
    sprite.name = 'dust';
    sprite.renderOrder = 4;
    this.dust = sprite;
    this.group.add(sprite);
  }

  dispose(): void {
    this.thorns?.geometry.dispose();
    this.strands?.geometry.dispose();
    this.thornMaterial.dispose();
    this.strandMaterial.dispose();
    this.dustMaterial.dispose();
  }
}

