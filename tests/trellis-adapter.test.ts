// Runs tools/local-gen/trellis_server.py in --mock mode (no GPU, no TRELLIS) and drives it with the
// app's Local GPU provider: checks the adapter speaks the protocol RigForge expects. Skipped without python3.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, spawnSync, ChildProcess } from "node:child_process";
import * as path from "node:path";
import { localProvider } from "../electron/ai/local";
import { JobRunner } from "../electron/ai/jobs";
import { nodeFetch, views } from "./gen-mock-servers";

const hasPython = spawnSync("python3", ["--version"]).status === 0;
const port = 18000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
let proc: ChildProcess | undefined;

describe.skipIf(!hasPython)("TRELLIS adapter (--mock)", () => {
  beforeAll(async () => {
    proc = spawn("python3", [path.join(__dirname, "../tools/local-gen/trellis_server.py"), "--mock", "--port", String(port)], { stdio: "ignore" });
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`${base}/health`)).ok) return; } catch { /* starting */ }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("adapter did not start");
  });
  afterAll(() => proc?.kill());

  it("answers Test connection", async () => {
    expect(await localProvider.testKey!({ keys: {}, baseUrl: base, fetch: nodeFetch })).toMatch(/RigForge TRELLIS adapter \(image, multiview, text, mock\)/);
  });

  it("runs a multi-view job end to end and returns a GLB", async () => {
    const result = await new Promise<any>((resolve) => {
      const runner = new JobRunner({
        getProvider: () => localProvider, getKeys: () => ({}), getBaseUrl: () => base, fetch: nodeFetch, pollIntervalMs: 50,
        onUpdate: (j) => j.state === "failed" && resolve({ final: j }),
        onResult: (j, files) => resolve({ final: j, files }),
      });
      runner.start("local", { kind: "multiImageTo3D", images: views("front", "back") }, "t");
    });
    expect(result.final.state).toBe("succeeded");
    expect(Buffer.from(result.files[0].data).subarray(0, 4).toString()).toBe("glTF");
  });

  it("rejects unknown job ids and bad JSON", async () => {
    expect((await fetch(`${base}/status/nope`)).status).toBe(404);
    expect((await fetch(`${base}/send`, { method: "POST", headers: { "content-type": "application/json" }, body: "{" })).status).toBe(400);
  });
});
