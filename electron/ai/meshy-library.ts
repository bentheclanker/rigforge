// "My Meshy models": lists the user's existing Meshy API tasks and downloads their models.
// Docs (checked 8 Dec 2026):
//   GET /openapi/v2/tasks?type=&page_num=&page_size=&sort_by=-created_at → { data: [task], has_more }
//     (every task type except Creative Lab, including tasks created on v1; output fields under task.output)
//   GET /openapi/v2/tasks/{id} → task (fresh signed URLs)
//   v1 fallback: GET /openapi/v1/{image-to-3d|multi-image-to-3d|remesh|retexture}, GET /openapi/v2/text-to-3d
//     → bare arrays of tasks with model_urls at the top level.
// Only tasks made through the API are listed: models made on the meshy.ai website (Workspace) are not
// (Meshy: "the API and the Workspace have separate asset lifecycles"). API tasks are deleted after the
// plan's retention period (Pro/Premium/Ultra 3 days, Studio 14 days, Enterprise kept).
import type { MeshyFormat, MeshyListPage, MeshyListType, MeshyModelItem } from "../../shared/meshy-library-types";
import { ProviderContext, ProviderError, requestJson } from "./provider";

const FORMATS: MeshyFormat[] = ["glb", "fbx", "obj", "usdz", "stl"];
const V1_PATHS: Record<string, string> = {
  "text-to-3d": "/openapi/v2/text-to-3d",
  "image-to-3d": "/openapi/v1/image-to-3d",
  "multi-image-to-3d": "/openapi/v1/multi-image-to-3d",
  remesh: "/openapi/v1/remesh",
  retexture: "/openapi/v1/retexture",
};

/** Model URLs of a task (v2 `output` or v1 top level), by format. Rig/animation results map to glb/fbx. */
export function modelUrls(task: any): Partial<Record<MeshyFormat, string>> {
  const o = task?.output ?? task?.result ?? task ?? {};
  const urls: Partial<Record<MeshyFormat, string>> = {};
  const mu = o.model_urls || task?.model_urls || {};
  for (const f of FORMATS) if (typeof mu[f] === "string" && mu[f]) urls[f] = mu[f];
  const rg = o.rigged_character_glb_url, rf = o.rigged_character_fbx_url;
  if (rg && !urls.glb) urls.glb = rg;
  if (rf && !urls.fbx) urls.fbx = rf;
  const ag = o.animation_glb_url, af = o.animation_fbx_url;
  if (ag && !urls.glb) urls.glb = ag;
  if (af && !urls.fbx) urls.fbx = af;
  return urls;
}

/** Normalises a v1 or v2 task into a list item. */
export function normaliseTask(t: any, fallbackType = ""): MeshyModelItem {
  const input = t.input || {};
  const type = String(t.type || fallbackType || "unknown");
  const name = String(t.prompt || input.prompt || t.texture_prompt || input.texture_prompt || t.name || input.name || "").trim()
    || (type.startsWith("rig") ? "Rigged character" : type === "animate" ? "Animation" : `${type} ${String(t.id).slice(0, 8)}`);
  const out = t.output ?? t;
  const urls = modelUrls(t);
  return {
    id: String(t.id),
    type,
    status: String(t.status || "UNKNOWN"),
    progress: Number(t.progress ?? 0),
    name,
    createdAt: Number(t.created_at || 0),
    expiresAt: t.expires_at ? Number(t.expires_at) : null,
    thumbnailUrl: out?.thumbnail_url || t.thumbnail_url || undefined,
    formats: FORMATS.filter((f) => urls[f]),
    isRig: type === "rig" || type === "rigging",
    credits: t.consumed_credits ?? null,
  };
}

export function preferredFormat(formats: MeshyFormat[], wanted?: MeshyFormat): MeshyFormat | null {
  if (wanted && formats.includes(wanted)) return wanted;
  for (const f of ["glb", "fbx", "obj"] as MeshyFormat[]) if (formats.includes(f)) return f;
  return null;
}

/** One page of the user's Meshy tasks (newest first). v2 tasks route, falling back to v1 per-type lists. */
export async function listMeshyModels(ctx: ProviderContext, opts: { type?: MeshyListType; page?: number; pageSize?: number } = {}): Promise<MeshyListPage> {
  const page = Math.max(1, Math.min(255, opts.page || 1));
  const pageSize = Math.max(1, Math.min(100, opts.pageSize || 24));
  const type = opts.type && opts.type !== "all" ? opts.type : "";
  const q = new URLSearchParams({ page_num: String(page), page_size: String(pageSize), sort_by: "-created_at" });
  if (type) q.set("type", type);
  try {
    const r = await requestJson(ctx, "GET", `/openapi/v2/tasks?${q}`);
    const data: any[] = Array.isArray(r?.data) ? r.data : Array.isArray(r) ? r : [];
    return { items: data.map((t) => normaliseTask(t)), hasMore: !!r?.has_more, page, api: "v2" };
  } catch (e: any) {
    // Only fall back when the v2 route itself is missing (older base URL / proxy); auth errors are real.
    if (!(e instanceof ProviderError) || (e.status !== 404 && e.status !== 405)) throw e;
  }
  const types = type ? [type] : Object.keys(V1_PATHS);
  const all: MeshyModelItem[] = [];
  let hasMore = false;
  for (const t of types) {
    const path = V1_PATHS[t];
    if (!path) continue; // rig/animate have no v1 list endpoint
    const r = await requestJson(ctx, "GET", `${path}?${q}`.replace(/&type=[^&]*/, ""));
    const arr: any[] = Array.isArray(r) ? r : Array.isArray(r?.data) ? r.data : [];
    if (arr.length >= pageSize) hasMore = true;
    all.push(...arr.map((x) => normaliseTask(x, t)));
  }
  all.sort((a, b) => b.createdAt - a.createdAt);
  return { items: all, hasMore, page, api: "v1" };
}

/** Fetches one task fresh (new signed URLs). v2 first, then the v1 per-type route. */
export async function getMeshyTask(ctx: ProviderContext, id: string, type?: string): Promise<any> {
  try {
    return await requestJson(ctx, "GET", `/openapi/v2/tasks/${encodeURIComponent(id)}`);
  } catch (e: any) {
    const base = type?.startsWith("text-to-3d") ? "text-to-3d" : type;
    const path = base && V1_PATHS[base];
    if (!path || !(e instanceof ProviderError) || (e.status !== 404 && e.status !== 405)) throw e;
    return requestJson(ctx, "GET", `${path}/${encodeURIComponent(id)}`);
  }
}

/**
 * Downloads a task's model. Signed URLs expire, so the task is always re-fetched first for fresh URLs;
 * if the download still fails with 403/404 the task has passed Meshy's retention and is gone.
 */
export async function downloadMeshyModel(ctx: ProviderContext, id: string, type: string, wanted?: MeshyFormat): Promise<{ name: string; data: Uint8Array; format: MeshyFormat; item: MeshyModelItem }> {
  const task = await getMeshyTask(ctx, id, type);
  const item = normaliseTask(task, type);
  if (item.status !== "SUCCEEDED") throw new ProviderError(`This Meshy task is ${item.status.toLowerCase()}; only finished tasks can be imported.`);
  const fmt = preferredFormat(item.formats, wanted);
  if (!fmt) throw new ProviderError("This Meshy task has no GLB, FBX or OBJ model to import.");
  const url = modelUrls(task)[fmt]!;
  const res = await ctx.fetch(url, { method: "GET", signal: ctx.signal });
  if (!res.ok) {
    if (res.status === 403 || res.status === 404) throw new ProviderError("Meshy no longer has this model's files (its retention period has passed). Generate it again, or download it from meshy.ai and import it with Ctrl+I.", res.status);
    throw new ProviderError(`Download failed (HTTP ${res.status}).`, res.status);
  }
  const safe = item.name.replace(/[^\w.-]+/g, "_").slice(0, 40) || id.slice(0, 8);
  return { name: `meshy-${safe}.${fmt}`, data: new Uint8Array(await res.arrayBuffer()), format: fmt, item };
}

/** Thumbnail as a data: URI (the renderer's CSP blocks remote images). Only for the Meshy asset host or the configured base URL. */
export async function fetchMeshyThumbnail(ctx: ProviderContext, url: string): Promise<string | null> {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  const base = new URL(ctx.baseUrl);
  const ok = (u.protocol === "https:" && (u.hostname === "assets.meshy.ai" || u.hostname.endsWith(".meshy.ai"))) || u.host === base.host;
  if (!ok) return null;
  try {
    const res = await ctx.fetch(url, { method: "GET", signal: ctx.signal });
    if (!res.ok) return null;
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > 4 * 1024 * 1024) return null;
    const mime = res.headers.get("content-type")?.split(";")[0] || "image/png";
    if (!mime.startsWith("image/")) return null;
    return `data:${mime};base64,${Buffer.from(buf).toString("base64")}`;
  } catch {
    return null;
  }
}
