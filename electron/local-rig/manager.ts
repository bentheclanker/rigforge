// Main-process owner of the local AI rigger: detection + plan, install/repair/uninstall, the bridge server's
// lifecycle (RigForge starts and stops it) and rig jobs.
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { ChildProcess, spawn } from "node:child_process";
import type { InstallState, InstallStepInfo, LocalRigJobState, LocalRigRequest, LocalRigResult, LocalRigServerState, RigPlan, SystemInfo } from "../../shared/local-rig-types";
import { ExecFn, defaultInstallDir, detectSystem } from "./sysinfo";
import { choosePlan, recheck, PlanOptions } from "./config";
import { InstallerDeps, LocalRigInstaller, envPython, planSteps, readManifest } from "./installer";
import { fakeExec, mockInstallerDeps } from "./mock";

export interface ManagerDeps {
  exec: ExecFn;
  installerDeps: (dir: string) => InstallerDeps;
  bridgeDir: string;
  emit: (channel: string, payload: unknown) => void;
  fetch: typeof fetch;
  dir?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.unref();
    s.on("error", rej);
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => res(p));
    });
  });
}

export class LocalRigManager {
  dir: string;
  readonly mock = process.env.RIGFORGE_LOCAL_RIG_MOCK === "1";
  sys: SystemInfo | null = null;
  plan: RigPlan | null = null;
  private install: { inst: LocalRigInstaller; ac: AbortController } | null = null;
  private steps: InstallStepInfo[] = [];
  private installError = "";
  private recheckResult: InstallState["recheck"];
  private proc: ChildProcess | null = null;
  private server: LocalRigServerState = { running: false, port: null, mock: false, log: [] };
  private jobs = new Map<string, { cancel: boolean }>();

  constructor(private deps: ManagerDeps) {
    this.dir = deps.dir || defaultInstallDir();
    const fake = process.env.RIGFORGE_FAKE_SYSTEM;
    if (fake) this.deps = { ...deps, exec: fakeExec(fake) };
  }

  async detect(opts: PlanOptions = {}): Promise<{ sys: SystemInfo; plan: RigPlan }> {
    const sys = await detectSystem(this.deps.exec, this.dir);
    if (process.env.RIGFORGE_FAKE_SYSTEM === "lowdisk") sys.diskFreeMiB = 6000;
    if (process.env.RIGFORGE_FAKE_SYSTEM) { sys.platform = "win32"; sys.os = "Windows 11 (simulated)"; sys.ramMiB = 16304; sys.cpu = { model: "Simulated CPU", cores: 8, threads: 16 }; }
    this.sys = sys;
    this.plan = choosePlan(sys, opts);
    return { sys, plan: this.plan };
  }

  /** Launch re-check: hardware/driver changes since install. */
  async launchCheck() {
    const man = readManifest(this.dir);
    if (!man) return;
    const { sys } = await this.detect();
    this.recheckResult = recheck(man.plan, sys);
  }

  state(): InstallState {
    const man = readManifest(this.dir);
    return {
      installed: !!man, dir: this.dir, manifest: man, running: !!this.install,
      steps: this.steps.length ? this.steps : man ? planSteps(man.plan).map((s) => ({ ...s, status: "done" as const })) : [],
      error: this.installError || undefined, recheck: this.recheckResult,
    };
  }

  private installer(): LocalRigInstaller {
    const deps = this.mock
      ? mockInstallerDeps(this.dir, { platform: process.platform, bridgeDir: this.deps.bridgeDir, rigforgeVersion: this.deps.installerDeps(this.dir).rigforgeVersion })
      : this.deps.installerDeps(this.dir);
    return new LocalRigInstaller(deps, this.dir);
  }

  /** Install or repair with the current plan (re-detects first so the setup is always the best for now). */
  async runInstall(opts: PlanOptions = {}): Promise<InstallState> {
    if (this.install) throw new Error("An install is already running.");
    await this.stopServer();
    const { plan } = await this.detect(opts);
    const inst = this.installer();
    const ac = new AbortController();
    this.install = { inst, ac };
    this.installError = "";
    this.steps = planSteps(plan);
    const push = () => this.deps.emit("localrig:install", this.state());
    push();
    try {
      await inst.install(plan, { signal: ac.signal, onSteps: (s) => { this.steps = s; push(); }, onLog: (l) => this.deps.emit("localrig:log", l) });
      this.recheckResult = undefined;
    } catch (e: any) {
      this.installError = String(e?.message || e);
    } finally {
      this.install = null;
      push();
    }
    return this.state();
  }

  cancelInstall() {
    this.install?.ac.abort();
  }

  async uninstall(): Promise<InstallState> {
    await this.stopServer();
    this.installer().uninstall();
    this.steps = [];
    this.installError = "";
    this.recheckResult = undefined;
    return this.state();
  }

  serverState(): LocalRigServerState {
    return { ...this.server, log: this.server.log?.slice(-40) };
  }

  private async health(port: number): Promise<any | null> {
    try {
      const r = await this.deps.fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
      return r.ok ? await r.json() : null;
    } catch {
      return null;
    }
  }

  async startServer(): Promise<LocalRigServerState> {
    if (this.server.running && this.server.port && (await this.health(this.server.port))) return this.serverState();
    const man = readManifest(this.dir);
    if (!man && !this.mock) throw new Error("The local AI rigger isn't installed yet.");
    const plan = man?.plan ?? this.plan ?? (await this.detect()).plan;
    const port = await freePort();
    const script = path.join(this.deps.bridgeDir, "rigforge_rig_server.py");
    let py = envPython(this.dir, process.platform);
    const args = [script, "--port", String(port), "--parent-pid", String(process.pid)];
    const env: Record<string, string> = { ...process.env as Record<string, string>, CUDA_DEVICE_ORDER: "PCI_BUS_ID", PYTHONUNBUFFERED: "1" };
    if (this.mock) {
      py = process.env.RIGFORGE_PYTHON || (process.platform === "win32" ? "python" : "python3");
      args.push("--mock", "--mock-frame", process.env.RIGFORGE_MOCK_FRAME || "zup", "--mock-delay", process.env.RIGFORGE_MOCK_DELAY || "0.4");
    } else {
      // Use the GPU's current index (it can move when cards are added/removed).
      let gpuIndex = plan.cudaVisibleDevices;
      if (plan.gpu && this.sys) {
        const now = this.sys.gpus.find((g) => g.name === plan.gpu!.name && (g.pciBusId ?? null) === (plan.gpu!.pciBusId ?? null));
        if (now) gpuIndex = String(now.index);
      }
      if (gpuIndex !== null) env.CUDA_VISIBLE_DEVICES = gpuIndex;
      const work = path.join(this.dir, "work");
      fs.mkdirSync(work, { recursive: true });
      args.push("--device", plan.device || "cpu", "--precision", plan.precision, "--strategy", plan.strategy, "--proxy-faces", String(plan.proxyFaces),
        "--skin-chunk", String(plan.skinChunk), "--models", plan.models.map((m) => m.id).join(","), "--models-dir", path.join(this.dir, "models"), "--work-dir", work);
    }
    if (!this.mock && !fs.existsSync(py)) throw new Error("The rigger's Python environment is missing. Press Repair.");
    const log: string[] = [];
    const proc = spawn(py, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    this.proc = proc;
    this.server = { running: false, port, mock: this.mock, log };
    const onData = (d: Buffer) => { for (const l of d.toString().split(/\r?\n/)) if (l.trim()) { log.push(l); if (log.length > 200) log.shift(); } };
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);
    let exited: number | null = null;
    proc.on("exit", (c) => {
      exited = c ?? -1;
      if (this.proc === proc) {
        this.proc = null;
        this.server = { ...this.server, running: false, error: `Rigger server exited (${exited}). ${log.slice(-3).join(" ")}` };
        this.deps.emit("localrig:server", this.serverState());
      }
    });
    proc.on("error", (e) => { exited = -1; this.server.error = `Couldn't start Python: ${e.message}`; });
    const t0 = Date.now();
    while (Date.now() - t0 < 60000) {
      if (exited !== null) throw new Error(this.server.error || `Rigger server exited (${exited}): ${log.slice(-5).join("\n")}`);
      const h = await this.health(port);
      if (h?.ok) {
        this.server = { running: true, port, mock: !!h.mock, device: h.device, models: h.models, log };
        this.deps.emit("localrig:server", this.serverState());
        return this.serverState();
      }
      await sleep(250);
    }
    proc.kill();
    throw new Error("The rigger server didn't start within 60 s.");
  }

  async stopServer(): Promise<LocalRigServerState> {
    const proc = this.proc, port = this.server.port;
    if (!proc) return this.serverState();
    this.proc = null;
    try { if (port) await this.deps.fetch(`http://127.0.0.1:${port}/shutdown`, { method: "POST", signal: AbortSignal.timeout(1500) }); } catch { /* fall through to kill */ }
    await Promise.race([new Promise((r) => proc.once("exit", r)), sleep(2500)]);
    if (proc.exitCode === null) proc.kill();
    this.server = { running: false, port: null, mock: false, log: this.server.log };
    this.deps.emit("localrig:server", this.serverState());
    return this.serverState();
  }

  /** Runs one rig job on the bridge, streaming progress to the renderer. */
  async rig(req: LocalRigRequest, jobKey: string): Promise<LocalRigResult> {
    const handle = { cancel: false };
    this.jobs.set(jobKey, handle);
    try {
      return await this.rigInner(req, jobKey, handle);
    } finally {
      this.jobs.delete(jobKey);
    }
  }

  private async rigInner(req: LocalRigRequest, jobKey: string, handle: { cancel: boolean }): Promise<LocalRigResult> {
    const st = await this.startServer();
    if (handle.cancel) throw new Error("Canceled");
    const base = `http://127.0.0.1:${st.port}`;
    const body = JSON.stringify({ ...req, positions: Array.from(req.positions as ArrayLike<number>), faces: Array.from(req.faces as ArrayLike<number>) });
    const r = await this.deps.fetch(`${base}/rig`, { method: "POST", headers: { "Content-Type": "application/json" }, body });
    const j: any = await r.json();
    if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`);
    {
      for (;;) {
        if (handle.cancel) await this.deps.fetch(`${base}/jobs/${j.job}/cancel`, { method: "POST" }).catch(() => null);
        const s: LocalRigJobState & { result?: LocalRigResult } = await (await this.deps.fetch(`${base}/jobs/${j.job}`)).json();
        this.deps.emit("localrig:progress", { key: jobKey, ...s, result: undefined });
        if (s.status === "done") return s.result!;
        if (s.status === "error") throw new Error(s.message || "Rigging failed");
        if (s.status === "canceled") throw new Error("Canceled");
        if (!this.proc) throw new Error(this.server.error || "The rigger server stopped.");
        await sleep(300);
      }
    }
  }

  cancelRig(jobKey: string) {
    const h = this.jobs.get(jobKey);
    if (h) h.cancel = true;
  }
}
