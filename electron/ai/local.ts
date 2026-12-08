import type { CostEstimate, JobRequest, ProviderInfo } from "../../shared/ai-types";
import { AIProvider, JobResult, PollResult, ProviderContext, ProviderError, dataUriToBytes, requestJson } from "./provider";

// Local GPU generation through a server the user runs (RigForge bundles no weights and no Python).
// Protocol = Hunyuan3D-2's api_server.py (https://github.com/Tencent-Hunyuan/Hunyuan3D-2):
//   POST /send   { image: <base64>, texture, face_count, seed, octree_resolution, num_inference_steps, type: "glb" } → { uid }
//   GET  /status/{uid} → { status: "processing" } | { status: "completed", model_base64 }
// RigForge's TRELLIS adapter (tools/local-gen/trellis_server.py) speaks the same protocol plus:
//   images: [{ image, view }] (multi-view), text / negative_text (text-to-3D with TRELLIS-text),
//   { status: "error", message }, and GET /health → { ok, server, capabilities }.

const info: ProviderInfo = {
  id: "local",
  name: "Local GPU (TRELLIS / Hunyuan3D-2)",
  website: "https://github.com/microsoft/TRELLIS",
  keyHelp: "No key: start a local server on your own GPU (see README → Local generation), then set its URL here and press Test connection.",
  defaultBaseUrl: "http://127.0.0.1:8081",
  capabilities: { textTo3D: true, imageTo3D: true, multiImageTo3D: true },
  paid: false,
  multiView: { max: 4, min: 1 },
  keyFields: [],
  options: [
    {
      id: "server", label: "Server", type: "select", default: "trellis", kinds: ["textTo3D", "imageTo3D", "multiImageTo3D"],
      options: [
        { value: "trellis", label: "RigForge TRELLIS adapter (MIT)" },
        { value: "hunyuan3d", label: "Hunyuan3D-2 api_server.py" },
      ],
    },
    { id: "texture", label: "Texture", type: "boolean", default: true, kinds: ["textTo3D", "imageTo3D", "multiImageTo3D"] },
    { id: "face_count", label: "Face count", type: "number", default: 40000, kinds: ["textTo3D", "imageTo3D", "multiImageTo3D"] },
    { id: "steps", label: "Inference steps (0 = server default)", type: "number", default: 0, kinds: ["textTo3D", "imageTo3D", "multiImageTo3D"] },
  ],
};

function opts(req: JobRequest) {
  const o: Record<string, string | number | boolean> = { ...(req.options || {}) };
  const g = req.gen || {};
  if (g.texture !== undefined) o.texture = g.texture;
  if (g.polycount) o.face_count = g.polycount;
  return o;
}

const b64 = (dataUri: string) => Buffer.from(dataUriToBytes(dataUri).data).toString("base64");

/** Request body for /send. Exported for tests. */
export function localBody(req: JobRequest): { body: Record<string, unknown>; warnings: string[] } {
  const o = opts(req);
  const server = String(o.server || "trellis");
  const warnings: string[] = [];
  const body: Record<string, unknown> = { texture: o.texture !== false, face_count: Number(o.face_count || 40000), type: "glb" };
  if (req.gen?.seed !== undefined) body.seed = req.gen.seed;
  if (Number(o.steps) > 0) body.num_inference_steps = Number(o.steps);
  if (req.kind === "textTo3D") {
    if (server === "hunyuan3d") throw new ProviderError("Hunyuan3D-2's api_server has no text-to-3D (its text-to-image stage is disabled). Use an image, or the TRELLIS adapter with a TRELLIS-text model.");
    if (!req.prompt?.trim()) throw new ProviderError("Enter a prompt first.");
    body.text = req.prompt.trim();
    if (req.negativePrompt?.trim()) body.negative_text = req.negativePrompt.trim();
  } else if (req.kind === "imageTo3D") {
    if (!req.imageDataUri) throw new ProviderError("Choose an image first.");
    body.image = b64(req.imageDataUri);
  } else if (req.kind === "multiImageTo3D") {
    const imgs = [...(req.images || [])].sort((a, b) => (a.view === "front" ? -1 : b.view === "front" ? 1 : 0));
    if (!imgs.length) throw new ProviderError("Add at least one view.");
    body.image = b64(imgs[0].dataUri);
    if (server === "hunyuan3d") {
      if (imgs.length > 1) warnings.push(`Hunyuan3D-2's api_server takes one image; sending only the "${imgs[0].view}" view.`);
    } else body.images = imgs.map((i) => ({ image: b64(i.dataUri), view: i.view }));
  } else throw new ProviderError(`The local server does not support ${req.kind}.`);
  if (req.gen?.pose && req.gen.pose !== "none") warnings.push("Local models have no pose control; the pose follows your images.");
  return { body, warnings };
}

export const localProvider: AIProvider = {
  info,

  async submit(req, ctx) {
    const { body, warnings } = localBody(req);
    for (const w of warnings) ctx.log?.(w);
    let r: any;
    try {
      r = await requestJson(ctx, "POST", "/send", body, false);
    } catch (e: any) {
      throw new ProviderError(connectionHint(ctx, e));
    }
    if (!r?.uid) throw new ProviderError(`The local server answered without a job id: ${JSON.stringify(r).slice(0, 200)}`);
    return { providerTaskId: String(r.uid), stage: "local", data: { startedAt: Date.now(), server: String(opts(req).server || "trellis") } };
  },

  async poll(handle, _req, ctx): Promise<PollResult> {
    const r = await requestJson(ctx, "GET", `/status/${encodeURIComponent(handle.providerTaskId)}`, undefined, false);
    if (r.status === "completed") {
      if (!r.model_base64) throw new ProviderError("The local server said completed but sent no model.");
      handle.data = { ...handle.data, model: r.model_base64 };
      return { state: "succeeded", progress: 100, message: "Local: done" };
    }
    if (r.status === "error" || r.status === "failed") return { state: "failed", progress: 0, message: r.message || "The local server reported an error" };
    const mins = (Date.now() - Number(handle.data?.startedAt || Date.now())) / 60000;
    const hint = handle.data?.server === "hunyuan3d" && mins > 10 ? " (Hunyuan3D-2 doesn't report errors: check its console)" : "";
    return { state: "running", progress: Math.min(95, Math.round(mins * 20)), message: `Local GPU: ${r.status || "processing"}, ${mins.toFixed(1)} min${hint}` };
  },

  async fetchResult(handle, _req, ctx): Promise<JobResult> {
    let model = handle.data?.model as string | undefined;
    if (!model) {
      const r = await requestJson(ctx, "GET", `/status/${encodeURIComponent(handle.providerTaskId)}`, undefined, false);
      model = r.model_base64;
    }
    if (!model) throw new ProviderError("No model from the local server.");
    return { files: [{ name: "local-gpu.glb", data: new Uint8Array(Buffer.from(model, "base64")) }], meta: { taskId: handle.providerTaskId } };
  },

  estimate(req): CostEstimate {
    let warnings: string[] = [];
    try { warnings = localBody(req).warnings; } catch (e: any) { warnings = [e.message]; }
    return { amount: 0, unit: "free", breakdown: ["Runs on your own GPU"], note: "Free: no credits; uses your GPU and electricity.", warnings };
  },

  /** "Test connection": the adapter's /health, else Hunyuan3D-2's /status for a dummy id (answers {status: processing}). */
  async testKey(ctx) {
    try {
      const h = await requestJson(ctx, "GET", "/health", undefined, false);
      if (h?.ok) return `Connected to ${h.server || "local server"}${h.capabilities ? ` (${h.capabilities.join(", ")})` : ""}.`;
    } catch {
      /* not the adapter; try Hunyuan3D-2 */
    }
    try {
      const r = await requestJson(ctx, "GET", "/status/rigforge-connection-test", undefined, false);
      if (r && typeof r.status === "string") return "Connected (Hunyuan3D-2 api_server protocol).";
    } catch (e: any) {
      throw new ProviderError(connectionHint(ctx, e));
    }
    throw new ProviderError(`Something answered at ${ctx.baseUrl}, but it doesn't speak the Hunyuan3D-2 / RigForge local protocol.`);
  },
};

function connectionHint(ctx: ProviderContext, e: any): string {
  const msg = String(e?.message || e);
  if (e instanceof ProviderError && e.status) return `Local server error: ${msg}`;
  return `Can't reach the local server at ${ctx.baseUrl} (${msg}). Is it running? See README → Local generation.`;
}
