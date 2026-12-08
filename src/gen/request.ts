// Pure: turns the Generate dialog state (or a prompt file) into a provider JobRequest.
import type { JobKind, JobRequest, ProviderInfo } from "../../shared/ai-types";
import type { GenSpec } from "../../shared/gen-spec";

export interface PreparedView { dataUri: string; view: string }

export interface BuiltRequest { kind: JobKind; req: JobRequest; label: string; problems: string[] }

/**
 * 0 views → text-to-3D, 1 view → image-to-3D, 2+ views → multi-view (if the provider supports it,
 * else image-to-3D with the front view). Problems are blocking errors to show the user.
 */
export function buildGenRequest(spec: GenSpec, views: PreparedView[], provider: ProviderInfo): BuiltRequest {
  const problems: string[] = [];
  const caps = provider.capabilities;
  const gen = { model: spec.model || undefined, pose: spec.pose, polycount: spec.polycount, texture: spec.texture, seed: spec.seed };
  const base: Partial<JobRequest> = { gen, options: { ...(spec.providerOptions || {}) } };
  if (spec.prompt?.trim()) base.prompt = spec.prompt.trim();
  if (spec.negativePrompt?.trim()) base.negativePrompt = spec.negativePrompt.trim();
  const name = spec.name?.trim() || spec.prompt?.trim().slice(0, 40) || "Generated model";
  const front = views.find((v) => v.view === "front") || views[0];
  let kind: JobKind;
  if (views.length === 0) {
    kind = "textTo3D";
    if (!caps.textTo3D) problems.push(`${provider.name} can't generate from text alone: add a reference image.`);
    if (!spec.prompt?.trim()) problems.push("Add a prompt or at least one reference image.");
  } else if (views.length === 1 || !caps.multiImageTo3D) {
    kind = "imageTo3D";
    if (!caps.imageTo3D) problems.push(`${provider.name} doesn't take images.`);
    if (views.length > 1) problems.push(`${provider.name} takes one image in RigForge; only the "${front.view}" view will be sent.`);
  } else {
    kind = "multiImageTo3D";
    const mv = provider.multiView;
    if (mv && views.length > mv.max) problems.push(`${provider.name} takes at most ${mv.max} views (you have ${views.length}). Remove some.`);
    if (mv && views.length < mv.min) problems.push(`${provider.name} needs at least ${mv.min} views.`);
    if (mv?.labels) {
      if (!views.some((v) => v.view === "front")) problems.push(`${provider.name} needs one view labelled "front".`);
      const usable = views.filter((v) => mv.labels!.includes(v.view));
      if (usable.length < mv.min) problems.push(`${provider.name} only uses views labelled ${mv.labels.join("/")}; label at least ${mv.min}.`);
    }
    const labels = views.map((v) => v.view);
    const dup = labels.find((l, i) => l !== "other" && labels.indexOf(l) !== i);
    if (dup) problems.push(`Two views are labelled "${dup}". Give each view its own label.`);
  }
  const req: JobRequest = { kind, ...base } as JobRequest;
  if (kind === "imageTo3D") req.imageDataUri = front.dataUri;
  if (kind === "multiImageTo3D") req.images = views.map((v) => ({ dataUri: v.dataUri, view: v.view }));
  const what = kind === "textTo3D" ? "Text" : kind === "imageTo3D" ? "Image" : `${views.length} views`;
  // Problems that only warn (single-image fallback) are prefixed so the UI can tell them apart.
  return { kind, req, label: `${provider.name}: ${name} (${what} → 3D)`, problems };
}

/** Problems that don't block sending (the request still makes sense). */
export const isWarning = (p: string) => p.includes("only the \"");
