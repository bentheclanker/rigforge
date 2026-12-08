import * as THREE from "three";
import type { Editor } from "../editor/editor";
import type { Commands } from "./commands";
import type { SceneObject } from "../core/scene";
import type { JobKind, JobSnapshot, KeyStatus, ProviderInfo } from "../../shared/ai-types";
import { h, button, numberField, checkbox, select, section, row } from "./dom";

const KIND_LABEL: Record<JobKind, string> = { textTo3D: "Text → 3D", imageTo3D: "Image → 3D", multiImageTo3D: "Views → 3D", autoRig: "Auto-rig", animate: "Animate" };

function toBase64(bytes: Uint8Array): string {
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(s);
}

/** The AI tab: generate, auto-rig and animate through the configured provider. Keys live in Settings. */
export class AIPanel {
  providers: ProviderInfo[] = [];
  keys = new Map<string, KeyStatus[]>();
  providerId = "meshy";
  jobs = new Map<string, JobSnapshot>();
  prompt = "";
  image: { name: string; dataUri: string } | null = null;
  options: Record<string, string | number | boolean> = {};
  height = 0;
  rigTaskId = "";
  animSearch = "walk";
  animResults: { action_id: number; name: string; category: string }[] = [];
  animPicked = new Set<number>();
  onChange: () => void = () => {};
  /** Set by the Generate dialog: jobs whose import should skip the decimate prompt and run post-steps. */
  isTracked: (jobId: string) => boolean = () => false;
  onImported: ((job: JobSnapshot, files: { name: string; data: Uint8Array }[], objects: SceneObject[]) => Promise<void>) | null = null;
  onOpenGenerate: (() => void) | null = null;
  onOpenMeshyModels: (() => void) | null = null;
  onOpenSettings: () => void = () => {};

  constructor(private ed: Editor, private cmds: Commands) {}

  async init() {
    const rf = window.rf;
    this.providers = await rf.providers();
    const s = await rf.getSettings();
    if (s?.defaultProvider && this.providers.some((p) => p.id === s.defaultProvider)) this.providerId = s.defaultProvider;
    await this.refreshKeys();
    for (const j of await rf.listJobs()) this.jobs.set(j.id, j);
    rf.onJobUpdate((job) => {
      this.jobs.set(job.id, job);
      if (job.meta?.rigTaskId) this.rigTaskId = job.meta.rigTaskId;
      if (job.state === "failed") this.ed.status(`${job.label} failed: ${job.error || job.message}`, "error");
      this.onChange();
    });
    rf.onJobResult(async (job, files) => {
      this.jobs.set(job.id, job);
      if (job.meta?.rigTaskId) this.rigTaskId = job.meta.rigTaskId;
      const tracked = this.isTracked(job.id);
      const objects: SceneObject[] = [];
      const bytes = files.map((f) => ({ name: f.name, data: f.data instanceof Uint8Array ? f.data : new Uint8Array(f.data as any) }));
      for (const f of bytes) {
        try {
          objects.push(...(await this.ed.importBytes(f.name, f.data, tracked ? { offerDecimate: false } : {})));
        } catch (e: any) {
          this.ed.status(`Couldn't import ${f.name}: ${e?.message || e}`, "error");
        }
      }
      this.cmds.vp.frame();
      this.ed.status(`${job.label}: done, imported ${files.length} file(s)`, "ok");
      if (tracked && this.onImported) {
        try {
          await this.onImported(job, bytes, objects);
        } catch (e: any) {
          this.ed.status(`Post-steps failed: ${e?.message || e}`, "error");
        }
      }
      this.onChange();
    });
    this.onChange();
  }

  async refreshKeys() {
    for (const p of this.providers) this.keys.set(p.id, await window.rf.keyStatus(p.id));
    this.onChange();
  }

  get provider(): ProviderInfo | undefined {
    return this.providers.find((p) => p.id === this.providerId);
  }

  private hasKey(p: ProviderInfo) {
    const ks = this.keys.get(p.id) || [];
    return p.keyFields.every((f) => ks.find((k) => k.fieldId === f.id)?.saved);
  }

  private optionFields(p: ProviderInfo, kind: JobKind) {
    return p.options.filter((o) => o.kinds.includes(kind)).map((o) => {
      const cur = this.options[o.id] ?? o.default;
      if (o.type === "select") return select(o.label, String(cur), o.options || [], (v) => (this.options[o.id] = v));
      if (o.type === "boolean") return checkbox(o.label, Boolean(cur), (v) => (this.options[o.id] = v), o.help);
      if (o.type === "number") return numberField(o.label, Number(cur), (v) => (this.options[o.id] = v), { step: 1000, min: 0 });
      return null;
    });
  }

  private optionValues(p: ProviderInfo, kind: JobKind) {
    const out: Record<string, string | number | boolean> = {};
    for (const o of p.options) if (o.kinds.includes(kind)) out[o.id] = this.options[o.id] ?? o.default;
    return out;
  }

  private async start(kind: JobKind, label: string, extra: Record<string, unknown>) {
    const p = this.provider!;
    try {
      const job = await window.rf.startJob(p.id, { kind, options: this.optionValues(p, kind), ...extra } as any, label);
      this.jobs.set(job.id, job);
      this.ed.status(`${label}: started`, "info");
    } catch (e: any) {
      this.ed.status(`${label}: ${e?.message || e}`, "error");
    }
    this.onChange();
  }

  private async pickImage() {
    const f = await window.rf.openFile([{ name: "Images", extensions: ["png", "jpg", "jpeg", "webp"] }], "Reference image");
    if (!f) return;
    const ext = f.name.split(".").pop()!.toLowerCase();
    const mime = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
    this.image = { name: f.name, dataUri: `data:${mime};base64,${toBase64(f.data)}` };
    this.onChange();
  }

  private async rigActive() {
    const m = this.ed.activeMesh;
    if (!m) return this.ed.status("Select the character mesh to auto-rig.", "warn");
    const glb = await this.cmds.meshGlbForRigging(m);
    if (glb.byteLength > 100 * 1024 * 1024) return this.ed.status("Meshy accepts models up to 100 MB. Decimate first (Cleanup tab).", "warn");
    const box = new THREE.Box3().setFromObject(m.object);
    const height = this.height || +(box.max.y - box.min.y).toFixed(2) || 1.7;
    await this.start("autoRig", `Auto-rig ${m.name}`, { modelGlb: glb, heightMeters: height });
  }

  private async searchAnims() {
    try {
      this.animResults = await window.rf.meshyAnimations(this.animSearch);
      if (!this.animResults.length) this.ed.status("No matching animations in the Meshy library.", "warn");
    } catch (e: any) {
      this.ed.status(`Animation library: ${e?.message || e}`, "error");
    }
    this.onChange();
  }

  render(): HTMLElement[] {
    const p = this.provider;
    if (!p) return [h("div.empty", null, "Loading providers…")];
    const out: HTMLElement[] = [];
    const genProviders = this.providers.map((x) => ({ value: x.id, label: x.name }));
    const keyOk = this.hasKey(p);
    const ks = this.keys.get(p.id) || [];
    out.push(h("div.gen-callout", null,
      button("✦ Generate from prompt / reference sheet…", () => this.onOpenGenerate?.(), { cls: "primary", title: "Reference sheets, several view images or prompt files; cost estimate; clean up / rig / VG after (Ctrl+G)" }),
      h("p.hint", null, "Or drop images / prompt files onto the viewport."),
      button("📂 My Meshy models…", () => this.onOpenMeshyModels?.(), { cls: "meshy-open", title: "Import models you already generated with your Meshy API key" })));
    out.push(section("Provider",
      select(null, p.id, genProviders, (v) => {
        this.providerId = v;
        this.options = {};
        window.rf.setSettings({ defaultProvider: v });
        this.onChange();
      }),
      keyOk
        ? h("div.key-ok", null, `✓ Key saved (encrypted) ${ks.map((k) => (k.last4 ? `••••${k.last4}` : "")).join(" ")}`, button("Settings", () => this.onOpenSettings(), { cls: "link" }))
        : h("div.key-missing", null, `No ${p.name} API key yet.`, button("Add key in Settings…", () => this.onOpenSettings(), { cls: "primary" })),
      p.id === "meshy" ? h("p.hint", null, "Meshy credits: text → 3D ≈ 30 (20 shape + 10 texture), image → 3D 20–35, auto-rig 5, animation 3 per action.") : null));

    if (p.capabilities.textTo3D) {
      const ta = h("textarea", { rows: 3, placeholder: "e.g. a stylised knight in plate armour, A-pose, full body", value: this.prompt }) as HTMLTextAreaElement;
      ta.addEventListener("input", () => (this.prompt = ta.value));
      ta.addEventListener("keydown", (e) => e.stopPropagation());
      out.push(section("Text → 3D", ta, ...this.optionFields(p, "textTo3D"),
        row(button("Generate", () => {
          if (!this.prompt.trim()) return this.ed.status("Describe the model first.", "warn");
          this.start("textTo3D", `Text → 3D: ${this.prompt.trim().slice(0, 40)}`, { prompt: this.prompt.trim() });
        }, { cls: "primary", disabled: !keyOk }))));
    }
    if (p.capabilities.imageTo3D) {
      out.push(section("Image → 3D",
        row(button(this.image ? "Change image…" : "Choose image…", () => this.pickImage()), this.image ? h("span.hint", null, this.image.name) : null),
        this.image ? h("img.thumb", { src: this.image.dataUri, alt: "reference" }) : null,
        ...this.optionFields(p, "imageTo3D"),
        row(button("Generate", () => {
          if (!this.image) return this.ed.status("Choose a reference image first.", "warn");
          this.start("imageTo3D", `Image → 3D: ${this.image.name}`, { imageDataUri: this.image.dataUri });
        }, { cls: "primary", disabled: !keyOk || !this.image }))));
    }
    if (p.capabilities.autoRig) {
      out.push(section("Auto-rig (cloud)",
        h("p.hint", null, "Sends the selected mesh (A/T-pose humanoid, textured works best) to the provider and imports the rigged result. The local Rig tab does the same offline."),
        numberField("Character height (m, 0 = measure)", this.height, (v) => (this.height = Math.max(0, v)), { step: 0.05, min: 0 }),
        row(button("Auto-rig selected mesh", () => this.rigActive(), { cls: "primary", disabled: !keyOk || !this.ed.activeMesh }))));
    }
    if (p.capabilities.animate) {
      const search = h("input", { type: "text", value: this.animSearch, placeholder: "walk, run, dance…" }) as HTMLInputElement;
      search.addEventListener("input", () => (this.animSearch = search.value));
      search.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter") this.searchAnims();
      });
      const rigInput = h("input", { type: "text", value: this.rigTaskId, placeholder: "from an auto-rig job" }) as HTMLInputElement;
      rigInput.addEventListener("change", () => (this.rigTaskId = rigInput.value.trim()));
      rigInput.addEventListener("keydown", (e) => e.stopPropagation());
      out.push(section("Animate (cloud)",
        h("label.field", null, h("span", null, "Rig task id"), rigInput),
        row(search, button("Search library", () => this.searchAnims(), { disabled: !keyOk })),
        this.animResults.length ? h("div.anim-list", null, this.animResults.slice(0, 60).map((a) => checkbox(`${a.name} · ${a.category}`, this.animPicked.has(a.action_id), (v) => {
          if (v) {
            if (this.animPicked.size >= 10) return this.ed.status("Up to 10 actions per request.", "warn");
            this.animPicked.add(a.action_id);
          } else this.animPicked.delete(a.action_id);
          this.onChange();
        }))) : null,
        row(button(`Animate (${this.animPicked.size} selected)`, () => {
          if (!this.rigTaskId) return this.ed.status("Run Auto-rig first (or paste its task id).", "warn");
          this.start("animate", `Animate (${this.animPicked.size} actions)`, { rigTaskId: this.rigTaskId, actionIds: [...this.animPicked] });
        }, { cls: "primary", disabled: !keyOk || !this.animPicked.size || !this.rigTaskId }))));
    }
    const jobs = [...this.jobs.values()].sort((a, b) => b.createdAt - a.createdAt);
    out.push(section("Jobs", jobs.length ? h("div.jobs", null, jobs.map((j) => h("div.job", { class: j.state },
      h("div.job-head", null, h("b", null, j.label), h("span.tag", null, `${KIND_LABEL[j.kind]} · ${j.state}`)),
      h("div.progress", null, h("div.bar", { style: { width: `${Math.round(j.state === "succeeded" ? 100 : j.progress)}%` } })),
      h("div.job-msg", null, j.error || j.message),
      j.state === "running" || j.state === "queued" ? button("Cancel", () => window.rf.cancelJob(j.id), { cls: "small" }) : null))) : h("p.hint", null, "No jobs yet. Results are imported into the scene automatically.")));
    return out;
  }
}
