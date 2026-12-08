// End-to-end provider flows against real local HTTP mock servers, driven by the app's JobRunner.
import { afterEach, describe, expect, it } from "vitest";
import { JobRunner } from "../electron/ai/jobs";
import { meshyProvider } from "../electron/ai/meshy";
import { tripoProvider } from "../electron/ai/tripo";
import { rodinProvider } from "../electron/ai/rodin";
import { localProvider } from "../electron/ai/local";
import type { AIProvider } from "../electron/ai/provider";
import type { JobRequest, JobSnapshot } from "../shared/ai-types";
import { GLB, MockServer, nodeFetch, startMock, views } from "./gen-mock-servers";

let servers: MockServer[] = [];
afterEach(async () => {
  await Promise.all(servers.map((s) => s.close()));
  servers = [];
});
const serve = async (routes: Parameters<typeof startMock>[0]) => {
  const s = await startMock(routes);
  servers.push(s);
  return s;
};

function run(provider: AIProvider, baseUrl: string, req: JobRequest, keys: Record<string, string> = { apiKey: "test_key_not_real" }) {
  return new Promise<{ final: JobSnapshot; files: { name: string; data: Uint8Array }[] }>((resolve) => {
    let files: { name: string; data: Uint8Array }[] = [];
    const runner = new JobRunner({
      getProvider: () => provider,
      getKeys: () => keys,
      getBaseUrl: () => baseUrl,
      fetch: nodeFetch,
      pollIntervalMs: 5,
      sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
      onUpdate: (j) => (j.state === "failed" || j.state === "canceled") && resolve({ final: j, files }),
      onResult: (j, f) => { files = f; resolve({ final: j, files }); },
    });
    runner.start(provider.info.id, req, "test");
  });
}

describe("Meshy multi-image (mock HTTP server)", () => {
  it("posts front-first data URIs, polls, downloads the GLB", async () => {
    let polls = 0;
    const s = await serve([
      ["POST", /^\/openapi\/v1\/multi-image-to-3d$/, () => ({ json: { result: "mi-1" } })],
      ["GET", /^\/openapi\/v1\/multi-image-to-3d\/mi-1$/, () => ({ json: { id: "mi-1", status: ++polls < 3 ? "IN_PROGRESS" : "SUCCEEDED", progress: polls * 30, model_urls: { glb: `${s.url}/files/model.glb` } } })],
      ["GET", /^\/files\/model\.glb$/, () => ({ bytes: GLB })],
    ]);
    const { final, files } = await run(meshyProvider, s.url, { kind: "multiImageTo3D", images: views("back", "right", "front"), gen: { model: "meshy-7.5", pose: "A", texture: true, polycount: 30000 } });
    expect(final.state).toBe("succeeded");
    expect(new Uint8Array(files[0].data)).toEqual(GLB);
    const post = s.calls.find((c) => c.method === "POST")!;
    expect(post.headers.authorization).toBe("Bearer test_key_not_real");
    expect(post.json.image_urls).toHaveLength(3);
    expect(post.json.image_urls[0]).toBe(views("back", "right", "front")[2].dataUri);
    expect(post.json).toMatchObject({ ai_model: "meshy-7.5", pose_mode: "a-pose", should_texture: true, target_formats: ["glb"] });
    expect(polls).toBeGreaterThanOrEqual(3); // 3 polls (+1 GET in fetchResult)
  });
});

describe("Tripo v3 (mock HTTP server)", () => {
  it("multiview: uploads each view via /v3/files, submits slots, downloads", async () => {
    let tok = 0, polls = 0;
    const s = await serve([
      ["POST", /^\/v3\/files$/, () => ({ json: { code: 0, data: { file_token: `tok-${++tok}` } } })],
      ["POST", /^\/v3\/generation\/multiview-to-model$/, () => ({ json: { code: 0, data: { task_id: "tr-1" } } })],
      ["GET", /^\/v3\/tasks\/tr-1$/, () => ({ json: { code: 0, data: { status: ++polls < 3 ? "running" : "success", progress: 50, output: { model_url: `${s.url}/dl/tripo.glb` }, credits_consumed: 30, cost_amount: 0.3 } } })],
      ["GET", /^\/dl\/tripo\.glb$/, () => ({ bytes: GLB })],
    ]);
    const { final, files } = await run(tripoProvider, s.url, { kind: "multiImageTo3D", images: views("front", "left", "top", "back"), gen: { texture: true, seed: 4 } }, { apiKey: "tsk_test_not_real" });
    expect(final.state).toBe("succeeded");
    expect(final.meta?.cost).toBe("30 credits ($0.3)");
    expect(new Uint8Array(files[0].data)).toEqual(GLB);
    const uploads = s.calls.filter((c) => c.path === "/v3/files");
    expect(uploads).toHaveLength(3); // "top" is skipped
    expect(uploads[0].form![0]).toMatchObject({ name: "file", filename: "front.png", contentType: "image/png" });
    expect(uploads[0].headers.authorization).toBe("Bearer tsk_test_not_real");
    const sub = s.calls.find((c) => c.path === "/v3/generation/multiview-to-model")!;
    expect(sub.json.inputs).toEqual([{ front: "tok-1" }, { left: "tok-2" }, { back: "tok-3" }]);
    expect(sub.json).toMatchObject({ model: "v3.1-20260211", texture: true, pbr: true, model_seed: 4 });
  });

  it("text: sends prompt + negative prompt; maps code != 0 to a readable failure", async () => {
    const s = await serve([["POST", /^\/v3\/generation\/text-to-model$/, (r) => ({ json: r.json.prompt === "fail" ? { code: 2010, message: "insufficient balance" } : { code: 0, data: { task_id: "t" } } })]]);
    const bad = await run(tripoProvider, s.url, { kind: "textTo3D", prompt: "fail" });
    expect(bad.final.state).toBe("failed");
    expect(bad.final.error || bad.final.message).toMatch(/insufficient balance/);
    await run(tripoProvider, s.url, { kind: "textTo3D", prompt: "a mug", negativePrompt: "x".repeat(400) }).catch(() => {});
    const ok = s.calls.find((c) => c.json?.prompt === "a mug")!;
    expect(ok.json.negative_prompt).toHaveLength(255);
  });
});

describe("Rodin v2 (mock HTTP server)", () => {
  it("multipart submit with images front-first → status → download list", async () => {
    let polls = 0;
    const s = await serve([
      ["POST", /^\/api\/v2\/rodin$/, () => ({ status: 201, json: { uuid: "ro-1", jobs: { uuids: ["a"], subscription_key: "sub-1" } } })],
      ["POST", /^\/api\/v2\/status$/, (r) => ({ json: { jobs: [{ uuid: "a", status: r.json.subscription_key === "sub-1" && ++polls >= 2 ? "Done" : "Generating" }] } })],
      ["POST", /^\/api\/v2\/download$/, () => ({ json: { list: [{ name: "preview.webp", url: `${s.url}/p.webp` }, { name: "base_basic_pbr.glb", url: `${s.url}/m.glb` }] } })],
      ["GET", /^\/m\.glb$/, () => ({ bytes: GLB })],
    ]);
    const { final, files } = await run(rodinProvider, s.url, { kind: "multiImageTo3D", prompt: "robot", images: views("left", "front"), gen: { pose: "T", model: "Gen-2.5-Low" } });
    expect(final.state).toBe("succeeded");
    expect(files[0].name).toBe("rodin-base_basic_pbr.glb");
    const sub = s.calls.find((c) => c.path === "/api/v2/rodin")!;
    const imgs = sub.form!.filter((p) => p.name === "images");
    expect(imgs.map((p) => p.filename)).toEqual(["00-front.png", "01-left.png"]);
    const val = (n: string) => sub.form!.find((p) => p.name === n)?.value;
    expect([val("tier"), val("TAPose"), val("prompt"), val("geometry_file_format")]).toEqual(["Gen-2.5-Low", "true", "robot", "glb"]);
    expect(s.calls.find((c) => c.path === "/api/v2/download")!.json).toEqual({ task_uuid: "ro-1" });
  });

  it("treats an HTTP 201 carrying an error field as a failure", async () => {
    const s = await serve([["POST", /^\/api\/v2\/rodin$/, () => ({ status: 201, json: { error: "NO_ACCESS", message: "Business plan required" } })]]);
    const { final } = await run(rodinProvider, s.url, { kind: "textTo3D", prompt: "x", gen: { model: "Gen-2.5-High" } });
    expect(final.state).toBe("failed");
    expect(final.error || final.message).toMatch(/NO_ACCESS/);
  });
});

describe("Local GPU server (mock HTTP server)", () => {
  it("TRELLIS adapter protocol: /send multi-view → /status → base64 model, no auth header", async () => {
    let polls = 0;
    const s = await serve([
      ["POST", /^\/send$/, () => ({ json: { uid: "u1" } })],
      ["GET", /^\/status\/u1$/, () => ({ json: ++polls < 2 ? { status: "processing" } : { status: "completed", model_base64: Buffer.from(GLB).toString("base64") } })],
    ]);
    const { final, files } = await run(localProvider, s.url, { kind: "multiImageTo3D", images: views("back", "front") }, {});
    expect(final.state).toBe("succeeded");
    expect(new Uint8Array(files[0].data)).toEqual(GLB);
    const send = s.calls.find((c) => c.path === "/send")!;
    expect(send.headers.authorization).toBeUndefined();
    expect(send.json.images.map((i: any) => i.view)).toEqual(["front", "back"]);
  });

  it("reports server errors and connection failures clearly", async () => {
    const s = await serve([
      ["POST", /^\/send$/, () => ({ json: { uid: "u2" } })],
      ["GET", /^\/status\/u2$/, () => ({ json: { status: "error", message: "CUDA out of memory" } })],
    ]);
    const err = await run(localProvider, s.url, { kind: "textTo3D", prompt: "lamp" }, {});
    expect(err.final.state).toBe("failed");
    expect(err.final.error || err.final.message).toMatch(/CUDA out of memory/);
    const down = await run(localProvider, "http://127.0.0.1:9", { kind: "textTo3D", prompt: "lamp" }, {});
    expect(down.final.error || down.final.message).toMatch(/Can't reach the local server/);
  });

  it("Test connection: adapter /health, then Hunyuan3D-2 /status fallback", async () => {
    const a = await serve([["GET", /^\/health$/, () => ({ json: { ok: true, server: "RigForge TRELLIS adapter", capabilities: ["image", "multiview"] } })]]);
    expect(await localProvider.testKey!({ keys: {}, baseUrl: a.url, fetch: nodeFetch })).toMatch(/TRELLIS adapter \(image, multiview\)/);
    const hy = await serve([["GET", /^\/status\//, () => ({ json: { status: "processing" } })]]);
    expect(await localProvider.testKey!({ keys: {}, baseUrl: hy.url, fetch: nodeFetch })).toMatch(/Hunyuan3D-2/);
    await expect(localProvider.testKey!({ keys: {}, baseUrl: "http://127.0.0.1:9", fetch: nodeFetch })).rejects.toThrow(/Can't reach/);
  });

  it("Tripo and Rodin key tests hit the balance endpoints", async () => {
    const t = await serve([["GET", /^\/v3\/account\/balance$/, () => ({ json: { code: 0, data: { balance: 250 } } })]]);
    expect(await tripoProvider.testKey!({ keys: { apiKey: "tsk_x" }, baseUrl: t.url, fetch: nodeFetch })).toMatch(/250 credits \(\$2\.50\)/);
    const r = await serve([["GET", /^\/api\/v2\/check_balance$/, () => ({ json: { balance: 12.5 } })]]);
    expect(await rodinProvider.testKey!({ keys: { apiKey: "k" }, baseUrl: r.url, fetch: nodeFetch })).toMatch(/12.5 credits/);
  });
});
