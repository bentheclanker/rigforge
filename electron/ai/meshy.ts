import type { JobRequest, ProviderInfo } from "../../shared/ai-types";
import { AIProvider, JobHandle, JobResult, PollResult, ProviderContext, ProviderError, download, glbToDataUri, requestJson } from "./provider";

// Meshy API — https://docs.meshy.ai
// text-to-3d:  POST/GET /openapi/v2/text-to-3d   (preview, then optional refine for textures)
// image-to-3d: POST/GET /openapi/v1/image-to-3d
// rigging:     POST/GET /openapi/v1/rigging
// animations:  POST/GET /openapi/v1/animations, GET /openapi/v1/animations/library

const info: ProviderInfo = {
  id: "meshy",
  name: "Meshy",
  website: "https://www.meshy.ai",
  keyHelp: "Create a key at meshy.ai → Settings → API keys. API access needs a paid Meshy plan (Pro or higher).",
  defaultBaseUrl: "https://api.meshy.ai",
  capabilities: { textTo3D: true, imageTo3D: true, autoRig: true, animate: true },
  keyFields: [{ id: "apiKey", label: "API key", secret: true, help: "Starts with msy_" }],
  options: [
    {
      id: "ai_model", label: "Model", type: "select", default: "meshy-7.1", kinds: ["textTo3D", "imageTo3D"],
      options: [
        { value: "meshy-7.1", label: "Meshy 7.1 (best, 20 credits)" },
        { value: "meshy-6", label: "Meshy 6 (20 credits)" },
        { value: "meshy-6-lite", label: "Meshy 6 Lite (5 credits)" },
      ],
    },
    { id: "texture", label: "Texture the model", type: "boolean", default: true, kinds: ["textTo3D", "imageTo3D"], help: "Text-to-3D adds a 10-credit refine step" },
    { id: "enable_pbr", label: "PBR maps", type: "boolean", default: true, kinds: ["textTo3D", "imageTo3D"] },
    {
      id: "pose_mode", label: "Character pose", type: "select", default: "a-pose", kinds: ["textTo3D", "imageTo3D"],
      options: [
        { value: "", label: "None" },
        { value: "a-pose", label: "A-pose (best for rigging)" },
        { value: "t-pose", label: "T-pose" },
      ],
    },
    { id: "target_polycount", label: "Target polycount (0 = default)", type: "number", default: 0, kinds: ["textTo3D", "imageTo3D"] },
  ],
};

function statusToState(s: string): PollResult["state"] {
  switch (s) {
    case "SUCCEEDED": return "succeeded";
    case "FAILED": return "failed";
    case "CANCELED": return "canceled";
    case "IN_PROGRESS": return "running";
    default: return "queued";
  }
}

function genOptions(req: JobRequest): Record<string, unknown> {
  const o = req.options || {};
  const body: Record<string, unknown> = { ai_model: o.ai_model || "meshy-7.1", target_formats: ["glb"] };
  if (o.pose_mode) body.pose_mode = o.pose_mode;
  const pc = Number(o.target_polycount || 0);
  if (pc > 0) {
    body.should_remesh = true;
    body.target_polycount = pc;
  }
  return body;
}

const PATHS: Record<string, string> = {
  preview: "/openapi/v2/text-to-3d",
  refine: "/openapi/v2/text-to-3d",
  image: "/openapi/v1/image-to-3d",
  rig: "/openapi/v1/rigging",
  animate: "/openapi/v1/animations",
};

export const meshyProvider: AIProvider = {
  info,

  async submit(req, ctx) {
    switch (req.kind) {
      case "textTo3D": {
        if (!req.prompt?.trim()) throw new ProviderError("Enter a prompt first.");
        if (req.prompt.length > 800) throw new ProviderError("Meshy prompts are limited to 800 characters.");
        const r = await requestJson(ctx, "POST", PATHS.preview, { mode: "preview", prompt: req.prompt, ...genOptions(req) });
        return { providerTaskId: r.result, stage: "preview" };
      }
      case "imageTo3D": {
        if (!req.imageDataUri) throw new ProviderError("Choose an image first.");
        const o = req.options || {};
        const body = { image_url: req.imageDataUri, ...genOptions(req), should_texture: o.texture !== false, enable_pbr: o.texture !== false && o.enable_pbr !== false };
        const r = await requestJson(ctx, "POST", PATHS.image, body);
        return { providerTaskId: r.result, stage: "image" };
      }
      case "autoRig": {
        if (!req.modelGlb) throw new ProviderError("Select a mesh to rig.");
        if (req.modelGlb.byteLength > 100 * 1024 * 1024) throw new ProviderError("Meshy accepts GLB uploads up to 100 MB. Decimate the mesh first.");
        const body: Record<string, unknown> = { model_url: glbToDataUri(req.modelGlb), animation_type: "biped" };
        if (req.heightMeters && req.heightMeters > 0) body.height_meters = req.heightMeters;
        const r = await requestJson(ctx, "POST", PATHS.rig, body);
        return { providerTaskId: r.result, stage: "rig" };
      }
      case "animate": {
        if (!req.rigTaskId) throw new ProviderError("Run Meshy auto-rig first; animations need its rig task id.");
        const ids = req.actionIds || [];
        if (!ids.length) throw new ProviderError("Pick at least one animation.");
        if (ids.length > 10) throw new ProviderError("Meshy applies at most 10 animations per request.");
        const body = ids.length === 1 ? { rig_task_id: req.rigTaskId, action_id: ids[0] } : { rig_task_id: req.rigTaskId, action_ids: ids };
        const r = await requestJson(ctx, "POST", PATHS.animate, body);
        return { providerTaskId: r.result, stage: "animate" };
      }
    }
    throw new ProviderError(`Meshy does not support ${req.kind}`);
  },

  async poll(handle, req, ctx) {
    const t = await requestJson(ctx, "GET", `${PATHS[handle.stage]}/${handle.providerTaskId}`);
    const state = statusToState(t.status);
    const stageLabel: Record<string, string> = { preview: "Shape", refine: "Texture", image: "Model", rig: "Rigging", animate: "Animation" };
    let progress = Number(t.progress || 0);
    if (req.kind === "textTo3D" && req.options?.texture !== false) progress = handle.stage === "preview" ? progress * 0.5 : 50 + progress * 0.5;
    const queued = t.status === "PENDING" && t.preceding_tasks ? ` (${t.preceding_tasks} ahead in queue)` : "";
    if (state === "failed") return { state, progress, message: t.task_error?.message || "Meshy reported the task failed" };
    if (state === "succeeded" && handle.stage === "preview" && req.options?.texture !== false) {
      const o = req.options || {};
      const r = await requestJson(ctx, "POST", PATHS.refine, { mode: "refine", preview_task_id: handle.providerTaskId, enable_pbr: o.enable_pbr !== false, target_formats: ["glb"] });
      return { state: "running", progress: 50, message: "Shape done, texturing…", next: { providerTaskId: r.result, stage: "refine", data: { previewId: handle.providerTaskId } } };
    }
    return { state, progress, message: `${stageLabel[handle.stage]}: ${t.status}${queued}` };
  },

  async fetchResult(handle, _req, ctx): Promise<JobResult> {
    const t = await requestJson(ctx, "GET", `${PATHS[handle.stage]}/${handle.providerTaskId}`);
    if (handle.stage === "rig") {
      const res = t.result || {};
      if (!res.rigged_character_glb_url) throw new ProviderError("Meshy finished but returned no rigged GLB.");
      const files = [{ name: "meshy-rigged.glb", data: await download(ctx, res.rigged_character_glb_url) }];
      const anims = res.basic_animations || {};
      if (anims.walking_glb_url) files.push({ name: "meshy-walking.glb", data: await download(ctx, anims.walking_glb_url) });
      if (anims.running_glb_url) files.push({ name: "meshy-running.glb", data: await download(ctx, anims.running_glb_url) });
      return { files, meta: { rigTaskId: handle.providerTaskId } };
    }
    if (handle.stage === "animate") {
      const url = t.result?.animation_glb_url;
      if (!url) throw new ProviderError("Meshy finished but returned no animation GLB.");
      return { files: [{ name: "meshy-animation.glb", data: await download(ctx, url) }] };
    }
    const url = t.model_urls?.glb;
    if (!url) throw new ProviderError("Meshy finished but returned no GLB link.");
    return { files: [{ name: `meshy-${handle.stage}.glb`, data: await download(ctx, url) }], meta: { taskId: handle.providerTaskId } };
  },

  async cancel(handle, ctx) {
    // Meshy refuses to delete IN_PROGRESS tasks (409); we simply stop polling in that case.
    try {
      await requestJson(ctx, "DELETE", `${PATHS[handle.stage]}/${handle.providerTaskId}`);
    } catch (e) {
      if (!(e instanceof ProviderError && e.status === 409)) throw e;
    }
  },

  async testKey(ctx) {
    await requestJson(ctx, "GET", "/openapi/v2/text-to-3d?page_size=1");
    return "Key accepted by Meshy.";
  },
};

export interface MeshyAnimation { action_id: number; name: string; category: string; preview_url?: string }

export async function listMeshyAnimations(ctx: ProviderContext, search?: string): Promise<MeshyAnimation[]> {
  const q = search ? `?search=${encodeURIComponent(search)}` : "";
  const list = await requestJson(ctx, "GET", `/openapi/v1/animations/library${q}`);
  return (Array.isArray(list) ? list : []).filter((a: any) => !a.rig_type || a.rig_type === "biped");
}

export type { JobHandle };
