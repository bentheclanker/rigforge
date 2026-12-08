// Mesh loaders for the virtual-geometry builder. Pure TS (Node, worker or renderer), no DOM needed:
// PLY / OBJ / glTF+GLB are parsed directly (fast, low memory for huge scans); STL / FBX go through
// three.js loaders. Output: one merged triangle soup in world space with optional sRGB vertex colours.
import * as THREE from "three";
import type { SourceMesh } from "../build/prep";
import { MeshoptDecoder } from "../build/meshopt";

export const VG_INPUT_EXTENSIONS = ["glb", "gltf", "fbx", "obj", "ply", "stl"];

/** Decodes an image (PNG/JPEG) to RGBA8. Provided by Electron (nativeImage) or the renderer (canvas). */
export type ImageDecoder = (bytes: Uint8Array, mime: string) => { width: number; height: number; rgba: Uint8Array } | null;

export interface LoadOptions {
  resolve?: (uri: string) => Uint8Array | null; // external .gltf buffers/images
  decodeImage?: ImageDecoder; // bake base-colour textures into vertex colours
  warnings?: string[];
}

class Accum {
  pos: number[] | Float32Array = [];
  idx: number[] = [];
  col: number[] = [];
  anyColor = false;
  private posArr: number[] = [];
  vcount = 0;
  addVertex(x: number, y: number, z: number, r = 255, g = 255, b = 255, a = 255) {
    this.posArr.push(x, y, z);
    this.col.push(r, g, b, a);
    return this.vcount++;
  }
  finish(): SourceMesh {
    return {
      positions: Float32Array.from(this.posArr),
      indices: Uint32Array.from(this.idx),
      colors: this.anyColor ? Uint8Array.from(this.col) : undefined,
    };
  }
}

const linToSrgb = (v: number) => {
  v = Math.max(0, Math.min(1, v));
  return Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055));
};

// ---------------------------------------------------------------- PLY
export function parsePLY(data: Uint8Array): SourceMesh {
  const headEnd = findHeaderEnd(data);
  const header = new TextDecoder().decode(data.subarray(0, headEnd)).split(/\r?\n/);
  let format = "ascii";
  const elements: { name: string; count: number; props: { name: string; type: string; list?: [string, string] }[] }[] = [];
  for (const line of header) {
    const p = line.trim().split(/\s+/);
    if (p[0] === "format") format = p[1];
    else if (p[0] === "element") elements.push({ name: p[1], count: parseInt(p[2]), props: [] });
    else if (p[0] === "property" && elements.length) {
      const el = elements[elements.length - 1];
      if (p[1] === "list") el.props.push({ name: p[4], type: "list", list: [p[2], p[3]] });
      else el.props.push({ name: p[2], type: p[1] });
    }
  }
  const sizes: Record<string, number> = { char: 1, int8: 1, uchar: 1, uint8: 1, short: 2, int16: 2, ushort: 2, uint16: 2, int: 4, int32: 4, uint: 4, uint32: 4, float: 4, float32: 4, double: 8, float64: 8 };
  const vEl = elements.find((e) => e.name === "vertex");
  const fEl = elements.find((e) => e.name === "face");
  if (!vEl || !fEl) throw new Error("PLY needs vertex and face elements.");
  const vi = (n: string) => vEl.props.findIndex((p) => p.name === n);
  const ix = vi("x"), iy = vi("y"), iz = vi("z");
  const ir = vi("red") >= 0 ? vi("red") : vi("r"), ig = vi("green") >= 0 ? vi("green") : vi("g"), ib = vi("blue") >= 0 ? vi("blue") : vi("b");
  const hasColor = ir >= 0 && ig >= 0 && ib >= 0;
  const positions = new Float32Array(vEl.count * 3);
  const colors = hasColor ? new Uint8Array(vEl.count * 4) : undefined;
  const indices: number[] = [];
  const colorScale = hasColor && /float|double/.test(vEl.props[ir].type) ? 255 : 1;
  if (format === "ascii") {
    const text = new TextDecoder().decode(data.subarray(headEnd));
    const tokens = text.split(/\s+/).filter(Boolean);
    let t = 0;
    for (const el of elements) {
      for (let i = 0; i < el.count; i++) {
        const vals: number[] = [];
        for (const p of el.props) {
          if (p.list) {
            const n = parseInt(tokens[t++]);
            const list = [];
            for (let k = 0; k < n; k++) list.push(parseInt(tokens[t++]));
            if (el === fEl && /vertex_ind/.test(p.name)) for (let k = 1; k + 1 < n; k++) indices.push(list[0], list[k], list[k + 1]);
          } else vals.push(parseFloat(tokens[t++]));
        }
        if (el === vEl) {
          positions[i * 3] = vals[ix]; positions[i * 3 + 1] = vals[iy]; positions[i * 3 + 2] = vals[iz];
          if (colors) { colors[i * 4] = vals[ir] * colorScale; colors[i * 4 + 1] = vals[ig] * colorScale; colors[i * 4 + 2] = vals[ib] * colorScale; colors[i * 4 + 3] = 255; }
        }
      }
    }
    return { positions, indices: Uint32Array.from(indices), colors };
  }
  const le = format === "binary_little_endian";
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const read = (type: string, o: number): number => {
    switch (type) {
      case "char": case "int8": return dv.getInt8(o);
      case "uchar": case "uint8": return dv.getUint8(o);
      case "short": case "int16": return dv.getInt16(o, le);
      case "ushort": case "uint16": return dv.getUint16(o, le);
      case "int": case "int32": return dv.getInt32(o, le);
      case "uint": case "uint32": return dv.getUint32(o, le);
      case "float": case "float32": return dv.getFloat32(o, le);
      default: return dv.getFloat64(o, le);
    }
  };
  let o = headEnd;
  let faceIdx: Uint32Array | null = null, fw = 0;
  for (const el of elements) {
    const fixed = el.props.every((p) => !p.list);
    if (fixed) {
      const offs: number[] = [];
      let stride = 0;
      for (const p of el.props) { offs.push(stride); stride += sizes[p.type]; }
      if (el === vEl) {
        const tx = vEl.props[ix].type, ty = vEl.props[iy].type, tz = vEl.props[iz].type;
        for (let i = 0; i < el.count; i++, o += stride) {
          positions[i * 3] = read(tx, o + offs[ix]); positions[i * 3 + 1] = read(ty, o + offs[iy]); positions[i * 3 + 2] = read(tz, o + offs[iz]);
          if (colors) {
            colors[i * 4] = read(vEl.props[ir].type, o + offs[ir]) * colorScale;
            colors[i * 4 + 1] = read(vEl.props[ig].type, o + offs[ig]) * colorScale;
            colors[i * 4 + 2] = read(vEl.props[ib].type, o + offs[ib]) * colorScale;
            colors[i * 4 + 3] = 255;
          }
        }
      } else o += stride * el.count;
      continue;
    }
    if (el === fEl) faceIdx = new Uint32Array(el.count * 3 * 2);
    for (let i = 0; i < el.count; i++) {
      for (const p of el.props) {
        if (!p.list) { o += sizes[p.type]; continue; }
        const n = read(p.list[0], o); o += sizes[p.list[0]];
        const isz = sizes[p.list[1]];
        if (el === fEl && /vertex_ind/.test(p.name)) {
          const a = read(p.list[1], o);
          for (let k = 1; k + 1 < n; k++) {
            if (fw + 3 > faceIdx!.length) { const g = new Uint32Array(faceIdx!.length * 2); g.set(faceIdx!); faceIdx = g; }
            faceIdx![fw++] = a; faceIdx![fw++] = read(p.list[1], o + k * isz); faceIdx![fw++] = read(p.list[1], o + (k + 1) * isz);
          }
        }
        o += n * isz;
      }
    }
  }
  return { positions, indices: faceIdx ? faceIdx.slice(0, fw) : new Uint32Array(indices), colors };
}

function findHeaderEnd(d: Uint8Array) {
  const lim = Math.min(d.length, 65536);
  for (let i = 0; i < lim - 10; i++) {
    if (d[i] === 0x65 && d[i + 1] === 0x6e && d[i + 2] === 0x64 && d[i + 3] === 0x5f && d[i + 4] === 0x68) {
      // "end_header" then \n or \r\n
      let j = i + 10;
      if (d[j] === 0x0d) j++;
      if (d[j] === 0x0a) j++;
      return j;
    }
  }
  throw new Error("PLY header not found.");
}

// ---------------------------------------------------------------- OBJ
export function parseOBJ(data: Uint8Array): SourceMesh {
  const text = new TextDecoder().decode(data);
  const pos: number[] = [], col: number[] = [], idx: number[] = [];
  let anyColor = false;
  let start = 0;
  const face: number[] = [];
  while (start < text.length) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = text.length;
    const c0 = text.charCodeAt(start), c1 = text.charCodeAt(start + 1);
    if (c0 === 118 /* v */ && (c1 === 32 || c1 === 9)) {
      const p = text.slice(start + 2, end).trim().split(/\s+/);
      pos.push(+p[0], +p[1], +p[2]);
      if (p.length >= 6) { anyColor = true; col.push(...[p[3], p[4], p[5]].map((x) => Math.round(Math.max(0, Math.min(1, +x)) * 255)), 255); }
      else col.push(255, 255, 255, 255);
    } else if (c0 === 102 /* f */ && (c1 === 32 || c1 === 9)) {
      const p = text.slice(start + 2, end).trim().split(/\s+/);
      face.length = 0;
      const nv = pos.length / 3;
      for (const t of p) {
        let v = parseInt(t);
        if (Number.isNaN(v)) continue;
        v = v < 0 ? nv + v : v - 1;
        face.push(v);
      }
      for (let k = 1; k + 1 < face.length; k++) idx.push(face[0], face[k], face[k + 1]);
    }
    start = end + 1;
  }
  return { positions: Float32Array.from(pos), indices: Uint32Array.from(idx), colors: anyColor ? Uint8Array.from(col) : undefined };
}

// ---------------------------------------------------------------- glTF / GLB
export function parseGLTF(data: Uint8Array, isGlb: boolean, opts: LoadOptions = {}): SourceMesh {
  let json: any, bin: Uint8Array | null = null;
  if (isGlb) {
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (dv.getUint32(0, true) !== 0x46546c67) throw new Error("Not a GLB file.");
    let o = 12;
    while (o < data.byteLength) {
      const len = dv.getUint32(o, true), type = dv.getUint32(o + 4, true);
      const chunk = data.subarray(o + 8, o + 8 + len);
      if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(chunk));
      else if (type === 0x004e4942) bin = chunk;
      o += 8 + len;
    }
  } else json = JSON.parse(new TextDecoder().decode(data));
  const warn = (m: string) => opts.warnings && !opts.warnings.includes(m) && opts.warnings.push(m);
  if ((json.extensionsRequired || []).includes("KHR_draco_mesh_compression")) throw new Error("Draco-compressed glTF is not supported by the virtual geometry builder yet.");
  const buffers: Uint8Array[] = (json.buffers || []).map((b: any, i: number) => {
    if (b.uri === undefined) return bin ?? new Uint8Array(0);
    if (b.uri.startsWith("data:")) return base64(b.uri.slice(b.uri.indexOf(",") + 1));
    const r = opts.resolve?.(decodeURIComponent(b.uri));
    if (!r) throw new Error(`Missing glTF buffer ${b.uri}`);
    return r;
  });
  const viewCache = new Map<number, Uint8Array>();
  const view = (i: number): Uint8Array => {
    if (viewCache.has(i)) return viewCache.get(i)!;
    const bv = json.bufferViews[i];
    const mo = bv.extensions?.EXT_meshopt_compression || bv.extensions?.KHR_meshopt_compression;
    let out: Uint8Array;
    if (mo) {
      const src = buffers[mo.buffer].subarray(mo.byteOffset || 0, (mo.byteOffset || 0) + mo.byteLength);
      out = new Uint8Array(mo.count * mo.byteStride);
      MeshoptDecoder.decodeGltfBuffer(out, mo.count, mo.byteStride, src, mo.mode, mo.filter);
    } else out = buffers[bv.buffer].subarray(bv.byteOffset || 0, (bv.byteOffset || 0) + bv.byteLength);
    viewCache.set(i, out);
    return out;
  };
  const ncomp: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
  const accessor = (i: number): { data: Float64Array | Float32Array; n: number; count: number } => {
    const a = json.accessors[i];
    const n = ncomp[a.type];
    const out = new Float32Array(a.count * n);
    if (a.bufferView !== undefined) {
      const bv = json.bufferViews[a.bufferView];
      const v = view(a.bufferView);
      const csize = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }[a.componentType as 5120]!;
      const stride = bv.byteStride || csize * n;
      const dv = new DataView(v.buffer, v.byteOffset + (a.byteOffset || 0), v.byteLength - (a.byteOffset || 0));
      const norm = a.normalized;
      for (let e = 0; e < a.count; e++) for (let k = 0; k < n; k++) {
        const o = e * stride + k * csize;
        let x: number;
        switch (a.componentType) {
          case 5126: x = dv.getFloat32(o, true); break;
          case 5125: x = dv.getUint32(o, true); break;
          case 5123: x = dv.getUint16(o, true); if (norm) x /= 65535; break;
          case 5122: x = dv.getInt16(o, true); if (norm) x = Math.max(x / 32767, -1); break;
          case 5121: x = dv.getUint8(o); if (norm) x /= 255; break;
          default: x = dv.getInt8(o); if (norm) x = Math.max(x / 127, -1);
        }
        out[e * n + k] = x;
      }
    }
    if (a.sparse) warn("Sparse glTF accessors are ignored.");
    return { data: out, n, count: a.count };
  };
  const images = new Map<number, ReturnType<ImageDecoder>>();
  const image = (texIndex: number) => {
    if (!opts.decodeImage) return null;
    const tex = json.textures?.[texIndex];
    const src = tex?.source ?? tex?.extensions?.EXT_texture_webp?.source;
    if (src === undefined) return null;
    if (images.has(src)) return images.get(src)!;
    const im = json.images[src];
    let bytes: Uint8Array | null = null;
    if (im.bufferView !== undefined) bytes = view(im.bufferView);
    else if (im.uri?.startsWith("data:")) bytes = base64(im.uri.slice(im.uri.indexOf(",") + 1));
    else if (im.uri) bytes = opts.resolve?.(decodeURIComponent(im.uri)) ?? null;
    let dec = null;
    try { dec = bytes ? opts.decodeImage(bytes, im.mimeType || "") : null; } catch { dec = null; }
    if (!dec) warn(`Could not decode texture image ${src}; using material colour.`);
    images.set(src, dec);
    return dec;
  };
  const acc = new Accum();
  const meshesUsed = new Set<number>();
  const visit = (ni: number, parent: THREE.Matrix4) => {
    const node = json.nodes[ni];
    const m = new THREE.Matrix4();
    if (node.matrix) m.fromArray(node.matrix);
    else m.compose(new THREE.Vector3(...(node.translation || [0, 0, 0])), new THREE.Quaternion(...(node.rotation || [0, 0, 0, 1])), new THREE.Vector3(...(node.scale || [1, 1, 1])));
    const world = parent.clone().multiply(m);
    if (node.mesh !== undefined) { meshesUsed.add(node.mesh); addMesh(json.meshes[node.mesh], world); }
    for (const c of node.children || []) visit(c, world);
  };
  const addMesh = (mesh: any, world: THREE.Matrix4) => {
    for (const prim of mesh.primitives) {
      const mode = prim.mode ?? 4;
      if (mode < 4) continue;
      if (prim.extensions?.KHR_draco_mesh_compression) { warn("Skipped a Draco-compressed primitive."); continue; }
      if (prim.attributes.POSITION === undefined) continue;
      const P = accessor(prim.attributes.POSITION);
      const mat = json.materials?.[prim.material ?? -1];
      const pbr = mat?.pbrMetallicRoughness || {};
      const factor: number[] = pbr.baseColorFactor || [1, 1, 1, 1];
      const COL = prim.attributes.COLOR_0 !== undefined ? accessor(prim.attributes.COLOR_0) : null;
      const texInfo = pbr.baseColorTexture;
      const img = texInfo ? image(texInfo.index) : null;
      const UV = img && prim.attributes[`TEXCOORD_${texInfo.texCoord || 0}`] !== undefined ? accessor(prim.attributes[`TEXCOORD_${texInfo.texCoord || 0}`]) : null;
      if (texInfo && !opts.decodeImage) warn("Base-colour textures are only baked into vertex colours when building inside the app (CLI via RigForge.exe or the Build button).");
      if (COL || factor.some((f, i) => i < 3 && f !== 1) || (img && UV)) acc.anyColor = true;
      const base = acc.vcount;
      const v = new THREE.Vector3();
      const fs = factor.map((f, i) => (i < 3 ? linToSrgb(f) / 255 : f));
      for (let i = 0; i < P.count; i++) {
        v.set(P.data[i * 3], P.data[i * 3 + 1], P.data[i * 3 + 2]).applyMatrix4(world);
        let r = fs[0], g = fs[1], b = fs[2];
        if (COL) { r *= linToSrgb(COL.data[i * COL.n]) / 255; g *= linToSrgb(COL.data[i * COL.n + 1]) / 255; b *= linToSrgb(COL.data[i * COL.n + 2]) / 255; }
        if (img && UV) {
          const s = sample(img, UV.data[i * 2], UV.data[i * 2 + 1]);
          r *= s[0] / 255; g *= s[1] / 255; b *= s[2] / 255;
        }
        acc.addVertex(v.x, v.y, v.z, Math.round(r * 255), Math.round(g * 255), Math.round(b * 255), 255);
      }
      let ind: ArrayLike<number>;
      if (prim.indices !== undefined) ind = accessor(prim.indices).data;
      else ind = Array.from({ length: P.count }, (_, i) => i);
      const flip = world.determinant() < 0;
      const tri = (a: number, b: number, c: number) => (flip ? acc.idx.push(base + a, base + c, base + b) : acc.idx.push(base + a, base + b, base + c));
      if (mode === 4) for (let i = 0; i + 2 < ind.length; i += 3) tri(ind[i], ind[i + 1], ind[i + 2]);
      else if (mode === 5) for (let i = 0; i + 2 < ind.length; i++) (i & 1 ? tri(ind[i + 1], ind[i], ind[i + 2]) : tri(ind[i], ind[i + 1], ind[i + 2]));
      else for (let i = 1; i + 1 < ind.length; i++) tri(ind[0], ind[i], ind[i + 1]);
    }
  };
  const sceneIdx = json.scene ?? 0;
  const roots: number[] = json.scenes?.[sceneIdx]?.nodes ?? [];
  for (const r of roots) visit(r, new THREE.Matrix4());
  if (!roots.length) (json.meshes || []).forEach((m: any) => addMesh(m, new THREE.Matrix4()));
  return acc.finish();
}

function sample(img: { width: number; height: number; rgba: Uint8Array }, u: number, v: number) {
  u = u - Math.floor(u); v = v - Math.floor(v);
  const x = Math.min(img.width - 1, Math.floor(u * img.width)), y = Math.min(img.height - 1, Math.floor(v * img.height));
  const o = (y * img.width + x) * 4;
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2]];
}

function base64(s: string): Uint8Array {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(s, "base64"));
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---------------------------------------------------------------- three.js objects (FBX, STL, in-app meshes)
export type TextureSampler = (tex: THREE.Texture, u: number, v: number) => [number, number, number] | null;

export function fromThreeObject(root: THREE.Object3D, sampler?: TextureSampler): SourceMesh {
  const acc = new Accum();
  root.updateMatrixWorld(true);
  const v = new THREE.Vector3();
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry?.attributes?.position) return;
    const geo = mesh.geometry;
    const P = geo.attributes.position, COL = geo.attributes.color, UV = geo.attributes.uv;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const groups = geo.groups.length ? geo.groups : [{ start: 0, count: geo.index ? geo.index.count : P.count, materialIndex: 0 }];
    const index = geo.index;
    const flip = mesh.matrixWorld.determinant() < 0;
    for (const grp of groups) {
      const mat = mats[grp.materialIndex ?? 0] as THREE.MeshStandardMaterial | undefined;
      const mc = mat?.color ? [mat.color.r, mat.color.g, mat.color.b].map(linToSrgb) : [255, 255, 255];
      const map = mat?.map && sampler && UV ? mat.map : null;
      if (COL || mc.some((c) => c !== 255) || map) acc.anyColor = true;
      // per-corner vertices (cheap, the builder welds by position)
      for (let k = grp.start; k < grp.start + grp.count; k += 3) {
        const ids = [0, 1, 2].map((j) => (index ? index.getX(k + j) : k + j));
        const vs = ids.map((i) => {
          v.fromBufferAttribute(P as THREE.BufferAttribute, i).applyMatrix4(mesh.matrixWorld);
          let r = mc[0], g = mc[1], b = mc[2];
          if (COL) { r = (r * linToSrgb(COL.getX(i))) / 255; g = (g * linToSrgb(COL.getY(i))) / 255; b = (b * linToSrgb(COL.getZ(i))) / 255; }
          if (map) { const s = sampler!(map, UV.getX(i), UV.getY(i)); if (s) { r = (r * s[0]) / 255; g = (g * s[1]) / 255; b = (b * s[2]) / 255; } }
          return acc.addVertex(v.x, v.y, v.z, Math.round(r), Math.round(g), Math.round(b), 255);
        });
        if (flip) acc.idx.push(vs[0], vs[2], vs[1]);
        else acc.idx.push(vs[0], vs[1], vs[2]);
      }
    }
  });
  return acc.finish();
}

/** Loads any supported file into a single SourceMesh. */
export async function loadSourceMesh(name: string, data: Uint8Array, opts: LoadOptions = {}): Promise<SourceMesh> {
  const ext = name.split(".").pop()!.toLowerCase();
  await MeshoptDecoder.ready;
  switch (ext) {
    case "ply": return parsePLY(data);
    case "obj": return parseOBJ(data);
    case "glb": return parseGLTF(data, true, opts);
    case "gltf": return parseGLTF(data, false, opts);
    case "stl": {
      const { STLLoader } = await import("three/examples/jsm/loaders/STLLoader.js");
      const geo = new STLLoader().parse(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
      return fromThreeObject(new THREE.Mesh(geo));
    }
    case "fbx": {
      const { FBXLoader } = await import("three/examples/jsm/loaders/FBXLoader.js");
      const root = new FBXLoader().parse(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer, "");
      return fromThreeObject(root);
    }
  }
  throw new Error(`Unsupported file type .${ext} (supported: ${VG_INPUT_EXTENSIONS.join(", ")})`);
}
