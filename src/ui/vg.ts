// "Virtual Geometry" workspace: build .rfvg files, view them with the WebGPU runtime (or the WebGL
// fallback), place thousands of instances, switch debug views and read live stats.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { App } from "./app";
import { h, clear, button } from "./dom";
import { readTables, VGTables } from "../vg/format";
import { VGRenderer, VGFrameStats, VGInstance } from "../vg/runtime/renderer";
import { VGFallback } from "../vg/runtime/fallback";
import { DEBUG_VIEWS } from "../vg/runtime/layout";
import { trsY } from "../vg/runtime/camera";
import { fromThreeObject, TextureSampler } from "../vg/io/load";

type AnyRenderer = VGRenderer | VGFallback;

interface LoadedAsset { name: string; path: string; handle: number; size: number; tables: VGTables }

const fmt = (n: number) => (n >= 1e9 ? (n / 1e9).toFixed(2) + " B" : n >= 1e6 ? (n / 1e6).toFixed(2) + " M" : n >= 1e3 ? (n / 1e3).toFixed(1) + " K" : String(Math.round(n)));
const mb = (b: number) => (b / 2 ** 20).toFixed(1) + " MB";

export class VGWorkspace {
  el: HTMLElement;
  canvas = h("canvas.vg-canvas") as HTMLCanvasElement;
  private statsEl = h("div.vg-stats");
  private panel = h("div.vg-panel");
  private banner = h("div.vg-banner");
  r: AnyRenderer | null = null;
  assets: LoadedAsset[] = [];
  camera = new THREE.PerspectiveCamera(50, 1, 0.05, 1e7);
  controls: OrbitControls;
  active = false;
  private running = false;
  private inFlight = 0;
  private fps = 0;
  private lastT = performance.now();
  instanceGrid = { n: 1, spacing: 2.2, jitter: 0.25 };
  lastStats: VGFrameStats | null = null;
  private building = "";
  private initPromise: Promise<void> | null = null;
  forceFallback = false;

  constructor(private app: App, host: HTMLElement) {
    this.el = h("div.vg-view", { style: { display: "none" } }, this.canvas, this.statsEl, this.banner, this.panel);
    host.appendChild(this.el);
    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = false;
    this.controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.ROTATE, RIGHT: THREE.MOUSE.PAN };
    this.camera.position.set(0, 1, 4);
    window.rf?.onVgProgress?.((id, msg, f) => {
      if (id !== this.building) return;
      this.app.ed.events.emit("busy", `Virtual geometry: ${msg}${f !== null ? ` (${Math.round(f * 100)}%)` : ""}`);
    });
    this.canvas.addEventListener("keydown", (e) => e.stopPropagation());
    this.renderPanel();
  }

  async show(on: boolean) {
    this.active = on;
    this.el.style.display = on ? "block" : "none";
    if (on) {
      await this.ensureRenderer();
      this.loop();
    }
  }

  private ensureRenderer() {
    if (!this.initPromise) this.initPromise = (async () => {
      const gpu = this.forceFallback ? null : await VGRenderer.create(this.canvas, { poolMB: 256 }).catch((e) => { console.warn("WebGPU init failed", e); return null; });
      if (gpu) {
        this.r = gpu;
        this.banner.textContent = "";
        this.banner.style.display = "none";
      } else {
        this.r = new VGFallback(this.canvas);
        this.banner.textContent = "WebGPU is unavailable here, so this is the plain-LOD WebGL fallback (no streaming, occlusion or software raster).";
        this.banner.style.display = "block";
      }
      this.renderPanel();
    })();
    return this.initPromise;
  }

  private loop() {
    if (this.running) return;
    this.running = true;
    const tick = async () => {
      if (!this.active) { this.running = false; return; }
      requestAnimationFrame(tick);
      if (this.inFlight >= 2 || !this.r || !this.assets.length) { this.drawStats(); return; }
      this.inFlight++;
      try {
        const st = await this.renderOnce();
        if (st) this.lastStats = st;
      } catch (e: any) {
        console.error("VG frame failed", e);
      } finally {
        this.inFlight--;
      }
      const now = performance.now();
      this.fps = this.fps * 0.9 + (1000 / Math.max(now - this.lastT, 0.1)) * 0.1;
      this.lastT = now;
      this.drawStats();
    };
    requestAnimationFrame(tick);
  }

  /** Renders one frame now (also used by automation). */
  async renderOnce(): Promise<VGFrameStats | null> {
    if (!this.r || !this.assets.length) return null;
    const rect = this.el.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.max(1, Math.floor(rect.width * dpr)), hgt = Math.max(1, Math.floor(rect.height * dpr));
    if (this.canvas.width !== w || this.canvas.height !== hgt) { this.canvas.width = w; this.canvas.height = hgt; }
    this.camera.aspect = w / hgt;
    this.camera.updateMatrixWorld();
    const view = new Float32Array(this.camera.matrixWorldInverse.elements);
    const p = this.camera.position;
    return this.r.render({ view, position: [p.x, p.y, p.z], fovY: (this.camera.fov * Math.PI) / 180, near: this.camera.near }, w, hgt);
  }

  /** Renders until streaming settles (automation / screenshots). */
  async settle(maxFrames = 200) {
    let n = 0;
    for (; n < maxFrames; n++) {
      await this.renderOnce();
      const s = this.r instanceof VGRenderer ? this.r.streamer?.stats : null;
      if (!s || (s.loading === 0 && s.pending === 0 && (this.r?.lastStats?.requests ?? 0) === 0)) break;
    }
    this.lastStats = this.r?.lastStats ?? null;
    this.drawStats();
    return n + 1;
  }

  // ---------------- assets ----------------
  async openPath(path: string) {
    await this.ensureRenderer();
    const f = await window.rf.vgOpen(path);
    const tables = readTables(f.tables);
    const handle = f.handle;
    const reader = (offset: number, length: number) => window.rf.vgRead(handle, offset, length);
    await this.r!.addAsset(tables, reader, f.name);
    this.assets.push({ name: f.name, path, handle, size: f.size, tables });
    if (this.assets.length === 1) this.frameAll();
    this.applyInstances();
    this.renderPanel();
    this.app.ed.status(`Loaded ${f.name}: ${fmt(tables.header.sourceTriangles)} source triangles, ${tables.header.clusterCount} clusters, ${tables.header.pageCount} pages (${mb(f.size)}).`, "info");
  }

  async openDialog() {
    const p = await window.rf.vgPickRfvg();
    if (p) await this.guard(() => this.openPath(p));
  }

  async clearAssets() {
    for (const a of this.assets) await window.rf.vgClose(a.handle);
    this.assets = [];
    await this.r?.clearAssets();
    this.renderPanel();
  }

  private async guard(fn: () => Promise<unknown>) {
    try { await fn(); } catch (e: any) { this.app.ed.status(`Virtual geometry: ${e?.message || e}`, "error"); console.error(e); }
    finally { this.app.ed.events.emit("busy", null); }
  }

  async buildFromFileDialog() {
    const input = await window.rf.vgPickInput();
    if (!input) return;
    const out = await window.rf.vgPickOutput(input.replace(/^.*[\\/]/, "").replace(/\.[^.]+$/, "") + ".rfvg");
    if (!out) return;
    await this.guard(() => this.buildFile(input, out));
  }

  async buildFile(input: string, out: string) {
    const id = (this.building = `b${Date.now()}`);
    this.app.ed.events.emit("busy", "Virtual geometry: starting build…");
    const r = await window.rf.vgBuildFile(id, input, out);
    this.app.ed.status(`Built ${out.replace(/^.*[\\/]/, "")}: ${fmt(r.stats.leafTriangles)} triangles → ${r.stats.clusters} clusters, ${r.stats.levels} LOD levels, ${r.stats.pages} pages, ${mb(r.bytes)} in ${r.seconds.toFixed(1)} s (${r.workers} workers).`, "info");
    this.app.ed.events.emit("busy", null);
    await this.openPath(out);
    return r;
  }

  async buildFromSelected(out?: string) {
    const m = this.app.ed.activeMesh;
    if (!m) { this.app.ed.status("Select a mesh object first.", "warn"); return; }
    const target = out ?? (await window.rf.vgPickOutput(`${m.name}.rfvg`));
    if (!target) return;
    await this.guard(async () => {
      const id = (this.building = `b${Date.now()}`);
      this.app.ed.events.emit("busy", "Virtual geometry: collecting mesh…");
      const src = fromThreeObject(m.display, canvasSampler());
      const r = await window.rf.vgBuildMesh(id, m.name, src, target);
      this.app.ed.status(`Built ${m.name}: ${fmt(r.stats.leafTriangles)} triangles → ${r.stats.clusters} clusters, ${r.stats.levels} levels, ${mb(r.bytes)}.`, "info");
      this.app.ed.events.emit("busy", null);
      await this.openPath(target);
    });
  }

  // ---------------- instances / camera ----------------
  applyInstances() {
    if (!this.r || !this.assets.length) return;
    const { n, spacing, jitter } = this.instanceGrid;
    const list: VGInstance[] = [];
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const k = this.assets.length;
    const maxR = Math.max(...this.assets.map((a) => a.tables.header.sphere.r));
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      const ai = (i * n + j) % k;
      const s = this.assets[ai].tables.header.sphere;
      const sc = (maxR / s.r) * (1 + (rnd() - 0.5) * (n > 1 ? jitter : 0));
      const x = (i - (n - 1) / 2) * spacing * maxR * 2, z = (j - (n - 1) / 2) * spacing * maxR * 2;
      const rot = n > 1 ? rnd() * Math.PI * 2 : 0;
      const m = trsY(0, 0, 0, rot, sc);
      // place the asset's bounding-sphere centre at (x, ?, z)
      const cx = m[0] * s.x + m[4] * s.y + m[8] * s.z, cy = m[1] * s.x + m[5] * s.y + m[9] * s.z, cz = m[2] * s.x + m[6] * s.y + m[10] * s.z;
      m[12] = x - cx; m[13] = -cy; m[14] = z - cz;
      list.push({ asset: ai, matrix: m });
    }
    this.r.setInstances(list);
    this.renderPanel();
  }

  frameAll() {
    if (!this.assets.length) return;
    const maxR = Math.max(...this.assets.map((a) => a.tables.header.sphere.r));
    const { n, spacing } = this.instanceGrid;
    const extent = n > 1 ? (n * spacing * maxR * 2) / 2 : maxR;
    this.camera.near = Math.max(maxR * 0.002, 1e-4);
    this.camera.far = 1e9;
    this.camera.position.set(extent * 0.35, extent * (n > 1 ? 0.25 : 0.3), extent * 2.2);
    this.controls.target.set(0, 0, 0);
    this.controls.update();
  }

  setSetting(k: string, v: any) {
    if (!this.r) return;
    (this.r.settings as any)[k] = v;
    this.renderPanel();
  }

  // ---------------- UI ----------------
  private drawStats() {
    const s = this.lastStats;
    const r = this.r;
    clear(this.statsEl);
    if (!r) { this.statsEl.textContent = "Starting renderer…"; return; }
    if (!s) { this.statsEl.textContent = this.assets.length ? "Rendering…" : "Open or build a .rfvg to start."; return; }
    const isGpu = r instanceof VGRenderer;
    const rows: [string, string][] = [
      ["Backend", isGpu ? `WebGPU · ${(r as VGRenderer).adapterInfo || "adapter"}` : "WebGL fallback"],
      ["Triangles", `${fmt(s.trianglesHW + s.trianglesSW)} drawn  (HW ${fmt(s.trianglesHW)} · SW ${fmt(s.trianglesSW)})`],
      ["Source", `${fmt(s.sourceTriangles)} per copy · ${fmt(s.sourceTriangles * s.instances)} total`],
      ["Instances", `${s.instancesVisible} / ${s.instances} visible · ${s.instancesFrustumCulled} frustum · ${s.instancesOccluded} occluded`],
    ];
    if (isGpu) rows.push(
      ["Clusters", `${fmt(s.clustersHW + s.clustersSW)} drawn (HW ${fmt(s.clustersHW)} · SW ${fmt(s.clustersSW)} · post ${fmt(s.clustersPostPass)})`],
      ["Culling", `${fmt(s.clustersFrustumCulled)} frustum · ${fmt(s.clustersOccluded)} occluded · ${fmt(s.nodesVisited)} BVH nodes`],
      ["Streaming", `${s.residentPages} / ${s.totalPages} pages · pool ${s.poolMB.toFixed(0)} MB · ${s.requests} requests`],
      ["VRAM", `${s.vramMB.toFixed(0)} MB`],
      ["Frame", `GPU ${s.gpuMs !== null ? s.gpuMs.toFixed(2) + " ms" : "n/a"} · CPU ${s.cpuMs.toFixed(2)} ms · ${this.fps.toFixed(0)} fps${s.overflow ? " · ⚠ overflow" : ""}`],
    );
    else rows.push(["Frame", `CPU ${s.cpuMs.toFixed(2)} ms · ${this.fps.toFixed(0)} fps`]);
    for (const [k, v] of rows) this.statsEl.appendChild(h("div.vg-stat", null, h("span.k", null, k), h("span.v", null, v)));
  }

  renderPanel() {
    const p = this.panel;
    clear(p);
    const r = this.r;
    const st = r?.settings;
    const isGpu = r instanceof VGRenderer;
    p.appendChild(h("div.vg-title", null, "Virtual Geometry"));
    p.appendChild(h("div.vg-row", null,
      button("Build from file…", () => this.buildFromFileDialog(), { title: "glTF/GLB, FBX, OBJ, PLY, STL → .rfvg (runs in worker threads)" }),
      button("Build selected", () => this.buildFromSelected(), { title: "Build the active mesh object", disabled: !this.app.ed.activeMesh })));
    p.appendChild(h("div.vg-row", null, button("Open .rfvg…", () => this.openDialog()), button("Clear", () => this.clearAssets(), { disabled: !this.assets.length })));
    if (this.assets.length) {
      p.appendChild(h("div.vg-sub", null, "Assets"));
      for (const a of this.assets) {
        const hh = a.tables.header;
        p.appendChild(h("div.vg-asset", null, h("b", null, a.name), h("div.hint", null, `${fmt(hh.sourceTriangles)} tris · ${hh.clusterCount} clusters · ${hh.levels} levels · ${hh.pageCount} pages · ${mb(a.size)}`)));
      }
    }
    p.appendChild(h("div.vg-sub", null, "Instances"));
    const num = (label: string, value: number, step: number, on: (v: number) => void, min = 0) => {
      const inp = h("input", { type: "number", value: String(value), step: String(step), min: String(min) }) as HTMLInputElement;
      inp.addEventListener("keydown", (e) => e.stopPropagation());
      inp.addEventListener("change", () => { const v = parseFloat(inp.value); if (Number.isFinite(v)) on(v); });
      return h("label.vg-field", null, h("span", null, label), inp);
    };
    p.appendChild(num("Grid N × N", this.instanceGrid.n, 1, (v) => { this.instanceGrid.n = Math.max(1, Math.min(512, Math.round(v))); this.applyInstances(); }, 1));
    p.appendChild(num("Spacing (× size)", this.instanceGrid.spacing, 0.1, (v) => { this.instanceGrid.spacing = Math.max(0.5, v); this.applyInstances(); }));
    p.appendChild(h("div.vg-row", null, button("Frame all", () => this.frameAll()), h("span.hint", null, `${this.instanceGrid.n * this.instanceGrid.n} copies`)));
    if (!st) { p.appendChild(h("div.hint", null, "Starting renderer…")); return; }
    p.appendChild(h("div.vg-sub", null, "View"));
    const sel = h("select", { onchange: (e: Event) => this.setSetting("debugView", +(e.target as HTMLSelectElement).value) },
      ...DEBUG_VIEWS.map((v, i) => h("option", { value: String(i), selected: i === st.debugView }, v))) as HTMLSelectElement;
    p.appendChild(h("label.vg-field", null, h("span", null, "Debug view"), sel));
    const slider = h("input", { type: "range", min: "0.25", max: "16", step: "0.25", value: String(st.threshold) }) as HTMLInputElement;
    const sv = h("span.hint", null, `${st.threshold} px`);
    slider.addEventListener("input", () => { st.threshold = +slider.value; sv.textContent = `${st.threshold} px`; });
    p.appendChild(h("label.vg-field", null, h("span", null, "Error threshold"), slider, sv));
    const chk = (k: keyof typeof st, label: string, title: string, enabled = true) =>
      h("label.vg-check", { title }, h("input", { type: "checkbox", checked: !!st[k], disabled: !enabled, onchange: (e: Event) => this.setSetting(k, (e.target as HTMLInputElement).checked) }), label);
    p.appendChild(chk("lod", "LOD (cluster DAG cut)", "Off = draw the finest resident level everywhere"));
    p.appendChild(chk("frustum", "Frustum culling", "Instances, BVH nodes and clusters"));
    p.appendChild(chk("occlusion", "Occlusion culling (two-pass HZB)", "", isGpu));
    p.appendChild(chk("softwareRaster", "Software raster for tiny triangles", "", isGpu));
    p.appendChild(chk("streaming", "Stream pages on demand", "", isGpu));
    p.appendChild(chk("freeze", "Freeze culling (fly around the last cut)", "", isGpu));
    p.appendChild(h("div.hint", null, isGpu ? "Orbit: left/middle drag · Pan: right drag · Zoom: wheel" : "WebGL fallback: 4 discrete LOD cuts per asset."));
  }
}

/** Samples three.js textures on the CPU (for baking base colour into vertex colours). */
export function canvasSampler(): TextureSampler {
  const cache = new Map<THREE.Texture, { w: number; h: number; d: Uint8ClampedArray } | null>();
  return (tex, u, v) => {
    let img = cache.get(tex);
    if (img === undefined) {
      img = null;
      const src = tex.image as any;
      try {
        if (src?.data && src.width) img = { w: src.width, h: src.height, d: new Uint8ClampedArray(src.data.buffer ?? src.data) };
        else if (src?.width) {
          const c = document.createElement("canvas");
          c.width = src.width; c.height = src.height;
          const g = c.getContext("2d")!;
          g.drawImage(src, 0, 0);
          img = { w: c.width, h: c.height, d: g.getImageData(0, 0, c.width, c.height).data };
        }
      } catch { img = null; }
      cache.set(tex, img);
    }
    if (!img) return null;
    u -= Math.floor(u); v -= Math.floor(v);
    const x = Math.min(img.w - 1, Math.floor(u * img.w));
    const y = Math.min(img.h - 1, Math.floor((tex.flipY ? 1 - v : v) * img.h));
    const o = (y * img.w + x) * 4;
    return [img.d[o], img.d[o + 1], img.d[o + 2]];
  };
}
