// "Generate from prompt / reference sheet" dialog: reference sheets (auto-split into labelled views),
// separate view images, prompt files, a cost estimate before paid jobs, post-generation steps and the library.
import type { App } from "./app";
import type { CostEstimate, JobSnapshot, ProviderInfo } from "../../shared/ai-types";
import { BUILTIN_PRESETS, DEFAULT_POST_STEPS, GenSpec, PostSteps, VIEW_LABELS, ViewLabel, guessViewLabels, parsePromptFile, serializeSpec, resolvePostSteps } from "../../shared/gen-spec";
import type { LibraryEntry, LibraryFile } from "../../shared/library-types";
import { h, button, clear, select, checkbox, numberField } from "./dom";
import { openModal, confirmDialog, ModalHandle } from "./dialogs";
import { splitSheet, normalizeBox, Box } from "../gen/sheet";
import { decodeImage, cropCanvas, canvasToPng, bytesToDataUri, mimeFor, thumbnailPng, LoadedImage } from "../gen/images";
import { buildGenRequest, isWarning } from "../gen/request";
import { runPostSteps } from "./generate-post";

export const IMAGE_EXT = ["png", "jpg", "jpeg", "webp"];
export const PROMPT_EXT = ["json", "txt", "rfprompt"];
const GEN_PROVIDERS = ["meshy", "tripo", "rodin", "local"];

interface Source { name: string; kind: "sheet" | "image"; bytes: Uint8Array; mime: string; img: LoadedImage; path?: string }
interface View { source: number; label: ViewLabel; crop: Box }

/** Jobs started from this dialog, so post-steps and library results can follow the import. */
export const trackedJobs = new Map<string, { steps: PostSteps; libraryId?: string; name: string }>();

const COLORS = ["#4b8cf7", "#e8b84a", "#5cc46a", "#e0605a", "#b07cf0", "#4fd1c5", "#f08ac0", "#a0a0a0"];

export class GenerateDialog {
  sources: Source[] = [];
  views: View[] = [];
  current = 0; // source shown in the editor
  selected = -1; // selected view
  spec: GenSpec = { rigforgePrompt: 1, pose: "A", texture: true, polycount: 0 };
  provider = "meshy";
  presetId = "character";
  steps: PostSteps = { ...DEFAULT_POST_STEPS };
  presetMemory: Record<string, PostSteps> = {};
  libraryId: string | undefined;
  promptFilePath = "";
  estimate: CostEstimate | null = null;
  problems: string[] = [];
  modal: ModalHandle | null = null;
  private body = h("div.gen");
  private editor = h("canvas.gen-editor") as HTMLCanvasElement;
  /** Pointer events go to the padded wrapper so handles on the image edge are easy to grab. */
  private editorWrap = h("div.gen-editor-wrap", null, this.editor);
  private scale = 1;
  private drag: { mode: "move" | "resize" | "new"; view: number; corner?: string; start: { x: number; y: number }; orig: Box } | null = null;

  constructor(private app: App) {
    this.editorWrap.addEventListener("pointerdown", (e) => this.onDown(e));
    this.editorWrap.addEventListener("pointermove", (e) => this.onMove(e));
    this.editorWrap.addEventListener("pointerup", () => this.onUp());
    this.editorWrap.addEventListener("pointercancel", () => this.onUp());
  }

  get providers(): ProviderInfo[] {
    return this.app.ai.providers.filter((p) => GEN_PROVIDERS.includes(p.id));
  }
  get providerInfo() {
    return this.providers.find((p) => p.id === this.provider) || this.providers[0];
  }

  async open() {
    const s = await window.rf.getSettings();
    this.presetMemory = s.genPresets || {};
    if (!this.modal) {
      if (s.genProvider && GEN_PROVIDERS.includes(s.genProvider)) this.provider = s.genProvider;
      this.setPreset(s.genLastPreset || "character", false);
    }
    if (!this.modal) this.modal = openModal("Generate from prompt / reference sheet", this.body, { wide: true, onClose: () => (this.modal = null) });
    this.modal.el.classList.add("gen-dialog");
    this.render();
  }

  // ---------------- inputs ----------------

  /** Files dropped on the viewport or picked: images become views (one image = sheet to split), prompt files fill the form. */
  async addFiles(files: { name: string; data: Uint8Array; path?: string }[]) {
    const images = files.filter((f) => IMAGE_EXT.includes(ext(f.name)));
    const prompts = files.filter((f) => PROMPT_EXT.includes(ext(f.name)) || /\.rfprompt\.json$/i.test(f.name));
    for (const p of prompts) await this.loadPromptFile(p.name, new TextDecoder().decode(p.data), p.path || "");
    if (images.length === 1 && !this.sources.length) await this.addSource(images[0], "sheet");
    else for (const im of images) await this.addSource(im, images.length > 1 || this.sources.length ? "image" : "sheet");
    await this.open();
  }

  async addSource(f: { name: string; data: Uint8Array; path?: string }, kind: "sheet" | "image", crops?: { label?: ViewLabel; crop?: Box }[]) {
    const mime = mimeFor(f.name);
    let img: LoadedImage;
    try {
      img = await decodeImage(f.data, mime);
    } catch (e: any) {
      this.app.ed.status(`Couldn't read ${f.name}: ${e?.message || e}`, "error");
      return;
    }
    const idx = this.sources.push({ name: f.name, kind, bytes: f.data, mime, img, path: f.path }) - 1;
    this.current = idx;
    if (crops?.length) {
      for (const c of crops) this.views.push({ source: idx, label: c.label || this.nextLabel(), crop: c.crop ? normalizeBox(c.crop, img.width, img.height) : { x: 0, y: 0, w: img.width, h: img.height } });
    } else if (kind === "sheet") this.detect(idx);
    else this.views.push({ source: idx, label: this.nextLabel(), crop: { x: 0, y: 0, w: img.width, h: img.height } });
    this.refreshEstimate();
  }

  private nextLabel(): ViewLabel {
    const used = new Set(this.views.map((v) => v.label));
    return (["front", "right", "back", "left", "three-quarter", "top"] as ViewLabel[]).find((l) => !used.has(l)) || "other";
  }

  /** Auto-split a sheet into panels by background colour and gutters. */
  detect(idx = this.current) {
    const src = this.sources[idx];
    if (!src) return;
    this.views = this.views.filter((v) => v.source !== idx);
    const r = splitSheet(src.img.rgba);
    const boxes = r.boxes.length ? r.boxes : [{ x: 0, y: 0, w: src.img.width, h: src.img.height }];
    const labels = guessViewLabels(boxes.length);
    boxes.forEach((b, i) => this.views.push({ source: idx, label: labels[i] || "other", crop: b }));
    this.app.ed.status(`${src.name}: found ${r.boxes.length || 1} view(s). Adjust the boxes and labels, then generate.`, "info");
    this.refreshEstimate();
  }

  async loadPromptFile(name: string, text: string, filePath = "") {
    const r = parsePromptFile(text);
    if (r.errors.length) {
      this.app.ed.status(`${name}: ${r.errors.map((e) => `${e.path ? e.path + ": " : ""}${e.message}`).join("; ")}`, "error");
      return false;
    }
    for (const w of r.warnings) this.app.ed.status(`${name}: ${w.path ? w.path + ": " : ""}${w.message}`, "warn");
    this.applySpec(r.spec);
    this.promptFilePath = filePath;
    // Referenced images load relative to the prompt file (only when we know where it is).
    if (filePath) {
      if (r.spec.sheet) await this.loadRelative(filePath, r.spec.sheet, "sheet");
      for (const v of r.spec.views || []) await this.loadRelative(filePath, v.image, "image", [{ label: v.label, crop: v.crop }]);
    } else if (r.spec.sheet || r.spec.views?.length) {
      this.app.ed.status(`${name} references images; drop them too (or open the prompt file with File → Generate…).`, "warn");
    }
    return true;
  }

  private async loadRelative(base: string, rel: string, kind: "sheet" | "image", crops?: { label?: ViewLabel; crop?: Box }[]) {
    try {
      const f = await window.rf.genReadRelative(base, rel);
      await this.addSource(f, kind, crops?.some((c) => c.crop || c.label) ? crops : undefined);
    } catch (e: any) {
      this.app.ed.status(`Couldn't load ${rel}: ${e?.message || e}`, "error");
    }
  }

  applySpec(spec: GenSpec) {
    const { views: _v, sheet: _s, ...rest } = spec;
    this.spec = { ...this.spec, ...rest, rigforgePrompt: 1 };
    if (spec.provider) this.provider = spec.provider;
    if (spec.preset) this.setPreset(spec.preset, false);
    if (spec.postSteps) this.steps = resolvePostSteps({ preset: this.presetId, postSteps: spec.postSteps }, this.presets());
    this.refreshEstimate();
  }

  presets() {
    return BUILTIN_PRESETS.map((p) => ({ ...p, steps: this.presetMemory[p.id] || p.steps }));
  }

  setPreset(id: string, save = true) {
    const p = this.presets().find((x) => x.id === id) || this.presets()[0];
    this.presetId = p.id;
    this.steps = { ...p.steps };
    if (save) window.rf.setSettings({ genLastPreset: p.id });
    this.refreshEstimate();
  }

  /** Toggling a post-step remembers it for the current preset. */
  setStep<K extends keyof PostSteps>(k: K, v: PostSteps[K]) {
    this.steps = { ...this.steps, [k]: v };
    this.presetMemory = { ...this.presetMemory, [this.presetId]: { ...this.steps } };
    window.rf.setSettings({ genPresets: this.presetMemory, genLastPreset: this.presetId });
    this.refreshEstimate();
    this.render();
  }

  // ---------------- request / cost ----------------

  private async preparedViews(maxSide = 2048) {
    return this.views.map((v) => {
      const c = cropCanvas(this.sources[v.source].img.canvas, v.crop, maxSide);
      return { dataUri: c.toDataURL("image/png"), view: v.label };
    });
  }

  private specNow(): GenSpec {
    return { ...this.spec, provider: this.provider as GenSpec["provider"], preset: this.presetId, postSteps: { ...this.steps } };
  }

  private estimateTimer: any = null;
  refreshEstimate() {
    clearTimeout(this.estimateTimer);
    this.estimateTimer = setTimeout(async () => {
      const p = this.providerInfo;
      if (!p) return;
      // Small crops are enough for the estimate (it only reads labels/options).
      const views = this.views.map((v) => ({ dataUri: "data:image/png;base64,", view: v.label }));
      const b = buildGenRequest(this.specNow(), views, p);
      this.problems = b.problems;
      try {
        this.estimate = await window.rf.estimateCost(p.id, b.req);
      } catch {
        this.estimate = null;
      }
      if (this.estimate && this.steps.rig === "meshy") {
        this.estimate = { ...this.estimate, breakdown: [...this.estimate.breakdown, "Meshy auto-rig afterwards: 5 Meshy credits"] };
      }
      this.renderCost();
    }, 60);
  }

  costText(e: CostEstimate | null): string {
    if (!e) return "";
    if (e.unit === "free") return "Free (local GPU)";
    const main = e.unit === "USD" ? `$${e.amount.toFixed(2)}` : `${e.amount} credit${e.amount === 1 ? "" : "s"}`;
    return `≈ ${main}${e.unit !== "USD" && e.usd !== undefined ? ` (≈ $${e.usd.toFixed(2)})` : ""}`;
  }

  async generate() {
    const p = this.providerInfo;
    if (!p) return;
    const views = await this.preparedViews();
    const spec = this.specNow();
    const b = buildGenRequest(spec, views, p);
    const blocking = b.problems.filter((x) => !isWarning(x));
    if (blocking.length) return this.app.ed.status(blocking.join(" "), "warn");
    const keys = await window.rf.keyStatus(p.id);
    if (p.keyFields.length && !p.keyFields.every((f) => keys.find((k) => k.fieldId === f.id)?.saved)) {
      this.app.ed.status(`Add your ${p.name} API key in Settings first.`, "warn");
      return this.app.openSettings();
    }
    const est = await window.rf.estimateCost(p.id, b.req);
    if (p.paid) {
      const lines = [
        `${p.name} will charge ${this.costText(est)} for this job.`,
        ...(est?.breakdown || []).map((l) => `• ${l}`),
        ...(this.steps.rig === "meshy" ? ["• Then Meshy auto-rig: 5 Meshy credits"] : []),
        ...(est?.note ? [est.note] : []),
        ...(est?.warnings || []).map((w) => `⚠ ${w}`),
        ...b.problems.map((w) => `⚠ ${w}`),
      ];
      const ok = await confirmDialog("Send paid generation?", lines.join("\n"), `Generate (${this.costText(est)})`, "Cancel");
      if (!ok) return;
    }
    // Save (or update) the library entry first so the result can be attached to it.
    const entry = await this.saveToLibrary(true);
    const job: JobSnapshot = await window.rf.startJob(p.id, b.req, b.label);
    trackedJobs.set(job.id, { steps: { ...this.steps }, libraryId: entry?.id, name: spec.name || entry?.name || "Generated model" });
    this.app.ai.jobs.set(job.id, job);
    this.app.ai.onChange();
    window.rf.setSettings({ genProvider: p.id });
    this.app.ed.status(`${b.label}: started. It's imported when ready${this.stepsText() ? `, then: ${this.stepsText()}` : ""}.`, "info");
    this.app.props.show("ai");
    this.modal?.close();
  }

  stepsText() {
    const s = this.steps;
    return [s.cleanup && "clean up", s.rig === "humanoid" && "humanoid rig", s.rig === "meshy" && "Meshy auto-rig", s.virtualGeometry && "build .rfvg"].filter(Boolean).join(", ");
  }

  // ---------------- library ----------------

  async saveToLibrary(quiet = false): Promise<LibraryEntry | null> {
    if (!this.sources.length && !this.spec.prompt?.trim()) {
      if (!quiet) this.app.ed.status("Nothing to save yet: add a prompt or images.", "warn");
      return null;
    }
    const files: LibraryFile[] = this.sources.map((s, i) => ({ name: `source-${i}.${ext(s.name) === "jpeg" ? "jpg" : ext(s.name)}`, data: s.bytes }));
    if (this.views.length) {
      const v = this.views.find((x) => x.label === "front") || this.views[0];
      files.push({ name: "thumb.png", data: await thumbnailPng(cropCanvas(this.sources[v.source].img.canvas, v.crop, 512)) });
    }
    const spec = this.specNow();
    const name = spec.name?.trim() || spec.prompt?.trim().slice(0, 40) || this.sources[0]?.name.replace(/\.[^.]+$/, "") || "Untitled";
    const prev = this.libraryId ? await window.rf.libGet(this.libraryId).catch(() => null) : null;
    const entry = await window.rf.libSave({
      id: this.libraryId,
      name,
      spec: { ...spec, name },
      sources: this.sources.map((s, i) => ({ file: files[i].name, name: s.name, kind: s.kind })),
      views: this.views.map((v) => ({ source: v.source, label: v.label, crop: { ...v.crop } })),
      results: prev?.results || [],
      tags: spec.tags,
    }, files);
    this.libraryId = entry.id;
    if (!quiet) this.app.ed.status(`Saved "${entry.name}" to the library.`, "ok");
    return entry;
  }

  async loadEntry(id: string) {
    const e = await window.rf.libGet(id);
    this.sources = [];
    this.views = [];
    this.spec = { rigforgePrompt: 1, pose: "A", texture: true, polycount: 0 };
    this.applySpec(e.spec);
    for (const [i, s] of e.sources.entries()) {
      const data = await window.rf.libRead(id, s.file);
      await this.addSource({ name: s.name, data }, s.kind, []);
      this.views = this.views.filter((v) => v.source !== i);
    }
    this.views = e.views.map((v) => ({ source: v.source, label: v.label, crop: normalizeBox(v.crop, this.sources[v.source].img.width, this.sources[v.source].img.height) }));
    this.libraryId = e.id;
    this.current = 0;
    this.selected = -1;
    this.refreshEstimate();
  }

  async savePromptFile() {
    const data = new TextEncoder().encode(serializeSpec(this.specNow()));
    const p = await window.rf.saveFile(`${LibrarySlug(this.spec.name || "prompt")}.rfprompt.json`, data, [{ name: "RigForge prompt", extensions: ["json"] }]);
    if (p) this.app.ed.status(`Saved prompt file ${p}`, "ok");
  }

  // ---------------- crop editor ----------------

  private toImg(e: PointerEvent) {
    const r = this.editor.getBoundingClientRect();
    return { x: (e.clientX - r.left) / this.scale, y: (e.clientY - r.top) / this.scale };
  }

  private hit(p: { x: number; y: number }): { view: number; corner?: string } | null {
    const tol = 8 / this.scale;
    const vs = this.views.map((v, i) => ({ v, i })).filter((x) => x.v.source === this.current);
    for (const { v, i } of vs.reverse()) {
      const c = v.crop;
      const corners: Record<string, [number, number]> = { nw: [c.x, c.y], ne: [c.x + c.w, c.y], sw: [c.x, c.y + c.h], se: [c.x + c.w, c.y + c.h] };
      for (const [k, [x, y]] of Object.entries(corners)) if (Math.abs(p.x - x) < tol && Math.abs(p.y - y) < tol) return { view: i, corner: k };
    }
    for (const { v, i } of vs) {
      const c = v.crop;
      if (p.x >= c.x && p.x <= c.x + c.w && p.y >= c.y && p.y <= c.y + c.h) return { view: i };
    }
    return null;
  }

  private onDown(e: PointerEvent) {
    if (!this.sources[this.current]) return;
    if (e.button !== 0) return;
    const img = this.sources[this.current].img;
    const p = this.toImg(e);
    const hit = this.hit(p);
    const inside = p.x >= 0 && p.y >= 0 && p.x <= img.width && p.y <= img.height;
    if (!hit && !inside) return;
    this.editorWrap.setPointerCapture(e.pointerId);
    if (hit) {
      this.selected = hit.view;
      this.drag = { mode: hit.corner ? "resize" : "move", view: hit.view, corner: hit.corner, start: p, orig: { ...this.views[hit.view].crop } };
    } else {
      const idx = this.views.push({ source: this.current, label: this.nextLabel(), crop: { x: p.x, y: p.y, w: 1, h: 1 } }) - 1;
      this.selected = idx;
      this.drag = { mode: "new", view: idx, corner: "se", start: p, orig: { x: p.x, y: p.y, w: 0, h: 0 } };
    }
    this.drawEditor();
  }

  private onMove(e: PointerEvent) {
    const p = this.toImg(e);
    if (!this.drag) {
      const hit = this.hit(p);
      this.editorWrap.style.cursor = hit?.corner ? (hit.corner === "nw" || hit.corner === "se" ? "nwse-resize" : "nesw-resize") : hit ? "move" : "crosshair";
      return;
    }
    const d = this.drag, o = d.orig, dx = p.x - d.start.x, dy = p.y - d.start.y;
    let b: Box;
    if (d.mode === "move") b = { ...o, x: o.x + dx, y: o.y + dy };
    else {
      let x0 = o.x, y0 = o.y, x1 = o.x + o.w, y1 = o.y + o.h;
      if (d.corner!.includes("w")) x0 += dx; else x1 += dx;
      if (d.corner!.includes("n")) y0 += dy; else y1 += dy;
      b = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    }
    const src = this.sources[this.current].img;
    const v = this.views[d.view];
    if (d.mode === "move") {
      b.x = Math.max(0, Math.min(src.width - b.w, b.x));
      b.y = Math.max(0, Math.min(src.height - b.h, b.y));
      v.crop = { x: Math.round(b.x), y: Math.round(b.y), w: b.w, h: b.h };
    } else v.crop = normalizeBox(b, src.width, src.height, 1);
    this.drawEditor();
  }

  private onUp() {
    const d = this.drag;
    this.drag = null;
    if (!d) return;
    const src = this.sources[this.current].img;
    const v = this.views[d.view];
    if (d.mode === "new" && (v.crop.w < 16 || v.crop.h < 16)) {
      this.views.splice(d.view, 1);
      this.selected = -1;
    } else v.crop = normalizeBox(v.crop, src.width, src.height);
    this.render();
    this.refreshEstimate();
  }

  drawEditor() {
    const src = this.sources[this.current];
    const c = this.editor;
    if (!src) {
      c.width = 10; c.height = 10;
      return;
    }
    const maxW = 620, maxH = 460;
    this.scale = Math.min(maxW / src.img.width, maxH / src.img.height, 1.5);
    const W = Math.round(src.img.width * this.scale), H = Math.round(src.img.height * this.scale);
    if (c.width !== W || c.height !== H) { c.width = W; c.height = H; }
    c.style.width = `${W}px`;
    c.style.height = `${H}px`;
    const g = c.getContext("2d")!;
    g.clearRect(0, 0, W, H);
    g.drawImage(src.img.canvas, 0, 0, W, H);
    g.fillStyle = "rgba(0,0,0,0.35)";
    g.fillRect(0, 0, W, H);
    this.views.forEach((v, i) => {
      if (v.source !== this.current) return;
      const b = v.crop, s = this.scale, col = COLORS[i % COLORS.length];
      g.drawImage(src.img.canvas, b.x, b.y, b.w, b.h, b.x * s, b.y * s, b.w * s, b.h * s);
      g.lineWidth = i === this.selected ? 3 : 2;
      g.strokeStyle = col;
      g.strokeRect(b.x * s + 0.5, b.y * s + 0.5, b.w * s, b.h * s);
      g.fillStyle = col;
      for (const [x, y] of [[b.x, b.y], [b.x + b.w, b.y], [b.x, b.y + b.h], [b.x + b.w, b.y + b.h]]) g.fillRect(x * s - 4, y * s - 4, 8, 8);
      const tag = `${i + 1} ${v.label}`;
      g.font = "bold 12px system-ui, sans-serif";
      const tw = g.measureText(tag).width + 8;
      g.fillRect(b.x * s, b.y * s - 16 < 0 ? b.y * s : b.y * s - 16, tw, 16);
      g.fillStyle = "#111";
      g.fillText(tag, b.x * s + 4, (b.y * s - 16 < 0 ? b.y * s : b.y * s - 16) + 12);
    });
  }

  // ---------------- rendering ----------------

  private costEl = h("div.gen-cost");
  renderCost() {
    const e = this.estimate;
    clear(this.costEl);
    const p = this.providerInfo;
    this.costEl.append(...[
      h("div.gen-cost-main", null, p?.paid ? h("b", null, `Estimated cost: ${this.costText(e)}`) : h("b", null, this.costText(e) || "Free")),
      ...(e?.breakdown || []).map((l) => h("div.hint", null, l)),
      e?.note ? h("div.hint", null, e.note) : null,
      ...[...(e?.warnings || []), ...this.problems].map((w) => h("div.warn", null, `⚠ ${w}`)),
    ].filter((x): x is HTMLElement => !!x));
  }

  render() {
    const body = this.body;
    clear(body);
    const p = this.providerInfo;
    const toolbar = h("div.row.gen-toolbar", null,
      button("Add images…", () => this.pick("image"), { title: "Separate images of the same character (one view each)" }),
      button("Add reference sheet…", () => this.pick("sheet"), { title: "One image with several views (front / side / back): auto-split" }),
      button("Load prompt file…", () => this.pickPrompt()),
      button("Library…", () => openLibrary(this.app, this)),
      h("span.flex"),
      button("Clear", () => { this.sources = []; this.views = []; this.libraryId = undefined; this.selected = -1; this.refreshEstimate(); this.render(); }, { cls: "small" }),
    );
    const tabs = h("div.gen-sources", null, this.sources.map((s, i) => h("button.gen-source", {
      class: i === this.current ? "active" : "",
      title: s.name,
      onclick: () => { this.current = i; this.render(); },
    }, `${s.kind === "sheet" ? "▦" : "▣"} ${s.name}`)));
    const cur = this.sources[this.current];
    const left = h("div.gen-left", null, toolbar,
      this.sources.length ? tabs : null,
      cur ? this.editorWrap : h("div.gen-drop", null,
        h("p", null, "Drop a reference sheet, view images or a prompt file onto the 3D viewport, or use the buttons above."),
        h("p.hint", null, "No images? Write a prompt on the right for text-to-3D.")),
      cur ? h("div.row", null,
        button("Re-detect views", () => { this.detect(); this.render(); }, { title: "Split this image into panels by background and gutters" }),
        button("Whole image as one view", () => {
          this.views = this.views.filter((v) => v.source !== this.current);
          this.views.push({ source: this.current, label: this.nextLabel(), crop: { x: 0, y: 0, w: cur.img.width, h: cur.img.height } });
          this.refreshEstimate(); this.render();
        }),
        button("Remove image", () => {
          const k = this.current;
          this.sources.splice(k, 1);
          this.views = this.views.filter((v) => v.source !== k).map((v) => ({ ...v, source: v.source > k ? v.source - 1 : v.source }));
          this.current = Math.max(0, k - 1);
          this.refreshEstimate(); this.render();
        }, { cls: "small" }),
        h("span.hint", null, "Drag a box to move it, a corner to resize, empty space to add a view.")) : null,
      h("div.gen-views", null, this.views.map((v, i) => {
        const thumb = cropCanvas(this.sources[v.source].img.canvas, v.crop, 96);
        thumb.className = "gen-thumb";
        return h("div.gen-view", { class: i === this.selected ? "selected" : "", "data-view": i, onclick: () => { this.selected = i; this.current = v.source; this.render(); } },
          h("span.gen-swatch", { style: { background: COLORS[i % COLORS.length] } }, String(i + 1)),
          thumb,
          select(null, v.label, VIEW_LABELS.map((l) => ({ value: l, label: l })), (val) => { v.label = val as ViewLabel; this.refreshEstimate(); this.drawEditor(); }),
          h("span.hint", null, `${v.crop.w}×${v.crop.h}`),
          button("✕", () => { this.views.splice(i, 1); this.selected = -1; this.refreshEstimate(); this.render(); }, { cls: "icon-btn", title: "Remove view" }));
      })),
    );

    const ta = (key: "prompt" | "negativePrompt", rows: number, ph: string) => {
      const t = h("textarea", { rows, placeholder: ph, value: this.spec[key] || "", "data-field": key }) as HTMLTextAreaElement;
      t.addEventListener("input", () => { this.spec[key] = t.value; this.refreshEstimate(); });
      t.addEventListener("keydown", (e) => e.stopPropagation());
      return t;
    };
    const nameIn = h("input", { type: "text", value: this.spec.name || "", placeholder: "Name (for the library)", "data-field": "name" }) as HTMLInputElement;
    nameIn.addEventListener("input", () => (this.spec.name = nameIn.value));
    nameIn.addEventListener("keydown", (e) => e.stopPropagation());
    const modelOpt = p?.options.find((o) => ["ai_model", "model", "tier"].includes(o.id) && o.type === "select");
    const right = h("div.gen-right", null,
      h("label.field.block", null, h("span", null, "Name"), nameIn),
      h("label.field.block", null, h("span", null, "Prompt"), ta("prompt", 3, "e.g. stylised knight in plate armour, full body, A-pose")),
      h("label.field.block", null, h("span", null, "Negative prompt"), ta("negativePrompt", 2, "e.g. blurry, extra limbs, base, pedestal")),
      select("Generator", this.provider, this.providers.map((x) => ({ value: x.id, label: `${x.name}${x.paid ? "" : " (free)"}` })), (v) => {
        this.provider = v;
        this.spec.model = undefined;
        window.rf.setSettings({ genProvider: v });
        this.refreshEstimate();
        this.render();
      }),
      modelOpt ? select(modelOpt.label, String(this.spec.model || modelOpt.default), modelOpt.options || [], (v) => { this.spec.model = v; this.refreshEstimate(); }) : null,
      p?.id === "local" ? h("div.row", null, button("Test connection", async () => {
        const r = await window.rf.testKey("local");
        this.app.ed.status(r.message, r.ok ? "ok" : "error");
      }), button("Server URL…", () => this.app.openSettings(), { cls: "link" })) : null,
      select("Pose", this.spec.pose || "none", [{ value: "A", label: "A-pose (best for rigging)" }, { value: "T", label: "T-pose" }, { value: "none", label: "As in the images" }], (v) => { this.spec.pose = v as any; this.refreshEstimate(); }),
      numberField("Polycount (0 = default)", this.spec.polycount || 0, (v) => { this.spec.polycount = Math.max(0, Math.round(v)); this.refreshEstimate(); }, { step: 5000, min: 0 }),
      checkbox("Texture", this.spec.texture !== false, (v) => { this.spec.texture = v; this.refreshEstimate(); }),
      h("div.section-title", null, "After generation"),
      select("Preset", this.presetId, this.presets().map((x) => ({ value: x.id, label: x.name })), (v) => { this.setPreset(v); this.render(); }),
      h("div.gen-steps", null,
        checkbox("Clean up mesh", this.steps.cleanup, (v) => this.setStep("cleanup", v)),
        select("Rig", this.steps.rig, [{ value: "none", label: "No rig" }, { value: "humanoid", label: "RigForge humanoid fit (offline)" }, { value: "meshy", label: "Meshy auto-rig (5 credits)" }], (v) => this.setStep("rig", v as any)),
        checkbox("Build virtual geometry (.rfvg)", this.steps.virtualGeometry, (v) => this.setStep("virtualGeometry", v)),
        h("p.hint", null, "All off = import as is. Changes are remembered for this preset.")),
      this.costEl,
      h("div.row.gen-actions", null,
        button("Save to library", () => this.saveToLibrary()),
        button("Save prompt file…", () => this.savePromptFile()),
        h("span.flex"),
        button(p?.paid ? "Generate…" : "Generate", () => this.generate(), { cls: "primary" })),
    );
    body.append(h("div.gen-cols", null, left, right));
    this.drawEditor();
    this.renderCost();
  }

  private async pick(kind: "sheet" | "image") {
    const f = await window.rf.openFile([{ name: "Images", extensions: IMAGE_EXT }], kind === "sheet" ? "Reference sheet" : "View image");
    if (!f) return;
    await this.addSource(f, kind);
    this.render();
  }

  private async pickPrompt() {
    const f = await window.rf.openFile([{ name: "Prompt files", extensions: ["json", "txt"] }], "Prompt file");
    if (!f) return;
    await this.loadPromptFile(f.name, new TextDecoder().decode(f.data), f.path);
    this.render();
  }
}

const ext = (n: string) => n.split(".").pop()!.toLowerCase();
const LibrarySlug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "prompt";

// ---------------- library browser ----------------

export async function openLibrary(app: App, dlg?: GenerateDialog) {
  const body = h("div.lib");
  const search = h("input", { type: "search", placeholder: "Search name, prompt, provider, tags…", spellcheck: "false" }) as HTMLInputElement;
  search.addEventListener("keydown", (e) => e.stopPropagation());
  const list = h("div.lib-list");
  const m = openModal("Library: prompts and reference sheets", body, { wide: true });
  m.el.classList.add("lib-dialog");
  const gen = dlg || app.generate;
  const refresh = async () => {
    const items = await window.rf.libList(search.value);
    clear(list);
    if (!items.length) list.append(h("p.hint", null, search.value ? "Nothing matches." : "The library is empty. Save from the Generate dialog, or generate something (it's saved automatically)."));
    for (const it of items) {
      list.append(h("div.lib-card", { "data-id": it.id },
        it.thumbnail ? h("img.lib-thumb", { src: it.thumbnail, alt: "" }) : h("div.lib-thumb.empty", null, "◇"),
        h("div.lib-info", null,
          h("b", null, it.name),
          h("div.hint", null, `${it.provider || "—"} · ${it.views} view(s) · ${it.results} result(s) · ${new Date(it.updatedAt).toLocaleString()}`),
          it.prompt ? h("div.lib-prompt", null, it.prompt.slice(0, 140)) : null),
        h("div.lib-actions", null,
          button("Open", async () => { await gen.loadEntry(it.id); m.close(); await gen.open(); }, { cls: "small" }),
          button("Re-run", async () => { await gen.loadEntry(it.id); m.close(); await gen.open(); await gen.generate(); }, { cls: "small primary" }),
          it.results ? button("Import result", async () => {
            const e = await window.rf.libGet(it.id);
            const r = [...e.results].reverse().find((x) => x.model);
            if (!r?.model) return app.ed.status("No stored model for this entry.", "warn");
            await app.ed.importBytes(`${e.name}.glb`, await window.rf.libRead(it.id, r.model));
            app.vp.frame();
          }, { cls: "small" }) : null,
          button("Duplicate", async () => { await window.rf.libDuplicate(it.id); refresh(); }, { cls: "small" }),
          button("Delete", async () => {
            if (!(await confirmDialog("Delete library entry", `Delete "${it.name}" and its stored images and results? This can't be undone.`, "Delete", "Keep"))) return;
            await window.rf.libRemove(it.id);
            refresh();
          }, { cls: "small danger" }))));
    }
  };
  search.addEventListener("input", () => refresh());
  body.append(h("div.row", null, search, button("Open folder", () => window.rf.libReveal(), { cls: "small" })), list);
  await refresh();
  return { refresh, close: () => m.close() };
}

/** Thumbnail of the 3D viewport after import (for the library). */
export async function viewportThumbnail(app: App): Promise<Uint8Array | null> {
  try {
    const vp: any = app.vp;
    vp.renderNow?.();
    return await thumbnailPng(vp.renderer.domElement as HTMLCanvasElement, 256);
  } catch {
    return null;
  }
}

export { runPostSteps, canvasToPng, bytesToDataUri };
