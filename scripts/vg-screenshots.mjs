// Virtual geometry screenshots + an end-to-end check of the in-app pipeline (build via worker threads,
// open, stream, render with WebGPU on SwiftShader). Usage: npm run build && node scripts/vg-screenshots.mjs [dragon.rfvg] [sample.fbx]
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { root, runAutomation } from "./automation-lib.mjs";

const dragon = process.argv[2] || "/workspace/rigforge-data/out/xyzrgb_dragon.rfvg";
const sample = process.argv[3] || "/workspace/rigforge-data/samples/stanford-bunny.fbx";
const outDir = path.join(root, "screenshots", "vg");
fs.mkdirSync(outDir, { recursive: true });
const shot = (n) => path.join(outDir, n);
const tmpOut = path.join(os.tmpdir(), `vg-sample-${Date.now()}.rfvg`);
const vg = (code) => ({ js: `(async () => { const vg = window.__rf.vg; ${code} })()` });
const views = ["Lit", "Clusters", "Triangles", "LOD level", "HW / SW raster", "Overdraw", "Residency", "Instances"];

const steps = [
  { wait: 1500 },
  vg(`await window.__rf.app.toggleVG(true); return { backend: vg.r?.constructor?.name, adapter: vg.r?.adapterInfo };`),
  // 1) in-app build from a file through the main-process worker pool
  vg(`const r = await vg.buildFile(${JSON.stringify(sample)}, ${JSON.stringify(tmpOut)}); await vg.settle(60); return { build: r, stats: vg.lastStats };`),
  { wait: 300, shot: shot("10-built-sample-lit.png") },
  vg(`vg.setSetting("debugView", 1); await vg.settle(5); return true;`),
  { wait: 300, shot: shot("11-built-sample-clusters.png") },
  // 2) the 7.2M-triangle scan
  vg(`await vg.clearAssets(); vg.instanceGrid.n = 1; await vg.openPath(${JSON.stringify(dragon)}); vg.setSetting("debugView", 0);
      vg.frameAll(); await vg.settle(200); return vg.lastStats;`),
  { wait: 300, shot: shot("20-dragon-lit.png") },
  ...[1, 2, 3, 4, 5, 6].flatMap((i) => [
    vg(`vg.setSetting("debugView", ${i}); await vg.settle(10); return { view: ${JSON.stringify(views[i])}, stats: vg.lastStats };`),
    { wait: 300, shot: shot(`2${i}-dragon-${views[i].toLowerCase().replace(/[^a-z]+/g, "-")}.png`) },
  ]),
  // close-up: LOD refines near the camera, coarse further away
  vg(`vg.setSetting("debugView", 3); vg.camera.position.set(25, 10, 45); vg.controls.target.set(-30, -5, 0); vg.controls.update(); await vg.settle(200); return vg.lastStats;`),
  { wait: 300, shot: shot("27-dragon-closeup-lod.png") },
  // 3) thousands of instances
  vg(`vg.setSetting("debugView", 0); vg.instanceGrid.n = 32; vg.instanceGrid.spacing = 1.2; vg.applyInstances();
      const R = 112 * 32 * 1.2 * 2 / 2; vg.camera.position.set(0, 60, R + 300); vg.controls.target.set(0, 0, 0); vg.controls.update();
      await vg.settle(200); return vg.lastStats;`),
  { wait: 300, shot: shot("30-1024-instances-lit.png") },
  vg(`vg.setSetting("debugView", 7); await vg.settle(3); return vg.lastStats;`),
  { wait: 300, shot: shot("31-1024-instances-instances.png") },
  vg(`vg.setSetting("debugView", 4); await vg.settle(3); return vg.lastStats;`),
  { wait: 300, shot: shot("32-1024-instances-hwsw.png") },
  // freeze the cut, then fly up: only what the ground camera needed was drawn (frustum + occlusion + LOD)
  vg(`vg.setSetting("debugView", 1); await vg.settle(2); vg.setSetting("freeze", true); await vg.renderOnce();
      vg.camera.position.set(1200, 2600, 4800); vg.controls.target.set(0, 0, 1200); vg.controls.update(); await vg.settle(3); return vg.lastStats;`),
  { wait: 300, shot: shot("33-1024-instances-frozen-cut-from-above.png") },
  vg(`vg.setSetting("freeze", false); await vg.settle(5); return vg.lastStats;`),
  { wait: 300, shot: shot("34-1024-instances-from-above-live.png") },
];

const r = await runAutomation(steps, { width: 1440, height: 860, timeoutMs: 1_500_000 });
for (const l of r.lines) console.log(l.length > 1600 ? l.slice(0, 1600) + "…" : l);
if (r.status !== 0 || r.errors.length) {
  console.error("FAILED", r.status, r.errors, r.stderr.split("\n").filter((l) => /error/i.test(l)).slice(0, 20).join("\n"));
  process.exit(1);
}
try { fs.rmSync(tmpOut); fs.rmSync(tmpOut + ".build.json"); } catch {}
