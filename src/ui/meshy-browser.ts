// "My Meshy models": browse and import models the user already generated through the Meshy API.
import type { App } from "./app";
import type { MeshyFormat, MeshyListType, MeshyModelItem } from "../../shared/meshy-library-types";
import { MESHY_LIST_TYPES } from "../../shared/meshy-library-types";
import type { JobSnapshot } from "../../shared/ai-types";
import { h, button, clear, select, checkbox } from "./dom";
import { openModal, ModalHandle } from "./dialogs";
import { runPostSteps } from "./generate-post";

const TYPE_LABEL: Record<string, string> = {
  all: "All types", "text-to-3d": "Text → 3D", "image-to-3d": "Image → 3D", "multi-image-to-3d": "Multi-image → 3D",
  remesh: "Remesh", retexture: "Retexture", rig: "Rigging", animate: "Animation",
};

export const MESHY_BROWSER_HINT =
  "Lists models made with your Meshy API key (from RigForge or any other app). Models made on the meshy.ai website (Workspace) are not available through Meshy's API, so they don't appear here: download them from meshy.ai (GLB or FBX) and import with Ctrl+I. Meshy deletes API models after your plan's retention period (Pro 3 days, Studio 14 days).";

export function relTime(ms: number, now = Date.now()): string {
  const d = ms - now, a = Math.abs(d);
  const units: [number, string][] = [[86400000, "d"], [3600000, "h"], [60000, "min"]];
  for (const [u, n] of units) if (a >= u) { const v = Math.round(a / u); return d > 0 ? `in ${v} ${n}` : `${v} ${n} ago`; }
  return d > 0 ? "in <1 min" : "just now";
}

export class MeshyBrowser {
  items: MeshyModelItem[] = [];
  type: MeshyListType = "all";
  search = "";
  format: MeshyFormat | "auto" = "auto";
  page = 0;
  hasMore = true;
  loading = false;
  error = "";
  api: "v1" | "v2" | "" = "";
  modal: ModalHandle | null = null;
  private body = h("div.meshy-browser");
  private grid = h("div.meshy-grid");
  private thumbs = new Map<string, string | null>();
  private observer: IntersectionObserver | null = null;

  constructor(private app: App) {}

  async open() {
    const keys = await window.rf.keyStatus("meshy");
    if (!keys.some((k) => k.saved)) {
      this.app.ed.status("Add your Meshy API key in Settings to browse your Meshy models.", "warn");
      return this.app.openSettings();
    }
    if (!this.modal) {
      this.modal = openModal("My Meshy models", this.body, { wide: true, onClose: () => { this.modal = null; this.observer?.disconnect(); } });
      this.modal.el.classList.add("meshy-dialog");
    }
    this.renderShell();
    await this.refresh();
  }

  private loadToken = 0;
  pageSize = 24;

  async refresh() {
    this.loadToken++;
    this.items = [];
    this.page = 0;
    this.hasMore = true;
    this.error = "";
    this.renderGrid();
    await this.loadMore();
  }

  async loadMore() {
    if (this.loading || !this.hasMore) return;
    this.loading = true;
    this.renderGrid();
    for (;;) {
      const token = this.loadToken;
      try {
        const r = await window.rf.meshyList({ type: this.type, page: this.page + 1, pageSize: this.pageSize });
        if (token !== this.loadToken) continue; // a refresh/filter change happened meanwhile: drop this page
        this.page = r.page;
        this.hasMore = r.hasMore && r.page < 255;
        this.api = r.api;
        const seen = new Set(this.items.map((i) => i.id));
        this.items.push(...r.items.filter((i) => !seen.has(i.id)));
      } catch (e: any) {
        if (token !== this.loadToken) continue;
        this.error = e?.message || String(e);
        this.hasMore = false;
      }
      break;
    }
    this.loading = false;
    this.renderGrid();
  }

  visible(): MeshyModelItem[] {
    const words = this.search.toLowerCase().split(/\s+/).filter(Boolean);
    return this.items.filter((i) => {
      const hay = `${i.name} ${i.type} ${i.id} ${i.status}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }

  private renderShell() {
    const b = this.body;
    clear(b);
    const gen = this.app.generate;
    const search = h("input", { type: "search", placeholder: "Search prompt, type or id…", value: this.search, spellcheck: "false" }) as HTMLInputElement;
    search.addEventListener("keydown", (e) => e.stopPropagation());
    search.addEventListener("input", () => { this.search = search.value; this.renderGrid(); });
    b.append(
      h("p.hint.meshy-hint", null, MESHY_BROWSER_HINT),
      h("div.row.meshy-toolbar", null,
        select(null, this.type, MESHY_LIST_TYPES.map((t) => ({ value: t, label: TYPE_LABEL[t] || t })), (v) => { this.type = v as MeshyListType; this.refresh(); }),
        search,
        button("↻ Refresh", () => this.refresh(), { cls: "small" }),
        h("span.flex"),
        select("Format", this.format, [{ value: "auto", label: "Best (GLB → FBX → OBJ)" }, { value: "glb", label: "GLB" }, { value: "fbx", label: "FBX" }, { value: "obj", label: "OBJ (no textures/skin)" }], (v) => (this.format = v as any))),
      h("div.row.meshy-steps", null,
        select("After import", gen.presetId, gen.presets().map((x) => ({ value: x.id, label: x.name })), (v) => { gen.setPreset(v); this.renderShell(); this.renderGrid(); }),
        checkbox("Clean up", gen.steps.cleanup, (v) => gen.setStep("cleanup", v)),
        select(null, gen.steps.rig, [{ value: "none", label: "No rig" }, { value: "humanoid", label: "Humanoid fit" }, { value: "meshy", label: "Meshy auto-rig (5 cr)" }], (v) => gen.setStep("rig", v as any)),
        checkbox("Build .rfvg", gen.steps.virtualGeometry, (v) => gen.setStep("virtualGeometry", v))),
      this.grid,
    );
  }

  renderGrid() {
    const g = this.grid;
    const keep = g.scrollTop;
    clear(g);
    const list = this.visible();
    for (const it of list) g.append(this.card(it));
    if (this.error) g.append(h("div.meshy-error.warn", null, `⚠ ${this.error}`));
    else if (!this.loading && !this.items.length) g.append(h("p.hint.meshy-empty", null, "No API-made models on this Meshy account yet (website models aren't listed; see above)."));
    else if (!this.loading && this.items.length && !list.length) g.append(h("p.hint", null, "Nothing on the loaded pages matches."));
    if (this.loading) g.append(h("div.hint.meshy-loading", null, "Loading…"));
    if (this.hasMore && !this.loading && !this.error) g.append(button("Load more", () => this.loadMore(), { cls: "small meshy-more" }));
    g.scrollTop = keep;
    this.watchMore();
  }

  /** Infinite scroll: loads the next page when "Load more" scrolls into view (root = the grid). */
  private watchMore() {
    this.observer?.disconnect();
    const more = this.grid.querySelector<HTMLElement>(".meshy-more");
    if (!more || typeof IntersectionObserver === "undefined") return;
    this.observer = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && this.loadMore(), { root: this.grid, rootMargin: "120px" });
    this.observer.observe(more);
  }

  private card(it: MeshyModelItem) {
    const img = h("img.meshy-thumb", { alt: "" }) as HTMLImageElement;
    const cached = this.thumbs.get(it.id);
    if (cached) img.src = cached;
    else if (it.thumbnailUrl && cached === undefined) {
      this.thumbs.set(it.id, null);
      window.rf.meshyThumb(it.thumbnailUrl).then((d) => {
        this.thumbs.set(it.id, d);
        if (!d) return;
        for (const el of document.querySelectorAll<HTMLImageElement>(`.meshy-card[data-id="${CSS.escape(it.id)}"] img.meshy-thumb`)) el.src = d;
      });
    }
    const done = it.status === "SUCCEEDED";
    const expired = it.expiresAt !== null && it.expiresAt < Date.now();
    // Past expires_at: still offer Import (the task is re-fetched first; the download reports if Meshy deleted it).
    const canImport = done && it.formats.some((f) => f === "glb" || f === "fbx" || f === "obj");
    return h("div.meshy-card", { "data-id": it.id, "data-type": it.type, class: done ? "" : "pending" },
      img,
      h("div.meshy-info", null,
        h("b", { title: it.name }, it.name),
        h("div.hint", null, `${TYPE_LABEL[it.type] || it.type} · ${it.createdAt ? new Date(it.createdAt).toLocaleString() : ""}`),
        h("div.hint", null,
          h("span", { class: `meshy-status ${it.status.toLowerCase()}` }, done ? "✓ done" : `${it.status.toLowerCase().replace("_", " ")}${it.progress ? ` ${it.progress}%` : ""}`),
          it.formats.length ? ` · ${it.formats.join(", ").toUpperCase()}` : "",
          it.expiresAt ? ` · ${expired ? "expired" : `expires ${relTime(it.expiresAt)}`}` : "")),
      h("div.meshy-actions", null,
        button("Import", () => this.importItem(it), { cls: "small primary", disabled: !canImport, title: canImport ? (expired ? "Past Meshy's expiry date: tries a fresh link; reports if Meshy deleted it" : "Download (fresh link) and import") : "Not finished or no importable model" }),
        it.isRig && done ? button("Use as rig task", () => this.useAsRig(it), { cls: "small", title: "Use this rigging task for Meshy animations (AI tab → Animate)" }) : null));
  }

  useAsRig(it: MeshyModelItem) {
    this.app.ai.rigTaskId = it.id;
    this.app.ai.onChange();
    this.app.ed.status(`Rig task set to ${it.id}. Pick animations in the AI tab → Animate.`, "ok");
  }

  async importItem(it: MeshyModelItem) {
    const ed = this.app.ed;
    ed.events.emit("busy", `Downloading ${it.name} from Meshy…`);
    try {
      const fmt = this.format === "auto" ? undefined : this.format;
      const f = await window.rf.meshyDownload(it.id, it.type, fmt);
      if (fmt && f.format !== fmt) ed.status(`No ${fmt.toUpperCase()} for this task; imported ${f.format.toUpperCase()} instead.`, "warn");
      const data = f.data instanceof Uint8Array ? f.data : new Uint8Array(f.data as any);
      ed.events.emit("busy", null);
      const objs = await ed.importBytes(f.name, data, { offerDecimate: false });
      this.app.vp.frame();
      // Keep a library entry so the result (and any .rfvg) has a home.
      const entry = await window.rf.libSave({
        name: it.name, spec: { rigforgePrompt: 1, name: it.name, prompt: it.name, provider: "meshy", tags: ["meshy-import", it.type] },
        sources: [], views: [], results: [], tags: ["meshy-import"],
      }, []);
      const job: JobSnapshot = { id: `meshy-import-${it.id}`, providerId: "meshy", kind: "imageTo3D", label: `Meshy: ${it.name}`, state: "succeeded", progress: 100, message: "", createdAt: Date.now(), providerTaskId: it.id, meta: it.credits ? { cost: `${it.credits} credits` } : undefined };
      if (it.isRig) this.useAsRig(it);
      const steps = { ...this.app.generate.steps };
      // A Meshy rig result already has a skeleton: don't fit another one on top.
      if (it.isRig || it.type === "animate") steps.rig = "none";
      await runPostSteps(this.app, job, [{ name: f.name, data }], objs, steps, entry.id);
      this.modal?.close();
    } catch (e: any) {
      ed.status(`Couldn't import ${it.name}: ${e?.message || e}`, "error");
    } finally {
      ed.events.emit("busy", null);
    }
  }
}
