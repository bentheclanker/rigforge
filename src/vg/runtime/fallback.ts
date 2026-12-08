// WebGL fallback when WebGPU is unavailable: plain discrete LOD. Each asset is cut into 4 fixed DAG
// cuts by absolute error (each cut is watertight, see select.ts), drawn as THREE.InstancedMesh buckets
// with per-instance LOD choice and frustum culling on the CPU. No streaming, occlusion or SW raster.
import * as THREE from "three";
import { MeshoptDecoder } from "../build/meshopt";
import { C, CLUSTER_WORDS, MAX_ERROR, VGTables, decodePage, octDecode, pageTriangleBases } from "../format";
import type { PageReader } from "./streaming";
import type { VGCamera, VGFrameStats, VGInstance, VGSettings } from "./renderer";
import { reversedInfiniteProjection } from "./renderer";

interface FallbackAsset {
  tables: VGTables;
  name: string;
  cuts: { error: number; mesh: THREE.InstancedMesh; tris: number }[];
  sphere: THREE.Sphere;
}

const FINEST_BUDGET = 1_000_000;

export class VGFallback {
  readonly kind = "webgl-fallback";
  renderer: THREE.WebGLRenderer;
  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(50, 1, 0.01, 1e7);
  assets: FallbackAsset[] = [];
  instances: VGInstance[] = [];
  settings: VGSettings = { debugView: 0, threshold: 1, occlusion: false, frustum: true, softwareRaster: false, swMaxClusterPx: 0, lod: true, freeze: false, streaming: false };
  lastStats: VGFrameStats | null = null;
  adapterInfo = "WebGL (fallback: WebGPU unavailable)";
  private frame = 0;
  private material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, metalness: 0 });
  private lodMaterials = [0xf24033, 0xfa9926, 0xf2e633, 0x73d940].map((c) => new THREE.MeshStandardMaterial({ color: c, roughness: 0.8 }));

  constructor(public canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
    this.renderer.setClearColor(0x1d1f24);
    this.scene.add(new THREE.HemisphereLight(0xc0c8d8, 0x302820, 1.2));
    const d = new THREE.DirectionalLight(0xffffff, 1.6);
    d.position.set(0.45, 0.8, 0.35);
    this.scene.add(d);
  }

  /** Builds 4 cuts with triangle counts ~ budget, /4, /16, /64 (all pages are read once). */
  async addAsset(tables: VGTables, reader: PageReader, name = "asset") {
    await MeshoptDecoder.ready;
    const t = tables;
    const n = t.header.clusterCount;
    const tri = (c: number) => t.clusters[c * CLUSTER_WORDS + C.counts] >>> 16;
    const cutTris = (e: number) => {
      let s = 0;
      for (let c = 0; c < n; c++) {
        const o = c * CLUSTER_WORDS;
        if (t.clustersF[o + C.lodError] <= e && e < t.clustersF[o + C.parentError]) s += tri(c);
      }
      return s;
    };
    const errs = Array.from({ length: n }, (_, c) => t.clustersF[c * CLUSTER_WORDS + C.lodError]).sort((a, b) => a - b);
    const findError = (target: number) => {
      let lo = 0, hi = errs.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (cutTris(errs[mid]) > target) lo = mid + 1; else hi = mid;
      }
      return errs[lo];
    };
    const full = cutTris(0);
    const targets = [Math.min(full, FINEST_BUDGET)];
    for (let k = 1; k < 4; k++) targets.push(Math.max(targets[0] / 4 ** k, 1));
    const cutErrors = targets.map((x, i) => (i === 0 && x >= full ? 0 : findError(x)));
    // which pages do we need?
    const need = new Set<number>();
    for (let c = 0; c < n; c++) {
      const o = c * CLUSTER_WORDS;
      if (cutErrors.some((e) => t.clustersF[o + C.lodError] <= e && e < t.clustersF[o + C.parentError])) need.add(t.clusters[o + C.ownPage]);
    }
    const bases = pageTriangleBases(t);
    const pages = new Map<number, ReturnType<typeof decodePage>>();
    await Promise.all([...need].map(async (p) => {
      const e = t.pages[p];
      const bytes = await reader(e.fileOffset, e.vertexBytes + e.indexBytes);
      const b = bases.get(p)!;
      pages.set(p, decodePage(MeshoptDecoder, e, bytes, (x) => b[x]));
    }));
    const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
    const bf = (w: number) => { u32[0] = w; return f32[0]; };
    const cuts = cutErrors.map((e, k) => {
      const pos: number[] = [], nor: number[] = [], col: number[] = [];
      for (let c = 0; c < n; c++) {
        const o = c * CLUSTER_WORDS;
        if (!(t.clustersF[o + C.lodError] <= e && e < t.clustersF[o + C.parentError])) continue;
        const pg = pages.get(t.clusters[o + C.ownPage])!;
        const vo = t.clusters[o + C.vertexOffset], to = t.clusters[o + C.triOffset], tc = tri(c);
        for (let i = 0; i < tc; i++) {
          const pk = pg.triangles[to + i];
          for (const lv of [pk & 255, (pk >> 8) & 255, (pk >> 16) & 255]) {
            const w = (vo + lv) * 5;
            pos.push(bf(pg.vertices[w]), bf(pg.vertices[w + 1]), bf(pg.vertices[w + 2]));
            const on = pg.vertices[w + 3];
            nor.push(...octDecode((on << 16) >> 16, on >> 16));
            const cc = pg.vertices[w + 4];
            col.push((cc & 255) / 255, ((cc >> 8) & 255) / 255, ((cc >> 16) & 255) / 255);
          }
        }
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute("normal", new THREE.Float32BufferAttribute(nor, 3));
      const ca = new THREE.Float32BufferAttribute(col, 3);
      (ca as any).colorSpace = THREE.SRGBColorSpace;
      g.setAttribute("color", ca);
      // vertex colours are sRGB bytes; convert to linear for the material
      for (let i = 0; i < col.length; i++) ca.array[i] = Math.pow(ca.array[i], 2.2);
      const mesh = new THREE.InstancedMesh(g, this.material, 1);
      mesh.count = 0;
      mesh.frustumCulled = false;
      this.scene.add(mesh);
      return { error: e, mesh, tris: pos.length / 9, k };
    });
    const h = t.header;
    this.assets.push({ tables, name, cuts, sphere: new THREE.Sphere(new THREE.Vector3(h.sphere.x, h.sphere.y, h.sphere.z), h.sphere.r) });
    this.ensureCapacity();
    return this.assets.length - 1;
  }

  async clearAssets() {
    for (const a of this.assets) for (const c of a.cuts) { this.scene.remove(c.mesh); c.mesh.geometry.dispose(); c.mesh.dispose(); }
    this.assets = [];
    this.instances = [];
  }

  setInstances(list: VGInstance[]) {
    this.instances = list;
    this.ensureCapacity();
  }

  private ensureCapacity() {
    const per = new Map<number, number>();
    for (const i of this.instances) per.set(i.asset, (per.get(i.asset) || 0) + 1);
    this.assets.forEach((a, ai) => {
      a.cuts.forEach((c) => {
        const need = per.get(ai) || 0;
        if (c.mesh.instanceMatrix.count < need) {
          const m = new THREE.InstancedMesh(c.mesh.geometry, c.mesh.material, Math.max(need, 1));
          m.frustumCulled = false;
          m.count = 0;
          this.scene.remove(c.mesh);
          c.mesh.dispose();
          c.mesh = m;
          this.scene.add(m);
        }
      });
    });
  }

  async render(cam: VGCamera, width: number, height: number): Promise<VGFrameStats> {
    const t0 = performance.now();
    this.renderer.setSize(width, height, false);
    const view = new THREE.Matrix4().fromArray(cam.view);
    this.camera.matrixWorld.copy(view.clone().invert());
    this.camera.matrixWorldInverse.copy(view);
    this.camera.fov = (cam.fovY * 180) / Math.PI;
    this.camera.aspect = width / height;
    this.camera.near = cam.near;
    this.camera.far = 1e7;
    this.camera.updateProjectionMatrix();
    const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(this.camera.projectionMatrix, view));
    const errorScale = height / (2 * Math.tan(cam.fovY / 2));
    const eye = new THREE.Vector3(...cam.position);
    for (const a of this.assets) for (const c of a.cuts) { c.mesh.count = 0; c.mesh.material = this.settings.debugView === 3 ? this.lodMaterials[a.cuts.indexOf(c)] : this.material; }
    const m = new THREE.Matrix4(), s = new THREE.Sphere();
    let tris = 0, vis = 0, culled = 0;
    for (const inst of this.instances) {
      const a = this.assets[inst.asset];
      if (!a) continue;
      m.fromArray(inst.matrix as number[]);
      s.copy(a.sphere).applyMatrix4(m);
      if (this.settings.frustum && !frustum.intersectsSphere(s)) { culled++; continue; }
      const scale = m.getMaxScaleOnAxis();
      const d = Math.max(s.center.distanceTo(eye) - s.radius, cam.near);
      let k = 0;
      if (this.settings.lod) for (let j = a.cuts.length - 1; j >= 0; j--) {
        if ((a.cuts[j].error * scale) / d * errorScale <= this.settings.threshold) { k = j; break; }
      }
      const cut = a.cuts[k];
      cut.mesh.setMatrixAt(cut.mesh.count++, m);
      tris += cut.tris;
      vis++;
    }
    for (const a of this.assets) for (const c of a.cuts) c.mesh.instanceMatrix.needsUpdate = true;
    this.renderer.render(this.scene, this.camera);
    void reversedInfiniteProjection;
    const st: VGFrameStats = {
      frame: ++this.frame, instances: this.instances.length, instancesVisible: vis, instancesFrustumCulled: culled, instancesOccluded: 0,
      nodesVisited: 0, clustersTested: 0, clustersLodRejected: 0, clustersFrustumCulled: 0, clustersOccluded: 0, clustersHW: 0, clustersSW: 0, clustersPostPass: 0,
      trianglesHW: tris, trianglesSW: 0, requests: 0, overflow: 0, gpuMs: null, cpuMs: performance.now() - t0,
      residentPages: 0, totalPages: this.assets.reduce((x, a) => x + a.tables.header.pageCount, 0), poolMB: 0,
      vramMB: this.assets.reduce((x, a) => x + a.cuts.reduce((y, c) => y + c.tris * 3 * 36, 0), 0) / 2 ** 20,
      sourceTriangles: this.assets.reduce((x, a) => x + a.tables.header.sourceTriangles, 0),
    };
    this.lastStats = st;
    return st;
  }

  destroy() {
    this.renderer.dispose();
  }
}
void MAX_ERROR;
