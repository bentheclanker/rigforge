import * as THREE from "three";
import { Face, PolyMesh, edgeKey } from "./polymesh";

// ---------- primitives (Blender-sized: 2 m cube, radius 1) ----------

function quadUV(): number[] {
  return [0, 0, 1, 0, 1, 1, 0, 1];
}

export function makeCube(size = 2): PolyMesh {
  const m = new PolyMesh();
  m.smooth = false;
  const h = size / 2;
  for (const z of [-h, h]) for (const y of [-h, h]) for (const x of [-h, h]) m.pos.push(x, y, z);
  // vertex index = x + 2y + 4z
  const quads = [
    [0, 2, 3, 1], // -Z
    [4, 5, 7, 6], // +Z
    [0, 1, 5, 4], // -Y
    [2, 6, 7, 3], // +Y
    [0, 4, 6, 2], // -X
    [1, 3, 7, 5], // +X
  ];
  m.faces = quads.map((v) => ({ v, uv: quadUV() }));
  return m;
}

export function makePlane(size = 2): PolyMesh {
  const m = new PolyMesh();
  m.smooth = false;
  const h = size / 2;
  m.pos.push(-h, 0, h, h, 0, h, h, 0, -h, -h, 0, -h);
  m.faces = [{ v: [0, 1, 2, 3], uv: quadUV() }];
  return m;
}

export function makeUVSphere(radius = 1, segments = 32, rings = 16): PolyMesh {
  const m = new PolyMesh();
  m.pos.push(0, radius, 0); // top pole 0
  for (let r = 1; r < rings; r++) {
    const phi = (r / rings) * Math.PI;
    for (let s = 0; s < segments; s++) {
      const th = (s / segments) * Math.PI * 2;
      m.pos.push(radius * Math.sin(phi) * Math.sin(th), radius * Math.cos(phi), radius * Math.sin(phi) * Math.cos(th));
    }
  }
  const bottom = m.vertexCount;
  m.pos.push(0, -radius, 0);
  const ring = (r: number, s: number) => 1 + (r - 1) * segments + (s % segments);
  for (let s = 0; s < segments; s++) {
    const u0 = s / segments, u1 = (s + 1) / segments;
    m.faces.push({ v: [0, ring(1, s), ring(1, s + 1)], uv: [(u0 + u1) / 2, 1, u0, 1 - 1 / rings, u1, 1 - 1 / rings] });
    for (let r = 1; r < rings - 1; r++) {
      const v0 = 1 - r / rings, v1 = 1 - (r + 1) / rings;
      m.faces.push({ v: [ring(r, s), ring(r + 1, s), ring(r + 1, s + 1), ring(r, s + 1)], uv: [u0, v0, u0, v1, u1, v1, u1, v0] });
    }
    m.faces.push({ v: [ring(rings - 1, s), bottom, ring(rings - 1, s + 1)], uv: [u0, 1 / rings, (u0 + u1) / 2, 0, u1, 1 / rings] });
  }
  return m;
}

export function makeCylinder(radius = 1, depth = 2, segments = 32, coneTop = false): PolyMesh {
  const m = new PolyMesh();
  m.smooth = false;
  const h = depth / 2;
  for (let s = 0; s < segments; s++) {
    const th = (s / segments) * Math.PI * 2;
    m.pos.push(radius * Math.sin(th), -h, radius * Math.cos(th));
  }
  if (coneTop) {
    const apex = m.vertexCount;
    m.pos.push(0, h, 0);
    for (let s = 0; s < segments; s++) {
      const u0 = s / segments, u1 = (s + 1) / segments;
      m.faces.push({ v: [s, (s + 1) % segments, apex], uv: [u0, 0, u1, 0, (u0 + u1) / 2, 1] });
    }
  } else {
    for (let s = 0; s < segments; s++) {
      const th = (s / segments) * Math.PI * 2;
      m.pos.push(radius * Math.sin(th), h, radius * Math.cos(th));
    }
    for (let s = 0; s < segments; s++) {
      const n = (s + 1) % segments;
      const u0 = s / segments, u1 = (s + 1) / segments;
      m.faces.push({ v: [s, n, segments + n, segments + s], uv: [u0, 0, u1, 0, u1, 1, u0, 1] });
    }
    const top: number[] = [];
    for (let s = 0; s < segments; s++) top.push(segments + s);
    m.faces.push({ v: top, uv: top.flatMap((_, s) => [0.5 + 0.5 * Math.sin((s / segments) * Math.PI * 2), 0.5 + 0.5 * Math.cos((s / segments) * Math.PI * 2)]) });
  }
  const bottom: number[] = [];
  for (let s = segments - 1; s >= 0; s--) bottom.push(s);
  m.faces.push({ v: bottom, uv: bottom.flatMap((s) => [0.5 + 0.5 * Math.sin((s / segments) * Math.PI * 2), 0.5 - 0.5 * Math.cos((s / segments) * Math.PI * 2)]) });
  return m;
}

export function makeCone(radius = 1, depth = 2, segments = 32): PolyMesh {
  return makeCylinder(radius, depth, segments, true);
}

/** Appends `src` into `dst` with a transform. */
export function mergeInto(dst: PolyMesh, src: PolyMesh, matrix?: THREE.Matrix4) {
  const off = dst.vertexCount;
  const v = new THREE.Vector3();
  for (let i = 0; i < src.vertexCount; i++) {
    src.getVertex(i, v);
    if (matrix) v.applyMatrix4(matrix);
    dst.addVertex(v.x, v.y, v.z);
  }
  for (const f of src.faces) dst.faces.push({ v: f.v.map((i) => i + off), uv: f.uv?.slice(), mat: f.mat });
}

// ---------- topology helpers ----------

export function allEdges(m: PolyMesh): [number, number][] {
  const seen = new Set<string>();
  const out: [number, number][] = [];
  for (const f of m.faces) {
    const n = f.v.length;
    for (let k = 0; k < n; k++) {
      const a = f.v[k], b = f.v[(k + 1) % n];
      const key = edgeKey(a, b);
      if (!seen.has(key)) {
        seen.add(key);
        out.push(a < b ? [a, b] : [b, a]);
      }
    }
  }
  return out;
}

export function faceHasEdge(f: Face, key: string): boolean {
  const n = f.v.length;
  for (let k = 0; k < n; k++) if (edgeKey(f.v[k], f.v[(k + 1) % n]) === key) return true;
  return false;
}

function flipFace(f: Face) {
  f.v.reverse();
  if (f.uv) {
    const pairs: number[][] = [];
    for (let i = 0; i < f.uv.length; i += 2) pairs.push([f.uv[i], f.uv[i + 1]]);
    f.uv = pairs.reverse().flat();
  }
}

class UnionFind {
  p: Int32Array;
  constructor(n: number) {
    this.p = new Int32Array(n);
    for (let i = 0; i < n; i++) this.p[i] = i;
  }
  find(x: number): number {
    while (this.p[x] !== x) {
      this.p[x] = this.p[this.p[x]];
      x = this.p[x];
    }
    return x;
  }
  union(a: number, b: number) {
    const ra = this.find(a), rb = this.find(b);
    if (ra !== rb) this.p[Math.max(ra, rb)] = Math.min(ra, rb);
  }
}

/** Connected pieces, as lists of face indices. */
export function components(m: PolyMesh): number[][] {
  const uf = new UnionFind(m.vertexCount);
  for (const f of m.faces) for (let k = 1; k < f.v.length; k++) uf.union(f.v[0], f.v[k]);
  const byRoot = new Map<number, number[]>();
  m.faces.forEach((f, i) => {
    const r = uf.find(f.v[0]);
    let list = byRoot.get(r);
    if (!list) byRoot.set(r, (list = []));
    list.push(i);
  });
  return [...byRoot.values()];
}

/** Removes vertices no face uses; returns old→new index map (-1 = removed). */
export function removeUnusedVerts(m: PolyMesh): Int32Array {
  const n = m.vertexCount;
  const used = new Uint8Array(n);
  for (const f of m.faces) for (const v of f.v) used[v] = 1;
  const map = new Int32Array(n).fill(-1);
  const pos: number[] = [];
  let k = 0;
  for (let i = 0; i < n; i++) {
    if (!used[i]) continue;
    map[i] = k++;
    pos.push(m.pos[i * 3], m.pos[i * 3 + 1], m.pos[i * 3 + 2]);
  }
  if (k === n) return map;
  m.pos = pos;
  for (const f of m.faces) f.v = f.v.map((v) => map[v]);
  for (const name of Object.keys(m.groups)) {
    const g = m.groups[name];
    const ng: number[] = new Array(k);
    for (let i = 0; i < n; i++) if (map[i] >= 0) ng[map[i]] = g[i] || 0;
    m.groups[name] = ng;
  }
  return map;
}

// ---------- edit-mode operators ----------

/** Extrudes a face region. Returns the new (moved) vertex indices; selected faces keep their indices. */
export function extrudeFaces(m: PolyMesh, faces: Set<number>): number[] {
  const sel = [...faces].filter((i) => i < m.faces.length);
  if (!sel.length) return [];
  const edgeUse = new Map<string, number>();
  for (const fi of sel) {
    const f = m.faces[fi];
    for (let k = 0; k < f.v.length; k++) {
      const key = edgeKey(f.v[k], f.v[(k + 1) % f.v.length]);
      edgeUse.set(key, (edgeUse.get(key) || 0) + 1);
    }
  }
  const dup = new Map<number, number>();
  const p = new THREE.Vector3();
  for (const fi of sel) for (const v of m.faces[fi].v) if (!dup.has(v)) {
    m.getVertex(v, p);
    dup.set(v, m.addVertex(p.x, p.y, p.z, [{ i: v, w: 1 }]));
  }
  const sides: Face[] = [];
  for (const fi of sel) {
    const f = m.faces[fi];
    const n = f.v.length;
    for (let k = 0; k < n; k++) {
      const a = f.v[k], b = f.v[(k + 1) % n];
      if (edgeUse.get(edgeKey(a, b)) !== 1) continue;
      const side: Face = { v: [a, b, dup.get(b)!, dup.get(a)!], mat: f.mat };
      if (f.uv) {
        const ua = [f.uv[k * 2], f.uv[k * 2 + 1]], ub = [f.uv[((k + 1) % n) * 2], f.uv[((k + 1) % n) * 2 + 1]];
        side.uv = [...ua, ...ub, ...ub, ...ua];
      }
      sides.push(side);
    }
  }
  for (const fi of sel) m.faces[fi].v = m.faces[fi].v.map((v) => dup.get(v)!);
  m.faces.push(...sides);
  return [...dup.values()];
}

/** Average face normal of a set of faces (used to extrude along the normal). */
export function regionNormal(m: PolyMesh, faces: Iterable<number>): THREE.Vector3 {
  const acc = new THREE.Vector3();
  const n = new THREE.Vector3();
  for (const fi of faces) acc.add(m.faceNormal(m.faces[fi], n));
  return acc.lengthSq() > 0 ? acc.normalize() : acc.set(0, 1, 0);
}

/** Subdivides faces (all when `faces` is null). Returns indices of the new faces. */
export function subdivide(m: PolyMesh, faces: Set<number> | null): number[] {
  const target = faces ? [...faces].filter((i) => i < m.faces.length) : m.faces.map((_, i) => i);
  if (!target.length) return [];
  const isTarget = new Uint8Array(m.faces.length);
  for (const i of target) isTarget[i] = 1;
  const mid = new Map<string, number>();
  const a3 = new THREE.Vector3(), b3 = new THREE.Vector3();
  const getMid = (a: number, b: number) => {
    const key = edgeKey(a, b);
    let v = mid.get(key);
    if (v === undefined) {
      m.getVertex(a, a3);
      m.getVertex(b, b3);
      a3.add(b3).multiplyScalar(0.5);
      v = m.addVertex(a3.x, a3.y, a3.z, [{ i: a, w: 0.5 }, { i: b, w: 0.5 }]);
      mid.set(key, v);
    }
    return v;
  };
  const result: Face[] = [];
  const newIdx: number[] = [];
  const created: Face[] = [];
  for (const fi of target) {
    const f = m.faces[fi];
    const n = f.v.length;
    const ms = f.v.map((v, k) => getMid(v, f.v[(k + 1) % n]));
    const uvAt = (k: number) => (f.uv ? [f.uv[k * 2], f.uv[k * 2 + 1]] : [0, 0]);
    const uvMid = (k: number) => {
      const a = uvAt(k), b = uvAt((k + 1) % n);
      return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
    };
    if (n === 3) {
      const [v0, v1, v2] = f.v;
      const [m0, m1, m2] = ms;
      const U = [uvAt(0), uvAt(1), uvAt(2), uvMid(0), uvMid(1), uvMid(2)];
      const mk = (v: number[], u: number[][]): Face => ({ v, uv: f.uv ? u.flat() : undefined, mat: f.mat });
      created.push(mk([v0, m0, m2], [U[0], U[3], U[5]]), mk([m0, v1, m1], [U[3], U[1], U[4]]), mk([m2, m1, v2], [U[5], U[4], U[2]]), mk([m0, m1, m2], [U[3], U[4], U[5]]));
    } else {
      const c3 = m.faceCenter(f);
      const c = m.addVertex(c3.x, c3.y, c3.z, f.v.map((i) => ({ i, w: 1 / n })));
      let cu = [0, 0];
      for (let k = 0; k < n; k++) {
        const u = uvAt(k);
        cu = [cu[0] + u[0] / n, cu[1] + u[1] / n];
      }
      for (let k = 0; k < n; k++) {
        const prev = (k + n - 1) % n;
        created.push({ v: [f.v[k], ms[k], c, ms[prev]], uv: f.uv ? [...uvAt(k), ...uvMid(k), ...cu, ...uvMid(prev)] : undefined, mat: f.mat });
      }
    }
  }
  // Non-target neighbours: insert split vertices so no T-junction cracks appear.
  m.faces.forEach((f, fi) => {
    if (isTarget[fi]) return;
    const n = f.v.length;
    const v: number[] = [];
    const uv: number[] = [];
    let changed = false;
    for (let k = 0; k < n; k++) {
      v.push(f.v[k]);
      if (f.uv) uv.push(f.uv[k * 2], f.uv[k * 2 + 1]);
      const mv = mid.get(edgeKey(f.v[k], f.v[(k + 1) % n]));
      if (mv !== undefined) {
        changed = true;
        v.push(mv);
        if (f.uv) {
          const k2 = (k + 1) % n;
          uv.push((f.uv[k * 2] + f.uv[k2 * 2]) / 2, (f.uv[k * 2 + 1] + f.uv[k2 * 2 + 1]) / 2);
        }
      }
    }
    result.push(changed ? { v, uv: f.uv ? uv : undefined, mat: f.mat } : f);
  });
  for (const f of created) {
    newIdx.push(result.length);
    result.push(f);
  }
  m.faces = result;
  return newIdx;
}

export function deleteFaces(m: PolyMesh, faces: Set<number>) {
  m.faces = m.faces.filter((_, i) => !faces.has(i));
  removeUnusedVerts(m);
}

export function deleteVerts(m: PolyMesh, verts: Set<number>) {
  m.faces = m.faces.filter((f) => !f.v.some((v) => verts.has(v)));
  removeUnusedVerts(m);
}

export function deleteEdges(m: PolyMesh, edges: Set<string>) {
  m.faces = m.faces.filter((f) => {
    const n = f.v.length;
    for (let k = 0; k < n; k++) if (edges.has(edgeKey(f.v[k], f.v[(k + 1) % n]))) return false;
    return true;
  });
  removeUnusedVerts(m);
}

/** Welds vertices closer than `dist` (optionally only among `subset`). Returns removed vertex count. */
export function mergeByDistance(m: PolyMesh, dist = 0.0001, subset?: Set<number>): number {
  const n = m.vertexCount;
  const cell = Math.max(dist, 1e-9);
  const grid = new Map<string, number[]>();
  const uf = new UnionFind(n);
  const P = m.pos;
  const d2 = dist * dist;
  const inSet = (i: number) => !subset || subset.has(i);
  for (let i = 0; i < n; i++) {
    if (!inSet(i)) continue;
    const cx = Math.floor(P[i * 3] / cell), cy = Math.floor(P[i * 3 + 1] / cell), cz = Math.floor(P[i * 3 + 2] / cell);
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const list = grid.get(`${cx + dx},${cy + dy},${cz + dz}`);
      if (!list) continue;
      for (const j of list) {
        const ex = P[i * 3] - P[j * 3], ey = P[i * 3 + 1] - P[j * 3 + 1], ez = P[i * 3 + 2] - P[j * 3 + 2];
        if (ex * ex + ey * ey + ez * ez <= d2) uf.union(i, j);
      }
    }
    const key = `${cx},${cy},${cz}`;
    const l = grid.get(key);
    if (l) l.push(i);
    else grid.set(key, [i]);
  }
  let merged = 0;
  for (let i = 0; i < n; i++) if (uf.find(i) !== i) merged++;
  if (!merged) return 0;
  // Weights: keep the representative's weights (Blender keeps the first vertex's data).
  const out: Face[] = [];
  for (const f of m.faces) {
    const v: number[] = [];
    const uv: number[] = [];
    for (let k = 0; k < f.v.length; k++) {
      const r = uf.find(f.v[k]);
      if (v.length && v[v.length - 1] === r) continue;
      v.push(r);
      if (f.uv) uv.push(f.uv[k * 2], f.uv[k * 2 + 1]);
    }
    while (v.length > 1 && v[0] === v[v.length - 1]) {
      v.pop();
      if (f.uv) uv.splice(uv.length - 2, 2);
    }
    if (new Set(v).size < 3) continue;
    out.push({ v, uv: f.uv ? uv : undefined, mat: f.mat });
  }
  m.faces = out;
  removeUnusedVerts(m);
  return merged;
}

/** Makes face winding consistent per piece and points it outward. Returns number of flipped faces. */
export function recalcNormalsOutside(m: PolyMesh, only?: Set<number>): number {
  const edgeFaces = new Map<string, number[]>();
  m.faces.forEach((f, fi) => {
    if (only && !only.has(fi)) return;
    const n = f.v.length;
    for (let k = 0; k < n; k++) {
      const key = edgeKey(f.v[k], f.v[(k + 1) % n]);
      const l = edgeFaces.get(key);
      if (l) l.push(fi);
      else edgeFaces.set(key, [fi]);
    }
  });
  const dirOf = (f: Face, a: number, b: number) => {
    const n = f.v.length;
    for (let k = 0; k < n; k++) {
      if (f.v[k] === a && f.v[(k + 1) % n] === b) return 1;
      if (f.v[k] === b && f.v[(k + 1) % n] === a) return -1;
    }
    return 0;
  };
  const visited = new Uint8Array(m.faces.length);
  let flipped = 0;
  for (let start = 0; start < m.faces.length; start++) {
    if (visited[start] || (only && !only.has(start))) continue;
    const comp: number[] = [];
    const queue = [start];
    visited[start] = 1;
    while (queue.length) {
      const fi = queue.pop()!;
      comp.push(fi);
      const f = m.faces[fi];
      const n = f.v.length;
      for (let k = 0; k < n; k++) {
        const a = f.v[k], b = f.v[(k + 1) % n];
        for (const gi of edgeFaces.get(edgeKey(a, b)) || []) {
          if (visited[gi]) continue;
          visited[gi] = 1;
          // Neighbour must traverse the shared edge in the opposite direction.
          if (dirOf(m.faces[gi], a, b) === 1) {
            flipFace(m.faces[gi]);
            flipped++;
          }
          queue.push(gi);
        }
      }
    }
    // Outward test: signed volume relative to the piece's centroid.
    const c = new THREE.Vector3();
    let cnt = 0;
    const v = new THREE.Vector3();
    for (const fi of comp) for (const vi of m.faces[fi].v) {
      c.add(m.getVertex(vi, v));
      cnt++;
    }
    c.multiplyScalar(1 / Math.max(1, cnt));
    let vol = 0;
    const p0 = new THREE.Vector3(), p1 = new THREE.Vector3(), p2 = new THREE.Vector3(), cr = new THREE.Vector3();
    for (const fi of comp) {
      const f = m.faces[fi];
      m.getVertex(f.v[0], p0).sub(c);
      for (let k = 1; k < f.v.length - 1; k++) {
        m.getVertex(f.v[k], p1).sub(c);
        m.getVertex(f.v[k + 1], p2).sub(c);
        vol += p0.dot(cr.crossVectors(p1, p2));
      }
    }
    if (vol < 0) {
      for (const fi of comp) flipFace(m.faces[fi]);
      flipped += comp.length;
    }
  }
  return flipped;
}

export function flipNormals(m: PolyMesh, only?: Set<number>) {
  m.faces.forEach((f, i) => {
    if (!only || only.has(i)) flipFace(f);
  });
}

/** Removes loose vertices and small disconnected pieces. Returns how many pieces were removed. */
export function removeLooseParts(m: PolyMesh, opts: { minFaces?: number; minSizeRatio?: number } = {}): number {
  const minFaces = opts.minFaces ?? 8;
  const ratio = opts.minSizeRatio ?? 0.05;
  const comps = components(m);
  if (comps.length <= 1) {
    removeUnusedVerts(m);
    return 0;
  }
  const v = new THREE.Vector3();
  const sizes = comps.map((c) => {
    const b = new THREE.Box3();
    for (const fi of c) for (const vi of m.faces[fi].v) b.expandByPoint(m.getVertex(vi, v));
    return b.getSize(v).length();
  });
  const biggest = Math.max(...sizes);
  const largestIdx = sizes.indexOf(biggest);
  const drop = new Set<number>();
  let removed = 0;
  comps.forEach((c, i) => {
    if (i === largestIdx) return;
    if (c.length < minFaces || sizes[i] < biggest * ratio) {
      removed++;
      for (const fi of c) drop.add(fi);
    }
  });
  m.faces = m.faces.filter((_, i) => !drop.has(i));
  removeUnusedVerts(m);
  return removed;
}

export function applyMatrix(m: PolyMesh, mat: THREE.Matrix4) {
  const v = new THREE.Vector3();
  for (let i = 0; i < m.vertexCount; i++) {
    m.getVertex(i, v).applyMatrix4(mat);
    m.setVertex(i, v.x, v.y, v.z);
  }
  if (mat.determinant() < 0) flipNormals(m);
}

/** Centres the mesh on X/Z and puts its lowest point on Y = 0. Returns the translation applied. */
export function centerAndGround(m: PolyMesh): THREE.Vector3 {
  const b = m.boundingBox();
  const c = b.getCenter(new THREE.Vector3());
  const t = new THREE.Vector3(-c.x, -b.min.y, -c.z);
  applyMatrix(m, new THREE.Matrix4().makeTranslation(t.x, t.y, t.z));
  return t;
}

/** Uniformly scales the mesh (about the origin) so its height equals `height` metres. Returns the factor. */
export function scaleToHeight(m: PolyMesh, height: number): number {
  const b = m.boundingBox();
  const h = b.max.y - b.min.y;
  if (h <= 0 || height <= 0) return 1;
  const s = height / h;
  applyMatrix(m, new THREE.Matrix4().makeScale(s, s, s));
  return s;
}

/** Triangulates every face (fan). */
export function triangulate(m: PolyMesh) {
  const out: Face[] = [];
  for (const f of m.faces) {
    if (f.v.length === 3) {
      out.push(f);
      continue;
    }
    for (let k = 1; k < f.v.length - 1; k++) {
      const ids = [0, k, k + 1];
      out.push({ v: ids.map((i) => f.v[i]), uv: f.uv ? ids.flatMap((i) => [f.uv![i * 2], f.uv![i * 2 + 1]]) : undefined, mat: f.mat });
    }
  }
  m.faces = out;
}

export interface MeshStats { verts: number; faces: number; tris: number; pieces: number; boundaryEdges: number; nonManifoldEdges: number }

export function meshStats(m: PolyMesh): MeshStats {
  const use = new Map<string, number>();
  for (const f of m.faces) for (let k = 0; k < f.v.length; k++) {
    const key = edgeKey(f.v[k], f.v[(k + 1) % f.v.length]);
    use.set(key, (use.get(key) || 0) + 1);
  }
  let boundary = 0, nonManifold = 0;
  for (const c of use.values()) {
    if (c === 1) boundary++;
    else if (c > 2) nonManifold++;
  }
  return { verts: m.vertexCount, faces: m.faces.length, tris: m.triangleCount(), pieces: components(m).length, boundaryEdges: boundary, nonManifoldEdges: nonManifold };
}
