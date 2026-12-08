// .rfvg: RigForge Virtual Geometry. A page-based, streamable cluster-DAG format (little-endian).
//
// [header 128 B][cluster table][BVH node table][page table][page deps][meta JSON][page data ...]
// Everything before the page data is small and read once when opening; pages are streamed on demand.
// Cluster and node records are laid out exactly as the GPU reads them (see runtime/shaders.ts).

export const RFVG_MAGIC = 0x47564652; // "RFVG"
export const RFVG_VERSION = 1;
export const HEADER_BYTES = 128;
export const CLUSTER_WORDS = 24; // 96 bytes
export const NODE_WORDS = 12; // 48 bytes
export const PAGE_WORDS = 8; // 32 bytes
export const VERTEX_BYTES = 20; // pos f32x3, normal oct snorm16x2, color rgba8
export const NO_PAGE = 0xffffffff;
export const MAX_ERROR = 3.0e38; // "infinite" parent error (roots); finite so WGSL math stays well-defined
export const PAGE_MAX_VERTS = 8192;
export const PAGE_MAX_TRIS = 8192;
export const CLUSTER_MAX_TRIS = 128;
export const CLUSTER_MAX_VERTS = 128;
export const NODE_MAX_LEAF_CLUSTERS = 32;

export const FLAG_HAS_COLORS = 1;

export interface Sphere { x: number; y: number; z: number; r: number }

export interface VGHeader {
  version: number;
  flags: number;
  clusterCount: number;
  nodeCount: number;
  pageCount: number;
  groupCount: number;
  maxDepth: number;
  levels: number;
  sourceTriangles: number;
  sourceVertices: number;
  rootPageCount: number;
  aabbMin: [number, number, number];
  aabbMax: [number, number, number];
  sphere: Sphere;
  clusterTableOffset: number;
  nodeTableOffset: number;
  pageTableOffset: number;
  depsOffset: number;
  pageDataOffset: number;
  metaOffset: number;
  metaLength: number;
}

export interface PageEntry {
  fileOffset: number;
  vertexBytes: number; // compressed
  indexBytes: number; // compressed
  vertexCount: number;
  triCount: number;
  deps: number[];
}

/** In-memory form of an .rfvg file's tables (pages are fetched separately). */
export interface VGTables {
  header: VGHeader;
  clusters: Uint32Array; // CLUSTER_WORDS per cluster (float fields are bit-cast)
  clustersF: Float32Array; // same memory viewed as f32
  nodes: Uint32Array;
  nodesF: Float32Array;
  pages: PageEntry[];
  meta: Record<string, any>;
}

// Cluster record word offsets
export const C = {
  bounds: 0, lodSphere: 4, lodError: 8, parentSphere: 9, parentError: 13,
  ownPage: 14, childPage: 15, vertexOffset: 16, triOffset: 17, counts: 18, level: 19, ownGroup: 20, srcGroup: 21,
} as const;
// Node record word offsets
export const N = { cullSphere: 0, lodSphere: 4, maxParentError: 8, first: 9, count: 10, isLeaf: 11 } as const;

/** Decoded page: GPU-ready vertices (5 words each) and triangles (3 x u8 cluster-local indices packed in a u32). */
export interface DecodedPage {
  vertices: Uint32Array; // vertexCount * 5
  triangles: Uint32Array; // triCount
}

export function readHeader(buf: ArrayBuffer | Uint8Array): VGHeader {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint32(0, true) !== RFVG_MAGIC) throw new Error("Not an .rfvg file (bad magic).");
  const version = dv.getUint32(4, true);
  if (version !== RFVG_VERSION) throw new Error(`Unsupported .rfvg version ${version}.`);
  const f = (o: number) => dv.getFloat32(o, true);
  const u = (o: number) => dv.getUint32(o, true);
  return {
    version, flags: u(8), clusterCount: u(12), nodeCount: u(16), pageCount: u(20), groupCount: u(24), maxDepth: u(28), levels: u(32),
    sourceTriangles: u(36), sourceVertices: u(40), rootPageCount: u(44),
    aabbMin: [f(48), f(52), f(56)], aabbMax: [f(60), f(64), f(68)], sphere: { x: f(72), y: f(76), z: f(80), r: f(84) },
    clusterTableOffset: u(88), nodeTableOffset: u(92), pageTableOffset: u(96), depsOffset: u(100), pageDataOffset: u(104),
    metaOffset: u(112), metaLength: u(116),
  };
}

/** Parses everything before the page data (pass at least header.pageDataOffset bytes). */
export function readTables(buf: ArrayBuffer | Uint8Array): VGTables {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const h = readHeader(u8);
  if (u8.byteLength < h.pageDataOffset) throw new Error("Truncated .rfvg tables.");
  const copyWords = (off: number, words: number) => {
    const out = new Uint32Array(words);
    new Uint8Array(out.buffer).set(u8.subarray(off, off + words * 4));
    return out;
  };
  const clusters = copyWords(h.clusterTableOffset, h.clusterCount * CLUSTER_WORDS);
  const nodes = copyWords(h.nodeTableOffset, h.nodeCount * NODE_WORDS);
  const pt = copyWords(h.pageTableOffset, h.pageCount * PAGE_WORDS);
  const depsWords = (h.metaOffset - h.depsOffset) / 4;
  const deps = copyWords(h.depsOffset, depsWords);
  const pages: PageEntry[] = [];
  for (let i = 0; i < h.pageCount; i++) {
    const o = i * PAGE_WORDS;
    const depStart = pt[o + 6], depCount = pt[o + 7];
    pages.push({
      fileOffset: pt[o] + pt[o + 1] * 4294967296,
      vertexBytes: pt[o + 2], indexBytes: pt[o + 3], vertexCount: pt[o + 4], triCount: pt[o + 5],
      deps: Array.from(deps.subarray(depStart, depStart + depCount)),
    });
  }
  const meta = h.metaLength ? JSON.parse(new TextDecoder().decode(u8.subarray(h.metaOffset, h.metaOffset + h.metaLength))) : {};
  return { header: h, clusters, clustersF: new Float32Array(clusters.buffer), nodes, nodesF: new Float32Array(nodes.buffer), pages, meta };
}

export interface WriteInput {
  header: Omit<VGHeader, "version" | "clusterTableOffset" | "nodeTableOffset" | "pageTableOffset" | "depsOffset" | "pageDataOffset" | "metaOffset" | "metaLength" | "pageCount">;
  clusters: Uint32Array;
  nodes: Uint32Array;
  pages: { vertexData: Uint8Array; indexData: Uint8Array; vertexCount: number; triCount: number; deps: number[] }[];
  meta: Record<string, any>;
}

/** Serialises to a list of byte chunks (concatenate or stream them to disk in order). */
export function writeRfvg(w: WriteInput): { chunks: Uint8Array[]; size: number } {
  const align = (n: number) => (n + 3) & ~3;
  const depsAll: number[] = [];
  const pageWords = new Uint32Array(w.pages.length * PAGE_WORDS);
  const metaBytes = new TextEncoder().encode(JSON.stringify(w.meta));
  const clusterTableOffset = HEADER_BYTES;
  const nodeTableOffset = clusterTableOffset + w.clusters.byteLength;
  const pageTableOffset = nodeTableOffset + w.nodes.byteLength;
  for (const p of w.pages) depsAll.push(...p.deps);
  const depsOffset = pageTableOffset + pageWords.byteLength;
  const metaOffset = depsOffset + depsAll.length * 4;
  const pageDataOffset = align(metaOffset + metaBytes.byteLength);
  let off = pageDataOffset, depCursor = 0;
  const pageChunks: Uint8Array[] = [];
  w.pages.forEach((p, i) => {
    const o = i * PAGE_WORDS;
    pageWords[o] = off % 4294967296;
    pageWords[o + 1] = Math.floor(off / 4294967296);
    pageWords[o + 2] = p.vertexData.byteLength;
    pageWords[o + 3] = p.indexData.byteLength;
    pageWords[o + 4] = p.vertexCount;
    pageWords[o + 5] = p.triCount;
    pageWords[o + 6] = depCursor;
    pageWords[o + 7] = p.deps.length;
    depCursor += p.deps.length;
    const pad = align(p.vertexData.byteLength + p.indexData.byteLength) - (p.vertexData.byteLength + p.indexData.byteLength);
    pageChunks.push(p.vertexData, p.indexData);
    if (pad) pageChunks.push(new Uint8Array(pad));
    off += p.vertexData.byteLength + p.indexData.byteLength + pad;
  });
  const header = new ArrayBuffer(HEADER_BYTES);
  const dv = new DataView(header);
  const h = w.header;
  const u = (o: number, v: number) => dv.setUint32(o, v >>> 0, true);
  const f = (o: number, v: number) => dv.setFloat32(o, v, true);
  u(0, RFVG_MAGIC); u(4, RFVG_VERSION); u(8, h.flags); u(12, h.clusterCount); u(16, h.nodeCount); u(20, w.pages.length); u(24, h.groupCount);
  u(28, h.maxDepth); u(32, h.levels); u(36, h.sourceTriangles); u(40, h.sourceVertices); u(44, h.rootPageCount);
  h.aabbMin.forEach((v, i) => f(48 + i * 4, v)); h.aabbMax.forEach((v, i) => f(60 + i * 4, v));
  f(72, h.sphere.x); f(76, h.sphere.y); f(80, h.sphere.z); f(84, h.sphere.r);
  u(88, clusterTableOffset); u(92, nodeTableOffset); u(96, pageTableOffset); u(100, depsOffset); u(104, pageDataOffset);
  u(112, metaOffset); u(116, metaBytes.byteLength);
  const tablePad = new Uint8Array(pageDataOffset - (metaOffset + metaBytes.byteLength));
  const chunks = [
    new Uint8Array(header), new Uint8Array(w.clusters.buffer, w.clusters.byteOffset, w.clusters.byteLength),
    new Uint8Array(w.nodes.buffer, w.nodes.byteOffset, w.nodes.byteLength), new Uint8Array(pageWords.buffer),
    new Uint8Array(new Uint32Array(depsAll).buffer), metaBytes, tablePad, ...pageChunks,
  ];
  return { chunks, size: off };
}

export function concatChunks(chunks: Uint8Array[]): Uint8Array {
  const n = chunks.reduce((s, c) => s + c.byteLength, 0);
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

// ---- vertex packing helpers ----

export function octEncode(nx: number, ny: number, nz: number): [number, number] {
  const l1 = Math.abs(nx) + Math.abs(ny) + Math.abs(nz) || 1;
  let x = nx / l1, y = ny / l1;
  if (nz < 0) {
    const ox = (1 - Math.abs(y)) * (x >= 0 ? 1 : -1);
    const oy = (1 - Math.abs(x)) * (y >= 0 ? 1 : -1);
    x = ox;
    y = oy;
  }
  return [Math.round(Math.max(-1, Math.min(1, x)) * 32767), Math.round(Math.max(-1, Math.min(1, y)) * 32767)];
}

export function octDecode(sx: number, sy: number): [number, number, number] {
  let x = sx / 32767, y = sy / 32767;
  const z = 1 - Math.abs(x) - Math.abs(y);
  const t = Math.max(-z, 0);
  x += x >= 0 ? -t : t;
  y += y >= 0 ? -t : t;
  const l = Math.hypot(x, y, z) || 1;
  return [x / l, y / l, z / l];
}

/** Decodes a page's compressed buffers into GPU-ready arrays. `clusterBases` maps triangles back to cluster-local indices. */
export function decodePage(
  decoder: { decodeVertexBuffer: (t: Uint8Array, c: number, s: number, src: Uint8Array) => void; decodeIndexBuffer: (t: Uint8Array, c: number, s: number, src: Uint8Array) => void },
  entry: PageEntry,
  data: Uint8Array,
  triClusterVertexBase: (tri: number) => number,
): DecodedPage {
  const vbytes = new Uint8Array(entry.vertexCount * VERTEX_BYTES);
  decoder.decodeVertexBuffer(vbytes, entry.vertexCount, VERTEX_BYTES, data.subarray(0, entry.vertexBytes));
  const idx = new Uint32Array(entry.triCount * 3);
  decoder.decodeIndexBuffer(new Uint8Array(idx.buffer), entry.triCount * 3, 4, data.subarray(entry.vertexBytes, entry.vertexBytes + entry.indexBytes));
  const tris = new Uint32Array(entry.triCount);
  for (let t = 0; t < entry.triCount; t++) {
    const b = triClusterVertexBase(t);
    tris[t] = (idx[t * 3] - b) | ((idx[t * 3 + 1] - b) << 8) | ((idx[t * 3 + 2] - b) << 16);
  }
  return { vertices: new Uint32Array(vbytes.buffer), triangles: tris };
}

/** For each page, a per-triangle lookup of the owning cluster's vertex base (built from the cluster table). */
export function pageTriangleBases(t: VGTables): Map<number, Uint32Array> {
  const out = new Map<number, Uint32Array>();
  for (let p = 0; p < t.pages.length; p++) out.set(p, new Uint32Array(t.pages[p].triCount));
  for (let c = 0; c < t.header.clusterCount; c++) {
    const o = c * CLUSTER_WORDS;
    const page = t.clusters[o + C.ownPage];
    const arr = out.get(page)!;
    const triCount = t.clusters[o + C.counts] >>> 16;
    arr.fill(t.clusters[o + C.vertexOffset], t.clusters[o + C.triOffset], t.clusters[o + C.triOffset] + triCount);
  }
  return out;
}
