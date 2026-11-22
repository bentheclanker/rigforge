import type { JobFile, JobRequest, JobState, ProviderInfo } from "../../shared/ai-types";

/** Minimal fetch signature so tests can inject a mock. */
export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<any>;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

export interface ProviderContext {
  /** Decrypted secrets for this provider, keyed by KeyField id. Only lives in the main process. */
  keys: Record<string, string>;
  baseUrl: string;
  fetch: FetchLike;
  signal?: AbortSignal;
  log?: (msg: string) => void;
}

export interface JobHandle {
  providerTaskId: string;
  /** Provider-specific stage, e.g. Meshy text-to-3D "preview" then "refine". */
  stage: string;
  data?: Record<string, any>;
}

export interface PollResult {
  state: JobState;
  progress: number;
  message?: string;
  /** Set when the provider started a follow-up task (e.g. refine after preview). */
  next?: JobHandle;
}

export interface JobResult {
  files: JobFile[];
  meta?: Record<string, string>;
}

/**
 * Pluggable AI provider. To add a service, implement this interface in one file
 * and register it in registry.ts. Keys reach providers only through ctx.keys.
 */
export interface AIProvider {
  info: ProviderInfo;
  submit(req: JobRequest, ctx: ProviderContext): Promise<JobHandle>;
  poll(handle: JobHandle, req: JobRequest, ctx: ProviderContext): Promise<PollResult>;
  fetchResult(handle: JobHandle, req: JobRequest, ctx: ProviderContext): Promise<JobResult>;
  cancel?(handle: JobHandle, ctx: ProviderContext): Promise<void>;
  /** Cheap authenticated call used by the Settings "Test key" button. */
  testKey?(ctx: ProviderContext): Promise<string>;
}

export class ProviderError extends Error {
  constructor(message: string, public status?: number, public retryAfterMs?: number) {
    super(message);
  }
}

/** JSON request helper with auth, error mapping and 429 handling. */
export async function requestJson(ctx: ProviderContext, method: string, path: string, body?: unknown, auth = true): Promise<any> {
  const url = path.startsWith("http") ? path : ctx.baseUrl.replace(/\/+$/, "") + path;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (auth) {
    const key = ctx.keys.apiKey;
    if (!key) throw new ProviderError("No API key saved for this provider. Add one in Settings → API keys.");
    headers.Authorization = `Bearer ${key}`;
  }
  const res = await ctx.fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctx.signal });
  if (!res.ok) {
    let detail = "";
    try {
      const t = await res.text();
      try {
        const j = JSON.parse(t);
        detail = j.message || j.error || j.detail || t;
      } catch {
        detail = t;
      }
    } catch {
      /* ignore */
    }
    const ra = res.headers.get("retry-after");
    const retryAfterMs = ra ? (Number(ra) > 0 ? Number(ra) * 1000 : 5000) : undefined;
    const map: Record<number, string> = {
      400: "The provider rejected the request",
      401: "The API key was rejected (401). Check it in Settings",
      402: "Not enough credits on this account (402)",
      403: "This key is not allowed to use this feature (403)",
      404: "Task not found (404)",
      429: "Rate limited by the provider (429); will retry",
    };
    throw new ProviderError(`${map[res.status] || `HTTP ${res.status}`}${detail ? `: ${String(detail).slice(0, 300)}` : ""}`, res.status, retryAfterMs);
  }
  return res.json();
}

export async function download(ctx: ProviderContext, url: string): Promise<Uint8Array> {
  const res = await ctx.fetch(url, { method: "GET", signal: ctx.signal });
  if (!res.ok) throw new ProviderError(`Download failed (HTTP ${res.status}). Result links expire, so try the job again.`, res.status);
  return new Uint8Array(await res.arrayBuffer());
}

export function glbToDataUri(glb: Uint8Array): string {
  return "data:application/octet-stream;base64," + Buffer.from(glb).toString("base64");
}
