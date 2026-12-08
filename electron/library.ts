import * as fs from "node:fs";
import * as path from "node:path";
import type { LibraryEntry, LibraryFile, LibraryResult, LibrarySummary } from "../shared/library-types";

const ID_RE = /^[A-Za-z0-9_-]{1,96}$/;
const FILE_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const mime = (f: string) => (/\.png$/i.test(f) ? "image/png" : /\.webp$/i.test(f) ? "image/webp" : /\.jpe?g$/i.test(f) ? "image/jpeg" : "application/octet-stream");

/**
 * Prompt / reference-sheet library: one folder per entry under <userData>/library
 * (%APPDATA%/RigForge/library on Windows) holding entry.json, the source images, thumbnails and results.
 */
export class LibraryStore {
  constructor(public dir: string) {}

  private entryDir(id: string) {
    if (!ID_RE.test(id)) throw new Error(`Bad library id "${id}"`);
    return path.join(this.dir, id);
  }

  static slug(s: string) {
    return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "entry";
  }

  newId(name: string, now = Date.now()) {
    const d = new Date(now);
    const p = (n: number) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    let id = `${stamp}-${LibraryStore.slug(name)}`;
    for (let i = 2; fs.existsSync(path.join(this.dir, id)); i++) id = `${stamp}-${LibraryStore.slug(name)}-${i}`;
    return id;
  }

  /** Creates or updates an entry. Files are written into the entry folder (names must be plain file names). */
  save(entry: Omit<LibraryEntry, "id" | "createdAt" | "updatedAt"> & Partial<Pick<LibraryEntry, "id" | "createdAt">>, files: LibraryFile[] = []): LibraryEntry {
    const now = Date.now();
    const id = entry.id && fs.existsSync(this.entryDir(entry.id)) ? entry.id : this.newId(entry.name || entry.spec.name || "untitled", now);
    const dir = this.entryDir(id);
    fs.mkdirSync(dir, { recursive: true });
    for (const f of files) {
      if (!FILE_RE.test(f.name) || f.name === "entry.json") throw new Error(`Bad file name "${f.name}"`);
      fs.writeFileSync(path.join(dir, f.name), Buffer.from(f.data));
    }
    const prev = this.tryGet(id);
    const full: LibraryEntry = {
      ...entry,
      id,
      name: entry.name || entry.spec.name || "Untitled",
      createdAt: prev?.createdAt ?? entry.createdAt ?? now,
      updatedAt: now,
      results: (entry.results || []).map(({ modelPath: _m, ...r }) => r),
    };
    for (const s of full.sources) if (!fs.existsSync(path.join(dir, s.file))) throw new Error(`Missing source file ${s.file}`);
    fs.writeFileSync(path.join(dir, "entry.json"), JSON.stringify(full, null, 2));
    return this.get(id);
  }

  private tryGet(id: string): LibraryEntry | null {
    try {
      return this.get(id);
    } catch {
      return null;
    }
  }

  get(id: string): LibraryEntry {
    const dir = this.entryDir(id);
    const e: LibraryEntry = JSON.parse(fs.readFileSync(path.join(dir, "entry.json"), "utf8"));
    e.results = (e.results || []).map((r) => ({ ...r, modelPath: r.model ? path.join(dir, r.model) : undefined }));
    return e;
  }

  readFile(id: string, name: string): Uint8Array {
    if (!FILE_RE.test(name)) throw new Error(`Bad file name "${name}"`);
    return new Uint8Array(fs.readFileSync(path.join(this.entryDir(id), name)));
  }

  filePath(id: string, name: string) {
    if (!FILE_RE.test(name)) throw new Error(`Bad file name "${name}"`);
    return path.join(this.entryDir(id), name);
  }

  /** Lists entries, newest first; `query` matches name, prompt, negative prompt, provider, model and tags (all words must match). */
  list(query = ""): LibrarySummary[] {
    if (!fs.existsSync(this.dir)) return [];
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const out: LibrarySummary[] = [];
    for (const id of fs.readdirSync(this.dir)) {
      if (!ID_RE.test(id)) continue;
      const e = this.tryGet(id);
      if (!e) continue;
      const hay = [e.name, e.spec.prompt, e.spec.negativePrompt, e.spec.provider, e.spec.model, ...(e.tags || []), ...(e.spec.tags || [])].filter(Boolean).join(" ").toLowerCase();
      if (!words.every((w) => hay.includes(w))) continue;
      const last = [...e.results].reverse().find((r) => r.thumbnail);
      const thumbFile = last?.thumbnail || (fs.existsSync(path.join(this.entryDir(id), "thumb.png")) ? "thumb.png" : undefined);
      let thumbnail: string | undefined;
      if (thumbFile) {
        try {
          thumbnail = `data:${mime(thumbFile)};base64,${Buffer.from(this.readFile(id, thumbFile)).toString("base64")}`;
        } catch {
          /* missing thumbnail */
        }
      }
      out.push({ id, name: e.name, prompt: e.spec.prompt || "", provider: e.spec.provider, createdAt: e.createdAt, updatedAt: e.updatedAt, views: e.views.length, results: e.results.length, thumbnail, tags: [...(e.tags || []), ...(e.spec.tags || [])] });
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Copies an entry (sources and crops; results are not copied). */
  duplicate(id: string): LibraryEntry {
    const e = this.get(id);
    const src = this.entryDir(id);
    const files: LibraryFile[] = e.sources.map((s) => ({ name: s.file, data: this.readFile(id, s.file) }));
    if (fs.existsSync(path.join(src, "thumb.png"))) files.push({ name: "thumb.png", data: this.readFile(id, "thumb.png") });
    const { id: _id, createdAt: _c, updatedAt: _u, results: _r, ...rest } = e;
    return this.save({ ...rest, name: `${e.name} (copy)`, results: [] }, files);
  }

  remove(id: string) {
    const dir = this.entryDir(id);
    if (!fs.existsSync(path.join(dir, "entry.json"))) throw new Error(`No library entry ${id}`);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  /** Stores a generated model (and thumbnail) with an entry. */
  addResult(id: string, result: Omit<LibraryResult, "model" | "thumbnail" | "rfvg">, files: { model?: LibraryFile; thumbnail?: LibraryFile; rfvg?: LibraryFile } = {}): LibraryEntry {
    const e = this.get(id);
    const stamp = result.at || Date.now();
    const r: LibraryResult = { ...result, at: stamp };
    const write: LibraryFile[] = [];
    if (files.model) { r.model = `result-${stamp}.glb`; write.push({ name: r.model, data: files.model.data }); }
    if (files.thumbnail) { r.thumbnail = `result-${stamp}.png`; write.push({ name: r.thumbnail, data: files.thumbnail.data }); }
    if (files.rfvg) { r.rfvg = `result-${stamp}.rfvg`; write.push({ name: r.rfvg, data: files.rfvg.data }); }
    return this.save({ ...e, results: [...e.results, r] }, write);
  }

  /** Records a file that was written directly into the entry folder (e.g. an .rfvg built by the VG worker pool). */
  attachToLatestResult(id: string, patch: Partial<Pick<LibraryResult, "rfvg">>): LibraryEntry {
    const e = this.get(id);
    if (!e.results.length) throw new Error("No result to attach to.");
    e.results[e.results.length - 1] = { ...e.results[e.results.length - 1], ...patch };
    return this.save(e);
  }
}
