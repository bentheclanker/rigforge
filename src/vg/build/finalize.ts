// Turns a built DAG into the streamable .rfvg layout: BVH over clusters, page packing, encoded pages.
import {
  C, CLUSTER_WORDS, FLAG_HAS_COLORS, MAX_ERROR, N, NODE_MAX_LEAF_CLUSTERS, NODE_WORDS, NO_PAGE, PAGE_MAX_TRIS, PAGE_MAX_VERTS,
  Sphere, VERTEX_BYTES, WriteInput, octEncode,
} from "../format";
import type { BuildCluster, BuildGroup } from "./dag";
import { mergeSpheres, morton3 } from "./geom";
import { MeshoptEncoder } from "./meshopt";

interface TreeNode {
  cull: Sphere;
  lod: Sphere;
  maxErr: number;
  children: TreeNode[];
  clusters: number[] | null; // leaf
}

export interface FinalizeInput {
  positions: Float32Array;
  normals: Float32Array;
  colors: Uint8Array | null;
  clusters: BuildCluster[];
  groups: BuildGroup[];
  sourceTriangles: number;
  sourceVertices: number;
  meta: Record<string, any>;
}

function centerExtent(cs: BuildCluster[], ids: number[]) {
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const id of ids) {
    const b = cs[id].bounds;
    const p = [b.x, b.y, b.z];
    for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], p[k]); max[k] = Math.max(max[k], p[k]); }
  }
  return { min, ext: [max[0] - min[0], max[1] - min[1], max[2] - min[2]] };
}

function buildTree(cs: BuildCluster[], ids: number[]): TreeNode {
  const make = (ids: number[]): TreeNode => {
    if (ids.length <= NODE_MAX_LEAF_CLUSTERS) return leaf(ids);
    let parts = [ids];
    for (let s = 0; s < 3; s++) {
      const next: number[][] = [];
      for (const p of parts) {
        if (p.length <= NODE_MAX_LEAF_CLUSTERS) { next.push(p); continue; }
        const { ext } = centerExtent(cs, p);
        const axis = ext[0] >= ext[1] && ext[0] >= ext[2] ? 0 : ext[1] >= ext[2] ? 1 : 2;
        const key = (id: number) => (axis === 0 ? cs[id].bounds.x : axis === 1 ? cs[id].bounds.y : cs[id].bounds.z);
        const sorted = [...p].sort((a, b) => key(a) - key(b));
        const h = sorted.length >> 1;
        next.push(sorted.slice(0, h), sorted.slice(h));
      }
      parts = next;
    }
    return inner(parts.map(make));
  };
  return make(ids);
  function leaf(ids: number[]): TreeNode {
    const fin = ids.filter((id) => cs[id].parentError < MAX_ERROR);
    const maxErr = fin.length < ids.length ? MAX_ERROR : Math.max(...fin.map((id) => cs[id].parentError));
    return {
      cull: mergeSpheres(ids.map((id) => cs[id].bounds)),
      lod: fin.length ? mergeSpheres(fin.map((id) => cs[id].parentSphere)) : mergeSpheres(ids.map((id) => cs[id].bounds)),
      maxErr, children: [], clusters: ids,
    };
  }
}

function inner(children: TreeNode[]): TreeNode {
  return {
    cull: mergeSpheres(children.map((c) => c.cull)),
    lod: mergeSpheres(children.map((c) => c.lod)),
    maxErr: Math.max(...children.map((c) => c.maxErr)),
    children, clusters: null,
  };
}

export function finalize(inp: FinalizeInput): WriteInput & { stats: Record<string, number> } {
  const cs = inp.clusters;
  // ---- BVH: one subtree per DAG level under a common root ----
  const byLevel = new Map<number, number[]>();
  cs.forEach((c, id) => {
    if (!byLevel.has(c.level)) byLevel.set(c.level, []);
    byLevel.get(c.level)!.push(id);
  });
  const levels = [...byLevel.keys()].sort((a, b) => a - b);
  const levelRoots = levels.map((l) => buildTree(cs, byLevel.get(l)!));
  const root = levelRoots.length === 1 && levelRoots[0].clusters === null ? levelRoots[0] : inner(levelRoots);
  // BFS flatten (children contiguous), assign final cluster order by leaf visit order.
  const flat: TreeNode[] = [];
  const firstChild = new Map<TreeNode, number>();
  const queue: TreeNode[] = [root];
  const depth = new Map<TreeNode, number>([[root, 1]]);
  let maxDepth = 1;
  while (queue.length) {
    const n = queue.shift()!;
    flat.push(n);
    if (n.children.length) {
      firstChild.set(n, flat.length + queue.length);
      for (const c of n.children) {
        depth.set(c, depth.get(n)! + 1);
        maxDepth = Math.max(maxDepth, depth.get(c)!);
        queue.push(c);
      }
    }
  }
  const order: number[] = [];
  const nodes = new Uint32Array(flat.length * NODE_WORDS);
  const nodesF = new Float32Array(nodes.buffer);
  flat.forEach((n, i) => {
    const o = i * NODE_WORDS;
    nodesF[o + N.cullSphere] = n.cull.x; nodesF[o + 1] = n.cull.y; nodesF[o + 2] = n.cull.z; nodesF[o + 3] = n.cull.r;
    nodesF[o + N.lodSphere] = n.lod.x; nodesF[o + 5] = n.lod.y; nodesF[o + 6] = n.lod.z; nodesF[o + 7] = n.lod.r;
    nodesF[o + N.maxParentError] = n.maxErr;
    if (n.clusters) {
      nodes[o + N.first] = order.length;
      nodes[o + N.count] = n.clusters.length;
      nodes[o + N.isLeaf] = 1;
      order.push(...n.clusters);
    } else {
      nodes[o + N.first] = firstChild.get(n)!;
      nodes[o + N.count] = n.children.length;
      nodes[o + N.isLeaf] = 0;
    }
  });
  const newIndex = new Int32Array(cs.length);
  order.forEach((id, i) => (newIndex[id] = i));

  // ---- Pages: roots first (always resident), then groups coarse → fine, spatially sorted ----
  const pageOf = new Int32Array(cs.length).fill(-1);
  const groupPage = new Int32Array(inp.groups.length).fill(-1);
  const pages: { clusters: number[]; verts: number; tris: number; groups: number[] }[] = [];
  let cur = { clusters: [] as number[], verts: 0, tris: 0, groups: [] as number[] };
  const fits = (v: number, t: number) => cur.verts + v <= PAGE_MAX_VERTS && cur.tris + t <= PAGE_MAX_TRIS;
  const flush = () => { if (cur.clusters.length) pages.push(cur); cur = { clusters: [], verts: 0, tris: 0, groups: [] }; };
  const roots = order.filter((id) => cs[id].parentError >= MAX_ERROR);
  for (const id of roots) {
    const c = cs[id];
    if (!fits(c.verts.length, c.tris.length / 3)) flush();
    cur.clusters.push(id); cur.verts += c.verts.length; cur.tris += c.tris.length / 3;
  }
  flush();
  const rootPageCount = pages.length;
  const allB = inp.groups.map((g) => g.sphere);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (const s of allB) { min[0] = Math.min(min[0], s.x); min[1] = Math.min(min[1], s.y); min[2] = Math.min(min[2], s.z); max[0] = Math.max(max[0], s.x); max[1] = Math.max(max[1], s.y); max[2] = Math.max(max[2], s.z); }
  const ext = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  const gOrder = inp.groups.map((g, i) => ({ i, level: g.level, m: morton3(g.sphere.x, g.sphere.y, g.sphere.z, min, ext) }));
  gOrder.sort((a, b) => b.level - a.level || a.m - b.m);
  for (const { i } of gOrder) {
    const g = inp.groups[i];
    let v = 0, t = 0;
    for (const id of g.members) { v += cs[id].verts.length; t += cs[id].tris.length / 3; }
    if (!fits(v, t)) flush();
    cur.groups.push(i);
    for (const id of g.members) { cur.clusters.push(id); cur.verts += cs[id].verts.length; cur.tris += cs[id].tris.length / 3; }
  }
  flush();
  pages.forEach((p, pi) => {
    for (const id of p.clusters) pageOf[id] = pi;
    for (const g of p.groups) groupPage[g] = pi;
  });

  // ---- Cluster table + page payloads ----
  const clusters = new Uint32Array(cs.length * CLUSTER_WORDS);
  const cf = new Float32Array(clusters.buffer);
  const P = inp.positions, Nn = inp.normals, Col = inp.colors;
  let rawBytes = 0, compBytes = 0;
  const outPages = pages.map((p, pi) => {
    const vbytes = new Uint8Array(p.verts * VERTEX_BYTES);
    const dv = new DataView(vbytes.buffer);
    const idx = new Uint32Array(p.tris * 3);
    let vo = 0, to = 0;
    for (const id of p.clusters) {
      const c = cs[id];
      const o = newIndex[id] * CLUSTER_WORDS;
      const w4 = (k: number, s: Sphere) => { cf[o + k] = s.x; cf[o + k + 1] = s.y; cf[o + k + 2] = s.z; cf[o + k + 3] = s.r; };
      w4(C.bounds, c.bounds); w4(C.lodSphere, c.lodSphere); cf[o + C.lodError] = c.lodError;
      w4(C.parentSphere, c.parentSphere); cf[o + C.parentError] = Math.min(c.parentError, MAX_ERROR);
      clusters[o + C.ownPage] = pi;
      clusters[o + C.childPage] = c.srcGroup >= 0 ? groupPage[c.srcGroup] : NO_PAGE;
      clusters[o + C.vertexOffset] = vo;
      clusters[o + C.triOffset] = to;
      clusters[o + C.counts] = c.verts.length | ((c.tris.length / 3) << 16);
      clusters[o + C.level] = c.level;
      clusters[o + C.ownGroup] = c.ownGroup >>> 0;
      clusters[o + C.srcGroup] = c.srcGroup >>> 0;
      for (let k = 0; k < c.verts.length; k++) {
        const g = c.verts[k], b = (vo + k) * VERTEX_BYTES;
        dv.setFloat32(b, P[g * 3], true); dv.setFloat32(b + 4, P[g * 3 + 1], true); dv.setFloat32(b + 8, P[g * 3 + 2], true);
        const [ox, oy] = octEncode(Nn[g * 3], Nn[g * 3 + 1], Nn[g * 3 + 2]);
        dv.setInt16(b + 12, ox, true); dv.setInt16(b + 14, oy, true);
        if (Col) { vbytes[b + 16] = Col[g * 4]; vbytes[b + 17] = Col[g * 4 + 1]; vbytes[b + 18] = Col[g * 4 + 2]; vbytes[b + 19] = Col[g * 4 + 3]; }
        else vbytes.fill(255, b + 16, b + 20);
      }
      for (let k = 0; k < c.tris.length; k++) idx[to * 3 + k] = vo + c.tris[k];
      vo += c.verts.length;
      to += c.tris.length / 3;
    }
    const vertexData = MeshoptEncoder.encodeVertexBuffer(vbytes, p.verts, VERTEX_BYTES);
    const indexData = MeshoptEncoder.encodeIndexBuffer(new Uint8Array(idx.buffer), idx.length, 4);
    rawBytes += vbytes.byteLength + idx.byteLength;
    compBytes += vertexData.byteLength + indexData.byteLength;
    const deps = new Set<number>();
    for (const g of p.groups) for (const gen of inp.groups[g].generated) if (pageOf[gen] !== pi && pageOf[gen] >= 0) deps.add(pageOf[gen]);
    return { vertexData, indexData, vertexCount: p.verts, triCount: p.tris, deps: [...deps].sort((a, b) => a - b) };
  });

  // ---- Header ----
  const amin = [Infinity, Infinity, Infinity], amax = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < P.length; i += 3) for (let k = 0; k < 3; k++) { amin[k] = Math.min(amin[k], P[i + k]); amax[k] = Math.max(amax[k], P[i + k]); }
  const sphere = mergeSpheres(cs.filter((c) => c.level === 0).map((c) => c.bounds));
  const totalTris = cs.reduce((s, c) => s + c.tris.length / 3, 0);
  const leafTris = cs.filter((c) => c.level === 0).reduce((s, c) => s + c.tris.length / 3, 0);
  const rootTris = roots.reduce((s, id) => s + cs[id].tris.length / 3, 0);
  const stats = {
    clusters: cs.length, groups: inp.groups.length, nodes: flat.length, pages: pages.length, rootPages: rootPageCount, levels: levels.length,
    maxDepth, leafTriangles: leafTris, allLevelTriangles: totalTris, rootClusters: roots.length, rootTriangles: rootTris,
    rawPageBytes: rawBytes, compressedPageBytes: compBytes,
  };
  return {
    header: {
      flags: Col ? FLAG_HAS_COLORS : 0, clusterCount: cs.length, nodeCount: flat.length, groupCount: inp.groups.length, maxDepth,
      levels: levels.length, sourceTriangles: inp.sourceTriangles, sourceVertices: inp.sourceVertices, rootPageCount,
      aabbMin: amin as [number, number, number], aabbMax: amax as [number, number, number], sphere,
    },
    clusters, nodes, pages: outPages, meta: { ...inp.meta, stats }, stats,
  };
}
