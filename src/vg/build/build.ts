// Single-process builder (tests, small meshes, renderer). For multi-million-triangle meshes the
// Node orchestrator (electron/vg/builder-node.ts) runs chunks in worker threads with the same code.
import { writeRfvg } from "../format";
import { DagBuilder, BuildCluster, BuildGroup } from "./dag";
import { finalize } from "./finalize";
import { meshoptReady } from "./meshopt";
import { prepareMesh, SourceMesh, splitChunks } from "./prep";

export interface BuildOptions {
  chunkTriangles?: number; // split meshes above this into independently built chunks (500k)
  name?: string;
  meta?: Record<string, any>;
  onProgress?: (msg: string, fraction?: number) => void;
  /** Builds chunks (e.g. in worker threads). Default: sequentially in-process. */
  runChunks?: (positions: Float32Array, chunks: Uint32Array[], onDone: (i: number) => void) => Promise<ChunkResult[]>;
}

/** Expands chunk triangle ids into a global-vertex index buffer. */
export function chunkIndices(indices: Uint32Array, tris: Uint32Array) {
  const idx = new Uint32Array(tris.length * 3);
  for (let k = 0; k < tris.length; k++) for (let j = 0; j < 3; j++) idx[k * 3 + j] = indices[tris[k] * 3 + j];
  return idx;
}

/** Serializable result of building one chunk (positions referenced by global vertex id). */
export interface ChunkResult {
  clusters: BuildCluster[];
  groups: BuildGroup[];
  frontier: number[];
  rounds: number;
}

/** Builds the DAG for a set of triangles until it can't simplify further inside the chunk. */
export function buildChunk(positions: Float32Array, indices: Uint32Array, stopAt = 1, onProgress?: (m: string) => void): ChunkResult {
  const b = new DagBuilder(positions);
  const ids = b.addLevel0(indices);
  const { frontier, rounds } = b.run(ids, { stopAt, onProgress });
  return { clusters: b.clusters, groups: b.groups, frontier, rounds };
}

/** Merges chunk results into one builder and continues simplification across chunk borders. */
export function mergeChunks(positions: Float32Array, results: ChunkResult[], onProgress?: (m: string) => void) {
  const b = new DagBuilder(positions);
  const frontier: number[] = [];
  let rounds = 0;
  for (const r of results) {
    const cBase = b.clusters.length, gBase = b.groups.length;
    for (const c of r.clusters) {
      b.clusters.push({ ...c, ownGroup: c.ownGroup >= 0 ? c.ownGroup + gBase : -1, srcGroup: c.srcGroup >= 0 ? c.srcGroup + gBase : -1, attempts: 0 });
    }
    for (const g of r.groups) b.groups.push({ ...g, members: g.members.map((m) => m + cBase), generated: g.generated.map((m) => m + cBase) });
    frontier.push(...r.frontier.map((f) => f + cBase));
    rounds = Math.max(rounds, r.rounds);
  }
  const res = b.run(frontier, { onProgress });
  return { clusters: b.clusters, groups: b.groups, rounds: rounds + res.rounds };
}

export async function buildVirtualGeometry(src: SourceMesh, opts: BuildOptions = {}) {
  await meshoptReady();
  const t0 = Date.now();
  opts.onProgress?.("Cleaning mesh", 0.02);
  const mesh = prepareMesh(src);
  const chunkTris = opts.chunkTriangles ?? 500_000;
  const triCount = mesh.indices.length / 3;
  let dag: { clusters: BuildCluster[]; groups: BuildGroup[]; rounds: number };
  if (triCount > chunkTris) {
    const chunks = splitChunks(mesh.positions, mesh.indices, chunkTris).map((t) => chunkIndices(mesh.indices, t));
    let done = 0;
    const onDone = () => { done++; opts.onProgress?.(`Built chunk ${done}/${chunks.length}`, 0.05 + 0.75 * (done / chunks.length)); };
    opts.onProgress?.(`Building ${chunks.length} chunks`, 0.05);
    const results = opts.runChunks
      ? await opts.runChunks(mesh.positions, chunks, onDone)
      : chunks.map((idx) => { const r = buildChunk(mesh.positions, idx, 16); onDone(); return r; });
    opts.onProgress?.("Merging chunks", 0.82);
    dag = mergeChunks(mesh.positions, results, (m) => opts.onProgress?.(`merge ${m}`));
  } else {
    opts.onProgress?.("Building cluster DAG", 0.1);
    const r = buildChunk(mesh.positions, mesh.indices, 1, (m) => opts.onProgress?.(m));
    dag = r;
  }
  opts.onProgress?.("Packing pages", 0.9);
  const fin = finalize({
    positions: mesh.positions, normals: mesh.normals, colors: mesh.colors, clusters: dag.clusters, groups: dag.groups,
    sourceTriangles: mesh.stats.inputTris, sourceVertices: mesh.stats.inputVerts,
    meta: { name: opts.name || "mesh", generator: "RigForge 0.2.0", rounds: dag.rounds, prep: mesh.stats, chunks: triCount > chunkTris ? Math.ceil(triCount / chunkTris) : 1, buildSeconds: (Date.now() - t0) / 1000, ...(opts.meta || {}) },
  });
  const file = writeRfvg(fin);
  opts.onProgress?.("Done", 1);
  return { file, stats: fin.stats, prep: mesh.stats, seconds: (Date.now() - t0) / 1000, dag, mesh };
}
