import type { CostEstimate, JobFile, JobRequest, JobState, ProviderInfo } from "../../shared/ai-types";

/** Minimal fetch signature so tests can inject a mock. */
export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string | Uint8Array; signal?: AbortSignal }) => Promise<{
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
  /** Cost shown before sending (paid providers). Pure: no network. */
  estimate?(req: JobRequest): CostEstimate;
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
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return send(ctx, method, path, body === undefined ? undefined : JSON.stringify(body), headers, auth);
}

/** multipart/form-data POST (Tripo uploads, Rodin generation). */
export async function requestMultipart(ctx: ProviderContext, path: string, parts: Part[], auth = true): Promise<any> {
  const { body, contentType } = buildMultipart(parts);
  return send(ctx, "POST", path, body, { "Content-Type": contentType }, auth);
}

function authHeaders(ctx: ProviderContext): Record<string, string> {
  const key = ctx.keys.apiKey;
  if (!key) throw new ProviderError("No API key saved for this provider. Add one in Settings → API keys.");
  return { Authorization: `Bearer ${key}` };
}

async function send(ctx: ProviderContext, method: string, path: string, body: string | Uint8Array | undefined, extra: Record<string, string>, auth: boolean): Promise<any> {
  const url = path.startsWith("http") ? path : ctx.baseUrl.replace(/\/+$/, "") + path;
  const headers: Record<string, string> = { Accept: "application/json", ...extra, ...(auth ? authHeaders(ctx) : {}) };
  const res = await ctx.fetch(url, { method, headers, body, signal: ctx.signal });
  if (!res.ok) {
    let detail = "";
    try {
      const t = await res.text();
      try {
        const j = JSON.parse(t);
        detail = j.message || j.error || j.detail || j.text || t;
        if (typeof detail === "object") detail = JSON.stringify(detail);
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

export type Part = [name: string, value: string | { filename: string; contentType: string; data: Uint8Array }];

/** Builds a multipart/form-data body (RFC 7578) as bytes, so FetchLike stays a plain string/bytes interface. */
export function buildMultipart(parts: Part[], boundary = `----RigForge${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`): { body: Uint8Array; contentType: string } {
  const enc = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const esc = (s: string) => s.replace(/"/g, "%22").replace(/\r|\n/g, " ");
  for (const [name, value] of parts) {
    if (typeof value === "string") {
      chunks.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${esc(name)}"\r\n\r\n${value}\r\n`));
    } else {
      chunks.push(enc.encode(`--${boundary}\r\nContent-Disposition: form-data; name="${esc(name)}"; filename="${esc(value.filename)}"\r\nContent-Type: ${value.contentType}\r\n\r\n`));
      chunks.push(value.data);
      chunks.push(enc.encode("\r\n"));
    }
  }
  chunks.push(enc.encode(`--${boundary}--\r\n`));
  const n = chunks.reduce((s, c) => s + c.length, 0);
  const body = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { body.set(c, o); o += c.length; }
  return { body, contentType: `multipart/form-data; boundary=${boundary}` };
}

/** Decodes a data: URI into bytes + MIME type. */
export function dataUriToBytes(uri: string): { mime: string; data: Uint8Array; ext: string } {
  const m = uri.match(/^data:([^;,]+)?(;base64)?,(.*)$/s);
  if (!m) throw new ProviderError("Image is not a data: URI.");
  const mime = m[1] || "application/octet-stream";
  const data = m[2] ? new Uint8Array(Buffer.from(m[3], "base64")) : new TextEncoder().encode(decodeURIComponent(m[3]));
  const ext = mime === "image/png" ? "png" : mime === "image/webp" ? "webp" : mime === "image/jpeg" ? "jpg" : "bin";
  return { mime, data, ext };
}

export async function download(ctx: ProviderContext, url: string): Promise<Uint8Array> {
  const res = await ctx.fetch(url, { method: "GET", signal: ctx.signal });
  if (!res.ok) throw new ProviderError(`Download failed (HTTP ${res.status}). Result links expire, so try the job again.`, res.status);
  return new Uint8Array(await res.arrayBuffer());
}

export function glbToDataUri(glb: Uint8Array): string {
  return "data:application/octet-stream;base64," + Buffer.from(glb).toString("base64");
}
