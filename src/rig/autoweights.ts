// Local automatic skin weights (no network, no key).
// Approximates Pinocchio-style "bone heat": each vertex is anchored to its nearest bone with a strength
// that falls off with distance, then weights diffuse over the mesh surface (graph Laplacian), so joints
// blend smoothly and disconnected pieces follow their nearest bone.

export interface AutoWeightBone {
  name: string;
  head: [number, number, number];
  tail: [number, number, number];
  deform: boolean;
}

export interface AutoWeightInput {
  positions: Float32Array; // world-space xyz per vertex
  faces: number[][];       // vertex indices per polygon
  bones: AutoWeightBone[];
  iterations?: number;
  maxInfluences?: number;
}

export type AutoWeightResult = Record<string, number[]>;

function segDist2(px: number, py: number, pz: number, a: number[], b: number[]): number {
  const abx = b[0] - a[0], aby = b[1] - a[1], abz = b[2] - a[2];
  const apx = px - a[0], apy = py - a[1], apz = pz - a[2];
  const len2 = abx * abx + aby * aby + abz * abz;
  let t = len2 > 0 ? (apx * abx + apy * aby + apz * abz) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const dx = apx - abx * t, dy = apy - aby * t, dz = apz - abz * t;
  return dx * dx + dy * dy + dz * dz;
}

export function computeAutoWeights(input: AutoWeightInput, onProgress?: (f: number) => void): AutoWeightResult {
  const { positions: P, faces } = input;
  const n = P.length / 3;
  const iterations = input.iterations ?? 40;
  const maxInf = input.maxInfluences ?? 4;
  const bones = input.bones.map((b, i) => ({ ...b, i })).filter((b) => b.deform);
  const B = bones.length;
  const result: AutoWeightResult = {};
  for (const b of input.bones) result[b.name] = new Array(n).fill(0);
  if (!B || !n) return result;

  // Adjacency (CSR) and mean edge length.
  const nbrSets: Set<number>[] = Array.from({ length: n }, () => new Set<number>());
  let edgeSum = 0, edgeCnt = 0;
  for (const f of faces) {
    for (let k = 0; k < f.length; k++) {
      const a = f[k], c = f[(k + 1) % f.length];
      if (a === c) continue;
      if (!nbrSets[a].has(c)) {
        nbrSets[a].add(c);
        nbrSets[c].add(a);
        edgeSum += Math.hypot(P[a * 3] - P[c * 3], P[a * 3 + 1] - P[c * 3 + 1], P[a * 3 + 2] - P[c * 3 + 2]);
        edgeCnt++;
      }
    }
  }
  const off = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) off[i + 1] = off[i] + nbrSets[i].size;
  const adj = new Int32Array(off[n]);
  for (let i = 0; i < n; i++) {
    let k = off[i];
    for (const j of nbrSets[i]) adj[k++] = j;
  }
  const meanEdge = edgeCnt ? edgeSum / edgeCnt : 0.01;

  // Distances to every deform bone; nearest bone and anchor strength.
  const dist = new Float32Array(n * B);
  const nearest = new Int32Array(n);
  const H = new Float32Array(n);
  for (let v = 0; v < n; v++) {
    let best = Infinity, bi = 0;
    for (let b = 0; b < B; b++) {
      const d = Math.sqrt(segDist2(P[v * 3], P[v * 3 + 1], P[v * 3 + 2], bones[b].head, bones[b].tail));
      dist[v * B + b] = d;
      if (d < best) {
        best = d;
        bi = b;
      }
    }
    nearest[v] = bi;
    const r = meanEdge / Math.max(best, meanEdge * 0.5);
    H[v] = 6 * r * r;
  }

  // Soft anchors: bones almost as close as the nearest share the vertex (so joints split evenly).
  const anchor = new Float32Array(n * B);
  for (let v = 0; v < n; v++) {
    const dn = Math.max(dist[v * B + nearest[v]], 1e-9);
    let sum = 0;
    for (let b = 0; b < B; b++) {
      const d = dist[v * B + b];
      if (d > dn * 1.6) continue;
      const a = Math.pow(dn / Math.max(d, 1e-9), 8);
      anchor[v * B + b] = a;
      sum += a;
    }
    for (let b = 0; b < B; b++) anchor[v * B + b] /= sum;
  }

  // Per bone: solve (L + H) w = H p with Gauss-Seidel, restricted to the bone's neighbourhood.
  const W = new Float32Array(n * B);
  for (let b = 0; b < B; b++) {
    const active: number[] = [];
    for (let v = 0; v < n; v++) {
      const dn = dist[v * B + nearest[v]];
      if (dist[v * B + b] <= dn * 1.6 + meanEdge * 2) active.push(v);
    }
    const w = new Float32Array(n);
    for (const v of active) w[v] = anchor[v * B + b];
    for (let it = 0; it < iterations; it++) {
      for (const v of active) {
        const deg = off[v + 1] - off[v];
        let s = 0;
        for (let k = off[v]; k < off[v + 1]; k++) s += w[adj[k]];
        w[v] = (s + H[v] * anchor[v * B + b]) / (deg + H[v]);
      }
    }
    for (const v of active) W[v * B + b] = w[v];
    onProgress?.((b + 1) / B);
  }

  // Normalise, keep the strongest influences.
  const order: number[] = [];
  for (let v = 0; v < n; v++) {
    order.length = 0;
    for (let b = 0; b < B; b++) if (W[v * B + b] > 0.01) order.push(b);
    order.sort((x, y) => W[v * B + y] - W[v * B + x]);
    const keep = order.slice(0, maxInf);
    if (!keep.length) keep.push(nearest[v]);
    let sum = 0;
    for (const b of keep) sum += Math.max(W[v * B + b], 1e-6);
    for (const b of keep) result[bones[b].name][v] = Math.max(W[v * B + b], 1e-6) / sum;
  }
  return result;
}
