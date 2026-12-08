// One-click installer for the local AI rigger. Everything goes into the user's folder
// (%LOCALAPPDATA%\RigForge\local-ai on Windows); nothing is bundled in RigForge's installer.
// Steps are idempotent so "Repair" just runs them again (re-verifying downloads by SHA-256).
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { InstallStepInfo, LocalRigManifest, RigPlan } from "../../shared/local-rig-types";
import { MODELS, ModelSource, PYTHON_VERSION, TORCHVISION_VERSION, UV, codeUrl, hfUrl } from "./catalog";

export const MARKER = ".rigforge-local-ai";

export interface RunResult { code: number; output: string }
export interface InstallerDeps {
  fetch: (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; headers: { get(n: string): string | null }; body: any; arrayBuffer(): Promise<ArrayBuffer> }>;
  run: (cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string>; signal?: AbortSignal; onLine?: (l: string) => void }) => Promise<RunResult>;
  platform: NodeJS.Platform;
  /** Folder holding rigforge_rig_server.py (app resources). */
  bridgeDir: string;
  rigforgeVersion: string;
  /** Override for tests: where uv/hf/codeload URLs point. */
  urls?: { uv?: (file: string) => string; hf?: (m: ModelSource, f: { path: string }) => string; code?: (m: ModelSource) => string };
  /** Override expected hashes (tests serve small fake files). */
  sha256?: (url: string) => string | undefined;
}

export interface InstallerHooks {
  onSteps?: (steps: InstallStepInfo[]) => void;
  onLog?: (line: string) => void;
  signal?: AbortSignal;
}

export function envPython(dir: string, platform: NodeJS.Platform) {
  return platform === "win32" ? path.join(dir, "env", "Scripts", "python.exe") : path.join(dir, "env", "bin", "python");
}
export function uvExe(dir: string, platform: NodeJS.Platform) {
  const a = UV.assets[platform === "win32" ? "win32" : "linux"];
  return path.join(dir, "uv", a.exe.replace(/\//g, path.sep));
}
export const manifestPath = (dir: string) => path.join(dir, "manifest.json");

export function readManifest(dir: string): LocalRigManifest | null {
  try {
    const m = JSON.parse(fs.readFileSync(manifestPath(dir), "utf8"));
    return m && m.version === 1 ? m : null;
  } catch {
    return null;
  }
}

export function planSteps(plan: RigPlan): InstallStepInfo[] {
  const s: InstallStepInfo[] = [
    { id: "uv", label: "Download uv (portable Python manager)", status: "pending" },
    { id: "python", label: `Install Python ${PYTHON_VERSION} + virtual environment`, status: "pending" },
    { id: "torch", label: `Install PyTorch ${plan.torch.version} (${plan.torch.build})`, status: "pending" },
    { id: "deps", label: "Install model dependencies (spconv, torch-scatter/cluster, bpy…)", status: "pending" },
  ];
  for (const m of plan.models) {
    const src = MODELS[m.id];
    s.push({ id: `code-${m.id}`, label: `Download ${src.id === "unirig" ? "UniRig" : "SkinTokens"} code (${src.codeCommit.slice(0, 7)})`, status: "pending" });
    s.push({ id: `weights-${m.id}`, label: `Download ${src.id === "unirig" ? "UniRig" : "SkinTokens"} weights (${(m.downloadMiB / 1024).toFixed(1)} GB, SHA-256 checked)`, status: "pending" });
  }
  s.push({ id: "selftest", label: plan.device === "cuda" ? `Self-test on ${plan.gpu?.name} (${plan.precision})` : "Self-test (CPU)", status: "pending" });
  s.push({ id: "cleanup", label: "Remove download cache", status: "pending" });
  return s;
}

export class InstallError extends Error {
  constructor(message: string, public step: string) { super(message); }
}

/** Streams a URL to disk with SHA-256 verification, resuming a previous partial download. */
export async function download(deps: InstallerDeps, url: string, dest: string, sha256: string | undefined, size: number | undefined, onProgress: (done: number, total: number | null) => void, signal?: AbortSignal): Promise<string> {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (fs.existsSync(dest) && sha256) {
    if (size === undefined || fs.statSync(dest).size === size) {
      const have = await hashFile(dest);
      if (have === sha256) return have;
    }
    fs.rmSync(dest);
  }
  const part = `${dest}.part`;
  let start = fs.existsSync(part) ? fs.statSync(part).size : 0;
  const hash = createHash("sha256");
  if (start) {
    await new Promise<void>((res, rej) => fs.createReadStream(part).on("data", (c) => hash.update(c)).on("end", () => res()).on("error", rej));
  }
  const res = await deps.fetch(url, { headers: start ? { Range: `bytes=${start}-` } : {}, signal });
  if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status} for ${url}`);
  const h = start && res.status === 206 ? hash : createHash("sha256");
  const len = Number(res.headers.get("content-length") || 0);
  const total = len ? len + (res.status === 206 ? start : 0) : size ?? null;
  const out = fs.createWriteStream(part, { flags: start && res.status === 206 ? "a" : "w" });
  let done = res.status === 206 ? start : 0;
  try {
    const body = res.body;
    if (body && typeof body.getReader === "function") {
      const reader = body.getReader();
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        if (signal?.aborted) throw new Error("canceled");
        const chunk = Buffer.from(value);
        h.update(chunk);
        if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
        done += chunk.length;
        onProgress(done, total);
      }
    } else {
      const chunk = Buffer.from(await res.arrayBuffer());
      h.update(chunk);
      out.write(chunk);
      done += chunk.length;
      onProgress(done, total);
    }
  } finally {
    await new Promise<void>((r) => out.end(() => r()));
  }
  const got = h.digest("hex");
  if (sha256 && got !== sha256) {
    fs.rmSync(part, { force: true });
    throw new Error(`Checksum mismatch for ${path.basename(dest)} (expected ${sha256.slice(0, 12)}…, got ${got.slice(0, 12)}…). The download was deleted; try again.`);
  }
  fs.renameSync(part, dest);
  return got;
}

export function hashFile(p: string): Promise<string> {
  return new Promise((res, rej) => {
    const h = createHash("sha256");
    fs.createReadStream(p).on("data", (c) => h.update(c)).on("end", () => res(h.digest("hex"))).on("error", rej);
  });
}

const fmtMB = (b: number) => `${(b / 1048576).toFixed(0)} MB`;

export class LocalRigInstaller {
  steps: InstallStepInfo[] = [];
  constructor(private deps: InstallerDeps, public dir: string) {}

  private set(id: string, patch: Partial<InstallStepInfo>, hooks: InstallerHooks) {
    const s = this.steps.find((x) => x.id === id);
    if (s) Object.assign(s, patch);
    hooks.onSteps?.(this.steps.map((x) => ({ ...x })));
  }

  private async exec(step: string, cmd: string, args: string[], hooks: InstallerHooks, env: Record<string, string> = {}) {
    const lines: string[] = [];
    hooks.onLog?.(`$ ${cmd} ${args.join(" ")}`);
    const r = await this.deps.run(cmd, args, {
      cwd: this.dir, signal: hooks.signal,
      env: { UV_CACHE_DIR: path.join(this.dir, "cache"), UV_PYTHON_INSTALL_DIR: path.join(this.dir, "python"), UV_NO_CONFIG: "1", PIP_DISABLE_PIP_VERSION_CHECK: "1", ...env },
      onLine: (l) => { lines.push(l); if (lines.length > 60) lines.shift(); hooks.onLog?.(l); this.set(step, { detail: l.slice(0, 160) }, hooks); },
    });
    if (hooks.signal?.aborted) throw new InstallError("Canceled", step);
    if (r.code !== 0) throw new InstallError(`${cmd} ${args[0]} failed (exit ${r.code}):\n${(lines.join("\n") || r.output).slice(-1500)}`, step);
    return r.output;
  }

  /** Runs (or repairs) the installation for a plan. Resolves with the manifest. */
  async install(plan: RigPlan, hooks: InstallerHooks = {}): Promise<LocalRigManifest> {
    if (!plan.supported) throw new InstallError(`Not supported on this PC: ${plan.reasons.join(" ")}`, "check");
    const { deps, dir } = this;
    const win = deps.platform === "win32";
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, MARKER), "RigForge local AI rigger. Safe to delete with RigForge → Rig tab → Local AI rig → Uninstall.\n");
    this.steps = planSteps(plan);
    hooks.onSteps?.(this.steps.map((x) => ({ ...x })));
    const prev = readManifest(dir);
    const record: LocalRigManifest["steps"] = {};
    const uv = uvExe(dir, deps.platform);
    const py = envPython(dir, deps.platform);
    const urls = deps.urls || {};
    let current = "uv";
    try {
      // 1. uv
      current = "uv";
      this.set("uv", { status: "running" }, hooks);
      const asset = UV.assets[win ? "win32" : "linux"];
      if (!fs.existsSync(uv)) {
        const url = (urls.uv || ((f: string) => UV.url(f)))(asset.file);
        const archive = path.join(dir, "downloads", asset.file);
        const sha = await download(deps, url, archive, deps.sha256?.(url) ?? asset.sha256, undefined, (d, t) => this.set("uv", { progress: t ? d / t : null, detail: fmtMB(d) }, hooks), hooks.signal);
        fs.mkdirSync(path.join(dir, "uv"), { recursive: true });
        await this.exec("uv", "tar", ["-xf", archive, "-C", path.join(dir, "uv")], hooks);
        record.uv = { at: Date.now(), sha256: sha };
      } else record.uv = prev?.steps.uv || { at: Date.now() };
      this.set("uv", { status: "done", progress: 1 }, hooks);

      // 2. Python + venv
      current = "python";
      this.set("python", { status: "running" }, hooks);
      await this.exec("python", uv, ["python", "install", PYTHON_VERSION], hooks);
      if (!fs.existsSync(py)) await this.exec("python", uv, ["venv", "--python", PYTHON_VERSION, path.join(dir, "env")], hooks);
      record.python = { at: Date.now() };
      this.set("python", { status: "done", progress: 1 }, hooks);

      // 3. PyTorch for the chosen CUDA build
      current = "torch";
      this.set("torch", { status: "running" }, hooks);
      await this.exec("torch", uv, ["pip", "install", "--python", py, `torch==${plan.torch.version}`, `torchvision==${TORCHVISION_VERSION}`, "--index-url", plan.torch.indexUrl], hooks);
      record.torch = { at: Date.now() };
      this.set("torch", { status: "done", progress: 1 }, hooks);

      // 4. Dependencies (union over the planned models), spconv and PyG extensions matching torch+CUDA
      current = "deps";
      this.set("deps", { status: "running" }, hooks);
      const pkgs = [...new Set(plan.models.flatMap((m) => MODELS[m.id].pip))];
      await this.exec("deps", uv, ["pip", "install", "--python", py, ...pkgs, "pyyaml"], hooks);
      if (plan.torch.spconv) await this.exec("deps", uv, ["pip", "install", "--python", py, plan.torch.spconv], hooks);
      if (plan.torch.pygUrl) {
        // Pin the PyG wheels' local version (e.g. +pt27cu128) so uv never falls back to PyPI's source-only sdists.
        const tag = `pt${plan.torch.version.split(".").slice(0, 2).join("")}${plan.torch.build}`;
        await this.exec("deps", uv, ["pip", "install", "--python", py, `torch_scatter==2.1.2+${tag}`, `torch_cluster==1.6.3+${tag}`, "--find-links", plan.torch.pygUrl], hooks);
      }
      record.deps = { at: Date.now() };
      this.set("deps", { status: "done", progress: 1 }, hooks);

      // 5. Model code + weights
      for (const m of plan.models) {
        const src = MODELS[m.id];
        const codeDir = path.join(dir, "models", src.id);
        current = `code-${m.id}`;
        this.set(current, { status: "running" }, hooks);
        const stamp = path.join(codeDir, ".rigforge-commit");
        if (!fs.existsSync(stamp) || fs.readFileSync(stamp, "utf8").trim() !== src.codeCommit) {
          const url = (urls.code || codeUrl)(src);
          const zip = path.join(dir, "downloads", `${src.id}-${src.codeCommit.slice(0, 12)}.zip`);
          await download(deps, url, zip, deps.sha256?.(url), undefined, (d) => this.set(current, { detail: fmtMB(d) }, hooks), hooks.signal);
          const tmp = path.join(dir, "models", `.${src.id}-extract`);
          fs.rmSync(tmp, { recursive: true, force: true });
          fs.mkdirSync(tmp, { recursive: true });
          await this.exec(current, "tar", ["-xf", zip, "-C", tmp], hooks);
          const top = fs.readdirSync(tmp).map((n) => path.join(tmp, n)).find((p) => fs.statSync(p).isDirectory()) || tmp;
          // Keep previously downloaded weights when the code is refreshed.
          const keep = path.join(dir, "models", `.${src.id}-weights`);
          for (const f of src.files) {
            const old = path.join(codeDir, src.dest(f));
            if (fs.existsSync(old)) { fs.mkdirSync(path.dirname(path.join(keep, src.dest(f))), { recursive: true }); fs.renameSync(old, path.join(keep, src.dest(f))); }
          }
          fs.rmSync(codeDir, { recursive: true, force: true });
          fs.renameSync(top, codeDir);
          fs.rmSync(tmp, { recursive: true, force: true });
          for (const f of src.files) {
            const kept = path.join(keep, src.dest(f));
            if (fs.existsSync(kept)) { fs.mkdirSync(path.dirname(path.join(codeDir, src.dest(f))), { recursive: true }); fs.renameSync(kept, path.join(codeDir, src.dest(f))); }
          }
          fs.rmSync(keep, { recursive: true, force: true });
          fs.writeFileSync(stamp, src.codeCommit);
        }
        record[current] = { at: Date.now() };
        this.set(current, { status: "done", progress: 1 }, hooks);

        current = `weights-${m.id}`;
        this.set(current, { status: "running", progress: 0 }, hooks);
        const total = src.files.reduce((a, f) => a + f.size, 0);
        let before = 0;
        for (const f of src.files) {
          const url = (urls.hf || hfUrl)(src, f);
          const sha = deps.sha256?.(url) ?? f.sha256;
          const got = await download(deps, url, path.join(codeDir, src.dest(f)), sha, deps.sha256?.(url) ? undefined : f.size,
            (d) => this.set(current, { progress: Math.min(1, (before + d) / total), detail: `${path.basename(path.dirname(f.path))}/${path.basename(f.path)} · ${fmtMB(before + d)} / ${fmtMB(total)}` }, hooks), hooks.signal);
          record[`${current}:${f.path}`] = { at: Date.now(), sha256: got };
          before += f.size;
        }
        this.set(current, { status: "done", progress: 1 }, hooks);
      }

      // 6. Self-test in the new environment (torch sees the GPU, precision works, imports resolve)
      current = "selftest";
      this.set("selftest", { status: "running" }, hooks);
      const env: Record<string, string> = { CUDA_DEVICE_ORDER: "PCI_BUS_ID", PYTHONPATH: path.join(deps.bridgeDir, "shims") };
      if (plan.cudaVisibleDevices !== null) env.CUDA_VISIBLE_DEVICES = plan.cudaVisibleDevices;
      const out = await this.exec("selftest", py, [path.join(deps.bridgeDir, "rigforge_rig_server.py"), "--selftest", "--device", plan.device || "cpu", "--precision", plan.precision], hooks, env).catch((e) => {
        throw new InstallError(`Self-test failed. ${String(e.message || e).slice(-800)}`, "selftest");
      });
      let report: any = {};
      try { report = JSON.parse(out.trim().split(/\r?\n/).pop() || "{}"); } catch { /* ignore */ }
      if (report.ok === false) throw new InstallError(`Self-test failed: ${report.error || "unknown"}`, "selftest");
      const missing = Object.entries(report).filter(([, v]) => typeof v === "string" && v.startsWith("missing")).map(([k]) => k);
      this.set("selftest", { status: "done", progress: 1, detail: report.gpu ? `${report.gpu} · torch ${report.torch} · ${missing.length ? `missing: ${missing.join(", ")}` : "all imports OK"}` : `torch ${report.torch || "?"}` }, hooks);
      record.selftest = { at: Date.now() };

      // 7. Cleanup
      current = "cleanup";
      this.set("cleanup", { status: "running" }, hooks);
      fs.rmSync(path.join(dir, "cache"), { recursive: true, force: true });
      fs.rmSync(path.join(dir, "downloads"), { recursive: true, force: true });
      this.set("cleanup", { status: "done", progress: 1 }, hooks);

      const manifest: LocalRigManifest = {
        version: 1, installedAt: Date.now(), rigforgeVersion: deps.rigforgeVersion, plan, steps: record,
        sources: [
          { name: "uv", url: UV.url(asset.file), revision: UV.version, licence: UV.licence },
          { name: "PyTorch", url: plan.torch.indexUrl, revision: plan.torch.version, licence: "BSD-3-Clause" },
          ...plan.models.flatMap((m) => {
            const s = MODELS[m.id];
            return [
              { name: `${s.id} code`, url: `https://github.com/${s.codeRepo}`, revision: s.codeCommit, licence: s.codeLicence },
              { name: `${s.id} weights`, url: `https://huggingface.co/${s.hfRepo}`, revision: s.hfRevision, licence: s.weightsLicence },
            ];
          }),
        ],
      };
      fs.writeFileSync(manifestPath(dir), JSON.stringify(manifest, null, 2));
      return manifest;
    } catch (e: any) {
      const msg = hooks.signal?.aborted ? "Canceled" : String(e?.message || e);
      this.set(e instanceof InstallError ? e.step : current, { status: "failed", detail: msg.slice(0, 300) }, hooks);
      throw e instanceof InstallError ? e : new InstallError(msg, current);
    }
  }

  /** Deletes the install folder (only if it carries RigForge's marker file). */
  uninstall(): void {
    if (!fs.existsSync(this.dir)) return;
    if (!fs.existsSync(path.join(this.dir, MARKER))) throw new Error(`Refusing to delete ${this.dir}: it doesn't look like a RigForge local-ai folder.`);
    fs.rmSync(this.dir, { recursive: true, force: true });
  }
}
