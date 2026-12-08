// Headless test/benchmark page for the VG runtime (scripts/vg-harness). Not part of the app bundle.
import { readTables } from "./format";
import { VGRenderer, VGInstance } from "./runtime/renderer";
import { VGFallback } from "./runtime/fallback";
import { lookAt, trsY } from "./runtime/camera";
import { readHeader } from "./format";
import { selectBVH } from "./select";

const req = (window as any).require;
const fs = req("fs");

let r: any = null;
const canvas = document.getElementById("c") as HTMLCanvasElement;
let cam = { eye: [0, 0, 3], target: [0, 0, 0], fovY: 0.9, near: 0.01 };
const assets: { radius: number; center: number[] }[] = [];

function reader(path: string) {
  const fd = fs.openSync(path, "r");
  return async (offset: number, length: number) => {
    const b = Buffer.alloc(length);
    await new Promise<void>((res, rej) => fs.read(fd, b, 0, length, offset, (e: any) => (e ? rej(e) : res())));
    return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  };
}

const api = {
  async init(poolMB = 256, fallback = false) {
    r = fallback ? new VGFallback(canvas) : await VGRenderer.create(canvas, { poolMB });
    if (!r) return "no webgpu";
    return r.adapterInfo || "ok";
  },
  async load(path: string) {
    const fd = fs.openSync(path, "r");
    const head = Buffer.alloc(128);
    fs.readSync(fd, head, 0, 128, 0);
    const h = readHeader(new Uint8Array(head.buffer, head.byteOffset, 128));
    const tb = Buffer.alloc(h.pageDataOffset);
    fs.readSync(fd, tb, 0, h.pageDataOffset, 0);
    fs.closeSync(fd);
    const t = readTables(new Uint8Array(tb.buffer, tb.byteOffset, tb.byteLength));
    const idx = await r!.addAsset(t, reader(path), path.split("/").pop());
    assets.push({ radius: h.sphere.r, center: [h.sphere.x, h.sphere.y, h.sphere.z] });
    return { idx, header: { ...h }, meta: t.meta };
  },
  instances(list: { asset: number; x: number; y: number; z: number; rot?: number; s?: number; color?: number }[]) {
    const inst: VGInstance[] = list.map((l) => ({ asset: l.asset, matrix: trsY(l.x, l.y, l.z, l.rot ?? 0, l.s ?? 1), color: l.color }));
    r!.setInstances(inst);
    return inst.length;
  },
  grid(asset: number, n: number, spacing: number, jitter = 0.3) {
    const a = assets[asset];
    const list = [];
    let seed = 7;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      list.push({ asset, x: (i - (n - 1) / 2) * spacing - a.center[0], y: -a.center[1], z: (j - (n - 1) / 2) * spacing - a.center[2], rot: rnd() * 6.28, s: 1 + (rnd() - 0.5) * jitter });
    }
    return api.instances(list);
  },
  camera(eye: number[], target: number[], fovY = 0.9, near = 0.01) { cam = { eye, target, fovY, near }; },
  settings(s: any) { Object.assign(r!.settings, s); return { ...r!.settings }; },
  async frame() {
    const view = lookAt(cam.eye, cam.target);
    return r!.render({ view, position: cam.eye as any, fovY: cam.fovY, near: cam.near }, canvas.width, canvas.height);
  },
  async frames(n: number) {
    let st;
    const t0 = performance.now();
    for (let i = 0; i < n; i++) st = await api.frame();
    return { stats: st, wallMsPerFrame: (performance.now() - t0) / n };
  },
  async settle(max = 200) {
    if (!r.settle) { await api.frame(); return { frames: 1, stats: r.lastStats }; }
    const n = await r!.settle(() => api.frame(), max);
    return { frames: n, stream: { ...r!.streamer!.stats }, stats: r!.lastStats };
  },
  /** CPU reference cut for the current camera + current residency (single instance at identity-translated asset 0). */
  cpuSelect(threshold: number, offset: number[] = [0, 0, 0]) {
    const a = r!.assets[0];
    const st = r!.streamer!;
    const eye = [cam.eye[0] - offset[0], cam.eye[1] - offset[1], cam.eye[2] - offset[2]] as [number, number, number];
    const res = selectBVH(a.tables, { eye, screenHeight: canvas.height, fovY: cam.fovY, znear: cam.near }, threshold, (p) => st.slotOf[a.pageBase + p] >= 0);
    let tris = 0;
    for (const c of res.clusters) tris += a.tables.clusters[c * 24 + 18] >>> 16;
    return { clusters: res.clusters.length, triangles: tris, requests: res.requests.size };
  },
  streamStats() { return { ...r!.streamer!.stats }; },
  resize(w: number, h: number) { canvas.width = w; canvas.height = h; canvas.style.width = w + "px"; canvas.style.height = h + "px"; },
};
(window as any).VG = api;
(window as any).VG_READY = true;
