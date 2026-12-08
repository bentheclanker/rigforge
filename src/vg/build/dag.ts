// Nanite-style cluster DAG construction.
//
// level 0: split the mesh into ~128-triangle clusters.
// each round: partition the current frontier into groups of ~8 adjacent clusters, merge each group,
// simplify it to ~50% with the group border LOCKED (so neighbouring groups still match exactly),
// and re-split the result into new clusters. Repeat until one cluster (or nothing simplifies further).
//
// Error metrics: a group's error = simplification error + max(error of its clusters), so errors grow
// monotonically up the DAG; its sphere contains all child LOD spheres. Every cluster stores
//   lodSphere/lodError      = values of the group that produced it (0 for original clusters)
//   parentSphere/parentError = values of the group it was simplified in (MAX for roots)
// All clusters produced by one group share lod values, and all members of a group share parent values,
// so the runtime cut  (lod <= threshold < parent)  switches whole groups at once: crack-free and pop-free.
import type { Sphere } from "../format";
import { CLUSTER_MAX_TRIS, CLUSTER_MAX_VERTS, MAX_ERROR } from "../format";
import { MeshoptClusterizer, MeshoptSimplifier } from "./meshopt";
import { mergeSpheres, morton3, sphereOfPoints } from "./geom";

export interface BuildCluster {
  verts: Uint32Array; // global vertex ids
  tris: Uint8Array; // 3 local indices per triangle
  level: number;
  bounds: Sphere;
  lodSphere: Sphere;
  lodError: number;
  parentSphere: Sphere;
  parentError: number;
  ownGroup: number; // group this cluster was simplified in (-1 = root)
  srcGroup: number; // group that produced this cluster (-1 = original)
  attempts: number;
}

export interface BuildGroup {
  members: number[];
  generated: number[];
  error: number;
  sphere: Sphere;
  level: number;
}

export interface DagResult {
  clusters: BuildCluster[];
  groups: BuildGroup[];
  rounds: number;
}

export interface DagOptions {
  groupSize?: number; // target clusters per group (8)
  stopAt?: number; // stop when the frontier has this many clusters or fewer (1)
  maxAttempts?: number; // clusters that fail to simplify this many times become roots (3)
  onProgress?: (msg: string) => void;
}

export class DagBuilder {
  clusters: BuildCluster[] = [];
  groups: BuildGroup[] = [];
  private stamp: Int32Array;
  private local: Int32Array;
  private stampId = 0;
  sloppyFallback = !(typeof process !== "undefined" && process.env?.VG_NO_SLOPPY);
  sloppyGroups = 0;

  constructor(public positions: Float32Array) {
    const n = positions.length / 3;
    this.stamp = new Int32Array(n);
    this.local = new Int32Array(n);
  }

  /** Compacts global-index triangles to a local vertex set. */
  private compact(globalIdx: Uint32Array) {
    this.stampId++;
    const verts: number[] = [];
    const localIdx = new Uint32Array(globalIdx.length);
    for (let i = 0; i < globalIdx.length; i++) {
      const g = globalIdx[i];
      if (this.stamp[g] !== this.stampId) {
        this.stamp[g] = this.stampId;
        this.local[g] = verts.length;
        verts.push(g);
      }
      localIdx[i] = this.local[g];
    }
    const lp = new Float32Array(verts.length * 3);
    const P = this.positions;
    for (let i = 0; i < verts.length; i++) {
      const o = verts[i] * 3;
      lp[i * 3] = P[o]; lp[i * 3 + 1] = P[o + 1]; lp[i * 3 + 2] = P[o + 2];
    }
    return { verts: Uint32Array.from(verts), localIdx, localPos: lp };
  }

  /** Splits triangles (global ids) into clusters of <= 128 triangles / 128 vertices. */
  clusterize(globalIdx: Uint32Array, level: number): BuildCluster[] {
    if (!globalIdx.length) return [];
    const { verts, localIdx, localPos } = this.compact(globalIdx);
    const m = MeshoptClusterizer.buildMeshlets(localIdx, localPos, 3, CLUSTER_MAX_VERTS, CLUSTER_MAX_TRIS, 0.0);
    const out: BuildCluster[] = [];
    for (let i = 0; i < m.meshletCount; i++) {
      const vo = m.meshlets[i * 4], to = m.meshlets[i * 4 + 1], vc = m.meshlets[i * 4 + 2], tc = m.meshlets[i * 4 + 3];
      const cv = new Uint32Array(vc);
      for (let k = 0; k < vc; k++) cv[k] = verts[m.vertices[vo + k]];
      const ct = m.triangles.slice(to, to + tc * 3);
      const b = sphereOfPoints(this.positions, cv);
      out.push({
        verts: cv, tris: ct, level, bounds: b, lodSphere: { ...b }, lodError: 0,
        parentSphere: { x: 0, y: 0, z: 0, r: 0 }, parentError: MAX_ERROR, ownGroup: -1, srcGroup: -1, attempts: 0,
      });
    }
    return out;
  }

  addLevel0(globalIdx: Uint32Array) {
    const cs = this.clusterize(globalIdx, 0);
    const base = this.clusters.length;
    this.clusters.push(...cs);
    return cs.map((_, i) => base + i);
  }

  /** Groups clusters by shared edges (greedy growth from Morton-ordered seeds). */
  partition(ids: number[], groupSize: number): number[][] {
    const n = this.positions.length / 3;
    const pos = new Map<number, number>(); // cluster id -> position in ids
    ids.forEach((id, i) => pos.set(id, i));
    const adj: Map<number, number>[] = ids.map(() => new Map());
    const edgeOwner = new Map<number, number>();
    for (let i = 0; i < ids.length; i++) {
      const c = this.clusters[ids[i]];
      const t = c.tris, v = c.verts;
      for (let k = 0; k < t.length; k += 3) {
        for (let e = 0; e < 3; e++) {
          const a = v[t[k + e]], b = v[t[k + ((e + 1) % 3)]];
          const key = a < b ? a * n + b : b * n + a;
          const o = edgeOwner.get(key);
          if (o === undefined) edgeOwner.set(key, i);
          else if (o !== i && o >= 0) {
            adj[i].set(o, (adj[i].get(o) || 0) + 1);
            adj[o].set(i, (adj[o].get(i) || 0) + 1);
            edgeOwner.set(key, -1);
          }
        }
      }
    }
    edgeOwner.clear();
    // Morton order of centres
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (const id of ids) {
      const b = this.clusters[id].bounds;
      min[0] = Math.min(min[0], b.x); min[1] = Math.min(min[1], b.y); min[2] = Math.min(min[2], b.z);
      max[0] = Math.max(max[0], b.x); max[1] = Math.max(max[1], b.y); max[2] = Math.max(max[2], b.z);
    }
    const ext = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
    const order = ids.map((id, i) => ({ i, m: morton3(this.clusters[id].bounds.x, this.clusters[id].bounds.y, this.clusters[id].bounds.z, min, ext) }));
    order.sort((a, b) => a.m - b.m);
    const assigned = new Int32Array(ids.length).fill(-1);
    const groups: number[][] = [];
    for (const { i: seed } of order) {
      if (assigned[seed] >= 0) continue;
      const g = [seed];
      const gid = groups.length;
      assigned[seed] = gid;
      const cand = new Map<number, number>();
      for (const [nb, w] of adj[seed]) if (assigned[nb] < 0) cand.set(nb, w);
      while (g.length < groupSize && cand.size) {
        let best = -1, bw = -1;
        for (const [nb, w] of cand) if (w > bw) { bw = w; best = nb; }
        cand.delete(best);
        if (assigned[best] >= 0) continue;
        g.push(best);
        assigned[best] = gid;
        for (const [nb, w] of adj[best]) if (assigned[nb] < 0) cand.set(nb, (cand.get(nb) || 0) + w);
      }
      groups.push(g);
    }
    // Merge tiny groups into an adjacent (or spatially nearby) group.
    const merged = new Int32Array(groups.length).fill(-1);
    const sizes = groups.map((g) => g.length);
    for (let gi = 0; gi < groups.length; gi++) {
      if (sizes[gi] > Math.max(2, groupSize >> 2)) continue;
      let target = -1, bw = 0;
      for (const m of groups[gi]) for (const [nb, w] of adj[m]) {
        let tg = assigned[nb];
        while (merged[tg] >= 0) tg = merged[tg];
        if (tg !== gi && sizes[tg] + sizes[gi] <= groupSize * 2 && w > bw) { bw = w; target = tg; }
      }
      if (target < 0) {
        // nearest group among neighbours in creation (Morton) order
        let bd = Infinity;
        const c = this.clusters[ids[groups[gi][0]]].bounds;
        for (let d = -6; d <= 6; d++) {
          let tg = gi + d;
          if (d === 0 || tg < 0 || tg >= groups.length) continue;
          while (merged[tg] >= 0) tg = merged[tg];
          if (tg === gi || sizes[tg] + sizes[gi] > groupSize * 2) continue;
          const o = this.clusters[ids[groups[tg][0]]].bounds;
          const dist = Math.hypot(c.x - o.x, c.y - o.y, c.z - o.z);
          if (dist < bd) { bd = dist; target = tg; }
        }
      }
      if (target >= 0) {
        merged[gi] = target;
        sizes[target] += sizes[gi];
        sizes[gi] = 0;
      }
    }
    const final = new Map<number, number[]>();
    for (let gi = 0; gi < groups.length; gi++) {
      let tg = gi;
      while (merged[tg] >= 0) tg = merged[tg];
      if (!final.has(tg)) final.set(tg, []);
      final.get(tg)!.push(...groups[gi].map((i) => ids[i]));
    }
    return [...final.values()];
  }

  /** Runs simplification rounds on `frontier` until done. Returns the remaining frontier. */
  run(frontier: number[], opts: DagOptions = {}): { frontier: number[]; rounds: number } {
    const groupSize = opts.groupSize ?? 16;
    const stopAt = opts.stopAt ?? 1;
    const maxAttempts = opts.maxAttempts ?? 3;
    let rounds = 0;
    let W = frontier.filter((id) => this.clusters[id].attempts < maxAttempts);
    let parked = frontier.filter((id) => this.clusters[id].attempts >= maxAttempts);
    while (W.length > stopAt) {
      rounds++;
      const groups = this.partition(W, groupSize);
      const next: number[] = [];
      let progressed = false;
      for (const g of groups) {
        const r = this.simplifyGroup(g);
        if (r) {
          next.push(...r);
          progressed = true;
        } else {
          for (const id of g) {
            const c = this.clusters[id];
            c.attempts++;
            (c.attempts >= maxAttempts ? parked : next).push(id);
          }
        }
      }
      opts.onProgress?.(`round ${rounds}: ${W.length} → ${next.length} clusters (${groups.length} groups)`);
      W = next;
      if (!progressed && W.every((id) => this.clusters[id].attempts >= maxAttempts)) break;
    }
    return { frontier: [...W, ...parked], rounds };
  }

  /** Merges + simplifies one group. Returns new cluster ids, or null if it didn't simplify enough. */
  simplifyGroup(ids: number[]): number[] | null {
    let triCount = 0;
    for (const id of ids) triCount += this.clusters[id].tris.length / 3;
    const merged = new Uint32Array(triCount * 3);
    let w = 0;
    for (const id of ids) {
      const c = this.clusters[id];
      for (let k = 0; k < c.tris.length; k++) merged[w++] = c.verts[c.tris[k]];
    }
    const { verts, localIdx, localPos } = this.compact(merged);
    const target = Math.floor(triCount / 2) * 3;
    let [simp, err] = MeshoptSimplifier.simplify(localIdx, localPos, 3, target, 1e30, ["LockBorder", "ErrorAbsolute"]);
    if (simp.length / 3 > triCount * 0.85 && this.sloppyFallback) {
      // stuck (typically: little interior left between locked borders) -> sloppy simplification with the
      // group border vertices locked; error is scaled up to account for the lower quality (as in meshoptimizer's clusterlod)
      const lock = borderLocks(localIdx, verts.length);
      const [s2, e2] = MeshoptSimplifier.simplifySloppy(localIdx, localPos, 3, lock, target, 3.4e38);
      if (s2.length / 3 <= triCount * 0.85 && bordersIntact(localIdx, s2, lock)) {
        simp = s2;
        err = e2 * MeshoptSimplifier.getScale(localPos, 3) * 2;
        this.sloppyGroups++;
      }
    }
    if (simp.length / 3 > triCount * 0.85) return null;
    let maxChild = 0, level = 0;
    for (const id of ids) {
      maxChild = Math.max(maxChild, this.clusters[id].lodError);
      level = Math.max(level, this.clusters[id].level);
    }
    // monotonic: never below any child's error (meshoptimizer clusterlod: max(previous, current))
    const error = Math.max(err, maxChild);
    const sphere = mergeSpheres(ids.map((id) => this.clusters[id].lodSphere));
    const gid = this.groups.length;
    const simpGlobal = new Uint32Array(simp.length);
    for (let i = 0; i < simp.length; i++) simpGlobal[i] = verts[simp[i]];
    const fresh = this.clusterize(simpGlobal, level + 1);
    const base = this.clusters.length;
    for (const c of fresh) {
      c.lodSphere = { ...sphere };
      c.lodError = error;
      c.srcGroup = gid;
      this.clusters.push(c);
    }
    for (const id of ids) {
      const c = this.clusters[id];
      c.parentSphere = { ...sphere };
      c.parentError = error;
      c.ownGroup = gid;
    }
    const generated = fresh.map((_, i) => base + i);
    this.groups.push({ members: [...ids], generated, error, sphere, level });
    return generated;
  }
}

/** Vertices on the open border of a triangle set (edges used by exactly one triangle). */
function borderLocks(idx: Uint32Array, nverts: number): Uint8Array {
  const count = new Map<number, number>();
  for (let t = 0; t < idx.length; t += 3) for (let e = 0; e < 3; e++) {
    const a = idx[t + e], b = idx[t + ((e + 1) % 3)];
    const k = a < b ? a * nverts + b : b * nverts + a;
    count.set(k, (count.get(k) || 0) + 1);
  }
  const lock = new Uint8Array(nverts);
  for (const [k, c] of count) if (c === 1) { lock[Math.floor(k / nverts)] = 1; lock[k % nverts] = 1; }
  return lock;
}

/** True if every border edge of `before` (both ends locked) still exists in `after` exactly once. */
function bordersIntact(before: Uint32Array, after: Uint32Array, lock: Uint8Array): boolean {
  const n = lock.length;
  const edges = (idx: Uint32Array) => {
    const m = new Map<number, number>();
    for (let t = 0; t < idx.length; t += 3) for (let e = 0; e < 3; e++) {
      const a = idx[t + e], b = idx[t + ((e + 1) % 3)];
      if (!lock[a] || !lock[b]) continue;
      const k = a < b ? a * n + b : b * n + a;
      m.set(k, (m.get(k) || 0) + 1);
    }
    return m;
  };
  const eb = edges(before), ea = edges(after);
  for (const [k, c] of eb) if (c === 1 && ea.get(k) !== 1) return false;
  return true;
}
