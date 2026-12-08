import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { loadSourceMesh } from "../src/vg/io/load";
import { buildVirtualGeometry } from "../src/vg/build/build";
import { readHeader, concatChunks } from "../src/vg/format";

const enc = (s: string) => new TextEncoder().encode(s);

describe("vg loaders", () => {
  it("parses OBJ with quads, negative indices and vertex colours", async () => {
    const obj = "v 0 0 0 1 0 0\nv 1 0 0 0 1 0\nv 1 1 0 0 0 1\nv 0 1 0 1 1 1\nvn 0 0 1\nf 1//1 2//1 3//1 4//1\nf -4 -2 -1\n";
    const m = await loadSourceMesh("a.obj", enc(obj));
    expect(m.indices.length / 3).toBe(3);
    expect(m.colors).toBeDefined();
    expect(m.colors![0]).toBe(255);
  });

  it("parses ascii and binary PLY identically", async () => {
    const ascii = "ply\nformat ascii 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0 255 0 0\n1 0 0 0 255 0\n0 1 0 0 0 255\n3 0 1 2\n";
    const head = "ply\nformat binary_little_endian 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n";
    const body = new DataView(new ArrayBuffer(3 * 15 + 1 + 12));
    const verts = [[0, 0, 0, 255, 0, 0], [1, 0, 0, 0, 255, 0], [0, 1, 0, 0, 0, 255]];
    let o = 0;
    for (const v of verts) { for (let i = 0; i < 3; i++) { body.setFloat32(o, v[i], true); o += 4; } for (let i = 3; i < 6; i++) body.setUint8(o++, v[i]); }
    body.setUint8(o++, 3); for (const i of [0, 1, 2]) { body.setInt32(o, i, true); o += 4; }
    const bin = new Uint8Array([...enc(head), ...new Uint8Array(body.buffer)]);
    const a = await loadSourceMesh("a.ply", enc(ascii));
    const b = await loadSourceMesh("b.ply", bin);
    expect(Array.from(b.positions)).toEqual(Array.from(a.positions));
    expect(Array.from(b.indices)).toEqual(Array.from(a.indices));
    expect(Array.from(b.colors!)).toEqual(Array.from(a.colors!));
  });

  it("parses a minimal GLB with a node transform", async () => {
    const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const idx = new Uint16Array([0, 1, 2, 0]);
    const binBuf = new Uint8Array(pos.byteLength + idx.byteLength);
    binBuf.set(new Uint8Array(pos.buffer), 0); binBuf.set(new Uint8Array(idx.buffer), pos.byteLength);
    const gltf = {
      asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, translation: [10, 0, 0] }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      buffers: [{ byteLength: binBuf.byteLength }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 6 }],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: "VEC3", min: [0, 0, 0], max: [1, 1, 0] },
        { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
      ],
    };
    let json = enc(JSON.stringify(gltf));
    const jpad = (4 - (json.length % 4)) % 4;
    json = new Uint8Array([...json, ...new Array(jpad).fill(0x20)]);
    const total = 12 + 8 + json.length + 8 + binBuf.length;
    const out = new DataView(new ArrayBuffer(total));
    out.setUint32(0, 0x46546c67, true); out.setUint32(4, 2, true); out.setUint32(8, total, true);
    out.setUint32(12, json.length, true); out.setUint32(16, 0x4e4f534a, true);
    new Uint8Array(out.buffer).set(json, 20);
    const bo = 20 + json.length;
    out.setUint32(bo, binBuf.length, true); out.setUint32(bo + 4, 0x004e4942, true);
    new Uint8Array(out.buffer).set(binBuf, bo + 8);
    const m = await loadSourceMesh("t.glb", new Uint8Array(out.buffer));
    expect(m.indices.length).toBe(3);
    expect(m.positions[0]).toBeCloseTo(10);
    expect(m.positions[3]).toBeCloseTo(11);
  });

  const samples = "/workspace/rigforge-data/samples";
  for (const f of ["stanford-bunny.fbx", "Avocado.glb", "spot/spot_triangulated.obj"]) {
    it.skipIf(!existsSync(`${samples}/${f}`))(`loads and builds sample ${f}`, async () => {
      const m = await loadSourceMesh(f, new Uint8Array(readFileSync(`${samples}/${f}`)));
      expect(m.indices.length).toBeGreaterThan(300);
      const r = await buildVirtualGeometry(m, { name: f });
      const h = readHeader(concatChunks(r.file.chunks));
      expect(h.clusterCount).toBeGreaterThan(0);
    }, 60000);
  }
});
