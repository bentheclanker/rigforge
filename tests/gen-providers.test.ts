import { describe, expect, it } from "vitest";
import { tripoBody, tripoViews, estimateTripo, tripoProvider } from "../electron/ai/tripo";
import { rodinFields, estimateRodin, rodinProvider } from "../electron/ai/rodin";
import { localBody, localProvider } from "../electron/ai/local";
import { meshyOptions, estimateMeshy, meshyProvider } from "../electron/ai/meshy";
import { buildMultipart, dataUriToBytes } from "../electron/ai/provider";
import { buildGenRequest, isWarning } from "../src/gen/request";
import type { JobRequest } from "../shared/ai-types";
import { parseMultipart, views, PNG_RED, PNG_BLUE } from "./gen-mock-servers";

const field = (parts: [string, any][], name: string) => parts.find((p) => p[0] === name)?.[1];

describe("request building: Tripo", () => {
  it("maps the shared settings onto Tripo fields", () => {
    const req: JobRequest = { kind: "textTo3D", prompt: "x", gen: { model: "v3.0-20250812", texture: true, polycount: 20000, seed: 9 }, options: { texture_quality: "detailed", geometry_quality: "detailed" } };
    expect(tripoBody(req)).toEqual({ model: "v3.0-20250812", texture: true, pbr: true, face_limit: 20000, model_seed: 9, texture_quality: "detailed", geometry_quality: "detailed" });
    const flat = tripoBody({ kind: "imageTo3D", gen: { texture: false, model: "bogus" } });
    expect(flat).toEqual({ model: "v3.1-20260211", texture: false, pbr: false });
  });
  it("picks front/left/back/right slots and skips the rest", () => {
    const { slots, skipped } = tripoViews(views("back", "front", "three-quarter", "front", "left"));
    expect(slots.map((s) => s.view)).toEqual(["back", "front", "left"]);
    expect(skipped).toEqual(["three-quarter", "front"]);
  });
  it("prices text/image/multiview with add-ons", () => {
    expect(estimateTripo({ kind: "textTo3D", gen: { texture: false } }).amount).toBe(0.1);
    expect(estimateTripo({ kind: "textTo3D" }).amount).toBe(0.2);
    expect(estimateTripo({ kind: "imageTo3D" }).amount).toBe(0.3);
    const mv = estimateTripo({ kind: "multiImageTo3D", images: views("front", "back", "top"), gen: { pose: "A" }, options: { texture_quality: "detailed", geometry_quality: "detailed" } });
    expect(mv.amount).toBe(0.6);
    expect(mv.unit).toBe("USD");
    expect(mv.warnings!.join(" ")).toMatch(/skipping: top/);
    expect(mv.warnings!.join(" ")).toMatch(/no A\/T-pose/);
    expect(tripoProvider.info.multiView).toEqual({ max: 4, min: 2, labels: ["front", "left", "back", "right"] });
  });
});

describe("request building: Rodin", () => {
  it("builds multipart fields from the shared settings", () => {
    const parts = rodinFields({ kind: "multiImageTo3D", prompt: "  robot ", gen: { model: "Gen-2.5-High", pose: "T", polycount: 3_000_000, seed: 99999 } });
    expect(field(parts, "tier")).toBe("Gen-2.5-High");
    expect(field(parts, "geometry_file_format")).toBe("glb");
    expect(field(parts, "quality_override")).toBe("2000000");
    expect(field(parts, "TAPose")).toBe("true");
    expect(field(parts, "seed")).toBe("65535");
    expect(field(parts, "prompt")).toBe("robot");
    expect(field(parts, "condition_mode")).toBeUndefined();
    const g1 = rodinFields({ kind: "multiImageTo3D", gen: { model: "Regular", pose: "none", polycount: 100 }, options: { mesh_mode: "Quad" } });
    expect(field(g1, "condition_mode")).toBe("concat");
    expect(field(g1, "quality_override")).toBe("500");
    expect(field(g1, "TAPose")).toBeUndefined();
  });
  it("estimates credits and warns about ignored settings", () => {
    const e = estimateRodin({ kind: "textTo3D", negativePrompt: "blur", gen: { texture: false } });
    expect(e).toMatchObject({ amount: 0.5, unit: "credits", usd: 0.75 });
    expect(e.warnings).toHaveLength(2);
    expect(estimateRodin({ kind: "imageTo3D", gen: { model: "Gen-2.5-Extreme-High" } }).amount).toBe(1);
    expect(rodinProvider.info.paid).toBe(true);
  });
});

describe("request building: local GPU", () => {
  it("TRELLIS adapter: text, single image and multi-view bodies", () => {
    const t = localBody({ kind: "textTo3D", prompt: "lamp", negativePrompt: "base", gen: { seed: 3, texture: false, polycount: 10000 } });
    expect(t.body).toEqual({ text: "lamp", negative_text: "base", seed: 3, texture: false, face_count: 10000, type: "glb" });
    const m = localBody({ kind: "multiImageTo3D", images: views("back", "front") });
    expect((m.body.images as any[]).map((i) => i.view)).toEqual(["front", "back"]);
    expect(m.body.image).toBe((m.body.images as any[])[0].image);
    expect(Buffer.from(m.body.image as string, "base64")).toEqual(Buffer.from(dataUriToBytes(PNG_BLUE).data));
  });
  it("Hunyuan3D-2: no text-to-3D, front view only", () => {
    expect(() => localBody({ kind: "textTo3D", prompt: "x", options: { server: "hunyuan3d" } })).toThrow(/no text-to-3D/);
    const r = localBody({ kind: "multiImageTo3D", images: views("left", "front"), options: { server: "hunyuan3d" }, gen: { pose: "A" } });
    expect(r.body.images).toBeUndefined();
    expect(r.warnings.join(" ")).toMatch(/sending only the "front"/);
    expect(localProvider.estimate!({ kind: "imageTo3D", imageDataUri: PNG_RED })).toMatchObject({ amount: 0, unit: "free" });
    expect(localProvider.info.keyFields).toEqual([]);
  });
});

describe("request building: Meshy", () => {
  it("merges shared settings into Meshy options and prices them", () => {
    const o = meshyOptions({ kind: "multiImageTo3D", gen: { model: "meshy-7.5", pose: "T", polycount: 25000, texture: false } });
    expect(o).toMatchObject({ ai_model: "meshy-7.5", pose_mode: "t-pose", target_polycount: 25000, texture: false });
    expect(estimateMeshy({ kind: "multiImageTo3D", gen: { model: "meshy-7.5" } })).toMatchObject({ amount: 30, unit: "credits", usd: 0.6 });
    expect(estimateMeshy({ kind: "imageTo3D", gen: { model: "meshy-6-lite", texture: false } }).amount).toBe(5);
    expect(estimateMeshy({ kind: "textTo3D", negativePrompt: "x" }).warnings!.length).toBe(1);
    expect(meshyProvider.info.multiView).toEqual({ max: 4, min: 1 });
  });
});

describe("multipart encoding", () => {
  it("round-trips text and file parts", () => {
    const data = new Uint8Array([0, 1, 2, 255, 13, 10]);
    const { body, contentType } = buildMultipart([["tier", "Gen-2.5-Low"], ["images", { filename: "00-front.png", contentType: "image/png", data }]], "XyZ");
    const parts = parseMultipart(Buffer.from(body), contentType);
    expect(parts[0]).toMatchObject({ name: "tier", value: "Gen-2.5-Low" });
    expect(parts[1]).toMatchObject({ name: "images", filename: "00-front.png", contentType: "image/png" });
    expect(new Uint8Array(parts[1].data)).toEqual(data);
  });
});

describe("buildGenRequest (dialog → JobRequest)", () => {
  const info = (p: any) => p.info;
  const spec = { rigforgePrompt: 1 as const, prompt: "a knight", negativePrompt: "blur", pose: "A" as const, polycount: 30000, texture: true, model: "meshy-7.5", seed: 5, providerOptions: { enable_pbr: false } };
  it("0 views → text, 1 → image, 2+ → multi-view", () => {
    const t = buildGenRequest(spec, [], info(meshyProvider));
    expect(t.kind).toBe("textTo3D");
    expect(t.req).toMatchObject({ prompt: "a knight", negativePrompt: "blur", gen: { model: "meshy-7.5", pose: "A", polycount: 30000, texture: true, seed: 5 }, options: { enable_pbr: false } });
    expect(t.problems).toEqual([]);
    const i = buildGenRequest(spec, views("front"), info(meshyProvider));
    expect(i.kind).toBe("imageTo3D");
    expect(i.req.imageDataUri).toBe(PNG_RED);
    const m = buildGenRequest(spec, views("front", "right", "back"), info(meshyProvider));
    expect(m.kind).toBe("multiImageTo3D");
    expect(m.req.images!.map((v) => v.view)).toEqual(["front", "right", "back"]);
    expect(m.label).toMatch(/3 views/);
  });
  it("flags provider limits and label problems", () => {
    expect(buildGenRequest(spec, views("front", "back", "left", "right", "top"), info(meshyProvider)).problems.join(" ")).toMatch(/at most 4/);
    expect(buildGenRequest(spec, views("back", "left"), info(tripoProvider)).problems.join(" ")).toMatch(/labelled "front"/);
    expect(buildGenRequest(spec, views("front", "top"), info(tripoProvider)).problems.join(" ")).toMatch(/only uses views labelled/);
    expect(buildGenRequest(spec, views("front", "front"), info(rodinProvider)).problems.join(" ")).toMatch(/Two views are labelled "front"/);
    expect(buildGenRequest({ rigforgePrompt: 1 }, [], info(rodinProvider)).problems.join(" ")).toMatch(/Add a prompt/);
    const noMv = { ...info(meshyProvider), capabilities: { imageTo3D: true } };
    const fb = buildGenRequest(spec, views("back", "front"), noMv);
    expect(fb.kind).toBe("imageTo3D");
    expect(fb.problems.every(isWarning)).toBe(true);
    expect(fb.req.imageDataUri).toBe(views("back", "front")[1].dataUri);
  });
});
