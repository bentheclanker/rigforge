// Test/demo doubles for the local AI rigger, enabled only by environment variables (never in normal use):
//   RIGFORGE_FAKE_SYSTEM=owner|pascal|amd|none|lowdisk  → fake hardware for detection
//   RIGFORGE_LOCAL_RIG_MOCK=1                           → installer simulates every step (no downloads/processes),
//                                                         the bridge runs with --mock on the system Python.
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { ExecFn } from "./sysinfo";
import type { InstallerDeps } from "./installer";
import { envPython } from "./installer";

export const FAKE_SMI: Record<string, string> = {
  owner: "0, NVIDIA GeForce RTX 5060, 8151, 7420, 621.40, 12.0, 00000000:01:00.0\n1, NVIDIA GeForce GTX 1080 Ti, 11264, 11080, 621.40, 6.1, 00000000:02:00.0\n",
  pascal: "0, NVIDIA GeForce GTX 1080 Ti, 11264, 11080, 621.40, 6.1, 00000000:02:00.0\n",
  lowdisk: "0, NVIDIA GeForce RTX 5060, 8151, 7420, 621.40, 12.0, 00000000:01:00.0\n",
};

export function fakeExec(kind: string): ExecFn {
  return async (cmd, args) => {
    if (cmd === "nvidia-smi" && FAKE_SMI[kind]) return { code: 0, stdout: args.length ? FAKE_SMI[kind] : "| NVIDIA-SMI 621.40   Driver Version: 621.40   CUDA Version: 13.1 |", stderr: "" };
    if (cmd === "powershell.exe" || cmd === "lspci") {
      if (kind === "amd") return { code: 0, stdout: "03:00.0 VGA compatible controller: Advanced Micro Devices, Inc. [AMD/ATI] Navi 32 [Radeon RX 7800 XT]\n", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    }
    throw new Error("ENOENT");
  };
}

const fakeBytes = (url: string) => Buffer.from(`rigforge-mock:${url}`.repeat(64));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Installer deps that simulate downloads and commands (with small delays so progress is visible). */
export function mockInstallerDeps(dir: string, base: Pick<InstallerDeps, "platform" | "bridgeDir" | "rigforgeVersion">, delayMs = 120): InstallerDeps {
  return {
    ...base,
    sha256: (url) => createHash("sha256").update(fakeBytes(url)).digest("hex"),
    fetch: async (url, init) => {
      await sleep(delayMs);
      if (init?.signal?.aborted) throw new Error("canceled");
      const data = fakeBytes(url);
      return { ok: true, status: 200, headers: { get: (n: string) => (n.toLowerCase() === "content-length" ? String(data.length) : null) }, body: null, arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.length) };
    },
    run: async (cmd, args, o) => {
      await sleep(delayMs);
      o.onLine?.(`[mock] ${path.basename(cmd)} ${args.slice(0, 4).join(" ")}…`);
      if (cmd === "tar") {
        const dest = args[3];
        fs.mkdirSync(dest, { recursive: true });
        if (/uv-/.test(args[1])) {
          fs.writeFileSync(path.join(dest, "uv.exe"), "");
          fs.mkdirSync(path.join(dest, "uv-x86_64-unknown-linux-gnu"), { recursive: true });
          fs.writeFileSync(path.join(dest, "uv-x86_64-unknown-linux-gnu", "uv"), "");
        } else {
          fs.mkdirSync(path.join(dest, "repo", "configs"), { recursive: true });
          fs.writeFileSync(path.join(dest, "repo", "run.py"), "# mock\n");
        }
      }
      if (args[0] === "venv") {
        const p = envPython(dir, base.platform);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, "");
      }
      if (args.includes("--selftest")) {
        const out = JSON.stringify({ ok: true, torch: "2.7.1+cu128 (mock)", gpu: "NVIDIA GeForce RTX 5060 (mock)", capability: "12.0", bpy: "ok" });
        o.onLine?.(out);
        return { code: 0, output: out };
      }
      return { code: 0, output: "" };
    },
  };
}
