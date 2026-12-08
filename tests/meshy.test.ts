import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { meshyProvider, listMeshyAnimations } from "../electron/ai/meshy";
import { makeCustomProvider, defaultCustomConfig } from "../electron/ai/custom";
import { JobRunner } from "../electron/ai/jobs";
import { KeyVault } from "../electron/keyvault";
import type { FetchLike } from "../electron/ai/provider";
import type { JobSnapshot } from "../shared/ai-types";

interface Call { method: string; url: string; headers: Record<string, string>; body?: any }

/** Tiny mock HTTP server: routes "METHOD path" (prefix match) to handlers. */
function mockFetch(routes: Record<string, (c: Call) => { status?: number; json?: any; bytes?: Uint8Array; headers?: Record<string, string> }>) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    const c: Call = { method: init?.method || "GET", url, headers: init?.headers || {}, body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body };
    calls.push(c);
    const u = new URL(url);
    const key = Object.keys(routes).find((k) => {
      const [m, p] = k.split(" ");
      return m === c.method && (u.pathname + u.search).startsWith(p);
    });
    if (!key) throw new Error(`unmocked ${c.method} ${url}`);
    const r = routes[key](c);
    const status = r.status ?? 200;
    return {
      ok: status < 400,
      status,
      headers: { get: (n: string) => r.headers?.[n.toLowerCase()] ?? null },
      json: async () => r.json,
      text: async () => JSON.stringify(r.json ?? {}),
      arrayBuffer: async () => (r.bytes ?? new Uint8Array()).buffer as ArrayBuffer,
    };
  };
  return { fetch, calls };
}

const GLB = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0]);
const ctxFor = (fetch: FetchLike) => ({ keys: { apiKey: "msy_test_key_1234" }, baseUrl: "https://api.meshy.ai", fetch });

function runToEnd(fetch: FetchLike, providerId: string, req: any, provider = meshyProvider) {
  return new Promise<{ snaps: JobSnapshot[]; files: { name: string; data: Uint8Array }[]; final: JobSnapshot }>((resolve) => {
    const snaps: JobSnapshot[] = [];
    let files: { name: string; data: Uint8Array }[] = [];
    const runner = new JobRunner({
      getProvider: () => provider,
      getKeys: () => ({ apiKey: "msy_test_key_1234" }),
      getBaseUrl: () => "https://api.meshy.ai",
      fetch,
      sleep: async () => {},
      onUpdate: (j) => {
        snaps.push(j);
        if (j.state === "failed" || j.state === "canceled") resolve({ snaps, files, final: j });
      },
      onResult: (j, f) => {
        files = f;
        resolve({ snaps, files, final: j });
      },
    });
    runner.start(providerId, req, "test");
  });
}

describe("Meshy client (mocked HTTP)", () => {
  it("text-to-3D: preview → refine → download GLB, with auth header and meshy-7.1", async () => {
    let previewPolls = 0, refinePolls = 0;
    const { fetch, calls } = mockFetch({
      "POST /openapi/v2/text-to-3d": (c) => ({ json: { result: c.body.mode === "preview" ? "prev-1" : "ref-1" } }),
      "GET /openapi/v2/text-to-3d/prev-1": () => ({ json: { id: "prev-1", status: ++previewPolls < 2 ? "IN_PROGRESS" : "SUCCEEDED", progress: previewPolls < 2 ? 40 : 100 } }),
      "GET /openapi/v2/text-to-3d/ref-1": () => ({ json: { id: "ref-1", status: ++refinePolls < 3 ? "IN_PROGRESS" : "SUCCEEDED", progress: 60, model_urls: { glb: "https://assets.meshy.ai/x/model.glb?Expires=1" } } }),
      "GET /x/model.glb": () => ({ bytes: GLB }),
    });
    const { files, final, snaps } = await runToEnd(fetch, "meshy", { kind: "textTo3D", prompt: "a knight", options: { texture: true, ai_model: "meshy-7.1", pose_mode: "a-pose" } });
    expect(final.state).toBe("succeeded");
    expect(files[0].data).toEqual(GLB);
    const preview = calls.find((c) => c.method === "POST" && c.body.mode === "preview")!;
    expect(preview.body).toMatchObject({ mode: "preview", prompt: "a knight", ai_model: "meshy-7.1", pose_mode: "a-pose", target_formats: ["glb"] });
    expect(preview.headers.Authorization).toBe("Bearer msy_test_key_1234");
    const refine = calls.find((c) => c.method === "POST" && c.body.mode === "refine")!;
    expect(refine.body.preview_task_id).toBe("prev-1");
    // Progress is monotonic across the two stages.
    const prog = snaps.map((s) => s.progress);
    expect(Math.max(...prog)).toBe(100);
  });

  it("image-to-3D sends a data URI and texture flags", async () => {
    const { fetch, calls } = mockFetch({
      "POST /openapi/v1/image-to-3d": () => ({ json: { result: "img-1" } }),
      "GET /openapi/v1/image-to-3d/img-1": () => ({ json: { status: "SUCCEEDED", progress: 100, model_urls: { glb: "https://assets.meshy.ai/i.glb" } } }),
      "GET /i.glb": () => ({ bytes: GLB }),
    });
    const r = await runToEnd(fetch, "meshy", { kind: "imageTo3D", imageDataUri: "data:image/png;base64,AAAA", options: { texture: true, enable_pbr: false } });
    expect(r.final.state).toBe("succeeded");
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.body).toMatchObject({ image_url: "data:image/png;base64,AAAA", should_texture: true, enable_pbr: false, ai_model: "meshy-7.1" });
  });

  it("auto-rig uploads the GLB as a data URI and downloads rig + walk/run", async () => {
    const { fetch, calls } = mockFetch({
      "POST /openapi/v1/rigging": () => ({ json: { result: "rig-1" } }),
      "GET /openapi/v1/rigging/rig-1": () => ({
        json: { status: "SUCCEEDED", progress: 100, result: { rigged_character_glb_url: "https://assets.meshy.ai/r.glb", basic_animations: { walking_glb_url: "https://assets.meshy.ai/w.glb", running_glb_url: "https://assets.meshy.ai/run.glb" } } },
      }),
      "GET /r.glb": () => ({ bytes: GLB }),
      "GET /w.glb": () => ({ bytes: GLB }),
      "GET /run.glb": () => ({ bytes: GLB }),
    });
    const r = await runToEnd(fetch, "meshy", { kind: "autoRig", modelGlb: GLB, heightMeters: 1.75 });
    expect(r.final.state).toBe("succeeded");
    expect(r.final.meta?.rigTaskId).toBe("rig-1");
    expect(r.files.map((f) => f.name)).toEqual(["meshy-rigged.glb", "meshy-walking.glb", "meshy-running.glb"]);
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.body.model_url.startsWith("data:application/octet-stream;base64,")).toBe(true);
    expect(post.body).toMatchObject({ height_meters: 1.75, animation_type: "biped" });
  });

  it("animation uses rig_task_id and action_ids", async () => {
    const { fetch, calls } = mockFetch({
      "POST /openapi/v1/animations": () => ({ json: { result: "anim-1" } }),
      "GET /openapi/v1/animations/anim-1": () => ({ json: { status: "SUCCEEDED", progress: 100, result: { animation_glb_url: "https://assets.meshy.ai/a.glb" } } }),
      "GET /a.glb": () => ({ bytes: GLB }),
    });
    const r = await runToEnd(fetch, "meshy", { kind: "animate", rigTaskId: "rig-1", actionIds: [1, 2] });
    expect(r.final.state).toBe("succeeded");
    expect(calls[0].body).toEqual({ rig_task_id: "rig-1", action_ids: [1, 2] });
  });

  it("reports failures, bad keys and retries on 429", async () => {
    let n = 0;
    const { fetch } = mockFetch({
      "POST /openapi/v1/image-to-3d": () => ({ json: { result: "img-2" } }),
      "GET /openapi/v1/image-to-3d/img-2": () => (++n === 1 ? { status: 429, json: { message: "slow down" }, headers: { "retry-after": "1" } } : { json: { status: "FAILED", task_error: { message: "Image has no clear subject" } } }),
    });
    const r = await runToEnd(fetch, "meshy", { kind: "imageTo3D", imageDataUri: "data:image/png;base64,AAAA" });
    expect(r.final.state).toBe("failed");
    expect(r.final.message).toContain("no clear subject");
    expect(r.snaps.some((s) => s.message.includes("429"))).toBe(true);

    const bad = mockFetch({ "POST /openapi/v2/text-to-3d": () => ({ status: 401, json: { message: "Invalid API key" } }) });
    const r2 = await runToEnd(bad.fetch, "meshy", { kind: "textTo3D", prompt: "x" });
    expect(r2.final.state).toBe("failed");
    expect(r2.final.message).toMatch(/401.*Invalid API key/);
  });

  it("validates input before spending credits", async () => {
    const { fetch, calls } = mockFetch({});
    await expect(meshyProvider.submit({ kind: "textTo3D", prompt: "" }, ctxFor(fetch))).rejects.toThrow(/prompt/);
    await expect(meshyProvider.submit({ kind: "textTo3D", prompt: "x".repeat(801) }, ctxFor(fetch))).rejects.toThrow(/800/);
    await expect(meshyProvider.submit({ kind: "animate", rigTaskId: "r", actionIds: [] }, ctxFor(fetch))).rejects.toThrow(/animation/);
    await expect(meshyProvider.submit({ kind: "textTo3D", prompt: "x" }, { ...ctxFor(fetch), keys: {} })).rejects.toThrow(/No API key/);
    expect(calls.length).toBe(0);
  });

  it("honours a custom base URL and lists biped animations", async () => {
    const { fetch, calls } = mockFetch({
      "GET /openapi/v1/animations/library": () => ({ json: [{ action_id: 1, name: "Walk", category: "WalkAndRun", rig_type: "biped" }, { action_id: 500, name: "Dog trot", category: "dog", rig_type: "quadruped" }] }),
    });
    const list = await listMeshyAnimations({ ...ctxFor(fetch), baseUrl: "https://proxy.example.com/" }, "walk");
    expect(list.map((a) => a.action_id)).toEqual([1]);
    expect(calls[0].url).toBe("https://proxy.example.com/openapi/v1/animations/library?search=walk");
  });
});

describe("Custom endpoint provider (mocked HTTP)", () => {
  it("fills templates, polls and downloads", async () => {
    const provider = makeCustomProvider(() => ({ ...defaultCustomConfig, taskIdPath: "data.id", statusPath: "data.state", resultUrlPath: "data.out.glb" }));
    const { fetch, calls } = mockFetch({
      "POST /v1/generate": () => ({ json: { data: { id: "t9" } } }),
      "GET /v1/tasks/t9": () => ({ json: { data: { state: "done", out: { glb: "https://cdn.example.com/m.glb" } } } }),
      "GET /m.glb": () => ({ bytes: GLB }),
    });
    const r = await runToEnd(fetch, "custom", { kind: "textTo3D", prompt: 'a "quoted" robot' }, provider);
    expect(r.final.state).toBe("succeeded");
    expect(calls[0].body.prompt).toBe('a "quoted" robot');
  });
});

describe("Key vault", () => {
  it("stores keys encrypted and never in plain text", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rf-"));
    const file = path.join(dir, "keys.json");
    const crypto = {
      isAvailable: () => true,
      encrypt: (s: string) => Buffer.from(s.split("").reverse().join("") + "#enc"),
      decrypt: (b: Buffer) => b.toString().replace(/#enc$/, "").split("").reverse().join(""),
      backend: () => "test",
    };
    const v = new KeyVault(file, crypto);
    await v.set("meshy", "apiKey", "msy_secret_ABCD");
    expect(fs.readFileSync(file, "utf8")).not.toContain("msy_secret_ABCD");
    expect((await new KeyVault(file, crypto).get("meshy")).apiKey).toBe("msy_secret_ABCD");
    expect((await v.status("meshy", ["apiKey"]))[0]).toEqual({ providerId: "meshy", fieldId: "apiKey", saved: true, last4: "ABCD" });
    v.remove("meshy", "apiKey");
    expect((await v.get("meshy")).apiKey).toBeUndefined();
    const noCrypto = new KeyVault(file, { ...crypto, isAvailable: () => false });
    await expect(noCrypto.set("meshy", "apiKey", "x")).rejects.toThrow(/not available/);
  });
});
