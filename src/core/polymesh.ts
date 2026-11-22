import * as THREE from "three";

/** One polygon. `v` holds vertex indices (counter-clockwise = front), `uv` per-corner UVs (flat u,v pairs). */
export interface Face {
  v: number[];
  uv?: number[];
  mat?: number;
}

export interface WeightSource { i: number; w: number }

/**
 * Editable polygon mesh (Blender-like: shared vertices, per-corner UVs, n-gons).
 * Vertex groups (bone weights) are stored per vertex by bone name.
 */
export class PolyMesh {
  pos: number[] = [];
  faces: Face[] = [];
  groups: Record<string, number[]> = {};
  smooth = true;

  get vertexCount() {
    return this.pos.length / 3;
  }

  getVertex(i: number, out = new THREE.Vector3()) {
    return out.set(this.pos[i * 3], this.pos[i * 3 + 1], this.pos[i * 3 + 2]);
  }

  setVertex(i: number, x: number, y: number, z: number) {
    this.pos[i * 3] = x;
    this.pos[i * 3 + 1] = y;
    this.pos[i * 3 + 2] = z;
  }

  /** Adds a vertex; vertex-group weights are interpolated from `src`. */
  addVertex(x: number, y: number, z: number, src?: WeightSource[]): number {
    const idx = this.vertexCount;
    this.pos.push(x, y, z);
    for (const g of Object.values(this.groups)) {
      let w = 0;
      if (src) for (const s of src) w += (g[s.i] || 0) * s.w;
      g.push(w);
    }
    return idx;
  }

  clone(): PolyMesh {
    const m = new PolyMesh();
    m.pos = this.pos.slice();
    m.faces = this.faces.map((f) => ({ v: f.v.slice(), uv: f.uv?.slice(), mat: f.mat }));
    for (const [k, g] of Object.entries(this.groups)) m.groups[k] = g.slice();
    m.smooth = this.smooth;
    return m;
  }

  hasUV() {
    return this.faces.some((f) => !!f.uv);
  }

  triangleCount() {
    let n = 0;
    for (const f of this.faces) n += Math.max(0, f.v.length - 2);
    return n;
  }

  boundingBox(): THREE.Box3 {
    const b = new THREE.Box3();
    const v = new THREE.Vector3();
    for (let i = 0; i < this.vertexCount; i++) b.expandByPoint(this.getVertex(i, v));
    return b;
  }

  faceNormal(f: Face, out = new THREE.Vector3()): THREE.Vector3 {
    // Newell's method, robust for n-gons.
    out.set(0, 0, 0);
    const n = f.v.length;
    for (let k = 0; k < n; k++) {
      const a = f.v[k] * 3, b = f.v[(k + 1) % n] * 3;
      const p = this.pos;
      out.x += (p[a + 1] - p[b + 1]) * (p[a + 2] + p[b + 2]);
      out.y += (p[a + 2] - p[b + 2]) * (p[a] + p[b]);
      out.z += (p[a] - p[b]) * (p[a + 1] + p[b + 1]);
    }
    return out.normalize();
  }

  faceCenter(f: Face, out = new THREE.Vector3()): THREE.Vector3 {
    out.set(0, 0, 0);
    const v = new THREE.Vector3();
    for (const i of f.v) out.add(this.getVertex(i, v));
    return out.multiplyScalar(1 / f.v.length);
  }

  /** Area-weighted vertex normals (Newell's normal is area-scaled before normalising). */
  vertexNormals(): Float32Array {
    const out = new Float32Array(this.pos.length);
    const n = new THREE.Vector3();
    const p = this.pos;
    for (const f of this.faces) {
      n.set(0, 0, 0);
      const c = f.v.length;
      for (let k = 0; k < c; k++) {
        const a = f.v[k] * 3, b = f.v[(k + 1) % c] * 3;
        n.x += (p[a + 1] - p[b + 1]) * (p[a + 2] + p[b + 2]);
        n.y += (p[a + 2] - p[b + 2]) * (p[a] + p[b]);
        n.z += (p[a] - p[b]) * (p[a + 1] + p[b + 1]);
      }
      for (const vi of f.v) {
        out[vi * 3] += n.x;
        out[vi * 3 + 1] += n.y;
        out[vi * 3 + 2] += n.z;
      }
    }
    for (let i = 0; i < out.length; i += 3) {
      const l = Math.hypot(out[i], out[i + 1], out[i + 2]) || 1;
      out[i] /= l;
      out[i + 1] /= l;
      out[i + 2] /= l;
    }
    return out;
  }

  /** Top-4 normalised skin weights for the given bone order. */
  skinAttributes(boneNames: string[]): { index: Uint16Array; weight: Float32Array } {
    const n = this.vertexCount;
    const index = new Uint16Array(n * 4);
    const weight = new Float32Array(n * 4);
    const groups = boneNames.map((b) => this.groups[b]);
    const cand: { b: number; w: number }[] = [];
    for (let v = 0; v < n; v++) {
      cand.length = 0;
      for (let b = 0; b < groups.length; b++) {
        const g = groups[b];
        const w = g ? g[v] || 0 : 0;
        if (w > 1e-4) cand.push({ b, w });
      }
      cand.sort((a, b) => b.w - a.w);
      const top = cand.slice(0, 4);
      const sum = top.reduce((s, c) => s + c.w, 0);
      if (sum <= 0) {
        index[v * 4] = 0;
        weight[v * 4] = 1;
        continue;
      }
      top.forEach((c, k) => {
        index[v * 4 + k] = c.b;
        weight[v * 4 + k] = c.w / sum;
      });
    }
    return { index, weight };
  }

  /**
   * Builds a render geometry: one buffer vertex per face corner, fan-triangulated, grouped by material.
   * cornerToVert maps buffer vertices to PolyMesh vertices; triToFace maps triangles to faces.
   */
  toBufferGeometry(boneNames?: string[]): { geometry: THREE.BufferGeometry; cornerToVert: Uint32Array; triToFace: Uint32Array } {
    let corners = 0;
    for (const f of this.faces) corners += f.v.length;
    const position = new Float32Array(corners * 3);
    const normal = new Float32Array(corners * 3);
    const uv = new Float32Array(corners * 2);
    const cornerToVert = new Uint32Array(corners);
    const vn = this.smooth ? this.vertexNormals() : null;
    const fn = new THREE.Vector3();
    const faceStart = new Uint32Array(this.faces.length);
    let c = 0;
    this.faces.forEach((f, fi) => {
      faceStart[fi] = c;
      if (!vn) this.faceNormal(f, fn);
      for (let k = 0; k < f.v.length; k++) {
        const vi = f.v[k];
        position[c * 3] = this.pos[vi * 3];
        position[c * 3 + 1] = this.pos[vi * 3 + 1];
        position[c * 3 + 2] = this.pos[vi * 3 + 2];
        if (vn) {
          normal[c * 3] = vn[vi * 3];
          normal[c * 3 + 1] = vn[vi * 3 + 1];
          normal[c * 3 + 2] = vn[vi * 3 + 2];
        } else {
          normal[c * 3] = fn.x;
          normal[c * 3 + 1] = fn.y;
          normal[c * 3 + 2] = fn.z;
        }
        if (f.uv) {
          uv[c * 2] = f.uv[k * 2];
          uv[c * 2 + 1] = f.uv[k * 2 + 1];
        }
        cornerToVert[c] = vi;
        c++;
      }
    });
    // Group faces by material for multi-material meshes.
    const order = this.faces.map((_, i) => i);
    const mats = new Set(this.faces.map((f) => f.mat || 0));
    if (mats.size > 1) order.sort((a, b) => (this.faces[a].mat || 0) - (this.faces[b].mat || 0));
    const indices: number[] = [];
    const triToFace: number[] = [];
    const geometry = new THREE.BufferGeometry();
    let groupStart = 0;
    let currentMat = -1;
    for (const fi of order) {
      const f = this.faces[fi];
      const m = f.mat || 0;
      if (mats.size > 1 && m !== currentMat) {
        if (currentMat >= 0) geometry.addGroup(groupStart, indices.length - groupStart, currentMat);
        currentMat = m;
        groupStart = indices.length;
      }
      const s = faceStart[fi];
      for (let k = 1; k < f.v.length - 1; k++) {
        indices.push(s, s + k, s + k + 1);
        triToFace.push(fi);
      }
    }
    if (mats.size > 1 && currentMat >= 0) geometry.addGroup(groupStart, indices.length - groupStart, currentMat);
    geometry.setAttribute("position", new THREE.BufferAttribute(position, 3));
    geometry.setAttribute("normal", new THREE.BufferAttribute(normal, 3));
    if (this.hasUV()) geometry.setAttribute("uv", new THREE.BufferAttribute(uv, 2));
    if (boneNames && boneNames.length) {
      const sk = this.skinAttributes(boneNames);
      const si = new Uint16Array(corners * 4);
      const sw = new Float32Array(corners * 4);
      for (let k = 0; k < corners; k++) {
        const v = cornerToVert[k];
        for (let j = 0; j < 4; j++) {
          si[k * 4 + j] = sk.index[v * 4 + j];
          sw[k * 4 + j] = sk.weight[v * 4 + j];
        }
      }
      geometry.setAttribute("skinIndex", new THREE.BufferAttribute(si, 4));
      geometry.setAttribute("skinWeight", new THREE.BufferAttribute(sw, 4));
    }
    const IndexArray = corners > 65535 ? Uint32Array : Uint16Array;
    geometry.setIndex(new THREE.BufferAttribute(new IndexArray(indices), 1));
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    return { geometry, cornerToVert, triToFace: new Uint32Array(triToFace) };
  }

  /**
   * Converts any triangle BufferGeometry into a PolyMesh, welding vertices at identical positions
   * (UV seams become per-corner UVs). Skin attributes become vertex groups when bone names are given.
   */
  static fromBufferGeometry(geo: THREE.BufferGeometry, boneNames?: string[], weldEpsilon = 1e-6): PolyMesh {
    const m = new PolyMesh();
    const pos = geo.getAttribute("position");
    const uvA = geo.getAttribute("uv");
    const si = geo.getAttribute("skinIndex");
    const sw = geo.getAttribute("skinWeight");
    const count = pos.count;
    const map = new Int32Array(count);
    const keyToVert = new Map<string, number>();
    const q = 1 / weldEpsilon;
    for (let i = 0; i < count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const key = `${Math.round(x * q)},${Math.round(y * q)},${Math.round(z * q)}`;
      let v = keyToVert.get(key);
      if (v === undefined) {
        v = m.vertexCount;
        m.pos.push(x, y, z);
        keyToVert.set(key, v);
      }
      map[i] = v;
    }
    if (si && sw && boneNames) {
      for (const b of boneNames) m.groups[b] = new Array(m.vertexCount).fill(0);
      const seen = new Uint8Array(m.vertexCount);
      for (let i = 0; i < count; i++) {
        const v = map[i];
        if (seen[v]) continue;
        seen[v] = 1;
        for (let k = 0; k < 4; k++) {
          const w = sw.getComponent(i, k);
          if (w <= 0) continue;
          const b = boneNames[si.getComponent(i, k)];
          if (b !== undefined) m.groups[b][v] += w;
        }
      }
    }
    const idx = geo.getIndex();
    const triCount = idx ? idx.count / 3 : count / 3;
    const groupsOf = geo.groups.length ? geo.groups : [{ start: 0, count: idx ? idx.count : count, materialIndex: 0 }];
    for (const g of groupsOf) {
      for (let t = g.start / 3; t < (g.start + g.count) / 3 && t < triCount; t++) {
        const a = idx ? idx.getX(t * 3) : t * 3;
        const b = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
        const c = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
        const va = map[a], vb = map[b], vc = map[c];
        if (va === vb || vb === vc || va === vc) continue;
        const f: Face = { v: [va, vb, vc] };
        if (uvA) f.uv = [uvA.getX(a), uvA.getY(a), uvA.getX(b), uvA.getY(b), uvA.getX(c), uvA.getY(c)];
        if (g.materialIndex) f.mat = g.materialIndex;
        m.faces.push(f);
      }
    }
    return m;
  }
}

export const edgeKey = (a: number, b: number) => (a < b ? `${a}_${b}` : `${b}_${a}`);
export const parseEdgeKey = (k: string): [number, number] => {
  const [a, b] = k.split("_").map(Number);
  return [a, b];
};
