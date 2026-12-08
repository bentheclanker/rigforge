// The Python bridge server in --mock mode (no torch/GPU needed): HTTP API, validation, progress, cancel, and the
// renderer pipeline (align → bones → weights → Mixamo) on its output.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import * as path from "node:path";
import { makeMannequin } from "../src/rig/mannequin";
import { alignToProxy, mapToMixamo, resultToBoneDefs, transferWeights, triangulateFaces } from "../src/rig/local-ai";

const SCRIPT = path.join(__dirname, "..", "tools", "local-rig", "rigforge_rig_server.py");
let proc: ChildProcess;
let base = "";

beforeAll(async () => {
  proc = spawn("python3", [SCRIPT, "--mock", "--mock-frame", "zup", "--mock-delay", "0.15", "--port", "0", "--parent-pid", String(process.pid)], { stdio: ["ignore", "pipe", "pipe"] });
  base = await new Promise<string>((resolve, reject) => {
    let buf = "";
    proc.stdout!.on("data", (d) => {
      buf += d;
      const m = buf.match(/"listening":\s*(\d+)/);
      if (m) resolve(`http://127.0.0.1:${m[1]}`);
    });
    proc.on("exit", (c) => reject(new Error("server exited " + c)));
    setTimeout(() => reject(new Error("server did not start")), 10000);
  });
}, 15000);
afterAll(() => proc?.kill());

const post = (p: string, body?: unknown) => fetch(base + p, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body), headers: { "Content-Type": "application/json" } });
async function waitJob(id: string, onState?: (s: any) => void) {
  for (let i = 0; i < 400; i++) {
    const s = await (await fetch(`${base}/jobs/${id}`)).json();
    onState?.(s);
    if (["done", "error", "canceled"].includes(s.status)) return s;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("job timeout");
}
function mannequinReq(weights: "ai" | "heat") {
  const { mesh } = makeMannequin();
  return { positions: mesh.pos, faces: Array.from(triangulateFaces(mesh.faces)), model: "unirig", weights, seed: 1, category: "auto" };
}

describe("local rig bridge (--mock)", () => {
  it("reports health", async () => {
    const h = await (await fetch(base + "/health")).json();
    expect(h).toMatchObject({ ok: true, server: "rigforge-rig", mock: true, models: ["unirig"] });
  });

  it("rejects bad input", async () => {
    expect((await post("/rig", { positions: [0, 0, 0], faces: [0, 0, 0] })).status).toBe(400);
    expect((await post("/rig", { positions: Array(12).fill(0), faces: [0, 1, 9] })).status).toBe(400);
    expect((await post("/rig", { ...mannequinReq("heat"), model: "skintokens" })).status).toBe(400);
    const bad = await fetch(base + "/rig", { method: "POST", body: "{nope" });
    expect(bad.status).toBe(400);
    expect((await fetch(base + "/jobs/nothere")).status).toBe(404);
  });

  it("rigs a mannequin with AI weights; renderer aligns the Z-up frame and maps to Mixamo", async () => {
    const req = mannequinReq("ai");
    const { job } = await (await post("/rig", req)).json();
    const stages = new Set<string>();
    const s = await waitJob(job, (st) => stages.add(st.stage));
    expect(s.status, s.message).toBe("done");
    expect(stages.has("Predicting skin weights")).toBe(true);
    const res = s.result;
    expect(res.joints.length).toBeGreaterThan(10);
    expect(res.skin.index.length).toBe(res.vertices.length / 3);
    const align = alignToProxy(res.vertices, req.positions);
    expect(align.error).toBeLessThan(0.01);
    expect(align.rot).not.toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]); // zup frame was undone
    const defs = resultToBoneDefs(res, align);
    let minY = Infinity, maxY = -Infinity;
    for (const d of defs) { minY = Math.min(minY, d.head.y); maxY = Math.max(maxY, d.head.y); }
    expect(maxY - minY).toBeGreaterThan(1.0); // skeleton spans the 1.8 m figure in world space
    const skinVerts = Array.from({ length: res.vertices.length / 3 }, (_, i) => align.apply(res.vertices, i * 3)).flat();
    const groups = transferWeights(req.positions, skinVerts, res.skin.index, res.skin.weight, defs.map((d) => d.name).sort((a, b) => res.joints.findIndex((j: any) => j.name === a) - res.joints.findIndex((j: any) => j.name === b)));
    expect(Object.keys(groups).length).toBeGreaterThan(5);
    const mix = mapToMixamo(defs);
    expect(mix.ok, mix.reason).toBe(true);
  });

  it("heat mode returns bones only", async () => {
    const { job } = await (await post("/rig", mannequinReq("heat"))).json();
    const s = await waitJob(job);
    expect(s.status).toBe("done");
    expect(s.result.skin ?? null).toBeNull();
  });

  it("cancels a running job", async () => {
    const { job } = await (await post("/rig", mannequinReq("ai"))).json();
    await new Promise((r) => setTimeout(r, 60));
    expect((await post(`/jobs/${job}/cancel`)).status).toBe(200);
    const s = await waitJob(job);
    expect(s.status).toBe("canceled");
  });

  it("reports model errors", async () => {
    const { job } = await (await post("/rig", { ...mannequinReq("heat"), fail: true })).json();
    const s = await waitJob(job);
    expect(s.status).toBe("error");
    expect(s.message).toMatch(/mock failure/);
  });
});
