// Runs the built app under Xvfb with a list of automation steps (see electron/main.ts --automation).
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function runAutomation(steps, { width = 1600, height = 950, timeoutMs = 240000 } = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "rigforge-auto-"));
  const autoFile = path.join(userData, "automation.json");
  fs.writeFileSync(autoFile, JSON.stringify(steps));
  const electron = path.join(root, "node_modules", ".bin", "electron");
  const args = [
    "-a", "-s", `-screen 0 ${width}x${height}x24`, electron, root,
    `--user-data=${userData}`, `--automation=${autoFile}`, `--width=${width}`, `--height=${height}`,
    // Software WebGL for headless Linux.
    "--no-sandbox", "--disable-gpu-sandbox", "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist",
  ];
  // Async spawn so a mock HTTP server in this process can answer the app.
  const r = await new Promise((resolve) => {
    const p = spawn("xvfb-run", args);
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    const t = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
    p.on("close", (status) => {
      clearTimeout(t);
      resolve({ status, stdout, stderr });
    });
  });
  fs.rmSync(userData, { recursive: true, force: true });
  const lines = (r.stdout || "").split("\n").filter((l) => l.startsWith("[rigforge]"));
  const errors = lines.filter((l) => /renderer error|automation step failed/.test(l));
  return { status: r.status, lines, errors, stderr: r.stderr || "" };
}

// Electron input event helpers
export const key = (keyCode, modifiers = []) => [
  { type: "keyDown", keyCode, modifiers },
  { type: "char", keyCode, modifiers },
  { type: "keyUp", keyCode, modifiers },
];
export const move = (x, y, modifiers = []) => ({ type: "mouseMove", x, y, modifiers });
export const click = (x, y, modifiers = []) => [
  { type: "mouseDown", x, y, button: "left", clickCount: 1, modifiers },
  { type: "mouseUp", x, y, button: "left", clickCount: 1, modifiers },
];
