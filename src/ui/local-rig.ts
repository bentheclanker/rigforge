// Rig tab → "Local AI rig": optional auto-rigger that runs on the user's own GPU through a local Python bridge.
// Install / repair / uninstall, a requirements report with the auto-picked setup, and the run itself
// (proxy → bridge → align → editable armature → AI or heat weights → optional Mixamo names + finger bones).
import type { Editor } from "../editor/editor";
import { mergeWeights } from "../editor/editor";
import { ArmatureObject, newId } from "../core/scene";
import { buildBones, type BoneDef } from "../rig/humanoid";
import { alignToProxy, buildProxy, fingerBonesFromMesh, mapToMixamo, renameDefs, resultToBones, transferWeights, triangulateFaces } from "../rig/local-ai";
import type { InstallState, LocalRigJobState, LocalRigServerState, RigPlan, SystemInfo, RigWeightsMode, RigModelId } from "../../shared/local-rig-types";
import { h, button, select, checkbox, section, row } from "./dom";
import { openModal, confirmDialog, type ModalHandle } from "./dialogs";

type Prefs = { weights: RigWeightsMode; model: RigModelId; mixamo: boolean; fingers: boolean };
const ICON: Record<string, string> = { ok: "✓", warn: "!", fail: "✕", info: "i", pending: "·", running: "…", done: "✓", skipped: "–", failed: "✕" };
const gib = (mib: number | null | undefined) => (mib === null || mib === undefined ? "?" : mib >= 1024 ? `${(mib / 1024).toFixed(1)} GB` : `${mib} MB`);

export class LocalRigPanel {
  install: InstallState | null = null;
  detected: { sys: SystemInfo; plan: RigPlan } | null = null;
  server: LocalRigServerState | null = null;
  job: (LocalRigJobState & { key: string }) | null = null;
  running = false;
  error = "";
  lastResult = "";
  log: string[] = [];
  prefs: Prefs = { weights: "ai", model: "unirig", mixamo: true, fingers: true };
  gpuIndex: number | null = null;
  onChange: () => void = () => {};
  private modal: ModalHandle | null = null;
  private modalBody: HTMLElement | null = null;
  private available = typeof window !== "undefined" && !!(window as any).rf?.localRigState;

  constructor(private ed: Editor) {
    if (!this.available) return;
    const rf = window.rf;
    rf.onLocalRig((kind, p) => {
      if (kind === "install") this.install = p;
      else if (kind === "log") { this.log.push(String(p)); if (this.log.length > 300) this.log.splice(0, this.log.length - 300); }
      else if (kind === "server") this.server = p;
      else if (kind === "progress" && this.job && p.key === this.job.key) this.job = p;
      this.changed(kind !== "log");
    });
    rf.getSettings().then((s: any) => { if (s?.localRig) this.prefs = { ...this.prefs, ...s.localRig }; this.changed(); }).catch(() => null);
    this.refresh().catch(() => null);
  }

  get plan(): RigPlan | null {
    return this.install?.installed && this.install.manifest ? this.install.manifest.plan : this.detected?.plan ?? null;
  }

  async refresh() {
    const rf = window.rf;
    [this.install, this.detected, this.server] = await Promise.all([rf.localRigState(), rf.localRigDetect(this.gpuIndex), rf.localRigServerState()]);
    this.changed();
  }

  private changed(full = true) {
    if (full) this.onChange();
    if (this.modal && this.modalBody) this.renderModal();
  }

  private setPref<K extends keyof Prefs>(k: K, v: Prefs[K]) {
    this.prefs = { ...this.prefs, [k]: v };
    window.rf.setSettings({ localRig: this.prefs }).catch(() => null);
    this.onChange();
  }

  // ------------------------------------------------------------ Rig tab section
  section(): HTMLElement | null {
    if (!this.available) return null;
    const inst = this.install, plan = this.plan;
    const m = this.ed.activeMesh;
    const kids: (HTMLElement | null)[] = [];
    const installing = !!inst?.running;
    if (!inst || !this.detected) kids.push(h("p.hint", null, "Checking this PC…"));
    else if (installing) {
      const cur = inst.steps.find((s) => s.status === "running");
      const done = inst.steps.filter((s) => s.status === "done" || s.status === "skipped").length;
      kids.push(h("p.hint", null, `Installing… ${cur ? cur.label : ""} (${done}/${inst.steps.length})`),
        h("div.progress", null, h("div.bar", { style: { width: `${Math.round((done + (cur?.progress ?? 0)) / Math.max(1, inst.steps.length) * 100)}%` } })),
        row(button("Show details…", () => this.openReport()), button("Cancel install", () => window.rf.localRigCancelInstall())));
    } else if (!inst.installed) {
      kids.push(h("p.hint", null, "Optional: rig any model (humans, animals, props) with UniRig on your own GPU. Downloads Python, PyTorch and model weights (about ",
        gib(plan?.diskNeededMiB ? plan.diskNeededMiB - 3072 : null), ") into ", h("code", null, inst.dir), ". Nothing is sent online."));
      if (plan) kids.push(h("p.lr-plan", { class: plan.supported ? "ok" : "warn" }, plan.supported ? `This PC: ${plan.summary}` : `Not supported here: ${plan.reasons[0] || plan.summary}. The built-in rigger above still works.`));
      kids.push(row(button("Install local AI rigger…", () => this.openReport(), { cls: "primary", disabled: !plan?.supported }), button("Check requirements…", () => this.openReport())));
      if (inst.error) kids.push(h("p.lr-error", null, inst.error));
    } else {
      kids.push(h("p.lr-plan.ok", null, `Installed · ${plan?.summary ?? ""}`));
      if (inst.recheck?.changed) kids.push(h("p.lr-plan.warn", null, "Your hardware or driver changed since install: ", inst.recheck.messages.join(" "), " Use Repair to re-pick the setup."));
      const models = (plan?.models ?? []).map((x) => ({ value: x.id, label: x.label }));
      kids.push(
        select("Skin weights", this.prefs.weights, [{ value: "ai", label: "AI-predicted weights" }, { value: "heat", label: "AI bones + RigForge heat weights" }], (v) => this.setPref("weights", v as RigWeightsMode)),
        models.length > 1 ? select("Model", this.prefs.model, models, (v) => this.setPref("model", v as RigModelId)) : null,
        checkbox("Humanoids: rename to Mixamo bones (presets work)", this.prefs.mixamo, (v) => this.setPref("mixamo", v)),
        checkbox("Humanoids: add finger bones from the mesh if missing", this.prefs.fingers, (v) => this.setPref("fingers", v)),
      );
      if (this.running) {
        const j = this.job;
        kids.push(h("p.hint", null, j?.stage || "Starting the local rigger…"), h("div.progress", null, h("div.bar", { style: { width: `${Math.round((j?.progress ?? 0.02) * 100)}%` } })),
          row(button("Cancel", () => this.cancel())));
      } else {
        kids.push(row(button("Run Local AI rig", () => this.run(), { cls: "primary", disabled: !m, title: m ? "" : "Select the mesh to rig first" })));
      }
      kids.push(row(button("Requirements…", () => this.openReport()), button("Repair", () => this.startInstall(true)), button("Uninstall", () => this.uninstall()), button("Open folder", () => window.rf.localRigOpenDir())));
    }
    if (this.error) kids.push(h("p.lr-error", null, this.error));
    if (this.lastResult && !this.running) kids.push(h("p.hint.lr-result", null, this.lastResult));
    return section("Local AI rig (optional, on your GPU)", ...kids);
  }

  // ------------------------------------------------------------ requirements report / installer dialog
  openReport() {
    if (this.modal) return;
    this.modalBody = h("div.lr-report");
    this.modal = openModal("Local AI rigger · requirements", this.modalBody, { wide: true, onClose: () => { this.modal = null; this.modalBody = null; } });
    this.renderModal();
    window.rf.localRigDetect(this.gpuIndex).then((d) => { this.detected = d; this.changed(); }).catch(() => null);
  }

  private renderModal() {
    const body = this.modalBody!;
    body.replaceChildren();
    const d = this.detected, inst = this.install;
    if (!d) { body.append(h("p.hint", null, "Checking this PC…")); return; }
    const { sys, plan } = d;
    const nv = sys.gpus.filter((g) => g.vendor === "nvidia");
    body.append(...[
      h("div.lr-summary", { class: plan.supported ? "ok" : "warn" }, h("b", null, plan.supported ? "Best setup for this PC: " : "Not supported: "), plan.summary),
      h("h4", null, "This PC"),
      h("table.lr-table", null,
        ...sys.gpus.map((g) => h("tr", null, h("td", null, `GPU ${g.index}`), h("td", null, `${g.name} · ${gib(g.vramMiB)} VRAM${g.computeCap ? ` · compute ${g.computeCap}` : ""}${g.driver ? ` · driver ${g.driver}` : ""}${plan.gpu && plan.gpu.index === g.index && plan.gpu.vendor === g.vendor ? "  ← chosen" : ""}`))),
        sys.gpus.length ? null : h("tr", null, h("td", null, "GPU"), h("td", null, "none detected")),
        h("tr", null, h("td", null, "CUDA (driver)"), h("td", null, sys.driverCuda ? `up to ${sys.driverCuda}` : "not available")),
        h("tr", null, h("td", null, "RAM"), h("td", null, `${gib(sys.ramMiB)} (${gib(sys.freeRamMiB)} free)`)),
        h("tr", null, h("td", null, "CPU"), h("td", null, `${sys.cpu.model} · ${sys.cpu.cores} cores / ${sys.cpu.threads} threads`)),
        h("tr", null, h("td", null, "Free disk"), h("td", null, `${gib(sys.diskFreeMiB)} at ${sys.installDir}`)),
      ),
      nv.length > 1 ? select("Use GPU", this.gpuIndex === null ? "auto" : String(this.gpuIndex), [{ value: "auto", label: "Automatic (most capable)" }, ...nv.map((g) => ({ value: String(g.index), label: `GPU ${g.index}: ${g.name}` }))], (v) => {
        this.gpuIndex = v === "auto" ? null : Number(v);
        window.rf.localRigDetect(this.gpuIndex).then((x) => { this.detected = x; this.changed(); });
      }) : null,
      h("h4", null, "Requirements"),
      h("ul.lr-checks", null, ...plan.checks.map((c) => h("li", { class: c.status }, h("span.lr-ic", null, ICON[c.status]), h("b", null, c.label), " ", c.value, c.detail ? h("div.hint", null, c.detail) : null))),
    ].filter((x): x is HTMLElement => !!x));
    if (plan.supported) {
      body.append(h("h4", null, "What will be installed"),
        h("table.lr-table", null,
          h("tr", null, h("td", null, "Device"), h("td", null, plan.device === "cuda" ? `${plan.gpu?.name} (CUDA_VISIBLE_DEVICES=${plan.cudaVisibleDevices})` : "CPU (slow; bones only, heat weights)")),
          h("tr", null, h("td", null, "PyTorch"), h("td", null, `${plan.torch.version} · ${plan.torch.build}`)),
          h("tr", null, h("td", null, "Precision / memory"), h("td", null, `${plan.precision} · ${plan.strategy} · proxy ${plan.proxyFaces.toLocaleString()} faces`)),
          h("tr", null, h("td", null, "Models"), h("td", null, plan.models.map((x) => `${x.label} (~${gib(x.peakMiB)} peak, ${gib(x.downloadMiB)} download)`).join("; "))),
          h("tr", null, h("td", null, "Disk needed"), h("td", null, gib(plan.diskNeededMiB))),
        ));
    }
    if (plan.warnings.length) body.append(h("h4", null, "Notes"), h("ul.lr-notes", null, ...plan.warnings.map((w) => h("li", null, w))));
    if (plan.reasons.length) body.append(h("h4", null, plan.supported ? "Why this setup" : "Why not"), h("ul.lr-notes", null, ...plan.reasons.map((w) => h("li", null, w))));
    if (inst && (inst.running || inst.steps.some((s) => s.status !== "pending"))) {
      body.append(h("h4", null, "Install progress"),
        h("ul.lr-steps", null, ...inst.steps.map((s) => h("li", { class: s.status }, h("span.lr-ic", null, ICON[s.status]), s.label, s.progress !== undefined && s.progress !== null && s.status === "running" ? ` ${Math.round(s.progress * 100)}%` : "", s.detail ? h("span.hint", null, ` · ${s.detail}`) : null))),
        h("pre.lr-log", null, this.log.slice(-12).join("\n")));
    }
    if (inst?.error) body.append(h("p.lr-error", null, inst.error));
    body.append(h("p.hint", null, "Sources: UniRig and SkinTokens (VAST-AI, MIT code and weights) from GitHub/Hugging Face at pinned revisions with SHA-256 checks; PyTorch from download.pytorch.org; Python via uv (Astral). Blender's bpy module (GPL-3) is installed from PyPI into the local environment only."));
    const busy = !!inst?.running;
    body.append(row(
      busy ? button("Cancel install", () => window.rf.localRigCancelInstall()) : inst?.installed ? button("Repair", () => this.startInstall(true)) : button("Install local AI rigger", () => this.startInstall(false), { cls: "primary", disabled: !plan.supported }),
      button("Re-check", () => window.rf.localRigDetect(this.gpuIndex).then((x) => { this.detected = x; this.changed(); })),
      button("Close", () => this.modal?.close()),
    ));
  }

  async startInstall(repair: boolean) {
    this.error = "";
    this.log = [];
    if (repair && !(await confirmDialog("Repair local AI rigger", "Re-checks this PC, re-picks the best setup and re-installs anything missing or changed. Downloaded weights are kept when their checksums still match.", "Repair"))) return;
    if (!this.modal) this.openReport();
    try {
      this.install = await window.rf.localRigInstall(this.gpuIndex);
    } catch (e: any) {
      this.error = e?.message || String(e);
    }
    this.changed();
  }

  async uninstall() {
    if (!(await confirmDialog("Uninstall local AI rigger", `Deletes ${this.install?.dir} (Python, PyTorch and model weights). RigForge's built-in rigger stays.`, "Uninstall"))) return;
    try {
      this.install = await window.rf.localRigUninstall();
      this.lastResult = "";
    } catch (e: any) {
      this.error = e?.message || String(e);
    }
    this.changed();
  }

  cancel() {
    if (this.job) window.rf.localRigCancel(this.job.key);
  }

  // ------------------------------------------------------------ run
  async run(): Promise<boolean> {
    const ed = this.ed;
    const m = ed.activeMesh;
    const plan = this.plan;
    if (!m || !plan || this.running) return false;
    this.running = true;
    this.error = "";
    this.lastResult = "";
    const key = `lr-${Date.now().toString(36)}`;
    this.job = { key, id: "", status: "queued", progress: 0.01, stage: "Preparing the mesh…" };
    this.onChange();
    const t0 = performance.now();
    try {
      const weights = plan.device === "cpu" ? "heat" : this.prefs.weights;
      const model = plan.models.some((x) => x.id === this.prefs.model) ? this.prefs.model : plan.defaultModel ?? "unirig";
      const world = m.worldPositions();
      const tris = triangulateFaces(m.poly.faces);
      const proxy = await buildProxy(new Float32Array(world), tris, plan.proxyFaces);
      const res = await window.rf.localRigRun({ positions: proxy.positions, faces: proxy.faces, model, weights, seed: 12345, category: "auto" }, key);
      this.job = { ...this.job!, stage: "Building the armature…", progress: 0.95 };
      this.onChange();
      const align = alignToProxy(res.vertices, proxy.positions);
      const warnings = [...(res.warnings || [])];
      if (align.error > 0.03) warnings.push("The rig's frame didn't line up perfectly with the mesh; check bone placement.");
      let { defs, jointNames } = resultToBones(res, align);
      let mixamo = "";
      let added: BoneDef[] = [];
      if (this.prefs.mixamo) {
        const mm = mapToMixamo(defs);
        if (mm.ok) {
          defs = renameDefs(defs, mm.map);
          jointNames = jointNames.map((n) => mm.map.get(n) ?? n);
          mixamo = " · Mixamo names";
          if (this.prefs.fingers) for (const side of ["Left", "Right"] as const) if (!mm.fingers[side === "Left" ? "left" : "right"]) added.push(...fingerBonesFromMesh(defs, world, side));
          defs = [...defs, ...added];
        } else mixamo = ` · kept the model's bone names (${mm.reason?.replace(/\.$/, "")})`;
      }
      // Build the editable armature.
      ed.history.begin();
      try {
        const arm = new ArmatureObject(newId("arm"), ed.uniqueName("Armature"));
        arm.setBones(buildBones(defs).roots);
        if (m.armature) m.bindTo(null);
        ed.addObject(arm, false);
        let usedAi = false;
        if (weights === "ai" && res.skin?.index?.length) {
          const src = res.skin.vertices ?? res.vertices;
          const srcWorld = new Float32Array(src.length);
          for (let i = 0; i < src.length; i += 3) srcWorld.set(align.apply(src, i), i);
          let groups: Record<string, number[]> = transferWeights(world, srcWorld, res.skin.index, res.skin.weight, jointNames);
          if (added.length) {
            ed.events.emit("busy", "Weighting the new finger bones…");
            const fresh = await ed.computeWeights({ positions: world, faces: m.poly.faces.map((f) => f.v), bones: defs.map((d) => ({ name: d.name, head: d.head.toArray() as [number, number, number], tail: d.tail.toArray() as [number, number, number], deform: d.deform })) });
            const hands = new Set(added.map((d) => d.name));
            for (const d of added) if (d.parent) hands.add(d.parent);
            groups = mergeWeights(groups, fresh, hands, m.poly.vertexCount);
            ed.events.emit("busy", null);
          }
          m.poly.groups = groups;
          m.bindTo(arm);
          ed.markDirty();
          ed.events.emit("geometry", m.id);
          usedAi = true;
        } else {
          if (weights === "ai") warnings.push("The model returned no skin weights; used RigForge heat weights instead.");
          await ed.bindWithAutoWeights(m, arm, defs, false);
        }
        ed.history.commit("Local AI rig");
        ed.selectOnly(arm.id);
        const secs = ((performance.now() - t0) / 1000).toFixed(1);
        this.lastResult = `${defs.length} bones (${res.model} on ${res.device}, ${secs}s)${added.length ? ` incl. ${added.length} finger bones` : ""} · ${usedAi ? "AI weights" : "heat weights"}${mixamo}${proxy.decimated ? ` · ran on a ${(proxy.faces.length / 3).toLocaleString()}-triangle proxy` : ""}.${warnings.length ? " " + warnings.join(" ") : ""}`;
        ed.status(`Local AI rig: ${this.lastResult}`, warnings.length ? "warn" : "ok");
      } catch (e) {
        ed.history.commit("Local AI rig (partial)");
        throw e;
      }
      return true;
    } catch (e: any) {
      const msg = e?.message || String(e);
      this.error = /Canceled/.test(msg) ? "" : `Local AI rig failed: ${msg.replace(/^Error invoking remote method '[^']+': (Error: )?/, "")}`;
      ed.status(this.error || "Local AI rig canceled.", this.error ? "error" : "info");
      return false;
    } finally {
      this.running = false;
      this.job = null;
      this.onChange();
    }
  }
}
