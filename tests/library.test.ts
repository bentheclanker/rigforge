import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LibraryStore } from "../electron/library";

let dir: string;
let lib: LibraryStore;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rf-lib-"));
  lib = new LibraryStore(path.join(dir, "library"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const entry = (name: string, prompt: string, extra: any = {}) => ({
  name,
  spec: { rigforgePrompt: 1 as const, name, prompt, provider: "meshy" as const, ...extra },
  sources: [{ file: "source-0.png", name: "sheet.png", kind: "sheet" as const }],
  views: [{ source: 0, label: "front" as const, crop: { x: 0, y: 0, w: 10, h: 20 } }, { source: 0, label: "back" as const, crop: { x: 12, y: 0, w: 10, h: 20 } }],
  results: [],
});

describe("LibraryStore", () => {
  it("saves, gets and lists entries with search and thumbnails", () => {
    const a = lib.save(entry("Knight", "armoured knight", { tags: ["character"] }), [{ name: "source-0.png", data: png }, { name: "thumb.png", data: png }]);
    lib.save(entry("Chair", "wooden chair", { provider: "tripo" }), [{ name: "source-0.png", data: png }]);
    expect(a.id).toMatch(/^\d{8}-\d{6}-knight$/);
    expect(fs.existsSync(path.join(dir, "library", a.id, "entry.json"))).toBe(true);
    expect(lib.get(a.id).views[1]).toMatchObject({ label: "back", crop: { x: 12 } });
    expect(lib.readFile(a.id, "source-0.png")).toEqual(png);
    expect(lib.list().map((e) => e.name).sort()).toEqual(["Chair", "Knight"]);
    expect(lib.list("armoured").map((e) => e.name)).toEqual(["Knight"]);
    expect(lib.list("character knight").map((e) => e.name)).toEqual(["Knight"]);
    expect(lib.list("tripo").map((e) => e.name)).toEqual(["Chair"]);
    expect(lib.list("dragon")).toEqual([]);
    const k = lib.list("knight")[0];
    expect(k.thumbnail).toMatch(/^data:image\/png;base64,/);
    expect(k.views).toBe(2);
  });

  it("updates in place when saved with an existing id", () => {
    const a = lib.save(entry("Knight", "v1"), [{ name: "source-0.png", data: png }]);
    const b = lib.save({ ...entry("Knight", "v2"), id: a.id, createdAt: a.createdAt });
    expect(b.id).toBe(a.id);
    expect(lib.get(a.id).spec.prompt).toBe("v2");
    expect(lib.list()).toHaveLength(1);
  });

  it("duplicates sources and crops but not results; deletes", () => {
    const a = lib.save(entry("Knight", "k"), [{ name: "source-0.png", data: png }]);
    lib.addResult(a.id, { at: 1000, providerId: "meshy", jobId: "j1" }, { model: { name: "m.glb", data: new Uint8Array([1, 2]) } });
    const d = lib.duplicate(a.id);
    expect(d.id).not.toBe(a.id);
    expect(d.name).toBe("Knight (copy)");
    expect(d.views).toEqual(lib.get(a.id).views);
    expect(d.results).toEqual([]);
    expect(lib.readFile(d.id, "source-0.png")).toEqual(png);
    lib.remove(a.id);
    expect(fs.existsSync(path.join(dir, "library", a.id))).toBe(false);
    expect(lib.list().map((e) => e.id)).toEqual([d.id]);
    expect(() => lib.remove(a.id)).toThrow();
  });

  it("stores results (model, thumbnail) and attaches an .rfvg to the latest", () => {
    const a = lib.save(entry("Knight", "k"), [{ name: "source-0.png", data: png }]);
    const r = lib.addResult(a.id, { at: 1234, providerId: "tripo", cost: "30 credits", steps: ["Clean up: ok"] }, { model: { name: "x.glb", data: new Uint8Array([7]) }, thumbnail: { name: "t.png", data: png } });
    expect(r.results[0]).toMatchObject({ model: "result-1234.glb", thumbnail: "result-1234.png", cost: "30 credits", steps: ["Clean up: ok"] });
    expect(r.results[0].modelPath).toBe(path.join(dir, "library", a.id, "result-1234.glb"));
    fs.writeFileSync(lib.filePath(a.id, "vg-1.rfvg"), "RFVG");
    expect(lib.attachToLatestResult(a.id, { rfvg: "vg-1.rfvg" }).results[0].rfvg).toBe("vg-1.rfvg");
    expect(lib.list()[0].results).toBe(1);
  });

  it("rejects path traversal in ids and file names", () => {
    expect(() => lib.get("../etc")).toThrow(/Bad library id/);
    const a = lib.save(entry("Knight", "k"), [{ name: "source-0.png", data: png }]);
    expect(() => lib.readFile(a.id, "../../x")).toThrow(/Bad file name/);
    expect(() => lib.filePath(a.id, "a/b")).toThrow(/Bad file name/);
    expect(() => lib.save(entry("Bad", "x"), [{ name: "../evil.png", data: png }])).toThrow(/Bad file name/);
    expect(() => lib.save(entry("Missing", "x"))).toThrow(/Missing source file/);
  });
});
