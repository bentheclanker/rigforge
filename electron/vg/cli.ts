// CLI: node dist-electron/vg-cli.cjs <input> [output.rfvg] [--workers N] [--chunk N] [--meta key=value ...]
// (In the packaged app: RigForge.exe --build-vg <input> [output.rfvg] ... — textures are baked there.)
import path from "node:path";
import { buildFileToFile, NodeBuildOptions } from "./build-node";

export async function runCli(argv: string[], extra: Partial<NodeBuildOptions> = {}) {
  const pos: string[] = [];
  const opts: NodeBuildOptions = { ...extra, meta: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--workers") opts.workers = parseInt(argv[++i]);
    else if (a === "--chunk") opts.chunkTriangles = parseInt(argv[++i]);
    else if (a === "--meta") { const [k, ...v] = argv[++i].split("="); opts.meta![k] = v.join("="); }
    else if (a.startsWith("--")) continue;
    else pos.push(a);
  }
  if (!pos.length) {
    console.log("usage: --build-vg <input.(glb|gltf|fbx|obj|ply|stl)> [output.rfvg] [--workers N] [--chunk TRIS] [--meta key=value]");
    return 2;
  }
  const input = pos[0];
  const output = pos[1] || input.replace(/\.[^.]+$/, "") + ".rfvg";
  let last = 0;
  opts.onProgress = (m, f) => {
    const now = Date.now();
    if (now - last > 250 || f === 1 || !m.startsWith("merge")) { console.log(`[vg] ${f !== undefined ? (f * 100).toFixed(0).padStart(3) + "% " : "     "}${m}`); last = now; }
  };
  const r = await buildFileToFile(input, output, opts);
  const summary = {
    input: path.resolve(input), output: path.resolve(output), inputBytes: r.inputBytes, outputBytes: r.bytes, workers: r.workers,
    loadSeconds: r.loadSeconds, buildSeconds: r.seconds, prep: r.prep, stats: r.stats, warnings: r.warnings,
  };
  console.log("[vg] RESULT " + JSON.stringify(summary));
  return 0;
}

if (require.main === module) {
  runCli(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e); process.exit(1); });
}
