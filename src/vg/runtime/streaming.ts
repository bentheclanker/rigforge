// Page residency manager: GPU feedback (requests + last-used frame per page) drives async reads,
// LRU eviction and uploads into a fixed pool of page slots.
//
// Invariants (proved in tests/vg.test.ts with the CPU reference cut):
//  * root pages (coarsest clusters) are always resident;
//  * a page is made resident only after all of its deps (pages holding the coarser clusters its groups
//    simplify into) are resident;
//  * a page is evicted only if no resident page depends on it.
// Together these make every frame's cut watertight whatever subset of pages is resident.
import { MeshoptDecoder } from "../build/meshopt";
import { VGTables, decodePage, pageTriangleBases } from "../format";
import { PAGE_SLOT_VERTS } from "./layout";

export type PageReader = (offset: number, length: number) => Promise<Uint8Array>;

export interface StreamAsset {
  tables: VGTables;
  reader: PageReader;
  pageBase: number;
  triBases?: Map<number, Uint32Array>;
}

export interface StreamStats {
  resident: number;
  slots: number;
  loading: number;
  pending: number;
  loadedTotal: number;
  evictedTotal: number;
  bytesRead: number;
  budgetFull: number;
  uploadsLastFrame: number;
}

export class PageStreamer {
  readonly slotOf: Int32Array;
  private pageOfSlot: Int32Array;
  private freeSlots: number[] = [];
  private lastUsed: Uint32Array;
  private dependents: Uint16Array;
  private isRoot: Uint8Array;
  private owner: Int32Array; // global page -> asset index
  private loading = new Map<number, Promise<void>>();
  private ready = new Map<number, Uint8Array>(); // fetched, waiting for deps/upload
  private wanted = new Set<number>();
  stats: StreamStats;
  frame = 0;
  maxConcurrentReads = 16;
  maxUploadsPerFrame = 48;
  onUpload?: (globalPage: number, slot: number, vertices: Uint32Array, triangles: Uint32Array) => void;
  onEvict?: (globalPage: number, slot: number) => void;

  constructor(public assets: StreamAsset[], public totalPages: number, public slotCount: number) {
    this.slotOf = new Int32Array(totalPages).fill(-1);
    this.pageOfSlot = new Int32Array(slotCount).fill(-1);
    for (let s = slotCount - 1; s >= 0; s--) this.freeSlots.push(s);
    this.lastUsed = new Uint32Array(totalPages);
    this.dependents = new Uint16Array(totalPages);
    this.isRoot = new Uint8Array(totalPages);
    this.owner = new Int32Array(totalPages).fill(-1);
    assets.forEach((a, ai) => {
      for (let p = 0; p < a.tables.pages.length; p++) this.owner[a.pageBase + p] = ai;
      for (let r = 0; r < a.tables.header.rootPageCount; r++) this.isRoot[a.pageBase + r] = 1;
    });
    this.stats = { resident: 0, slots: slotCount, loading: 0, pending: 0, loadedTotal: 0, evictedTotal: 0, bytesRead: 0, budgetFull: 0, uploadsLastFrame: 0 };
  }

  deps(g: number): number[] {
    const a = this.assets[this.owner[g]];
    return a.tables.pages[g - a.pageBase].deps.map((d) => d + a.pageBase);
  }
  resident(g: number) { return this.slotOf[g] >= 0; }

  /** Loads every root page (await before the first frame). */
  async loadRoots() {
    const roots: number[] = [];
    for (let g = 0; g < this.totalPages; g++) if (this.isRoot[g]) roots.push(g);
    if (roots.length > this.slotCount) throw new Error(`Streaming pool too small: ${roots.length} root pages > ${this.slotCount} slots.`);
    await Promise.all(roots.map((g) => this.fetch(g)));
    for (const g of roots) this.upload(g);
  }

  /** Feed GPU feedback: requested pages and per-page last-used frame numbers (frame+1, 0 = never). */
  feedback(requests: Iterable<number>, used: Uint32Array | null, frame: number) {
    this.frame = frame;
    if (used) for (let g = 0; g < this.totalPages; g++) if (used[g] > this.lastUsed[g]) this.lastUsed[g] = used[g];
    for (const r of requests) if (r < this.totalPages && !this.resident(r)) this.wanted.add(r);
  }

  /** Call once per frame: schedules reads and performs uploads (deps first). */
  update() {
    let uploads = 0;
    // schedule reads: wanted pages + their missing deps (deps first)
    const order: number[] = [];
    const seen = new Set<number>();
    const visit = (g: number) => {
      if (seen.has(g) || this.resident(g)) return;
      seen.add(g);
      for (const d of this.deps(g)) visit(d);
      order.push(g);
    };
    for (const g of this.wanted) visit(g);
    for (const g of order) {
      if (this.loading.size >= this.maxConcurrentReads) break;
      if (!this.ready.has(g) && !this.loading.has(g)) this.fetch(g);
    }
    // upload pages whose deps are resident
    for (const g of order) {
      if (uploads >= this.maxUploadsPerFrame) break;
      if (!this.ready.has(g)) continue;
      if (!this.deps(g).every((d) => this.resident(d))) continue;
      if (!this.upload(g)) { this.stats.budgetFull++; break; }
      uploads++;
      this.wanted.delete(g);
    }
    for (const g of [...this.wanted]) if (this.resident(g)) this.wanted.delete(g);
    // drop stale wants so the queue tracks the current view
    if (this.wanted.size > 4096) this.wanted.clear();
    this.stats.uploadsLastFrame = uploads;
    this.stats.loading = this.loading.size;
    this.stats.pending = this.wanted.size;
    return uploads;
  }

  private fetch(g: number): Promise<void> {
    const a = this.assets[this.owner[g]];
    const e = a.tables.pages[g - a.pageBase];
    const p = a.reader(e.fileOffset, e.vertexBytes + e.indexBytes).then(
      (bytes) => { this.ready.set(g, bytes); this.stats.bytesRead += bytes.byteLength; },
      (err) => { console.error("VG page read failed", g, err); },
    ).finally(() => this.loading.delete(g));
    this.loading.set(g, p);
    return p;
  }

  private evictOne(): boolean {
    let best = -1, bestUsed = Infinity;
    const guard = this.frame > 2 ? this.frame - 2 : 0;
    for (let s = 0; s < this.slotCount; s++) {
      const g = this.pageOfSlot[s];
      if (g < 0 || this.isRoot[g] || this.dependents[g] > 0) continue;
      const u = this.lastUsed[g];
      if (u >= guard) continue;
      if (u < bestUsed) { bestUsed = u; best = g; }
    }
    if (best < 0) return false;
    this.evict(best);
    return true;
  }

  evict(g: number) {
    const s = this.slotOf[g];
    if (s < 0) return;
    this.slotOf[g] = -1;
    this.pageOfSlot[s] = -1;
    this.freeSlots.push(s);
    for (const d of this.deps(g)) this.dependents[d]--;
    this.stats.resident--;
    this.stats.evictedTotal++;
    this.onEvict?.(g, s);
  }

  private upload(g: number): boolean {
    if (!this.freeSlots.length && !this.evictOne()) return false;
    const bytes = this.ready.get(g)!;
    const a = this.assets[this.owner[g]];
    const local = g - a.pageBase;
    if (!a.triBases) a.triBases = pageTriangleBases(a.tables);
    const bases = a.triBases.get(local)!;
    const page = decodePage(MeshoptDecoder, a.tables.pages[local], bytes, (t) => bases[t]);
    const s = this.freeSlots.pop()!;
    this.slotOf[g] = s;
    this.pageOfSlot[s] = g;
    for (const d of this.deps(g)) this.dependents[d]++;
    this.ready.delete(g);
    this.lastUsed[g] = this.frame + 1;
    this.stats.resident++;
    this.stats.loadedTotal++;
    if (page.vertices.length / 5 > PAGE_SLOT_VERTS) throw new Error("page exceeds slot size");
    this.onUpload?.(g, s, page.vertices, page.triangles);
    return true;
  }
}
