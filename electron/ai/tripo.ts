import type { CostEstimate, JobRequest, ProviderInfo } from "../../shared/ai-types";
import { AIProvider, JobResult, PollResult, ProviderContext, ProviderError, dataUriToBytes, download, requestJson, requestMultipart } from "./provider";

// Tripo API v3 — https://developers.tripo3d.ai (checked 8 Dec 2026)
//   POST /v3/files                          multipart "file" → data.file_token
//   POST /v3/generation/text-to-model       { prompt, negative_prompt, model, texture, pbr, face_limit, ... }
//   POST /v3/generation/image-to-model      { input: file_token, model, ... }
//   POST /v3/generation/multiview-to-model  { inputs: [{front: tok}, {left: tok}, {back: tok}, {right: tok}], model, ... }
//   GET  /v3/tasks/{task_id}                data.status queued|running|success|failed|cancelled, data.output.model_url
//   GET  /v3/account/balance                key test
// Every response is wrapped as { code: 0, data: {...} }; code != 0 is an error.

export const TRIPO_MODELS = ["v3.1-20260211", "v3.0-20250812"];
const TRIPO_VIEWS = ["front", "left", "back", "right"];

const info: ProviderInfo = {
  id: "tripo",
  name: "Tripo",
  website: "https://www.tripo3d.ai",
  keyHelp: "Create a key in the Tripo developer console → API Keys (it is shown once). The API is pay-as-you-go: top up a balance first (1 credit = $0.01).",
  defaultBaseUrl: "https://openapi.tripo3d.ai",
  capabilities: { textTo3D: true, imageTo3D: true, multiImageTo3D: true },
  paid: true,
  multiView: { max: 4, min: 2, labels: TRIPO_VIEWS },
  keyFields: [{ id: "apiKey", label: "API key", secret: true, help: "Starts with tsk_" }],
  options: [
    {
      id: "model", label: "Model", type: "select", default: TRIPO_MODELS[0], kinds: ["textTo3D", "imageTo3D", "multiImageTo3D"],
      options: [
        { value: "v3.1-20260211", label: "H3.1 (recommended)" },
        { value: "v3.0-20250812", label: "H3.0 (stable)" },
      ],
    },
    { id: "texture", label: "Texture", type: "boolean", default: true, kinds: ["textTo3D", "imageTo3D", "multiImageTo3D"] },
    { id: "pbr", label: "PBR maps", type: "boolean", default: true, kinds: ["textTo3D", "imageTo3D", "multiImageTo3D"] },
    {
      id: "geometry_quality", label: "Geometry", type: "select", default: "standard", kinds: ["textTo3D", "imageTo3D", "multiImageTo3D"],
      options: [{ value: "standard", label: "Standard" }, { value: "detailed", label: "Detailed / Ultra (+$0.20)" }],
    },
    {
      id: "texture_quality", label: "Texture quality", type: "select", default: "standard", kinds: ["textTo3D", "imageTo3D", "multiImageTo3D"],
      options: [{ value: "standard", label: "Standard" }, { value: "detailed", label: "HD (+$0.10)" }],
    },
    { id: "face_limit", label: "Face limit (0 = adaptive)", type: "number", default: 0, kinds: ["textTo3D", "imageTo3D", "multiImageTo3D"] },
  ],
};

function opts(req: JobRequest): Record<string, string | number | boolean> {
  const o: Record<string, string | number | boolean> = { ...(req.options || {}) };
  const g = req.gen || {};
  if (g.model && TRIPO_MODELS.includes(g.model)) o.model = g.model;
  if (g.texture !== undefined) { o.texture = g.texture; if (!g.texture) o.pbr = false; }
  if (g.polycount !== undefined) o.face_limit = g.polycount;
  return o;
}

/** Shared generation fields (everything except the input). Exported for tests. */
export function tripoBody(req: JobRequest): Record<string, unknown> {
  const o = opts(req);
  const texture = o.texture !== false;
  const body: Record<string, unknown> = { model: o.model || TRIPO_MODELS[0], texture, pbr: texture && o.pbr !== false };
  if (o.geometry_quality === "detailed") body.geometry_quality = "detailed";
  if (texture && o.texture_quality === "detailed") body.texture_quality = "detailed";
  const fl = Number(o.face_limit || 0);
  if (fl > 0) body.face_limit = Math.min(fl, 1_500_000);
  if (req.gen?.seed !== undefined) body.model_seed = req.gen.seed;
  return body;
}

async function tripo(ctx: ProviderContext, method: string, path: string, body?: unknown) {
  const r = await requestJson(ctx, method, path, body);
  if (r?.code !== 0) throw new ProviderError(`Tripo error ${r?.code}: ${r?.message || r?.error || "unknown"}`);
  return r.data;
}

async function upload(ctx: ProviderContext, dataUri: string, name: string): Promise<string> {
  const { mime, data, ext } = dataUriToBytes(dataUri);
  if (data.byteLength > 20 * 1024 * 1024) throw new ProviderError("Tripo accepts images up to 20 MB.");
  const r = await requestMultipart(ctx, "/v3/files", [["file", { filename: `${name}.${ext}`, contentType: mime, data }]]);
  if (r?.code !== 0 || !r.data?.file_token) throw new ProviderError(`Tripo upload failed: ${r?.message || "no file_token"}`);
  return r.data.file_token;
}

/** Picks Tripo's view slots from labelled images: front required, then left/back/right; others are skipped. */
export function tripoViews(images: { dataUri: string; view: string }[]): { slots: { view: string; dataUri: string }[]; skipped: string[] } {
  const slots: { view: string; dataUri: string }[] = [];
  const skipped: string[] = [];
  for (const im of images) {
    const v = im.view === "side" ? "right" : im.view;
    if (TRIPO_VIEWS.includes(v) && !slots.some((s) => s.view === v)) slots.push({ view: v, dataUri: im.dataUri });
    else skipped.push(im.view);
  }
  return { slots, skipped };
}

export const tripoProvider: AIProvider = {
  info,

  async submit(req, ctx) {
    const base = tripoBody(req);
    switch (req.kind) {
      case "textTo3D": {
        const prompt = req.prompt?.trim();
        if (!prompt) throw new ProviderError("Enter a prompt first.");
        if (prompt.length > 1024) throw new ProviderError("Tripo prompts are limited to 1024 characters.");
        const body: Record<string, unknown> = { prompt, ...base };
        if (req.negativePrompt?.trim()) body.negative_prompt = req.negativePrompt.trim().slice(0, 255);
        const d = await tripo(ctx, "POST", "/v3/generation/text-to-model", body);
        return { providerTaskId: d.task_id, stage: "text" };
      }
      case "imageTo3D": {
        if (!req.imageDataUri) throw new ProviderError("Choose an image first.");
        const token = await upload(ctx, req.imageDataUri, "input");
        const d = await tripo(ctx, "POST", "/v3/generation/image-to-model", { input: token, ...base });
        return { providerTaskId: d.task_id, stage: "image" };
      }
      case "multiImageTo3D": {
        const { slots } = tripoViews(req.images || []);
        if (!slots.some((s) => s.view === "front")) throw new ProviderError("Tripo multiview needs a view labelled \"front\".");
        if (slots.length < 2) throw new ProviderError("Tripo multiview needs at least 2 views labelled front/left/back/right.");
        const inputs: Record<string, string>[] = [];
        for (const s of slots) inputs.push({ [s.view]: await upload(ctx, s.dataUri, s.view) });
        const d = await tripo(ctx, "POST", "/v3/generation/multiview-to-model", { inputs, ...base });
        return { providerTaskId: d.task_id, stage: "multiview" };
      }
    }
    throw new ProviderError(`Tripo (in RigForge) does not support ${req.kind}`);
  },

  async poll(handle, _req, ctx): Promise<PollResult> {
    const d = await tripo(ctx, "GET", `/v3/tasks/${handle.providerTaskId}`);
    const st = String(d.status);
    const progress = Number(d.progress || 0);
    if (st === "success") return { state: "succeeded", progress: 100, message: "Tripo: done" };
    if (["failed", "cancelled", "banned", "expired"].includes(st)) return { state: st === "cancelled" ? "canceled" : "failed", progress, message: d.error_message || `Tripo task ${st}${d.error_code ? ` (code ${d.error_code})` : ""}` };
    return { state: st === "running" ? "running" : "queued", progress, message: `Tripo: ${st}` };
  },

  async fetchResult(handle, _req, ctx): Promise<JobResult> {
    const d = await tripo(ctx, "GET", `/v3/tasks/${handle.providerTaskId}`);
    if (d.files_expired) throw new ProviderError("Tripo's result files expired (7-day retention).");
    const url = d.output?.model_url || d.output?.pbr_model || d.output?.model;
    if (!url) throw new ProviderError("Tripo finished but returned no model URL.");
    const meta: Record<string, string> = { taskId: handle.providerTaskId };
    if (d.credits_consumed !== undefined) meta.cost = `${d.credits_consumed} credits ($${d.cost_amount ?? (d.credits_consumed * 0.01).toFixed(2)})`;
    if (d.output?.rendered_image_url) meta.thumbnailUrl = d.output.rendered_image_url;
    return { files: [{ name: `tripo-${handle.stage}.glb`, data: await download(ctx, url) }], meta };
  },

  estimate(req) {
    return estimateTripo(req);
  },

  async testKey(ctx) {
    const d = await tripo(ctx, "GET", "/v3/account/balance");
    return `Key accepted by Tripo. Balance: ${d.balance} credits ($${d.balance_amount ?? (d.balance * 0.01).toFixed(2)}).`;
  },
};

/**
 * Tripo USD prices from https://developers.tripo3d.ai/en/pricing (checked 8 Dec 2026), H3.1/H3.0:
 * text $0.10 (no texture) / $0.20 (texture); image and multiview $0.20 / $0.30.
 * Add-ons: HD texture +$0.10, detailed geometry +$0.20. 1 credit = $0.01. Failed tasks are refunded.
 */
export function estimateTripo(req: JobRequest): CostEstimate {
  const b = tripoBody(req);
  const textured = b.texture !== false;
  const isText = req.kind === "textTo3D";
  let usd = isText ? (textured ? 0.2 : 0.1) : textured ? 0.3 : 0.2;
  const breakdown = [`${isText ? "Text" : req.kind === "multiImageTo3D" ? "Multiview" : "Image"} to 3D${textured ? " + texture" : ""} $${usd.toFixed(2)}`];
  if (b.texture_quality === "detailed") { usd += 0.1; breakdown.push("HD texture +$0.10"); }
  if (b.geometry_quality === "detailed") { usd += 0.2; breakdown.push("Detailed geometry +$0.20"); }
  const warnings: string[] = [];
  if (req.kind === "multiImageTo3D") {
    const { skipped } = tripoViews(req.images || []);
    if (skipped.length) warnings.push(`Tripo only takes front/left/back/right views; skipping: ${skipped.join(", ")}.`);
  }
  if (req.gen?.pose && req.gen.pose !== "none") warnings.push("Tripo has no A/T-pose option; the pose follows your images/prompt.");
  usd = +usd.toFixed(2);
  return { amount: usd, unit: "USD", usd, breakdown, note: `${Math.round(usd * 100)} Tripo credits (1 credit = $0.01). Failed tasks are not charged.`, warnings };
}
