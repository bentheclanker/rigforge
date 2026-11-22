import type { JobRequest, JobSnapshot } from "../../shared/ai-types";
import { AIProvider, FetchLike, JobHandle, ProviderContext, ProviderError } from "./provider";

export interface RunnerDeps {
  getProvider(id: string): AIProvider | undefined;
  getKeys(providerId: string): Record<string, string> | Promise<Record<string, string>>;
  getBaseUrl(providerId: string): string;
  fetch: FetchLike;
  onUpdate(job: JobSnapshot): void;
  onResult(job: JobSnapshot, files: { name: string; data: Uint8Array }[]): void;
  sleep?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  timeoutMs?: number;
}

let counter = 0;

/** Runs AI jobs in the main process: submit → poll with backoff → download → hand GLBs to the renderer. */
export class JobRunner {
  jobs = new Map<string, { snap: JobSnapshot; abort: AbortController; handle?: JobHandle; providerId: string }>();
  constructor(private deps: RunnerDeps) {}

  list(): JobSnapshot[] {
    return [...this.jobs.values()].map((j) => j.snap);
  }

  start(providerId: string, req: JobRequest, label: string): JobSnapshot {
    const id = `job-${Date.now()}-${++counter}`;
    const snap: JobSnapshot = { id, providerId, kind: req.kind, label, state: "queued", progress: 0, message: "Submitting…", createdAt: Date.now() };
    const abort = new AbortController();
    this.jobs.set(id, { snap, abort, providerId });
    this.deps.onUpdate({ ...snap });
    void this.run(id, req);
    return snap;
  }

  async cancel(id: string): Promise<void> {
    const j = this.jobs.get(id);
    if (!j) return;
    j.abort.abort();
    const p = this.deps.getProvider(j.providerId);
    if (p?.cancel && j.handle) {
      try {
        await p.cancel(j.handle, await this.ctx(j.providerId));
      } catch {
        /* best effort */
      }
    }
    this.update(id, { state: "canceled", message: "Canceled" });
  }

  private async ctx(providerId: string, signal?: AbortSignal): Promise<ProviderContext> {
    return { keys: await this.deps.getKeys(providerId), baseUrl: this.deps.getBaseUrl(providerId), fetch: this.deps.fetch, signal };
  }

  private update(id: string, patch: Partial<JobSnapshot>) {
    const j = this.jobs.get(id);
    if (!j) return;
    Object.assign(j.snap, patch);
    this.deps.onUpdate({ ...j.snap });
  }

  private async run(id: string, req: JobRequest) {
    const j = this.jobs.get(id)!;
    const provider = this.deps.getProvider(j.providerId);
    const sleep = this.deps.sleep || ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const base = this.deps.pollIntervalMs ?? 4000;
    const deadline = Date.now() + (this.deps.timeoutMs ?? 30 * 60 * 1000);
    try {
      if (!provider) throw new ProviderError(`Unknown provider ${j.providerId}`);
      const ctx = await this.ctx(j.providerId, j.abort.signal);
      let handle = await provider.submit(req, ctx);
      j.handle = handle;
      this.update(id, { state: "running", providerTaskId: handle.providerTaskId, message: "Submitted, waiting…" });
      let interval = base;
      for (;;) {
        if (j.abort.signal.aborted) return;
        if (Date.now() > deadline) throw new ProviderError("Timed out waiting for the provider (30 min).");
        await sleep(interval);
        if (j.abort.signal.aborted) return;
        let r;
        try {
          r = await provider.poll(handle, req, ctx);
        } catch (e) {
          if (e instanceof ProviderError && (e.status === 429 || (e.status && e.status >= 500))) {
            interval = Math.min(30000, Math.max(e.retryAfterMs || 0, interval * 2));
            this.update(id, { message: e.message });
            continue;
          }
          throw e;
        }
        interval = base;
        if (r.next) {
          handle = r.next;
          j.handle = handle;
          this.update(id, { providerTaskId: handle.providerTaskId });
        }
        this.update(id, { progress: Math.round(r.progress), message: r.message || "" });
        if (r.state === "failed" || r.state === "canceled") throw new ProviderError(r.message || `Task ${r.state}`);
        if (r.state === "succeeded" && !r.next) break;
      }
      this.update(id, { message: "Downloading result…", progress: 99 });
      const result = await provider.fetchResult(handle, req, ctx);
      this.update(id, { state: "succeeded", progress: 100, message: `Done: ${result.files.map((f) => f.name).join(", ")}`, meta: result.meta });
      this.deps.onResult({ ...j.snap }, result.files);
    } catch (e: any) {
      if (j.abort.signal.aborted) return;
      this.update(id, { state: "failed", message: e?.message || String(e), error: e?.message || String(e) });
    }
  }
}
