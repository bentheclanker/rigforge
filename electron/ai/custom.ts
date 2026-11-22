import type { JobRequest, ProviderInfo } from "../../shared/ai-types";
import { AIProvider, ProviderContext, ProviderError, download, requestJson } from "./provider";

/**
 * "Custom endpoint" provider for any async HTTP 3D service.
 * The user configures templates in Settings; {{prompt}}, {{image}} and {{taskId}} are substituted.
 */
export interface CustomConfig {
  submitPath: string;          // e.g. /v1/generate
  bodyTemplate: string;        // JSON with {{prompt}} / {{image}}
  taskIdPath: string;          // dot path in submit response, e.g. data.task_id
  pollPath: string;            // e.g. /v1/tasks/{{taskId}}
  statusPath: string;          // e.g. data.status
  successValues: string;       // comma list, e.g. success,SUCCEEDED,done
  failValues: string;          // comma list
  progressPath: string;        // optional, e.g. data.progress
  resultUrlPath: string;       // e.g. data.output.model_url
  authHeader: string;          // e.g. Authorization
  authPrefix: string;          // e.g. "Bearer "
}

export const defaultCustomConfig: CustomConfig = {
  submitPath: "/v1/generate",
  bodyTemplate: '{"prompt": "{{prompt}}", "image": "{{image}}"}',
  taskIdPath: "task_id",
  pollPath: "/v1/tasks/{{taskId}}",
  statusPath: "status",
  successValues: "success,succeeded,SUCCEEDED,done,Done",
  failValues: "failed,FAILED,error,canceled",
  progressPath: "progress",
  resultUrlPath: "model_url",
  authHeader: "Authorization",
  authPrefix: "Bearer ",
};

export function getPath(obj: any, path: string): any {
  if (!path) return undefined;
  return path.split(".").reduce((o, k) => (o == null ? undefined : o[/^\d+$/.test(k) ? Number(k) : k]), obj);
}

function fill(t: string, vars: Record<string, string>): string {
  return t.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"'));
}

const info: ProviderInfo = {
  id: "custom",
  name: "Custom endpoint",
  website: "",
  keyHelp: "Any service that takes a JSON request, returns a task id, and gives a GLB link when the task finishes. Configure the templates below.",
  defaultBaseUrl: "https://example.com",
  capabilities: { textTo3D: true, imageTo3D: true },
  keyFields: [{ id: "apiKey", label: "API key", secret: true }],
  options: [],
};

export function makeCustomProvider(getConfig: () => CustomConfig): AIProvider {
  const withAuth = (ctx: ProviderContext): ProviderContext => {
    const cfg = getConfig();
    if (cfg.authHeader.toLowerCase() === "authorization" && cfg.authPrefix === "Bearer ") return ctx;
    // Non-standard auth header: wrap fetch.
    return {
      ...ctx,
      keys: { ...ctx.keys, apiKey: ctx.keys.apiKey || "-" },
      fetch: (url, init) => {
        const headers = { ...(init?.headers || {}) };
        delete headers.Authorization;
        if (ctx.keys.apiKey) headers[cfg.authHeader] = cfg.authPrefix + ctx.keys.apiKey;
        return ctx.fetch(url, { ...init, headers });
      },
    };
  };
  return {
    info,
    async submit(req: JobRequest, ctx) {
      const cfg = getConfig();
      let body: unknown;
      try {
        body = JSON.parse(fill(cfg.bodyTemplate, { prompt: req.prompt || "", image: req.imageDataUri || "" }));
      } catch {
        throw new ProviderError("The custom body template is not valid JSON.");
      }
      const r = await requestJson(withAuth(ctx), "POST", cfg.submitPath, body);
      const id = getPath(r, cfg.taskIdPath);
      if (!id) throw new ProviderError(`No task id at "${cfg.taskIdPath}" in the response.`);
      return { providerTaskId: String(id), stage: "custom" };
    },
    async poll(handle, _req, ctx) {
      const cfg = getConfig();
      const r = await requestJson(withAuth(ctx), "GET", fill(cfg.pollPath, { taskId: handle.providerTaskId }));
      const status = String(getPath(r, cfg.statusPath) ?? "");
      const ok = cfg.successValues.split(",").map((s) => s.trim());
      const bad = cfg.failValues.split(",").map((s) => s.trim());
      const progress = Number(getPath(r, cfg.progressPath) ?? 0) || 0;
      if (ok.includes(status)) return { state: "succeeded", progress: 100, message: status };
      if (bad.includes(status)) return { state: "failed", progress, message: `Service reported "${status}"` };
      return { state: "running", progress, message: status || "running" };
    },
    async fetchResult(handle, _req, ctx) {
      const cfg = getConfig();
      const r = await requestJson(withAuth(ctx), "GET", fill(cfg.pollPath, { taskId: handle.providerTaskId }));
      const url = getPath(r, cfg.resultUrlPath);
      if (!url) throw new ProviderError(`No model link at "${cfg.resultUrlPath}".`);
      return { files: [{ name: "custom.glb", data: await download(ctx, String(url)) }] };
    },
  };
}
