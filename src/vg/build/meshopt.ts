// meshoptimizer (MIT) entry points used by the builder. Works in Node, worker threads and the renderer.
import { MeshoptClusterizer, MeshoptSimplifier, MeshoptEncoder, MeshoptDecoder } from "meshoptimizer";

export { MeshoptClusterizer, MeshoptSimplifier, MeshoptEncoder, MeshoptDecoder };

export async function meshoptReady() {
  await Promise.all([MeshoptClusterizer.ready, MeshoptSimplifier.ready, MeshoptEncoder.ready, MeshoptDecoder.ready]);
}
