import { MeshoptSimplifier } from "meshoptimizer";
import { Face, PolyMesh } from "./polymesh";
import { removeUnusedVerts } from "./meshops";

/**
 * Reduces a mesh to about `targetTris` triangles with meshoptimizer.
 * UV seams are kept because seam corners are split vertices with identical positions.
 * Vertex groups survive because surviving vertices keep their identity.
 */
export async function decimate(m: PolyMesh, targetTris: number): Promise<{ before: number; after: number }> {
  await MeshoptSimplifier.ready;
  const before = m.triangleCount();
  if (targetTris >= before) return { before, after: before };
  // Unique (vertex, uv) corners.
  const keyToIdx = new Map<string, number>();
  const cornerVert: number[] = [];
  const cornerUV: number[] = [];
  const positions: number[] = [];
  const indices: number[] = [];
  const triMat: number[] = [];
  const hasUV = m.hasUV();
  const cornerIndex = (f: Face, k: number) => {
    const v = f.v[k];
    const u = f.uv ? f.uv[k * 2] : 0, w = f.uv ? f.uv[k * 2 + 1] : 0;
    const key = hasUV ? `${v}|${u.toFixed(5)}|${w.toFixed(5)}|${f.mat || 0}` : `${v}|${f.mat || 0}`;
    let idx = keyToIdx.get(key);
    if (idx === undefined) {
      idx = cornerVert.length;
      keyToIdx.set(key, idx);
      cornerVert.push(v);
      cornerUV.push(u, w);
      positions.push(m.pos[v * 3], m.pos[v * 3 + 1], m.pos[v * 3 + 2]);
    }
    return idx;
  };
  for (const f of m.faces) {
    for (let k = 1; k < f.v.length - 1; k++) {
      indices.push(cornerIndex(f, 0), cornerIndex(f, k), cornerIndex(f, k + 1));
      triMat.push(f.mat || 0);
    }
  }
  const [out] = MeshoptSimplifier.simplify(new Uint32Array(indices), new Float32Array(positions), 3, Math.max(3, Math.floor(targetTris) * 3), 0.25, []);
  const faces: Face[] = [];
  for (let t = 0; t < out.length; t += 3) {
    const c = [out[t], out[t + 1], out[t + 2]];
    const v = c.map((i) => cornerVert[i]);
    if (v[0] === v[1] || v[1] === v[2] || v[0] === v[2]) continue;
    // Material: corners carry it in their key; recover from the first corner's key.
    faces.push({ v, uv: hasUV ? c.flatMap((i) => [cornerUV[i * 2], cornerUV[i * 2 + 1]]) : undefined });
  }
  // Re-attach materials by looking up each corner's material from its key.
  const cornerMat = new Int32Array(cornerVert.length);
  for (const [key, idx] of keyToIdx) cornerMat[idx] = Number(key.split("|").pop());
  let fi = 0;
  for (let t = 0; t < out.length; t += 3) {
    const v = [cornerVert[out[t]], cornerVert[out[t + 1]], cornerVert[out[t + 2]]];
    if (v[0] === v[1] || v[1] === v[2] || v[0] === v[2]) continue;
    const mat = cornerMat[out[t]];
    if (mat) faces[fi].mat = mat;
    fi++;
  }
  m.faces = faces;
  removeUnusedVerts(m);
  return { before, after: m.triangleCount() };
}
