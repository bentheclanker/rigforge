// Node-side virtual geometry build: file in → .rfvg out, chunks in a worker_threads pool.
// Used by the CLI (node dist-electron/vg-cli.cjs / RigForge.exe --build-vg) and the app's Build action.
import { Worker } from "node:worker_threads";
import { createWriteStream, existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildVirtualGeometry, ChunkResult } from "../../src/vg/build/build";
import type { SourceMesh } from "../../src/vg/build/prep";
import { ImageDecoder, loadSourceMesh } from "../../src/vg/io/load";

export interface NodeBuildOptions {
  workers?: number;
  chunkTriangles?: number;
  decodeImage?: ImageDecoder;
  meta?: Record<string, any>;
  onProgress?: (msg: string, fraction?: number) => void;
}

export function workerScriptPath() {
  const p = path.join(__dirname, "vg-worker.cjs");
  const unpacked = p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  return existsSync(unpacked) ? unpacked : p;
}

export function defaultWorkers() {
  const freeGB = os.freemem() / 2 ** 30;
  return Math.max(1, Math.min(os.cpus().length - 1, 6, Math.floor(freeGB / 0.6)));
}

function workerPool(count: number) {
  return async (positions: Float32Array, chunks: Uint32Array[], onDone: (i: number) => void): Promise<ChunkResult[]> => {
    const shared = new SharedArrayBuffer(positions.byteLength);
    new Float32Array(shared).set(positions);
    const results: ChunkResult[] = new Array(chunks.length);
    let next = 0;
    const n = Math.min(count, chunks.length);
    const workers: Worker[] = [];
    try {
      await Promise.all(
        Array.from({ length: n }, () => new Promise<void>((resolve, reject) => {
          const w = new Worker(workerScriptPath());
          workers.push(w);
          const feed = () => {
            if (next >= chunks.length) { resolve(); return; }
            const id = next++;
            w.postMessage({ id, positions: shared, indices: chunks[id] });
          };
          w.on("message", (m: any) => {
            if (m.error) { reject(new Error(m.error)); return; }
            results[m.id] = m.result;
            chunks[m.id] = new Uint32Array(0); // free
            onDone(m.id);
            feed();
          });
          w.on("error", reject);
          feed();
        })),
      );
    } finally {
      await Promise.all(workers.map((w) => w.terminate()));
    }
    return results;
  };
}

export async function buildMeshToFile(src: SourceMesh, outPath: string, opts: NodeBuildOptions & { name?: string } = {}) {
  const workers = opts.workers ?? defaultWorkers();
  const res = await buildVirtualGeometry(src, {
    name: opts.name, meta: opts.meta, chunkTriangles: opts.chunkTriangles, onProgress: opts.onProgress,
    runChunks: workers > 1 ? workerPool(workers) : undefined,
  });
  await new Promise<void>((resolve, reject) => {
    const ws = createWriteStream(outPath);
    ws.on("error", reject);
    for (const c of res.file.chunks) ws.write(c);
    ws.end(resolve);
  });
  return { stats: res.stats, prep: res.prep, seconds: res.seconds, bytes: res.file.size, workers };
}

export async function buildFileToFile(inPath: string, outPath: string, opts: NodeBuildOptions = {}) {
  const t0 = Date.now();
  opts.onProgress?.(`Reading ${path.basename(inPath)}`, 0);
  const data = new Uint8Array(readFileSync(inPath));
  const dir = path.dirname(inPath);
  const warnings: string[] = [];
  const src = await loadSourceMesh(inPath, data, {
    warnings, decodeImage: opts.decodeImage,
    resolve: (uri) => { const p = path.resolve(dir, uri); return existsSync(p) ? new Uint8Array(readFileSync(p)) : null; },
  });
  const loadSeconds = (Date.now() - t0) / 1000;
  const r = await buildMeshToFile(src, outPath, { ...opts, name: path.basename(inPath), meta: { source: path.basename(inPath), sourceBytes: statSync(inPath).size, ...(opts.meta || {}) } });
  return { ...r, loadSeconds, inputBytes: data.byteLength, warnings };
}
