// worker_threads entry: builds the cluster DAG for one spatial chunk.
import { parentPort } from "node:worker_threads";
import { buildChunk } from "../../src/vg/build/build";
import { meshoptReady } from "../../src/vg/build/meshopt";

parentPort!.on("message", async (msg: { id: number; positions: SharedArrayBuffer | Float32Array; indices: Uint32Array }) => {
  try {
    await meshoptReady();
    const pos = msg.positions instanceof Float32Array ? msg.positions : new Float32Array(msg.positions);
    const r = buildChunk(pos, msg.indices, 16);
    const transfer: ArrayBuffer[] = [];
    for (const c of r.clusters) transfer.push(c.verts.buffer as ArrayBuffer, c.tris.buffer as ArrayBuffer);
    parentPort!.postMessage({ id: msg.id, result: r }, transfer);
  } catch (e: any) {
    parentPort!.postMessage({ id: msg.id, error: String(e?.stack || e) });
  }
});
