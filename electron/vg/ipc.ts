// Main-process side of virtual geometry: build jobs (worker threads), .rfvg file handles and page reads.
import { BrowserWindow, dialog, ipcMain, nativeImage } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";
import { buildFileToFile, buildMeshToFile } from "./build-node";
import type { ImageDecoder } from "../../src/vg/io/load";
import { VG_INPUT_EXTENSIONS } from "../../src/vg/io/load";

/** PNG/JPEG decode via Chromium (used to bake base-colour textures into vertex colours). */
export const electronImageDecoder: ImageDecoder = (bytes) => {
  const img = nativeImage.createFromBuffer(Buffer.from(bytes));
  if (img.isEmpty()) return null;
  const { width, height } = img.getSize();
  const bgra = img.toBitmap();
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) { rgba[i] = bgra[i + 2]; rgba[i + 1] = bgra[i + 1]; rgba[i + 2] = bgra[i]; rgba[i + 3] = bgra[i + 3]; }
  return { width, height, rgba };
};

const handles = new Map<number, { fd: number; path: string; size: number }>();
let nextHandle = 1;

export function registerVgIpc(getWin: () => BrowserWindow | null, log: (m: string) => void) {
  ipcMain.handle("vg:pickInput", async () => {
    const r = await dialog.showOpenDialog(getWin()!, { title: "Build virtual geometry from…", properties: ["openFile"], filters: [{ name: "Meshes", extensions: VG_INPUT_EXTENSIONS }] });
    return r.canceled ? null : r.filePaths[0] || null;
  });
  ipcMain.handle("vg:pickRfvg", async () => {
    const r = await dialog.showOpenDialog(getWin()!, { title: "Open virtual geometry", properties: ["openFile"], filters: [{ name: "RigForge virtual geometry", extensions: ["rfvg"] }] });
    return r.canceled ? null : r.filePaths[0] || null;
  });
  ipcMain.handle("vg:pickOutput", async (_e, defaultName: string) => {
    const r = await dialog.showSaveDialog(getWin()!, { title: "Save virtual geometry as", defaultPath: defaultName, filters: [{ name: "RigForge virtual geometry", extensions: ["rfvg"] }] });
    return r.canceled ? null : r.filePath || null;
  });
  const progress = (id: string) => (msg: string, fraction?: number) => getWin()?.webContents.send("vg:progress", id, msg, fraction ?? null);
  ipcMain.handle("vg:buildFile", async (_e, id: string, input: string, output: string) => {
    log(`vg build ${input} -> ${output}`);
    const r = await buildFileToFile(input, output, { decodeImage: electronImageDecoder, onProgress: progress(id) });
    writeReport(output, r);
    return r;
  });
  ipcMain.handle("vg:buildMesh", async (_e, id: string, name: string, mesh: { positions: Float32Array; indices: Uint32Array; colors?: Uint8Array }, output: string) => {
    log(`vg build mesh ${name} (${mesh.indices.length / 3} tris) -> ${output}`);
    const r = await buildMeshToFile(mesh, output, { name, meta: { source: name }, onProgress: progress(id) });
    writeReport(output, r);
    return r;
  });
  ipcMain.handle("vg:open", async (_e, p: string) => {
    const fd = fs.openSync(p, "r");
    const size = fs.fstatSync(fd).size;
    const head = Buffer.alloc(128);
    fs.readSync(fd, head, 0, 128, 0);
    const pageDataOffset = head.readUInt32LE(104);
    const tables = Buffer.alloc(Math.min(pageDataOffset, size));
    fs.readSync(fd, tables, 0, tables.length, 0);
    const handle = nextHandle++;
    handles.set(handle, { fd, path: p, size });
    return { handle, size, name: path.basename(p), path: p, tables: new Uint8Array(tables) };
  });
  ipcMain.handle("vg:read", async (_e, handle: number, offset: number, length: number) => {
    const h = handles.get(handle);
    if (!h) throw new Error("bad vg handle");
    const b = Buffer.alloc(length);
    await new Promise<void>((res, rej) => fs.read(h.fd, b, 0, length, offset, (err) => (err ? rej(err) : res())));
    return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  });
  ipcMain.handle("vg:close", async (_e, handle: number) => {
    const h = handles.get(handle);
    if (h) { fs.closeSync(h.fd); handles.delete(handle); }
  });
}

function writeReport(output: string, r: any) {
  try { fs.writeFileSync(output + ".build.json", JSON.stringify(r, null, 2)); } catch { /* ignore */ }
}
