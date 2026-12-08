export function humanoidGlb() {
  const pos = [], idx = [];
  const box = (cx, cy, cz, sx, sy, sz, rotZ = 0) => {
    const b = pos.length / 3, c = Math.cos(rotZ), s = Math.sin(rotZ);
    for (const [x, y, z] of [[-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1], [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]]) {
      const lx = (x * sx) / 2, ly = (y * sy) / 2;
      pos.push(cx + lx * c - ly * s, cy + lx * s + ly * c, cz + (z * sz) / 2);
    }
    for (const f of [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [2, 3, 7], [2, 7, 6], [1, 2, 6], [1, 6, 5], [0, 4, 7], [0, 7, 3]]) idx.push(...f.map((i) => b + i));
  };
  box(0, 1.2, 0, 0.42, 0.62, 0.24); // torso
  box(0, 0.85, 0, 0.38, 0.2, 0.22); // hips
  box(0, 1.65, 0, 0.22, 0.26, 0.24); // head
  box(0, 1.5, 0, 0.1, 0.08, 0.1); // neck
  box(-0.1, 0.42, 0, 0.14, 0.82, 0.16); // legs
  box(0.1, 0.42, 0, 0.14, 0.82, 0.16);
  box(-0.43, 1.2, 0, 0.62, 0.1, 0.1, 0.75); // A-pose arms
  box(0.43, 1.2, 0, 0.62, 0.1, 0.1, -0.75);
  box(0.9, 0.05, 0.6, 0.01, 0.01, 0.01); // speck
  const p = new Float32Array(pos), ix = new Uint32Array(idx);
  const bin = Buffer.concat([Buffer.from(p.buffer), Buffer.from(ix.buffer)]);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i++) { min[i % 3] = Math.min(min[i % 3], p[i]); max[i % 3] = Math.max(max[i % 3], p[i]); }
  const json = {
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, name: "GeneratedKnight" }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: p.length / 3, type: "VEC3", min, max }, { bufferView: 1, componentType: 5125, count: ix.length, type: "SCALAR" }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: p.byteLength }, { buffer: 0, byteOffset: p.byteLength, byteLength: ix.byteLength }],
    buffers: [{ byteLength: bin.length }],
  };
  let js = Buffer.from(JSON.stringify(json));
  if (js.length % 4) js = Buffer.concat([js, Buffer.alloc(4 - (js.length % 4), 0x20)]);
  const chunk = (type, data) => { const h = Buffer.alloc(8); h.writeUInt32LE(data.length, 0); h.writeUInt32LE(type, 4); return Buffer.concat([h, data]); };
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0); header.writeUInt32LE(2, 4); header.writeUInt32LE(12 + 8 + js.length + 8 + bin.length, 8);
  return Buffer.concat([header, chunk(0x4e4f534a, js), chunk(0x004e4942, bin)]);
}
