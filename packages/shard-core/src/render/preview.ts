/**
 * A turntable for one 3D model, for the editor's library viewer: the model
 * framed in the middle, lit from above and in front, turning slowly until it
 * is dragged. It has its own small renderer and leaves the shard's alone.
 */
import { Box3, Color, DirectionalLight, HemisphereLight, type Material, type Mesh, type Object3D, PerspectiveCamera, Scene, Sphere, Vector3, WebGPURenderer } from 'three/webgpu';
import { loadModel } from '../media/loader';
import { OrbitControls } from './orbit';

export class ModelPreview {
  private readonly renderer: WebGPURenderer;
  private readonly scene = new Scene();
  private readonly camera = new PerspectiveCamera(35, 1, 0.01, 1000);
  private readonly controls: OrbitControls;
  private readonly observer: ResizeObserver;
  private model: Object3D | null = null;
  private last = 0;
  private idle = 0;
  private disposed = false;

  /** Load a model (`name` gives its format by extension) and start showing it on `canvas`. */
  static async create(canvas: HTMLCanvasElement, src: string, name: string): Promise<ModelPreview> {
    const preview = new ModelPreview(canvas);
    await preview.renderer.init();
    try {
      const { scene } = await loadModel(src, { path: name, name, meta: {} });
      if (preview.disposed) disposeTree(scene);
      else preview.show(scene);
    } catch (e) {
      preview.dispose();
      throw e;
    }
    return preview;
  }

  private constructor(private readonly canvas: HTMLCanvasElement) {
    this.renderer = new WebGPURenderer({ canvas, antialias: true, alpha: true });
    this.renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    this.scene.background = null;
    this.scene.add(new HemisphereLight(new Color('#f2ece2'), new Color('#2a2622'), 1.6));
    const key = new DirectionalLight(new Color('#fff6ea'), 2.2);
    key.position.set(2, 3, 4);
    this.scene.add(key);
    const rim = new DirectionalLight(new Color('#9fb4ff'), 0.8);
    rim.position.set(-3, 1, -3);
    this.scene.add(rim);
    this.controls = new OrbitControls(canvas);
    this.controls.setPose({ azimuth: 0.6, elevation: 0.25, distance: 3 });
    this.observer = new ResizeObserver(() => this.resize());
    this.observer.observe(canvas);
    this.resize();
    this.renderer.setAnimationLoop((now: number) => this.frame(now));
  }

  private show(object: Object3D): void {
    const sphere = new Box3().setFromObject(object).getBoundingSphere(new Sphere());
    const k = 1 / (sphere.radius > 0 ? sphere.radius : 1);
    // Centre it and scale it to a unit sphere, so every model frames alike.
    object.position.sub(sphere.center).multiplyScalar(k);
    object.scale.multiplyScalar(k);
    this.model = object;
    this.scene.add(object);
    const fit = 1 / Math.sin((this.camera.fov * Math.PI) / 360);
    this.controls.setLimits({ minDistance: fit * 0.35, maxDistance: fit * 4, inertia: 0.5 });
    this.controls.setPose({ azimuth: 0.6, elevation: 0.25, distance: fit * 1.15 });
  }

  private resize(): void {
    const w = Math.max(1, this.canvas.clientWidth);
    const h = Math.max(1, this.canvas.clientHeight);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  private frame(now: number): void {
    const dt = this.last ? Math.min(0.1, (now - this.last) / 1000) : 0;
    this.last = now;
    const touched = this.controls.update(dt) || this.controls.active;
    // Turn slowly on its own, until someone turns it; start again after a rest.
    this.idle = touched ? 0 : this.idle + dt;
    if (this.model && this.idle > 2) this.controls.pose.azimuth += dt * 0.35 * Math.min(1, this.idle - 2);
    const p = this.controls.pose;
    this.camera.position.set(
      p.distance * Math.cos(p.elevation) * Math.sin(p.azimuth),
      p.distance * Math.sin(p.elevation),
      p.distance * Math.cos(p.elevation) * Math.cos(p.azimuth),
    );
    this.camera.near = p.distance / 100;
    this.camera.far = p.distance * 10;
    this.camera.updateProjectionMatrix();
    this.camera.lookAt(new Vector3());
    this.renderer.render(this.scene, this.camera);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.renderer.setAnimationLoop(null);
    this.observer.disconnect();
    this.controls.dispose();
    if (this.model) disposeTree(this.model);
    this.renderer.dispose();
  }
}

function disposeTree(root: Object3D): void {
  root.traverse((o) => {
    const mesh = o as Mesh;
    mesh.geometry?.dispose?.();
    const m = mesh.material as Material | Material[] | undefined;
    for (const mat of Array.isArray(m) ? m : m ? [m] : []) mat.dispose();
  });
}
