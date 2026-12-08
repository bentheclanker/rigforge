import type { CostEstimate, JobRequest, ProviderInfo } from "../../shared/ai-types";
import { AIProvider, JobResult, Part, PollResult, ProviderError, dataUriToBytes, download, requestJson, requestMultipart } from "./provider";

// Hyper3D Rodin API v2 — https://docs.hyper3d.ai (checked 8 Dec 2026)
//   POST /api/v2/rodin     multipart: images (repeat, 1–5) and/or prompt, tier, mesh_mode, quality_override,
//                          material, geometry_file_format=glb, TAPose, seed, condition_mode (Gen-1/1.5 only)
//                          → { uuid, jobs: { uuids, subscription_key }, error? }   (HTTP 201)
//   POST /api/v2/status    { subscription_key } → { jobs: [{ uuid, status: Waiting|Generating|Done|Failed }] }
//   POST /api/v2/download  { task_uuid: uuid } → { list: [{ name, url }] }
//   GET  /api/v2/check_balance → { balance }
// A 201 can still carry an "error" field, so every response is checked for it.

export const RODIN_TIERS = ["Gen-2.5-Extreme-Low", "Gen-2.5-Low", "Gen-2.5-Medium", "Gen-2.5-High", "Gen-2.5-Extreme-High", "Regular", "Detail", "Smooth", "Sketch"];

const info: ProviderInfo = {
  id: "rodin",
  name: "Rodin (Hyper3D)",
  website: "https://hyper3d.ai",
  keyHelp: "Create a key in the Hyper3D API dashboard. Needs a plan with API access: Creator has Basic access (Gen-2.5-Low / Extreme-Low only); Business has Full access (all tiers).",
  defaultBaseUrl: "https://api.hyper3d.com",
  capabilities: { textTo3D: true, imageTo3D: true, multiImageTo3D: true },
  paid: true,
  multiView: { max: 5, min: 1 },
  keyFields: [{ id: "apiKey", label: "API key", secret: true }],
  options: [
    {
      id: "tier", label: "Tier", type: "select", default: "Gen-2.5-Low", kinds: ["textTo3D", "imageTo3D", "multiImageTo3D"],
      options: [
        { value: "Gen-2.5-Extreme-Low", label: "Gen-2.5 Extreme-Low (Basic access)" },
        { value: "Gen-2.5-Low", label: "Gen-2.5 Low (Basic access)" },
        { value: "Gen-2.5-Medium", label: "Gen-2.5 Medium (Full access)" },
        { value: "Gen-2.5-High", label: "Gen-2.5 High (Full access)" },
        { value: "Gen-2.5-Extreme-High", label: "Gen-2.5 Extreme-High (+0.5 credit)" },
        { value: "Regular", label: "Gen-1.5 Regular" },
        { value: "Detail", label: "Gen-1.5 Detail" },
      ],
    },
    {
      id: "material", label: "Material", type: "select", default: "PBR", kinds: ["textTo3D", "imageTo3D", "multiImageTo3D"],
      options: [{ value: "PBR", label: "PBR" }, { value: "Shaded", label: "Shaded (baked lighting)" }],
    },
    {
      id: "mesh_mode", label: "Mesh", type: "select", default: "Raw", kinds: ["textTo3D", "imageTo3D", "multiImageTo3D"],
      options: [{ value: "Raw", label: "Triangles (Raw)" }, { value: "Quad", label: "Quads" }],
    },
    { id: "quality_override", label: "Face count (0 = tier default)", type: "number", default: 0, kinds: ["textTo3D", "imageTo3D", "multiImageTo3D"] },
  ],
};

function opts(req: JobRequest) {
  const o: Record<string, string | number | boolean> = { ...(req.options || {}) };
  const g = req.gen || {};
  if (g.model && RODIN_TIERS.includes(g.model)) o.tier = g.model;
  if (g.polycount !== undefined) o.quality_override = g.polycount;
  return o;
}

/** Form fields for /rodin (without images). Exported for tests. */
export function rodinFields(req: JobRequest): Part[] {
  const o = opts(req);
  const tier = String(o.tier || "Gen-2.5-Low");
  const parts: Part[] = [["tier", tier], ["geometry_file_format", "glb"], ["mesh_mode", String(o.mesh_mode || "Raw")], ["material", String(o.material || "PBR")]];
  let qo = Number(o.quality_override || 0);
  if (qo > 0) {
    qo = Math.max(500, Math.min(qo, o.mesh_mode === "Quad" ? 200_000 : tier.startsWith("Gen-2.5-High") || tier === "Gen-2.5-Extreme-High" ? 2_000_000 : 1_000_000));
    parts.push(["quality_override", String(qo)]);
  }
  if (req.gen?.pose && req.gen.pose !== "none") parts.push(["TAPose", "true"]);
  if (req.gen?.seed !== undefined) parts.push(["seed", String(Math.min(65535, req.gen.seed))]);
  if (req.prompt?.trim()) parts.push(["prompt", req.prompt.trim()]);
  if (req.kind === "multiImageTo3D" && !tier.startsWith("Gen-2")) parts.push(["condition_mode", "concat"]);
  return parts;
}

function check(r: any, what: string) {
  if (r?.error) throw new ProviderError(`Rodin ${what}: ${r.error}${r.message ? ` (${r.message})` : ""}`);
  return r;
}

export const rodinProvider: AIProvider = {
  info,

  async submit(req, ctx) {
    const parts = rodinFields(req);
    const imgs: { dataUri: string; view: string }[] = req.kind === "imageTo3D" && req.imageDataUri ? [{ dataUri: req.imageDataUri, view: "front" }] : req.kind === "multiImageTo3D" ? req.images || [] : [];
    if (req.kind === "textTo3D" && !req.prompt?.trim()) throw new ProviderError("Enter a prompt first.");
    if (req.kind !== "textTo3D" && !imgs.length) throw new ProviderError("Add at least one image.");
    if (imgs.length > 5) throw new ProviderError("Rodin takes at most 5 images.");
    // Gen-2.5 uses the first image for materials: put the front view first.
    const ordered = [...imgs].sort((a, b) => (a.view === "front" ? -1 : b.view === "front" ? 1 : 0));
    ordered.forEach((im, i) => {
      const { mime, data, ext } = dataUriToBytes(im.dataUri);
      parts.push(["images", { filename: `${String(i).padStart(2, "0")}-${im.view}.${ext}`, contentType: mime, data }]);
    });
    if (req.negativePrompt?.trim()) ctx.log?.("Rodin has no negative prompt; ignored.");
    const r = check(await requestMultipart(ctx, "/api/v2/rodin", parts), "submit");
    if (!r.uuid || !r.jobs?.subscription_key) throw new ProviderError("Rodin accepted the request but returned no task id.");
    return { providerTaskId: r.uuid, stage: "rodin", data: { subscriptionKey: r.jobs.subscription_key } };
  },

  async poll(handle, _req, ctx): Promise<PollResult> {
    const r = check(await requestJson(ctx, "POST", "/api/v2/status", { subscription_key: handle.data?.subscriptionKey }), "status");
    const jobs: { status: string; queue_length?: number }[] = r.jobs || [];
    if (!jobs.length) return { state: "queued", progress: 0, message: "Rodin: waiting" };
    if (jobs.some((j) => j.status === "Failed")) return { state: "failed", progress: 0, message: r.message || "Rodin reported a failed job" };
    const done = jobs.filter((j) => j.status === "Done").length;
    if (done === jobs.length) return { state: "succeeded", progress: 100, message: "Rodin: done" };
    const q = jobs.find((j) => j.queue_length)?.queue_length;
    return { state: jobs.some((j) => j.status === "Generating") ? "running" : "queued", progress: Math.round((done / jobs.length) * 100), message: `Rodin: ${done}/${jobs.length} jobs done${q ? `, ${q} ahead in queue` : ""}` };
  },

  async fetchResult(handle, _req, ctx): Promise<JobResult> {
    const r = check(await requestJson(ctx, "POST", "/api/v2/download", { task_uuid: handle.providerTaskId }), "download");
    const list: { name: string; url: string }[] = r.list || [];
    const glb = list.find((f) => /\.glb$/i.test(f.name)) || list.find((f) => /\.glb(\?|$)/i.test(f.url));
    if (!glb) throw new ProviderError(`Rodin returned no GLB (files: ${list.map((f) => f.name).join(", ") || "none"}).`);
    const meta: Record<string, string> = { taskId: handle.providerTaskId };
    const thumb = list.find((f) => /\.(png|jpe?g|webp)$/i.test(f.name));
    if (thumb) meta.thumbnailUrl = thumb.url;
    return { files: [{ name: `rodin-${glb.name.replace(/[^\w.-]+/g, "_")}`, data: await download(ctx, glb.url) }], meta };
  },

  estimate(req) {
    return estimateRodin(req);
  },

  async testKey(ctx) {
    const r = check(await requestJson(ctx, "GET", "/api/v2/check_balance"), "balance");
    return `Key accepted by Rodin. Balance: ${r.balance} credits.`;
  },
};

/**
 * Rodin API credits from https://docs.hyper3d.ai (Gen-1/1.5 and Gen-2.5 pricing, checked 8 Dec 2026):
 * base generation 0.5 credits; Gen-2.5-Extreme-High +0.5. Direct credits are listed at $1.50 each
 * (subscription credits are cheaper); API access needs a Creator (Basic) or Business (Full) plan.
 */
export function estimateRodin(req: JobRequest): CostEstimate {
  const tier = String(opts(req).tier || "Gen-2.5-Low");
  let amount = 0.5;
  const breakdown = [`Generation (${tier}) 0.5`];
  if (tier === "Gen-2.5-Extreme-High") { amount += 0.5; breakdown.push("Extreme-High tier +0.5"); }
  const warnings: string[] = [];
  if (req.negativePrompt?.trim()) warnings.push("Rodin has no negative prompt; it will be ignored.");
  if (req.gen?.texture === false) warnings.push("Rodin always textures its output; the texture toggle is ignored.");
  return { amount, unit: "credits", usd: +(amount * 1.5).toFixed(2), breakdown, note: "≈ $1.50 per credit at the direct-credit price; less on a subscription.", warnings };
}
