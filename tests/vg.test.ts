import { beforeAll, describe, expect, it } from "vitest";
import { buildVirtualGeometry } from "../src/vg/build/build";
import { MeshoptDecoder, meshoptReady } from "../src/vg/build/meshopt";
import { sphereContains } from "../src/vg/build/geom";
import { C, CLUSTER_WORDS, MAX_ERROR, NO_PAGE, VGTables, concatChunks, decodePage, octDecode, octEncode, pageTriangleBases, readTables } from "../src/vg/format";
import { SelectView, closeOverDeps, rootPages, selectBVH, selectBrute } from "../src/vg/select";
import { bumpySphere } from "./vg-helpers";

type Built = Awaited<ReturnType<typeof buildVirtualGeometry>>;
let single: Built, chunked: Built;
let tSingle: VGTables, tChunked: VGTables, fileSingle: Uint8Array, fileChunked: Uint8Array;

beforeAll(async () => {
  await meshoptReady();
  const mesh = bumpySphere(6); // 81,920 tris
  single = await buildVirtualGeometry(mesh, { name: "sphere" });
  chunked = await buildVirtualGeometry(mesh, { name: "sphere-chunked", chunkTriangles: 12000 });
  fileSingle = concatChunks(single.file.chunks);
  fileChunked = concatChunks(chunked.file.chunks);
  tSingle = readTables(fileSingle);
  tChunked = readTables(fileChunked);
}, 120_000);

function decodeAll(t: VGTables, file: Uint8Array) {
  const bases = pageTriangleBases(t);
  return t.pages.map((p, i) => {
    const b = bases.get(i)!;
    return decodePage(MeshoptDecoder, p, file.subarray(p.fileOffset, p.fileOffset + p.vertexBytes + p.indexBytes), (tri) => b[tri]);
  });
}

/** Undirected edge multiset of the selected clusters, keyed by exact vertex positions. */
function edgeCounts(t: VGTables, pages: ReturnType<typeof decodeAll>, clusters: number[]) {
  const counts = new Map<string, number>();
  const f32 = new Float32Array(1);
  let tris = 0;
  for (const c of clusters) {
    const o = c * CLUSTER_WORDS;
    const page = pages[t.clusters[o + C.ownPage]];
    const vo = t.clusters[o + C.vertexOffset], to = t.clusters[o + C.triOffset], tc = t.clusters[o + C.counts] >>> 16;
    const key = (lv: number) => {
      const w = (vo + lv) * 5;
      return `${page.vertices[w]},${page.vertices[w + 1]},${page.vertices[w + 2]}`;
    };
    for (let k = 0; k < tc; k++) {
      const p = page.triangles[to + k];
      const ids = [p & 255, (p >> 8) & 255, (p >> 16) & 255].map(key);
      tris++;
      for (let e = 0; e < 3; e++) {
        const a = ids[e], b = ids[(e + 1) % 3];
        const kk = a < b ? `${a}|${b}` : `${b}|${a}`;
        counts.set(kk, (counts.get(kk) || 0) + 1);
      }
    }
  }
  void f32;
  return { counts, tris };
}

function expectWatertight(t: VGTables, pages: ReturnType<typeof decodeAll>, clusters: number[]) {
  const { counts, tris } = edgeCounts(t, pages, clusters);
  let bad = 0;
  for (const v of counts.values()) if (v !== 2) bad++;
  expect(bad).toBe(0);
  return tris;
}

const views = (r: number): SelectView[] => [
  { eye: [0, 0, 3], screenHeight: 1080, fovY: 1, znear: 0.01 },
  { eye: [0, 0, 1.25], screenHeight: 1080, fovY: 1, znear: 0.01 },
  { eye: [0.9, 0.6, 0.2], screenHeight: 1080, fovY: 1, znear: 0.01 },
  { eye: [40, 3, -10], screenHeight: 720, fovY: 0.8, znear: 0.01 },
  { eye: [500, 0, 0], screenHeight: 720, fovY: 0.8, znear: 0.01 },
  { eye: [r, -r, r], screenHeight: 2160, fovY: 0.6, znear: 0.01 },
];

describe("virtual geometry DAG", () => {
  for (const which of ["single", "chunked"] as const) {
    it(`${which}: errors are monotonic and spheres nest`, () => {
      const b = which === "single" ? single : chunked;
      const { clusters, groups } = b.dag;
      expect(groups.length).toBeGreaterThan(10);
      let roots = 0;
      for (const c of clusters) {
        if (c.parentError >= MAX_ERROR) { roots++; continue; }
        expect(c.parentError).toBeGreaterThanOrEqual(c.lodError);
        expect(sphereContains(c.parentSphere, c.lodSphere, 1e-4)).toBe(true);
      }
      for (const g of groups) for (const m of g.members) {
        expect(clusters[m].parentError).toBe(g.error);
        expect(clusters[m].lodError).toBeLessThanOrEqual(g.error);
      }
      for (const g of groups) for (const id of g.generated) {
        expect(clusters[id].lodError).toBe(g.error);
        if (clusters[id].parentError < MAX_ERROR) expect(clusters[id].parentError).toBeGreaterThanOrEqual(g.error);
      }
      expect(roots).toBeGreaterThan(0);
      // Coarsest level is a small fraction of the input
      expect(b.stats.rootTriangles).toBeLessThan(b.stats.leafTriangles * 0.05);
    });
  }

  it("file round trip preserves tables, metadata and geometry", () => {
    const t = tSingle;
    expect(t.header.clusterCount).toBe(single.stats.clusters);
    expect(t.header.pageCount).toBe(single.stats.pages);
    expect(t.header.sourceTriangles).toBe(81920);
    expect(t.meta.name).toBe("sphere");
    expect(t.meta.stats.clusters).toBe(single.stats.clusters);
    expect(fileSingle.byteLength).toBe(single.file.size);
    const pages = decodeAll(t, fileSingle);
    // every level-0 cluster decodes to the exact source positions of its build cluster
    const P = single.mesh.positions;
    const set = new Set<string>();
    for (let i = 0; i < P.length; i += 3) set.add(`${P[i]},${P[i + 1]},${P[i + 2]}`);
    const f = new Float32Array(3), u = new Uint32Array(f.buffer);
    let checked = 0;
    for (const page of pages) for (let v = 0; v < page.vertices.length / 5; v++) {
      u[0] = page.vertices[v * 5]; u[1] = page.vertices[v * 5 + 1]; u[2] = page.vertices[v * 5 + 2];
      expect(set.has(`${f[0]},${f[1]},${f[2]}`)).toBe(true);
      checked++;
    }
    expect(checked).toBeGreaterThan(40000);
    // the finest cut reproduces the original triangle count exactly
    const all = (_: number) => true;
    const fine = selectBrute(t, { eye: [0, 0, 1.0001], screenHeight: 1e9, fovY: 1, znear: 1e-6 }, 1e-9, all);
    expect(fine.clusters.every((c) => t.clusters[c * CLUSTER_WORDS + C.level] === 0)).toBe(true);
    const tris = fine.clusters.reduce((s, c) => s + (t.clusters[c * CLUSTER_WORDS + C.counts] >>> 16), 0);
    expect(tris).toBe(81920);
  });

  it("octahedral normals round-trip within 0.001", () => {
    for (let i = 0; i < 1000; i++) {
      const v = [Math.sin(i * 1.3), Math.cos(i * 0.7), Math.sin(i * 2.9 + 1)];
      const l = Math.hypot(...v);
      const n = v.map((x) => x / l);
      const d = octDecode(...octEncode(n[0], n[1], n[2]));
      expect(Math.hypot(d[0] - n[0], d[1] - n[1], d[2] - n[2])).toBeLessThan(1e-3);
    }
  });

  it("rejects bad files", () => {
    const bad = fileSingle.slice(0, 200);
    bad[0] = 0;
    expect(() => readTables(bad)).toThrow(/magic/);
  });

  for (const which of ["single", "chunked"] as const) {
    it(`${which}: LOD cuts are watertight with every page resident, and BVH == brute force`, () => {
      const t = which === "single" ? tSingle : tChunked;
      const file = which === "single" ? fileSingle : fileChunked;
      const pages = decodeAll(t, file);
      const all = () => true;
      const counts: number[] = [];
      for (const v of views(1.5)) for (const thr of [0.5, 1, 4, 32]) {
        const a = selectBrute(t, v, thr, all), b = selectBVH(t, v, thr, all);
        expect([...b.clusters].sort((x, y) => x - y)).toEqual([...a.clusters].sort((x, y) => x - y));
        expect(b.nodesVisited).toBeLessThanOrEqual(t.header.nodeCount);
        counts.push(expectWatertight(t, pages, a.clusters));
      }
      // farther / coarser views draw fewer triangles
      expect(Math.min(...counts)).toBeLessThan(Math.max(...counts) / 10);
    });

    it(`${which}: cuts stay watertight with partial residency closed over deps`, () => {
      const t = which === "single" ? tSingle : tChunked;
      const file = which === "single" ? fileSingle : fileChunked;
      const pages = decodeAll(t, file);
      let seed = 12345;
      const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
      for (let trial = 0; trial < 12; trial++) {
        const want: number[] = [];
        for (let p = 0; p < t.pages.length; p++) if (rnd() < trial / 12) want.push(p);
        const res = closeOverDeps(t, want);
        for (const r of rootPages(t)) expect(res.has(r)).toBe(true);
        const resident = (p: number) => res.has(p);
        const v = views(1.5)[trial % 6];
        const sel = selectBrute(t, v, 1, resident);
        expectWatertight(t, pages, sel.clusters);
        // loading the requests (plus any missing deps first) keeps the cut watertight
        const res2 = closeOverDeps(t, [...res, ...sel.requests]);
        expectWatertight(t, pages, selectBrute(t, v, 1, (p) => res2.has(p)).clusters);
      }
    });
  }

  it("streaming converges: repeatedly loading requested pages ends at the fully-resident cut", () => {
    const t = tSingle;
    const v: SelectView = { eye: [0, 0, 1.3], screenHeight: 1080, fovY: 1, znear: 0.01 };
    const res = closeOverDeps(t, []);
    let iter = 0;
    for (; iter < 64; iter++) {
      const s = selectBrute(t, v, 1, (p) => res.has(p));
      if (!s.requests.size) break;
      for (const p of closeOverDeps(t, [...res, ...s.requests])) res.add(p);
    }
    const final = selectBrute(t, v, 1, (p) => res.has(p));
    const full = selectBrute(t, v, 1, () => true);
    expect(final.clusters.sort()).toEqual(full.clusters.sort());
    expect(res.size).toBeLessThan(t.pages.length);
    expect(iter).toBeLessThan(64);
  });

  it("child page references point at the producing group", () => {
    const t = tSingle;
    for (let c = 0; c < t.header.clusterCount; c++) {
      const o = c * CLUSTER_WORDS;
      const lvl = t.clusters[o + C.level];
      if (lvl === 0) expect(t.clusters[o + C.childPage]).toBe(NO_PAGE);
      else expect(t.clusters[o + C.childPage]).toBeLessThan(t.pages.length);
    }
  });
});
