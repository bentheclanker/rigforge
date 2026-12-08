// WebGPU virtual geometry renderer: GPU instance/BVH/cluster culling (frustum + two-pass HZB occlusion),
// per-cluster LOD cut by projected error, HW raster for big triangles + compute SW raster for tiny ones
// into a visibility buffer, deferred shade pass, GPU-feedback streaming.
import { MAX_ERROR, VGTables } from "../format";
import { meshoptReady } from "../build/meshopt";
import { CULL, HW, HZB, HZB_DOWN, PREP, SHADE, SW } from "./shaders";
import {
  ARG, ARG_SLOTS, ASSET_WORDS, COUNTER_WORDS, CTR, FLAG_FRUSTUM, FLAG_LOD, FLAG_OCCLUSION, FLAG_OVERDRAW, FLAG_SW, FRAME_FLOATS,
  INSTANCE_BYTES, MAX_ASSETS, PAGE_SLOT_VERTS,
} from "./layout";
import { PageReader, PageStreamer } from "./streaming";
import { BU, MAP_READ, SS, TU } from "./gpuconst";

export interface VGCamera {
  view: Float32Array; // world -> view (column-major)
  position: [number, number, number];
  fovY: number; // radians
  near: number;
}

export interface VGInstance {
  matrix: ArrayLike<number>; // column-major object -> world
  asset: number;
  color?: number; // rgba8 tint (0xAABBGGRR), default white
}

export interface VGSettings {
  debugView: number;
  threshold: number; // pixels of allowed error
  occlusion: boolean;
  frustum: boolean;
  softwareRaster: boolean;
  swMaxClusterPx: number;
  lod: boolean;
  freeze: boolean;
  streaming: boolean;
}

export interface VGFrameStats {
  frame: number;
  instances: number;
  instancesVisible: number;
  instancesFrustumCulled: number;
  instancesOccluded: number;
  nodesVisited: number;
  clustersTested: number;
  clustersLodRejected: number;
  clustersFrustumCulled: number;
  clustersOccluded: number;
  clustersHW: number;
  clustersSW: number;
  clustersPostPass: number;
  trianglesHW: number;
  trianglesSW: number;
  requests: number;
  overflow: number;
  gpuMs: number | null;
  cpuMs: number;
  residentPages: number;
  totalPages: number;
  poolMB: number;
  vramMB: number;
  sourceTriangles: number;
}

export interface VGAssetInfo {
  tables: VGTables;
  name: string;
  pageBase: number;
  clusterBase: number;
  nodeBase: number;
}

const QUEUE_CAP = 1 << 20, LEAF_CAP = 1 << 19, OCC_CLUSTER_CAP = 1 << 19, REQ_CAP = 4096, VIS_CAP = 1 << 20;

export function reversedInfiniteProjection(fovY: number, aspect: number, near: number) {
  const f = 1 / Math.tan(fovY / 2);
  return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, 0, -1, 0, 0, near, 0]);
}

export function mul4(a: ArrayLike<number>, b: ArrayLike<number>) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}

export function invert4(m: ArrayLike<number>) {
  const [a00, a01, a02, a03, a10, a11, a12, a13, a20, a21, a22, a23, a30, a31, a32, a33] = Array.from(m);
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10, b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12, b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30, b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
  const det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06 || 1e-30;
  const d = 1 / det;
  return new Float32Array([
    (a11 * b11 - a12 * b10 + a13 * b09) * d, (a02 * b10 - a01 * b11 - a03 * b09) * d, (a31 * b05 - a32 * b04 + a33 * b03) * d, (a22 * b04 - a21 * b05 - a23 * b03) * d,
    (a12 * b08 - a10 * b11 - a13 * b07) * d, (a00 * b11 - a02 * b08 + a03 * b07) * d, (a32 * b02 - a30 * b05 - a33 * b01) * d, (a20 * b05 - a22 * b02 + a23 * b01) * d,
    (a10 * b10 - a11 * b08 + a13 * b06) * d, (a01 * b08 - a00 * b10 - a03 * b06) * d, (a30 * b04 - a31 * b02 + a33 * b00) * d, (a21 * b02 - a20 * b04 - a23 * b00) * d,
    (a11 * b07 - a10 * b09 - a12 * b06) * d, (a00 * b09 - a01 * b07 + a02 * b06) * d, (a31 * b01 - a30 * b03 - a32 * b00) * d, (a20 * b03 - a21 * b01 + a22 * b00) * d,
  ]);
}

function frustumPlanes(vp: Float32Array) {
  const row = (r: number) => [vp[r], vp[4 + r], vp[8 + r], vp[12 + r]];
  const r0 = row(0), r1 = row(1), r2 = row(2), r3 = row(3);
  const planes = [
    r3.map((v, i) => v + r0[i]), r3.map((v, i) => v - r0[i]), r3.map((v, i) => v + r1[i]), r3.map((v, i) => v - r1[i]),
    r3.map((v, i) => v - r2[i]), // near (reversed Z: depth <= 1)
    [0, 0, 0, 1], // infinite far
  ];
  return planes.map((p) => { const l = Math.hypot(p[0], p[1], p[2]) || 1; return p.map((v) => v / l); });
}

export class VGRenderer {
  device!: GPUDevice;
  context!: GPUCanvasContext;
  format!: GPUTextureFormat;
  assets: VGAssetInfo[] = [];
  private readers: PageReader[] = [];
  streamer: PageStreamer | null = null;
  settings: VGSettings = { debugView: 0, threshold: 1, occlusion: true, frustum: true, softwareRaster: true, swMaxClusterPx: 48, lod: true, freeze: false, streaming: true };
  slotCount: number;
  private frameIndex = 0;
  private width = 0;
  private height = 0;
  private hzbValid = false;
  private prevCullVP = new Float32Array(16);
  private cullState: { vp: Float32Array; pos: [number, number, number] } | null = null;
  private instanceCount = 0;
  private instanceCap = 0;
  private maxDepth = 1;
  private totalPages = 0;
  private hasTimestamps = false;
  lastStats: VGFrameStats | null = null;
  private pendingReadbacks = 0;
  private statsWaiters: ((s: VGFrameStats) => void)[] = [];

  // GPU objects
  private frameBuf!: GPUBuffer;
  private passBuf!: GPUBuffer;
  private capsBuf!: GPUBuffer;
  private geoBuf: GPUBuffer | null = null;
  private instBuf: GPUBuffer | null = null;
  private pageSlotBuf: GPUBuffer | null = null;
  private pageStateBuf: GPUBuffer | null = null;
  private workBuf!: GPUBuffer;
  private counterBuf!: GPUBuffer;
  private argsBuf!: GPUBuffer;
  private visBuf!: GPUBuffer;
  private poolBuf!: GPUBuffer;
  private swvisBuf: GPUBuffer | null = null;
  private depthTex: GPUTexture | null = null;
  private idTex: GPUTexture | null = null;
  private hzbTex: GPUTexture | null = null;
  private hzbViews: GPUTextureView[] = [];
  private querySet: GPUQuerySet | null = null;
  private queryBuf: GPUBuffer | null = null;
  private readRing: { buf: GPUBuffer; busy: boolean }[] = [];
  private pipes: Record<string, GPUComputePipeline> = {};
  private hwPipe!: GPURenderPipeline;
  private shadePipe!: GPURenderPipeline;
  private layouts: Record<string, GPUBindGroupLayout> = {};
  private groups: Record<string, GPUBindGroup> = {};
  private hzbGroups: GPUBindGroup[] = [];
  private passGroup!: GPUBindGroup;
  private passIndex = new Map<string, number>();
  private geoLayout = { clustersStart: 0, nodesStart: 0 };
  private workLayout = { R0: 0, R1: 0, R2: 0, leafMain: 0, leafPost: 0, occInst: 0, occClusters: 0, requests: 0, words: 0 };

  static async create(canvas: HTMLCanvasElement | OffscreenCanvas, opts: { poolMB?: number } = {}): Promise<VGRenderer | null> {
    if (typeof navigator === "undefined" || !(navigator as any).gpu) return null;
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) return null;
    const r = new VGRenderer(Math.max(16, Math.floor(((opts.poolMB ?? 256) * 2 ** 20) / (PAGE_SLOT_VERTS * 24))));
    await r.init(adapter, canvas);
    return r;
  }

  private constructor(slots: number) {
    this.slotCount = slots;
  }

  adapterInfo = "";

  private async init(adapter: GPUAdapter, canvas: HTMLCanvasElement | OffscreenCanvas) {
    await meshoptReady();
    const L = adapter.limits;
    const features: GPUFeatureName[] = [];
    if (adapter.features.has("timestamp-query")) features.push("timestamp-query");
    const poolBytes = this.slotCount * PAGE_SLOT_VERTS * 24;
    const need = Math.max(poolBytes, 64 * 2 ** 20);
    this.device = await adapter.requestDevice({
      requiredFeatures: features,
      requiredLimits: {
        maxStorageBufferBindingSize: Math.min(L.maxStorageBufferBindingSize, Math.max(need, 256 * 2 ** 20)),
        maxBufferSize: Math.min(L.maxBufferSize, Math.max(need, 256 * 2 ** 20)),
        maxStorageBuffersPerShaderStage: Math.min(L.maxStorageBuffersPerShaderStage, 8),
      },
    });
    if (poolBytes > this.device.limits.maxStorageBufferBindingSize) {
      this.slotCount = Math.floor(this.device.limits.maxStorageBufferBindingSize / (PAGE_SLOT_VERTS * 24));
    }
    const info = (adapter as any).info || {};
    this.adapterInfo = [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(" ");
    this.hasTimestamps = features.includes("timestamp-query");
    this.device.lost.then((i) => console.error("WebGPU device lost:", i.message));
    this.device.addEventListener("uncapturederror", (e: any) => console.error("WebGPU error:", e.error?.message));
    this.context = (canvas as HTMLCanvasElement).getContext("webgpu") as GPUCanvasContext;
    this.format = navigator.gpu.getPreferredCanvasFormat();
    this.context.configure({ device: this.device, format: this.format, alphaMode: "opaque" });
    const d = this.device;
    const B = BU;
    this.frameBuf = d.createBuffer({ size: FRAME_FLOATS * 4, usage: B.UNIFORM | B.COPY_DST });
    this.passBuf = d.createBuffer({ size: 256 * 64, usage: B.UNIFORM | B.COPY_DST });
    this.capsBuf = d.createBuffer({ size: 16, usage: B.UNIFORM | B.COPY_DST });
    d.queue.writeBuffer(this.capsBuf, 0, new Uint32Array([QUEUE_CAP, LEAF_CAP, VIS_CAP, REQ_CAP]));
    this.counterBuf = d.createBuffer({ size: COUNTER_WORDS * 4, usage: B.STORAGE | B.COPY_DST | B.COPY_SRC });
    this.argsBuf = d.createBuffer({ size: ARG_SLOTS * 16, usage: B.STORAGE | B.INDIRECT | B.COPY_DST });
    this.visBuf = d.createBuffer({ size: VIS_CAP * 4 * 8, usage: B.STORAGE });
    this.poolBuf = d.createBuffer({ size: this.slotCount * PAGE_SLOT_VERTS * 24, usage: B.STORAGE | B.COPY_DST });
    // work buffer layout (words)
    let o = 0;
    const W = this.workLayout;
    W.R0 = o; o += QUEUE_CAP * 2; W.R1 = o; o += QUEUE_CAP * 2; W.R2 = o; o += QUEUE_CAP * 2;
    W.leafMain = o; o += LEAF_CAP * 2; W.leafPost = o; o += LEAF_CAP * 2;
    W.occClusters = o; o += OCC_CLUSTER_CAP * 2; W.requests = o; o += REQ_CAP; W.occInst = o; o += 65536 * 2 * 4;
    W.words = o;
    this.workBuf = d.createBuffer({ size: o * 4, usage: B.STORAGE | B.COPY_SRC });
    if (this.hasTimestamps) {
      this.querySet = d.createQuerySet({ type: "timestamp", count: 2 });
      this.queryBuf = d.createBuffer({ size: 16, usage: B.QUERY_RESOLVE | B.COPY_SRC });
    }
    this.createPipelines();
  }

  private createPipelines() {
    const d = this.device;
    const S = SS;
    const buf = (binding: number, type: GPUBufferBindingType, visibility: number = S.COMPUTE): GPUBindGroupLayoutEntry => ({ binding, visibility, buffer: { type } });
    this.layouts.cull = d.createBindGroupLayout({ entries: [
      buf(0, "uniform"), buf(1, "read-only-storage"), buf(2, "read-only-storage"), buf(3, "read-only-storage"), buf(4, "storage"),
      buf(5, "storage"), buf(6, "storage"), buf(7, "storage"), { binding: 8, visibility: S.COMPUTE, texture: { sampleType: "unfilterable-float" } },
    ] });
    this.layouts.pass = d.createBindGroupLayout({ entries: [{ binding: 0, visibility: S.COMPUTE | S.VERTEX | S.FRAGMENT, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 16 } }] });
    this.layouts.prep = d.createBindGroupLayout({ entries: [buf(0, "storage"), buf(1, "storage"), buf(2, "uniform")] });
    this.layouts.sw = d.createBindGroupLayout({ entries: [
      buf(0, "uniform"), buf(1, "read-only-storage"), buf(2, "read-only-storage"), buf(3, "read-only-storage"), buf(4, "read-only-storage"),
      buf(5, "read-only-storage"), buf(6, "storage"), buf(7, "read-only-storage"),
    ] });
    const VF = S.VERTEX | S.FRAGMENT;
    this.layouts.hw = d.createBindGroupLayout({ entries: [
      buf(0, "uniform", VF), buf(1, "read-only-storage", VF), buf(2, "read-only-storage", VF), buf(3, "read-only-storage", VF), buf(4, "read-only-storage", VF),
      buf(5, "read-only-storage", VF), buf(6, "storage", S.FRAGMENT),
    ] });
    this.layouts.shade = d.createBindGroupLayout({ entries: [
      buf(0, "uniform", S.FRAGMENT), buf(1, "read-only-storage", S.FRAGMENT), buf(2, "read-only-storage", S.FRAGMENT), buf(3, "read-only-storage", S.FRAGMENT),
      buf(4, "read-only-storage", S.FRAGMENT), buf(5, "read-only-storage", S.FRAGMENT), buf(6, "read-only-storage", S.FRAGMENT),
      { binding: 7, visibility: S.FRAGMENT, texture: { sampleType: "depth" } }, { binding: 8, visibility: S.FRAGMENT, texture: { sampleType: "uint" } },
    ] });
    this.layouts.hzb0 = d.createBindGroupLayout({ entries: [
      buf(0, "uniform"), { binding: 1, visibility: S.COMPUTE, texture: { sampleType: "depth" } }, buf(2, "read-only-storage"),
      { binding: 3, visibility: S.COMPUTE, storageTexture: { access: "write-only", format: "r32float" } },
    ] });
    this.layouts.hzbDown = d.createBindGroupLayout({ entries: [
      { binding: 0, visibility: S.COMPUTE, texture: { sampleType: "unfilterable-float" } },
      { binding: 1, visibility: S.COMPUTE, storageTexture: { access: "write-only", format: "r32float" } },
    ] });
    const mod = (code: string, label: string) => {
      const m = d.createShaderModule({ code, label });
      m.getCompilationInfo?.().then((info) => { for (const msg of info.messages) if (msg.type === "error") console.error(`WGSL ${label}:${msg.lineNum}:${msg.linePos} ${msg.message}`); });
      return m;
    };
    const cull = mod(CULL, "cull"), prep = mod(PREP, "prep"), sw = mod(SW, "sw"), hw = mod(HW, "hw"), shade = mod(SHADE, "shade"), hzb = mod(HZB, "hzb"), hzbDown = mod(HZB_DOWN, "hzbdown");
    const pl = (...l: GPUBindGroupLayout[]) => d.createPipelineLayout({ bindGroupLayouts: l });
    const cp = (module: GPUShaderModule, entryPoint: string, layout: GPUPipelineLayout) => d.createComputePipeline({ layout, compute: { module, entryPoint } });
    const cullL = pl(this.layouts.cull, this.layouts.pass);
    for (const e of ["instance_main", "instance_post", "node_pass", "cluster_leaf", "cluster_post"]) this.pipes[e] = cp(cull, e, cullL);
    this.pipes.prep = cp(prep, "prep", pl(this.layouts.prep, this.layouts.pass));
    const swL = pl(this.layouts.sw, this.layouts.pass);
    this.pipes.sw_depth = cp(sw, "sw_depth", swL);
    this.pipes.sw_id = cp(sw, "sw_id", swL);
    this.pipes.hzb0 = cp(hzb, "hzb0", pl(this.layouts.hzb0));
    this.pipes.down = cp(hzbDown, "down", pl(this.layouts.hzbDown));
    this.hwPipe = d.createRenderPipeline({
      layout: pl(this.layouts.hw, this.layouts.pass),
      vertex: { module: hw, entryPoint: "vs" },
      fragment: { module: hw, entryPoint: "fs", targets: [{ format: "r32uint" }] },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: "depth32float", depthWriteEnabled: true, depthCompare: "greater" },
    });
    this.shadePipe = d.createRenderPipeline({
      layout: pl(this.layouts.shade),
      vertex: { module: shade, entryPoint: "vs" },
      fragment: { module: shade, entryPoint: "fs", targets: [{ format: this.format }] },
      primitive: { topology: "triangle-list" },
    });
    this.passGroup = d.createBindGroup({ layout: this.layouts.pass, entries: [{ binding: 0, resource: { buffer: this.passBuf, size: 16 } }] });
    this.groups.prep = d.createBindGroup({ layout: this.layouts.prep, entries: [
      { binding: 0, resource: { buffer: this.counterBuf } }, { binding: 1, resource: { buffer: this.argsBuf } }, { binding: 2, resource: { buffer: this.capsBuf } },
    ] });
  }

  /** Adds an .rfvg asset (tables already parsed) with an async page reader. Returns the asset index. */
  async addAsset(tables: VGTables, reader: PageReader, name = "asset") {
    if (this.assets.length >= MAX_ASSETS) throw new Error(`At most ${MAX_ASSETS} virtual geometry assets.`);
    const prev = this.assets[this.assets.length - 1];
    const a: VGAssetInfo = {
      tables, name,
      pageBase: prev ? prev.pageBase + prev.tables.header.pageCount : 0,
      clusterBase: prev ? prev.clusterBase + prev.tables.header.clusterCount : 0,
      nodeBase: prev ? prev.nodeBase + prev.tables.header.nodeCount : 0,
    };
    this.assets.push(a);
    this.readers.push(reader);
    await this.rebuildScene();
    return this.assets.length - 1;
  }

  async clearAssets() {
    this.assets = [];
    this.readers = [];
    this.instanceCount = 0;
    await this.rebuildScene();
  }

  private async rebuildScene() {
    const d = this.device;
    const B = BU;
    const clusterWords = this.assets.reduce((s, a) => s + a.tables.clusters.length, 0);
    const nodeWords = this.assets.reduce((s, a) => s + a.tables.nodes.length, 0);
    const assetWords = MAX_ASSETS * ASSET_WORDS;
    this.geoLayout = { clustersStart: assetWords, nodesStart: assetWords + clusterWords };
    const geo = new Uint32Array(Math.max(assetWords + clusterWords + nodeWords, 16));
    const geoF = new Float32Array(geo.buffer);
    this.maxDepth = 1;
    this.assets.forEach((a, i) => {
      const h = a.tables.header;
      const o = i * ASSET_WORDS;
      geoF[o] = h.sphere.x; geoF[o + 1] = h.sphere.y; geoF[o + 2] = h.sphere.z; geoF[o + 3] = h.sphere.r;
      geo[o + 4] = a.clusterBase; geo[o + 5] = a.nodeBase; geo[o + 6] = a.pageBase; geo[o + 7] = (h.rootPageCount & 0xffff) | (h.levels << 16);
      geo.set(a.tables.clusters, assetWords + a.clusterBase * 24);
      geo.set(a.tables.nodes, this.geoLayout.nodesStart + a.nodeBase * 12);
      this.maxDepth = Math.max(this.maxDepth, h.maxDepth);
    });
    this.geoBuf?.destroy();
    this.geoBuf = d.createBuffer({ size: geo.byteLength, usage: B.STORAGE | B.COPY_DST });
    d.queue.writeBuffer(this.geoBuf, 0, geo);
    this.totalPages = this.assets.reduce((s, a) => s + a.tables.header.pageCount, 0);
    const pages = Math.max(this.totalPages, 1);
    this.pageSlotBuf?.destroy();
    this.pageStateBuf?.destroy();
    this.pageSlotBuf = d.createBuffer({ size: pages * 4, usage: B.STORAGE | B.COPY_DST });
    this.pageStateBuf = d.createBuffer({ size: pages * 8, usage: B.STORAGE | B.COPY_DST | B.COPY_SRC });
    d.queue.writeBuffer(this.pageSlotBuf, 0, new Uint32Array(pages).fill(0xffffffff));
    this.readRing.forEach((r) => r.buf.destroy());
    this.readRing = [];
    this.streamer = new PageStreamer(this.assets.map((a, i) => ({ tables: a.tables, reader: this.readers[i], pageBase: a.pageBase })), this.totalPages, this.slotCount);
    const slotWords = PAGE_SLOT_VERTS * 5;
    this.streamer.onUpload = (g, s, verts, tris) => {
      d.queue.writeBuffer(this.poolBuf, s * slotWords * 4, verts);
      d.queue.writeBuffer(this.poolBuf, (this.slotCount * slotWords + s * PAGE_SLOT_VERTS) * 4, tris);
      d.queue.writeBuffer(this.pageSlotBuf!, g * 4, new Uint32Array([s]));
    };
    this.streamer.onEvict = (g) => d.queue.writeBuffer(this.pageSlotBuf!, g * 4, new Uint32Array([0xffffffff]));
    await this.streamer.loadRoots();
    this.ensureInstanceCap(Math.max(this.instanceCap, 1));
    this.groups.cull = undefined as any;
    this.hzbValid = false;
  }

  private ensureInstanceCap(n: number) {
    if (n <= this.instanceCap && this.instBuf) return;
    this.instanceCap = Math.max(n, 64);
    this.instBuf?.destroy();
    this.instBuf = this.device.createBuffer({ size: this.instanceCap * INSTANCE_BYTES, usage: BU.STORAGE | BU.COPY_DST });
    this.groups.cull = undefined as any;
  }

  setInstances(list: VGInstance[]) {
    if (list.length > 65536 * 4) throw new Error("Too many instances (max 262144).");
    this.ensureInstanceCap(list.length);
    const data = new ArrayBuffer(Math.max(list.length, 1) * INSTANCE_BYTES);
    const f = new Float32Array(data), u = new Uint32Array(data);
    list.forEach((inst, i) => {
      const o = i * 20;
      for (let k = 0; k < 16; k++) f[o + k] = inst.matrix[k];
      const m = inst.matrix;
      const sx = Math.hypot(m[0], m[1], m[2]), sy = Math.hypot(m[4], m[5], m[6]), sz = Math.hypot(m[8], m[9], m[10]);
      u[o + 16] = inst.asset;
      f[o + 17] = Math.max(sx, sy, sz);
      u[o + 18] = 0;
      u[o + 19] = inst.color ?? 0xffffffff;
    });
    this.device.queue.writeBuffer(this.instBuf!, 0, data);
    this.instanceCount = list.length;
  }

  private resize(w: number, h: number) {
    if (w === this.width && h === this.height && this.depthTex) return;
    this.width = w; this.height = h;
    const d = this.device;
    const T = TU;
    this.depthTex?.destroy(); this.idTex?.destroy(); this.hzbTex?.destroy(); this.swvisBuf?.destroy();
    this.depthTex = d.createTexture({ size: [w, h], format: "depth32float", usage: T.RENDER_ATTACHMENT | T.TEXTURE_BINDING });
    this.idTex = d.createTexture({ size: [w, h], format: "r32uint", usage: T.RENDER_ATTACHMENT | T.TEXTURE_BINDING });
    const hw = Math.ceil(w / 2), hh = Math.ceil(h / 2);
    const mips = Math.floor(Math.log2(Math.max(hw, hh))) + 1;
    this.hzbTex = d.createTexture({ size: [hw, hh], format: "r32float", mipLevelCount: mips, usage: T.STORAGE_BINDING | T.TEXTURE_BINDING });
    this.hzbViews = Array.from({ length: mips }, (_, i) => this.hzbTex!.createView({ baseMipLevel: i, mipLevelCount: 1 }));
    this.swvisBuf = d.createBuffer({ size: w * h * 12, usage: BU.STORAGE | BU.COPY_DST });
    this.groups.cull = undefined as any;
    this.hzbValid = false;
  }

  private ensureGroups() {
    if (this.groups.cull) return;
    const d = this.device;
    const b = (binding: number, buffer: GPUBuffer): GPUBindGroupEntry => ({ binding, resource: { buffer } });
    this.groups.cull = d.createBindGroup({ layout: this.layouts.cull, entries: [
      b(0, this.frameBuf), b(1, this.geoBuf!), b(2, this.instBuf!), b(3, this.pageSlotBuf!), b(4, this.pageStateBuf!), b(5, this.workBuf),
      b(6, this.counterBuf), b(7, this.visBuf), { binding: 8, resource: this.hzbTex!.createView() },
    ] });
    const geoEntries = [b(0, this.frameBuf), b(1, this.geoBuf!), b(2, this.instBuf!), b(3, this.pageSlotBuf!), b(4, this.poolBuf), b(5, this.visBuf)];
    this.groups.sw = d.createBindGroup({ layout: this.layouts.sw, entries: [...geoEntries, b(6, this.swvisBuf!), b(7, this.counterBuf)] });
    this.groups.hw = d.createBindGroup({ layout: this.layouts.hw, entries: [...geoEntries, b(6, this.swvisBuf!)] });
    this.groups.shade = d.createBindGroup({ layout: this.layouts.shade, entries: [
      ...geoEntries, b(6, this.swvisBuf!), { binding: 7, resource: this.depthTex!.createView() }, { binding: 8, resource: this.idTex!.createView() },
    ] });
    this.hzbGroups = [d.createBindGroup({ layout: this.layouts.hzb0, entries: [
      b(0, this.frameBuf), { binding: 1, resource: this.depthTex!.createView() }, b(2, this.swvisBuf!), { binding: 3, resource: this.hzbViews[0] },
    ] })];
    for (let i = 1; i < this.hzbViews.length; i++) {
      this.hzbGroups.push(d.createBindGroup({ layout: this.layouts.hzbDown, entries: [{ binding: 0, resource: this.hzbViews[i - 1] }, { binding: 1, resource: this.hzbViews[i] }] }));
    }
    this.writePassTable();
  }

  /** Static table of per-dispatch parameters (selected with dynamic offsets). */
  private writePassTable() {
    const entries: [string, number[]][] = [];
    const NONE = 0xffffffff;
    entries.push(["hw0", [0, 0, 0, 0]], ["hw1", [1, 0, 0, 0]], ["sw2", [2, 0, 0, 0]], ["sw3", [3, 0, 0, 0]]);
    for (let dd = 0; dd < this.maxDepth; dd++) {
      const inM = dd % 2 === 0 ? 1 : 2, outM = 3 - inM;
      entries.push([`prepNodeM${dd}`, [CTR.q0 + inM, ARG.node, 64, CTR.q0 + outM]], [`nodeM${dd}`, [inM, outM, 0, 0]]);
      const inP = dd === 0 ? 0 : dd % 2 === 1 ? 1 : 2, outP = dd % 2 === 0 ? 1 : 2;
      entries.push([`prepNodeP${dd}`, [CTR.q0 + inP, ARG.node, 64, CTR.q0 + outP]], [`nodeP${dd}`, [inP, outP, 1, 0]]);
    }
    entries.push(
      ["prepLeafM", [CTR.leafMain, ARG.leaf, 1, NONE]], ["leafM", [0, 0, 0, 0]],
      ["prepLeafP", [CTR.leafPost, ARG.leaf, 1, NONE]], ["leafP", [0, 0, 1, 0]],
      ["prepOccInst", [CTR.occInst, ARG.occInst, 64, NONE]], ["prepOccClusters", [CTR.occClusters, ARG.occClusters, 64, NONE]],
      ["prepDrawM", [CTR.vis0, ARG.drawMain, 0, NONE]], ["prepDrawP", [CTR.vis1, ARG.drawPost, 0, NONE]],
      ["prepSwM", [CTR.vis2, ARG.swMain, 1, NONE]], ["prepSwP", [CTR.vis3, ARG.swPost, 1, NONE]],
      ["post", [0, 0, 1, 0]],
    );
    if (entries.length > 64) throw new Error("pass table overflow");
    const data = new Uint32Array(64 * 64);
    entries.forEach(([k, v], i) => { this.passIndex.set(k, i); data.set(v, i * 64); });
    this.device.queue.writeBuffer(this.passBuf, 0, data);
  }

  private pass(name: string) {
    const i = this.passIndex.get(name);
    if (i === undefined) throw new Error(`pass ${name}`);
    return [i * 256];
  }

  /** Renders one frame. Returns a promise for this frame's stats (resolved after GPU readback). */
  render(cam: VGCamera, width: number, height: number): Promise<VGFrameStats> {
    const t0 = performance.now();
    width = Math.max(1, Math.floor(width)); height = Math.max(1, Math.floor(height));
    this.resize(width, height);
    if (!this.geoBuf || !this.instBuf) throw new Error("no scene");
    this.ensureGroups();
    const s = this.settings;
    const d = this.device;
    const frame = ++this.frameIndex;
    const aspect = width / height;
    const proj = reversedInfiniteProjection(cam.fovY, aspect, cam.near);
    const vp = mul4(proj, cam.view);
    if (!s.freeze || !this.cullState) this.cullState = { vp, pos: cam.position };
    const cull = this.cullState;
    const F = new ArrayBuffer(FRAME_FLOATS * 4);
    const f = new Float32Array(F), u = new Uint32Array(F);
    f.set(vp, 0); f.set(cull.vp, 16); f.set(this.prevCullVP, 32); f.set(invert4(vp), 48);
    frustumPlanes(cull.vp).forEach((p, i) => f.set(p, 64 + i * 4));
    let o = 88;
    f.set([...cam.position, 1], o); o += 4;
    f.set([...cull.pos, 1], o); o += 4;
    f.set([width, height, 1 / width, 1 / height], o); o += 4;
    const hw = Math.ceil(width / 2), hh = Math.ceil(height / 2);
    f.set([hw, hh, this.hzbViews.length, this.hzbValid ? 1 : 0], o); o += 4;
    f.set([height / (2 * Math.tan(cam.fovY / 2)), s.threshold, s.swMaxClusterPx, cam.near], o); o += 4;
    const flags = (s.occlusion ? FLAG_OCCLUSION : 0) | (s.frustum ? FLAG_FRUSTUM : 0) | (s.softwareRaster ? FLAG_SW : 0) | (s.debugView === 5 ? FLAG_OVERDRAW : 0) | (s.lod ? FLAG_LOD : 0);
    u.set([s.debugView, frame, flags, this.instanceCount], o); o += 4;
    u.set([this.geoLayout.clustersStart, this.geoLayout.nodesStart, this.slotCount * PAGE_SLOT_VERTS * 5, this.totalPages], o); o += 4;
    const W = this.workLayout;
    u.set([W.R0, W.R1, W.R2, QUEUE_CAP], o); o += 4;
    u.set([W.leafMain, W.leafPost, LEAF_CAP, W.occInst], o); o += 4;
    u.set([65536 * 4, W.occClusters, OCC_CLUSTER_CAP, W.requests], o); o += 4;
    u.set([REQ_CAP, VIS_CAP, 0, 0], o); o += 4;
    const l = [0.45, 0.8, 0.35]; const ln = Math.hypot(...l);
    f.set([l[0] / ln, l[1] / ln, l[2] / ln, 0], o);
    d.queue.writeBuffer(this.frameBuf, 0, F);
    const frozen = s.freeze && this.lastStats !== null;
    if (!frozen) d.queue.writeBuffer(this.counterBuf, 0, new Uint32Array(COUNTER_WORDS));

    const enc = d.createCommandEncoder();
    enc.clearBuffer(this.swvisBuf!);
    const ts = (begin: boolean, end: boolean) => this.querySet ? { querySet: this.querySet, beginningOfPassWriteIndex: begin ? 0 : undefined, endOfPassWriteIndex: end ? 1 : undefined } : undefined;
    const prep = (cp: GPUComputePassEncoder, name: string) => {
      cp.setPipeline(this.pipes.prep);
      cp.setBindGroup(0, this.groups.prep);
      cp.setBindGroup(1, this.passGroup, this.pass(name));
      cp.dispatchWorkgroups(1);
    };
    const cullPass = (cp: GPUComputePassEncoder, pipe: string, passName: string) => {
      cp.setPipeline(this.pipes[pipe]);
      cp.setBindGroup(0, this.groups.cull);
      cp.setBindGroup(1, this.passGroup, this.pass(passName));
    };
    const hwPass = (region: 0 | 1, clear: boolean) => {
      const rp = enc.beginRenderPass({
        colorAttachments: [{ view: this.idTex!.createView(), loadOp: clear ? "clear" : "load", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
        depthStencilAttachment: { view: this.depthTex!.createView(), depthLoadOp: clear ? "clear" : "load", depthStoreOp: "store", depthClearValue: 0 },
        timestampWrites: clear && this.querySet ? { querySet: this.querySet, beginningOfPassWriteIndex: 0 } : undefined,
      });
      rp.setPipeline(this.hwPipe);
      rp.setBindGroup(0, this.groups.hw);
      rp.setBindGroup(1, this.passGroup, this.pass(region === 0 ? "hw0" : "hw1"));
      rp.drawIndirect(this.argsBuf, (region === 0 ? ARG.drawMain : ARG.drawPost) * 16);
      rp.end();
    };
    const swPass = (region: 2 | 3) => {
      if (!s.softwareRaster && !frozen) return;
      const cp = enc.beginComputePass();
      cp.setBindGroup(0, this.groups.sw);
      cp.setBindGroup(1, this.passGroup, this.pass(region === 2 ? "sw2" : "sw3"));
      const argOff = (region === 2 ? ARG.swMain : ARG.swPost) * 16;
      cp.setPipeline(this.pipes.sw_depth);
      cp.dispatchWorkgroupsIndirect(this.argsBuf, argOff);
      cp.end();
      const cp2 = enc.beginComputePass();
      cp2.setBindGroup(0, this.groups.sw);
      cp2.setBindGroup(1, this.passGroup, this.pass(region === 2 ? "sw2" : "sw3"));
      cp2.setPipeline(this.pipes.sw_id);
      cp2.dispatchWorkgroupsIndirect(this.argsBuf, argOff);
      cp2.end();
    };
    const buildHZB = () => {
      const cp = enc.beginComputePass();
      cp.setPipeline(this.pipes.hzb0);
      cp.setBindGroup(0, this.hzbGroups[0]);
      cp.dispatchWorkgroups(Math.ceil(hw / 8), Math.ceil(hh / 8));
      cp.setPipeline(this.pipes.down);
      for (let i = 1; i < this.hzbViews.length; i++) {
        const mw = Math.max(1, hw >> i), mh = Math.max(1, hh >> i);
        const sz = this.hzbTex!.width, szh = this.hzbTex!.height;
        void sz; void szh;
        cp.setBindGroup(0, this.hzbGroups[i]);
        cp.dispatchWorkgroups(Math.ceil(Math.max(1, Math.ceil(hw / 2 ** i)) / 8), Math.ceil(Math.max(1, Math.ceil(hh / 2 ** i)) / 8));
        void mw; void mh;
      }
      cp.end();
    };

    if (!frozen) {
      // ---- main pass: test against last frame's HZB ----
      const cp = enc.beginComputePass();
      cullPass(cp, "instance_main", "hw0");
      cp.dispatchWorkgroups(Math.max(1, Math.ceil(this.instanceCount / 64)));
      for (let dd = 0; dd < this.maxDepth; dd++) {
        prep(cp, `prepNodeM${dd}`);
        cullPass(cp, "node_pass", `nodeM${dd}`);
        cp.dispatchWorkgroupsIndirect(this.argsBuf, ARG.node * 16);
      }
      prep(cp, "prepLeafM");
      cullPass(cp, "cluster_leaf", "leafM");
      cp.dispatchWorkgroupsIndirect(this.argsBuf, ARG.leaf * 16);
      prep(cp, "prepDrawM");
      prep(cp, "prepSwM");
      cp.end();
    }
    hwPass(0, true);
    swPass(2);
    if (!frozen) {
      buildHZB();
      // ---- post pass: re-test what the old HZB rejected against the new one ----
      const cp = enc.beginComputePass();
      prep(cp, "prepOccInst");
      cullPass(cp, "instance_post", "post");
      cp.dispatchWorkgroupsIndirect(this.argsBuf, ARG.occInst * 16);
      for (let dd = 0; dd < this.maxDepth; dd++) {
        prep(cp, `prepNodeP${dd}`);
        cullPass(cp, "node_pass", `nodeP${dd}`);
        cp.dispatchWorkgroupsIndirect(this.argsBuf, ARG.node * 16);
      }
      prep(cp, "prepLeafP");
      cullPass(cp, "cluster_leaf", "leafP");
      cp.dispatchWorkgroupsIndirect(this.argsBuf, ARG.leaf * 16);
      prep(cp, "prepOccClusters");
      cullPass(cp, "cluster_post", "post");
      cp.dispatchWorkgroupsIndirect(this.argsBuf, ARG.occClusters * 16);
      prep(cp, "prepDrawP");
      prep(cp, "prepSwP");
      cp.end();
    }
    hwPass(1, false);
    swPass(3);
    if (!frozen) buildHZB();
    // ---- shade ----
    const rp = enc.beginRenderPass({
      colorAttachments: [{ view: this.context.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
      timestampWrites: ts(false, true) as any,
    });
    rp.setPipeline(this.shadePipe);
    rp.setBindGroup(0, this.groups.shade);
    rp.draw(3);
    rp.end();
    // ---- readback (counters, page state, requests, timestamps) ----
    const pages = Math.max(this.totalPages, 1);
    const rbSize = COUNTER_WORDS * 4 + pages * 8 + REQ_CAP * 4 + 16;
    let slot = this.readRing.find((r) => !r.busy);
    if (!slot && this.readRing.length < 4) {
      slot = { buf: d.createBuffer({ size: rbSize, usage: BU.MAP_READ | BU.COPY_DST }), busy: false };
      this.readRing.push(slot);
    }
    if (this.querySet && this.queryBuf) enc.resolveQuerySet(this.querySet, 0, 2, this.queryBuf, 0);
    if (slot) {
      enc.copyBufferToBuffer(this.counterBuf, 0, slot.buf, 0, COUNTER_WORDS * 4);
      enc.copyBufferToBuffer(this.pageStateBuf!, 0, slot.buf, COUNTER_WORDS * 4, pages * 8);
      enc.copyBufferToBuffer(this.workBuf, W.requests * 4, slot.buf, COUNTER_WORDS * 4 + pages * 8, REQ_CAP * 4);
      if (this.queryBuf) enc.copyBufferToBuffer(this.queryBuf, 0, slot.buf, rbSize - 16, 16);
    }
    d.queue.submit([enc.finish()]);
    if (!frozen) { this.prevCullVP = new Float32Array(cull.vp); this.hzbValid = true; }
    const cpuMs = performance.now() - t0;
    const promise = new Promise<VGFrameStats>((resolve) => this.statsWaiters.push(resolve));
    if (slot) {
      const sl = slot;
      sl.busy = true;
      this.pendingReadbacks++;
      sl.buf.mapAsync(MAP_READ).then(() => {
        const data = sl.buf.getMappedRange();
        const c = new Uint32Array(data, 0, COUNTER_WORDS).slice();
        const state = new Uint32Array(data, COUNTER_WORDS * 4, pages * 2).slice();
        const nReq = Math.min(c[CTR.requests], REQ_CAP);
        const req = new Uint32Array(data, COUNTER_WORDS * 4 + pages * 8, nReq).slice();
        let gpuMs: number | null = null;
        if (this.queryBuf) {
          const t = new BigUint64Array(data, rbSize - 16, 2);
          if (t[1] > t[0]) gpuMs = Number(t[1] - t[0]) / 1e6;
        }
        sl.buf.unmap();
        sl.busy = false;
        this.pendingReadbacks--;
        if (this.streamer && s.streaming && !frozen) {
          this.streamer.feedback(req, state.subarray(0, pages), frame);
        }
        const st: VGFrameStats = {
          frame, instances: this.instanceCount,
          instancesVisible: c[CTR.instVisible], instancesFrustumCulled: c[CTR.instFrustumCulled], instancesOccluded: c[CTR.instOccluded],
          nodesVisited: c[CTR.nodesVisited], clustersTested: c[CTR.clustersTested], clustersLodRejected: c[CTR.clustersLodRejected],
          clustersFrustumCulled: c[CTR.clustersFrustumCulled], clustersOccluded: c[CTR.clustersOccluded],
          clustersHW: Math.min(c[CTR.vis0], VIS_CAP) + Math.min(c[CTR.vis1], VIS_CAP), clustersSW: Math.min(c[CTR.vis2], VIS_CAP) + Math.min(c[CTR.vis3], VIS_CAP),
          clustersPostPass: c[CTR.vis1] + c[CTR.vis3],
          trianglesHW: c[CTR.trisHW], trianglesSW: c[CTR.trisSW], requests: c[CTR.requests], overflow: c[CTR.overflow], gpuMs, cpuMs,
          residentPages: this.streamer?.stats.resident ?? 0, totalPages: this.totalPages,
          poolMB: (this.slotCount * PAGE_SLOT_VERTS * 24) / 2 ** 20, vramMB: this.vramBytes() / 2 ** 20,
          sourceTriangles: this.assets.reduce((s2, a) => s2 + a.tables.header.sourceTriangles, 0),
        };
        this.lastStats = st;
        this.statsWaiters.shift()?.(st);
      }).catch(() => { sl.busy = false; this.pendingReadbacks--; this.statsWaiters.shift()?.(this.lastStats as VGFrameStats); });
    } else {
      queueMicrotask(() => this.statsWaiters.shift()?.(this.lastStats as VGFrameStats));
    }
    if (this.streamer && s.streaming) this.streamer.update();
    return promise;
  }

  /** Approximate VRAM owned by the renderer (buffers + render targets). */
  vramBytes() {
    const bufs = [this.frameBuf, this.passBuf, this.geoBuf, this.instBuf, this.pageSlotBuf, this.pageStateBuf, this.workBuf, this.counterBuf, this.argsBuf, this.visBuf, this.poolBuf, this.swvisBuf];
    let n = bufs.reduce((s, b) => s + (b?.size ?? 0), 0);
    n += this.width * this.height * 8; // depth + id
    n += Math.ceil(this.width / 2) * Math.ceil(this.height / 2) * 4 * 1.34;
    return n;
  }

  /** Waits until streaming has nothing in flight (for tests/screenshots). */
  async settle(renderOnce: () => Promise<unknown>, maxFrames = 300) {
    for (let i = 0; i < maxFrames; i++) {
      await renderOnce();
      const st = this.streamer?.stats;
      if (!st || (st.loading === 0 && st.pending === 0 && (this.lastStats?.requests ?? 0) === 0)) return i + 1;
    }
    return maxFrames;
  }

  destroy() {
    this.device?.destroy();
  }
}

export { MAX_ERROR };
