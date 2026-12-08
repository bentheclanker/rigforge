import { build } from "esbuild";

const common = { bundle: true, platform: "node", target: "node22", format: "cjs", external: ["electron", "electron-updater"], sourcemap: false, logLevel: "info" };
await build({ ...common, entryPoints: ["electron/main.ts"], outfile: "dist-electron/main.cjs" });
await build({ ...common, entryPoints: ["electron/preload.ts"], outfile: "dist-electron/preload.cjs" });
await build({ ...common, entryPoints: ["electron/vg/worker.ts"], outfile: "dist-electron/vg-worker.cjs" });
await build({ ...common, entryPoints: ["electron/vg/cli-entry.ts"], outfile: "dist-electron/vg-cli.cjs" });
if (process.argv.includes("--harness")) {
  await build({ bundle: true, platform: "browser", format: "iife", target: "chrome130", entryPoints: ["src/vg/harness.ts"], outfile: "scripts/vg-harness/harness.js", logLevel: "info" });
}
