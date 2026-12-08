// "My Meshy models": list / get / download against real local HTTP mocks of the Meshy endpoints.
import { afterEach, describe, expect, it } from "vitest";
import { downloadMeshyModel, fetchMeshyThumbnail, listMeshyModels, normaliseTask, preferredFormat } from "../electron/ai/meshy-library";
import { relTime } from "../src/ui/meshy-browser";
import { GLB, MockServer, nodeFetch, startMock } from "./gen-mock-servers";

let servers: MockServer[] = [];
afterEach(async () => { await Promise.all(servers.map((s) => s.close())); servers = []; });
const serve = async (routes: Parameters<typeof startMock>[0]) => { const s = await startMock(routes); servers.push(s); return s; };
const ctx = (s: MockServer) => ({ keys: { apiKey: "test_key_not_real" }, baseUrl: s.url, fetch: nodeFetch });

const v2Task = (base: string, id: string, type: string, extra: any = {}) => ({
  id, type, status: "SUCCEEDED", progress: 100, created_at: 1765000000000, expires_at: null, consumed_credits: 20,
  input: { prompt: `prompt ${id}` },
  output: { model_urls: { glb: `${base}/files/${id}.glb`, fbx: `${base}/files/${id}.fbx` }, thumbnail_url: `${base}/files/${id}.png` },
  ...extra,
});

describe("normaliseTask", () => {
  it("handles v2 image-to-3d, v1 flat tasks, rig and animate outputs", () => {
    const a = normaliseTask(v2Task("http://x", "a1", "image-to-3d"));
    expect(a).toMatchObject({ id: "a1", type: "image-to-3d", name: "prompt a1", formats: ["glb", "fbx"], isRig: false, thumbnailUrl: "http://x/files/a1.png" });
    const v1 = normaliseTask({ id: "b", status: "SUCCEEDED", created_at: 5, prompt: "a fox", model_urls: { glb: "g", obj: "o", usdz: "" } }, "text-to-3d");
    expect(v1).toMatchObject({ type: "text-to-3d", name: "a fox", formats: ["glb", "obj"] });
    const rig = normaliseTask({ id: "r", type: "rig", status: "SUCCEEDED", input: {}, output: { rigged_character_glb_url: "g", rigged_character_fbx_url: "f" } });
    expect(rig).toMatchObject({ isRig: true, formats: ["glb", "fbx"], name: "Rigged character" });
    const anim = normaliseTask({ id: "n", type: "animate", status: "SUCCEEDED", output: { animation_fbx_url: "f" } });
    expect(anim.formats).toEqual(["fbx"]);
  });
  it("prefers GLB, then FBX, then OBJ, honouring an available choice", () => {
    expect(preferredFormat(["obj", "fbx", "glb"])).toBe("glb");
    expect(preferredFormat(["obj", "fbx"])).toBe("fbx");
    expect(preferredFormat(["glb", "obj"], "obj")).toBe("obj");
    expect(preferredFormat(["glb"], "fbx")).toBe("glb");
    expect(preferredFormat(["usdz"])).toBeNull();
  });
  it("formats relative times", () => {
    expect(relTime(1000 + 2 * 86400000, 1000)).toBe("in 2 d");
    expect(relTime(0, 3 * 3600000)).toBe("3 h ago");
  });
});

describe("listMeshyModels (mock /openapi/v2/tasks)", () => {
  it("passes type, paging and newest-first sort; reads has_more", async () => {
    const s = await serve([["GET", /^\/openapi\/v2\/tasks\?/, (r) => {
      const q = new URL(r.path, "http://h").searchParams;
      const page = Number(q.get("page_num"));
      return { json: { data: [v2Task(s.url, `t${page}`, q.get("type") || "text-to-3d")], has_more: page < 2 } };
    }]]);
    const p1 = await listMeshyModels(ctx(s), { type: "image-to-3d", page: 1, pageSize: 10 });
    expect(p1).toMatchObject({ api: "v2", hasMore: true, page: 1 });
    expect(p1.items[0]).toMatchObject({ id: "t1", type: "image-to-3d" });
    const q = new URL(s.calls[0].path, "http://h").searchParams;
    expect(Object.fromEntries(q)).toEqual({ page_num: "1", page_size: "10", sort_by: "-created_at", type: "image-to-3d" });
    expect(s.calls[0].headers.authorization).toBe("Bearer test_key_not_real");
    const p2 = await listMeshyModels(ctx(s), { type: "all", page: 2 });
    expect(p2.hasMore).toBe(false);
    expect(new URL(s.calls[1].path, "http://h").searchParams.has("type")).toBe(false);
  });
  it("clamps page_size to 100 and page to 1..255", async () => {
    const s = await serve([["GET", /^\/openapi\/v2\/tasks\?/, () => ({ json: { data: [], has_more: false } })]]);
    await listMeshyModels(ctx(s), { page: 999, pageSize: 500 });
    const q = new URL(s.calls[0].path, "http://h").searchParams;
    expect([q.get("page_num"), q.get("page_size")]).toEqual(["255", "100"]);
  });
  it("falls back to the v1 per-type lists when v2 is missing, merged newest first", async () => {
    const s = await serve([
      ["GET", /^\/openapi\/v1\/image-to-3d\?/, () => ({ json: [{ id: "i", created_at: 10, status: "SUCCEEDED", model_urls: { glb: "g" } }] })],
      ["GET", /^\/openapi\/v2\/text-to-3d\?/, () => ({ json: [{ id: "t", created_at: 20, status: "SUCCEEDED", prompt: "x", model_urls: { glb: "g" } }] })],
      ["GET", /^\/openapi\/v1\/(multi-image-to-3d|remesh|retexture)\?/, () => ({ json: [] })],
    ]);
    const r = await listMeshyModels(ctx(s));
    expect(r.api).toBe("v1");
    expect(r.items.map((i) => [i.id, i.type])).toEqual([["t", "text-to-3d"], ["i", "image-to-3d"]]);
  });
  it("surfaces auth errors instead of falling back", async () => {
    const s = await serve([["GET", /^\/openapi\/v2\/tasks/, () => ({ status: 401, json: { message: "Invalid API key" } })]]);
    await expect(listMeshyModels(ctx(s))).rejects.toThrow();
    expect(s.calls).toHaveLength(1);
  });
});

describe("downloadMeshyModel", () => {
  it("re-fetches the task for fresh signed URLs before downloading", async () => {
    let gets = 0;
    const s = await serve([
      ["GET", /^\/openapi\/v2\/tasks\/abc$/, () => { gets++; return { json: v2Task(s.url, "abc", "image-to-3d", { output: { model_urls: { glb: `${s.url}/fresh/abc.glb` } } }) }; }],
      ["GET", /^\/fresh\/abc\.glb$/, () => ({ bytes: GLB, type: "model/gltf-binary" })],
    ]);
    const r = await downloadMeshyModel(ctx(s), "abc", "image-to-3d");
    expect(gets).toBe(1);
    expect(r.format).toBe("glb");
    expect(r.name).toBe("meshy-prompt_abc.glb");
    expect(Array.from(r.data)).toEqual(Array.from(GLB));
  });
  it("uses the requested FBX when available", async () => {
    const s = await serve([
      ["GET", /^\/openapi\/v2\/tasks\/abc$/, () => ({ json: v2Task(s.url, "abc", "rig", { output: { rigged_character_glb_url: `${s.url}/files/r.glb`, rigged_character_fbx_url: `${s.url}/files/r.fbx` } }) })],
      ["GET", /^\/files\/r\.fbx$/, () => ({ bytes: new Uint8Array([1, 2, 3]) })],
    ]);
    const r = await downloadMeshyModel(ctx(s), "abc", "rig", "fbx");
    expect([r.format, r.data.length, r.item.isRig]).toEqual(["fbx", 3, true]);
  });
  it("explains retention when the task or file is gone", async () => {
    const s = await serve([
      ["GET", /^\/openapi\/v2\/tasks\/old$/, () => ({ json: v2Task(s.url, "old", "image-to-3d") })],
      ["GET", /^\/files\//, () => ({ status: 403, json: {} })],
    ]);
    await expect(downloadMeshyModel(ctx(s), "old", "image-to-3d")).rejects.toThrow(/retention/);
    await expect(downloadMeshyModel(ctx(s), "gone", "image-to-3d")).rejects.toThrow();
  });
  it("refuses unfinished tasks", async () => {
    const s = await serve([["GET", /^\/openapi\/v2\/tasks\/p$/, () => ({ json: v2Task(s.url, "p", "image-to-3d", { status: "IN_PROGRESS" }) })]]);
    await expect(downloadMeshyModel(ctx(s), "p", "image-to-3d")).rejects.toThrow(/in_progress/);
  });
  it("falls back to the v1 per-type task route", async () => {
    const s = await serve([
      ["GET", /^\/openapi\/v1\/image-to-3d\/v1t$/, () => ({ json: { id: "v1t", status: "SUCCEEDED", model_urls: { obj: `${s.url}/files/m.obj` } } })],
      ["GET", /^\/files\/m\.obj$/, () => ({ bytes: new Uint8Array([9]) })],
    ]);
    expect((await downloadMeshyModel(ctx(s), "v1t", "image-to-3d")).format).toBe("obj");
  });
});

describe("fetchMeshyThumbnail", () => {
  it("returns data URIs only for allowed hosts and image types", async () => {
    const s = await serve([
      ["GET", /^\/files\/t\.png$/, () => ({ bytes: new Uint8Array([137, 80, 78, 71]), type: "image/png" })],
      ["GET", /^\/files\/t\.json$/, () => ({ json: {} })],
    ]);
    expect(await fetchMeshyThumbnail(ctx(s), `${s.url}/files/t.png`)).toBe("data:image/png;base64,iVBORw==");
    expect(await fetchMeshyThumbnail(ctx(s), `${s.url}/files/t.json`)).toBeNull();
    expect(await fetchMeshyThumbnail(ctx(s), "https://evil.example/t.png")).toBeNull();
    expect(await fetchMeshyThumbnail(ctx(s), "not a url")).toBeNull();
  });
});
