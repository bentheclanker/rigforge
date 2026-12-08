import type { SourceMesh } from "../src/vg/build/prep";

/** Closed, bumpy icosphere (manifold, watertight) with per-vertex colours. */
export function bumpySphere(subdiv: number): SourceMesh {
  const t = (1 + Math.sqrt(5)) / 2;
  let verts: number[][] = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]];
  let faces = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8], [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
  verts = verts.map((v) => { const l = Math.hypot(...v); return v.map((x) => x / l); });
  for (let s = 0; s < subdiv; s++) {
    const cache = new Map<string, number>();
    const mid = (a: number, b: number) => {
      const k = a < b ? `${a}_${b}` : `${b}_${a}`;
      let m = cache.get(k);
      if (m === undefined) {
        const v = verts[a].map((x, i) => (x + verts[b][i]) / 2);
        const l = Math.hypot(...v);
        m = verts.push(v.map((x) => x / l)) - 1;
        cache.set(k, m);
      }
      return m;
    };
    const nf: number[][] = [];
    for (const [a, b, c] of faces) {
      const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
      nf.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    faces = nf;
  }
  const positions = new Float32Array(verts.length * 3);
  const colors = new Uint8Array(verts.length * 4);
  verts.forEach((v, i) => {
    const bump = 1 + 0.08 * Math.sin(v[0] * 9) * Math.cos(v[1] * 7) + 0.04 * Math.sin(v[2] * 23);
    positions.set(v.map((x) => x * bump), i * 3);
    colors.set([128 + 127 * v[0], 128 + 127 * v[1], 128 + 127 * v[2], 255].map((x) => Math.round(x)), i * 4);
  });
  return { positions, indices: Uint32Array.from(faces.flat()), colors };
}
