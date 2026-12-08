// CPU reference of the runtime LOD cut + culling. The WGSL kernels implement the same rules; this
// version backs the unit tests (watertight cut, streaming closure) and the WebGL fallback.
import { C, CLUSTER_WORDS, MAX_ERROR, N, NODE_WORDS, NO_PAGE, VGTables } from "./format";

export interface SelectView {
  eye: [number, number, number]; // camera position in object space
  scale?: number; // uniform instance scale (object → world)
  screenHeight: number; // px
  fovY: number; // radians
  znear: number;
  planes?: number[][]; // optional object-space frustum planes (a,b,c,d), inside when a*x+b*y+c*z+d >= 0
}

export function errorScale(v: SelectView) {
  return v.screenHeight / (2 * Math.tan(v.fovY / 2));
}

/** Screen-space size in px of `err` at the nearest point of sphere (x,y,z,r). */
export function projectedError(v: SelectView, x: number, y: number, z: number, r: number, err: number) {
  if (err >= MAX_ERROR) return Infinity;
  const s = v.scale ?? 1;
  const d = Math.hypot(x - v.eye[0], y - v.eye[1], z - v.eye[2]) * s - r * s;
  return (err * s) / Math.max(d, v.znear) * errorScale(v);
}

function sphereVisible(v: SelectView, x: number, y: number, z: number, r: number) {
  if (!v.planes) return true;
  for (const p of v.planes) if (p[0] * x + p[1] * y + p[2] * z + p[3] < -r) return false;
  return true;
}

export interface SelectResult {
  clusters: number[];
  requests: Set<number>; // pages wanted for refinement
  usedPages: Set<number>;
  nodesVisited: number;
}

/** Decision for one cluster (identical to the WGSL `cluster_decision`). */
export function clusterDecision(t: VGTables, c: number, v: SelectView, threshold: number, resident: (p: number) => boolean) {
  const o = c * CLUSTER_WORDS, f = t.clustersF, u = t.clusters;
  const own = u[o + C.ownPage];
  const child = u[o + C.childPage];
  const refine = projectedError(v, f[o + C.lodSphere], f[o + 5], f[o + 6], f[o + 7], f[o + C.lodError]) > threshold;
  const canRefine = child !== NO_PAGE && resident(child);
  const parentOk = projectedError(v, f[o + C.parentSphere], f[o + 10], f[o + 11], f[o + 12], f[o + C.parentError]) > threshold;
  const render = resident(own) && (!refine || !canRefine) && parentOk;
  const request = refine && child !== NO_PAGE && !resident(child) && resident(own) && parentOk;
  return { render, request, child, own };
}

/** Brute force over every cluster (reference). */
export function selectBrute(t: VGTables, v: SelectView, threshold: number, resident: (p: number) => boolean): SelectResult {
  const out: SelectResult = { clusters: [], requests: new Set(), usedPages: new Set(), nodesVisited: 0 };
  for (let c = 0; c < t.header.clusterCount; c++) {
    const d = clusterDecision(t, c, v, threshold, resident);
    if (d.request) out.requests.add(d.child);
    if (d.render) {
      const o = c * CLUSTER_WORDS, f = t.clustersF;
      if (!sphereVisible(v, f[o], f[o + 1], f[o + 2], f[o + 3])) continue;
      out.clusters.push(c);
      out.usedPages.add(d.own);
    }
  }
  return out;
}

/** Hierarchical traversal (what the GPU does, level by level). */
export function selectBVH(t: VGTables, v: SelectView, threshold: number, resident: (p: number) => boolean): SelectResult {
  const out: SelectResult = { clusters: [], requests: new Set(), usedPages: new Set(), nodesVisited: 0 };
  let queue = [0];
  const f = t.nodesF, u = t.nodes;
  while (queue.length) {
    const next: number[] = [];
    for (const n of queue) {
      out.nodesVisited++;
      const o = n * NODE_WORDS;
      if (!sphereVisible(v, f[o + N.cullSphere], f[o + 1], f[o + 2], f[o + 3])) continue;
      if (!(projectedError(v, f[o + N.lodSphere], f[o + 5], f[o + 6], f[o + 7], f[o + N.maxParentError]) > threshold)) continue;
      const first = u[o + N.first], count = u[o + N.count];
      if (u[o + N.isLeaf]) {
        for (let c = first; c < first + count; c++) {
          const d = clusterDecision(t, c, v, threshold, resident);
          if (d.request) out.requests.add(d.child);
          if (!d.render) continue;
          const co = c * CLUSTER_WORDS;
          if (!sphereVisible(v, t.clustersF[co], t.clustersF[co + 1], t.clustersF[co + 2], t.clustersF[co + 3])) continue;
          out.clusters.push(c);
          out.usedPages.add(d.own);
        }
      } else for (let k = 0; k < count; k++) next.push(first + k);
    }
    queue = next;
  }
  return out;
}

/** Root pages (always resident) and dependency closure helper for streaming. */
export function rootPages(t: VGTables) {
  return Array.from({ length: t.header.rootPageCount }, (_, i) => i);
}

export function closeOverDeps(t: VGTables, pages: Iterable<number>) {
  const set = new Set<number>(rootPages(t));
  const stack = [...pages];
  while (stack.length) {
    const p = stack.pop()!;
    if (set.has(p)) continue;
    set.add(p);
    for (const d of t.pages[p].deps) if (!set.has(d)) stack.push(d);
  }
  return set;
}
