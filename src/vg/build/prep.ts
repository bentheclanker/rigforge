import { MeshoptSimplifier } from "./meshopt";

export interface SourceMesh {
  positions: Float32Array; // xyz
  indices: Uint32Array; // triangle list
  colors?: Uint8Array; // rgba per vertex
  normals?: Float32Array;
}

export interface PreparedMesh {
  positions: Float32Array;
  indices: Uint32Array;
  normals: Float32Array;
  colors: Uint8Array | null;
  stats: { inputTris: number; inputVerts: number; weldedVerts: number; degenerateTris: number; duplicateTris: number };
}

/**
 * Cleans a (possibly messy, AI-generated or scanned) mesh for virtual geometry:
 * welds vertices with identical positions (UV/normal seams), removes degenerate and duplicate triangles,
 * drops unused vertices and computes smooth area-weighted normals.
 */
export function prepareMesh(src: SourceMesh): PreparedMesh {
  const inV = src.positions.length / 3, inT = src.indices.length / 3;
  const remap = MeshoptSimplifier.generatePositionRemap(src.positions, 3);
  // remap[i] = canonical vertex with the same position
  const idx = new Uint32Array(src.indices.length);
  for (let i = 0; i < idx.length; i++) idx[i] = remap[src.indices[i]];
  // Remove degenerate / zero-area / duplicate triangles.
  const P = src.positions;
  const keep = new Uint8Array(inT);
  let degenerate = 0, duplicate = 0;
  const seen = new Set<string>();
  const checkDup = inT <= 2_000_000;
  for (let t = 0; t < inT; t++) {
    const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
    if (a === b || b === c || a === c) { degenerate++; continue; }
    const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
    const ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az;
    const vx = P[c * 3] - ax, vy = P[c * 3 + 1] - ay, vz = P[c * 3 + 2] - az;
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
    if (cx * cx + cy * cy + cz * cz === 0) { degenerate++; continue; }
    if (checkDup) {
      // Same three vertices in the same winding = duplicate.
      const m = Math.min(a, b, c);
      const key = m === a ? `${a},${b},${c}` : m === b ? `${b},${c},${a}` : `${c},${a},${b}`;
      if (seen.has(key)) { duplicate++; continue; }
      seen.add(key);
    }
    keep[t] = 1;
  }
  seen.clear();
  // Compact vertices.
  const newIndex = new Int32Array(inV).fill(-1);
  let nv = 0, nt = 0;
  for (let t = 0; t < inT; t++) if (keep[t]) nt++;
  const outIdx = new Uint32Array(nt * 3);
  let w = 0;
  for (let t = 0; t < inT; t++) {
    if (!keep[t]) continue;
    for (let k = 0; k < 3; k++) {
      const v = idx[t * 3 + k];
      if (newIndex[v] < 0) newIndex[v] = nv++;
      outIdx[w++] = newIndex[v];
    }
  }
  const pos = new Float32Array(nv * 3);
  const col = src.colors ? new Uint8Array(nv * 4) : null;
  for (let v = 0; v < inV; v++) {
    const n = newIndex[v];
    if (n < 0) continue;
    pos[n * 3] = P[v * 3]; pos[n * 3 + 1] = P[v * 3 + 1]; pos[n * 3 + 2] = P[v * 3 + 2];
    if (col && src.colors) for (let k = 0; k < 4; k++) col[n * 4 + k] = src.colors[v * 4 + k];
  }
  const normals = computeNormals(pos, outIdx);
  return { positions: pos, indices: outIdx, normals, colors: col, stats: { inputTris: inT, inputVerts: inV, weldedVerts: nv, degenerateTris: degenerate, duplicateTris: duplicate } };
}

export function computeNormals(pos: Float32Array, idx: Uint32Array): Float32Array {
  const n = new Float32Array(pos.length);
  for (let t = 0; t < idx.length; t += 3) {
    const a = idx[t] * 3, b = idx[t + 1] * 3, c = idx[t + 2] * 3;
    const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2];
    const vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
    const cx = uy * vz - uz * vy, cy = uz * vx - ux * vz, cz = ux * vy - uy * vx;
    for (const o of [a, b, c]) { n[o] += cx; n[o + 1] += cy; n[o + 2] += cz; }
  }
  for (let i = 0; i < n.length; i += 3) {
    const l = Math.hypot(n[i], n[i + 1], n[i + 2]) || 1;
    n[i] /= l; n[i + 1] /= l; n[i + 2] /= l;
  }
  return n;
}

/**
 * Splits a big mesh into spatially coherent chunks of at most maxTris triangles (median split on
 * triangle centroids, longest axis, via histogram binning so it stays O(n) for multi-million meshes).
 * Returns triangle id lists. Chunks are built independently (in parallel), then merged.
 */
export function splitChunks(pos: Float32Array, idx: Uint32Array, maxTris: number): Uint32Array[] {
  const triCount = idx.length / 3;
  const cent = new Float32Array(triCount * 3);
  for (let t = 0; t < triCount; t++)
    for (let k = 0; k < 3; k++) cent[t * 3 + k] = (pos[idx[t * 3] * 3 + k] + pos[idx[t * 3 + 1] * 3 + k] + pos[idx[t * 3 + 2] * 3 + k]) / 3;
  const out: Uint32Array[] = [];
  const all = new Uint32Array(triCount);
  for (let i = 0; i < triCount; i++) all[i] = i;
  const stack = [all];
  while (stack.length) {
    const tris = stack.pop()!;
    if (tris.length <= maxTris) { out.push(tris); continue; }
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < tris.length; i++) for (let k = 0; k < 3; k++) {
      const v = cent[tris[i] * 3 + k];
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
    const ext = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
    const axis = ext[0] >= ext[1] && ext[0] >= ext[2] ? 0 : ext[1] >= ext[2] ? 1 : 2;
    const BINS = 4096;
    const hist = new Uint32Array(BINS);
    const bin = (t: number) => Math.min(BINS - 1, Math.floor(((cent[t * 3 + axis] - min[axis]) / (ext[axis] || 1)) * BINS));
    for (let i = 0; i < tris.length; i++) hist[bin(tris[i])]++;
    let acc = 0, split = 0;
    for (; split < BINS; split++) { acc += hist[split]; if (acc >= tris.length / 2) break; }
    const left: number[] = [], right: number[] = [];
    for (let i = 0; i < tris.length; i++) (bin(tris[i]) <= split ? left : right).push(tris[i]);
    if (!left.length || !right.length) {
      // Degenerate distribution: split by order.
      const h = tris.length >> 1;
      stack.push(tris.slice(0, h), tris.slice(h));
    } else stack.push(Uint32Array.from(left), Uint32Array.from(right));
  }
  return out;
}
