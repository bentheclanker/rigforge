import { app, BrowserWindow, dialog, ipcMain, Menu, safeStorage, shell } from "electron";
import * as fs from "node:fs";
import * as path from "node:path";
import { KeyVault } from "./keyvault";
import { SettingsStore } from "./settings";
import { buildRegistry } from "./ai/registry";
import { JobRunner } from "./ai/jobs";
import { listMeshyAnimations } from "./ai/meshy";
import type { FetchLike } from "./ai/provider";
import { initAutoUpdate } from "./updater";
import type { JobRequest } from "../shared/ai-types";
import { electronImageDecoder, registerVgIpc } from "./vg/ipc";
import { listMeshyModels, downloadMeshyModel, fetchMeshyThumbnail } from "./ai/meshy-library";
import type { MeshyFormat } from "../shared/meshy-library-types";
import { LibraryStore } from "./library";
import { runCli } from "./vg/cli";
import { execFile, spawn } from "node:child_process";
import { LocalRigManager } from "./local-rig/manager";
import type { LocalRigRequest } from "../shared/local-rig-types";

const argv = process.argv;
if (process.platform === "linux" && (process.env.RIGFORGE_BASIC_STORE === "1" || argv.some((a) => a.startsWith("--automation=")))) {
  // Lets safeStorage work on headless Linux (CI and screenshots) without a keyring. Never used on Windows.
  app.commandLine.appendSwitch("password-store", "basic");
}
if (process.platform === "linux" && (process.env.RIGFORGE_WEBGPU_SWIFTSHADER === "1" || argv.some((a) => a.startsWith("--automation=")))) {
  // Headless Linux (CI / screenshots): software WebGPU via SwiftShader Vulkan. Windows uses the real GPU (WebGPU is on by default there).
  app.commandLine.appendSwitch("enable-unsafe-webgpu");
  app.commandLine.appendSwitch("enable-features", "Vulkan");
  app.commandLine.appendSwitch("use-vulkan", "swiftshader");
  app.commandLine.appendSwitch("use-webgpu-adapter", "swiftshader");
}
const argVal = (name: string) => argv.find((a) => a.startsWith(`--${name}=`))?.split("=").slice(1).join("=");
const userDataOverride = argVal("user-data");
if (userDataOverride) app.setPath("userData", userDataOverride);

let win: BrowserWindow | null = null;
const log = (m: string) => console.log(`[rigforge] ${m}`);

// CLI mode: RigForge.exe --build-vg <input> [output.rfvg] [--workers N] [--chunk TRIS]
const cliIndex = argv.indexOf("--build-vg");
if (cliIndex >= 0) {
  app.whenReady().then(async () => {
    let code = 1;
    try {
      code = await runCli(argv.slice(cliIndex + 1), { decodeImage: electronImageDecoder });
    } catch (e: any) {
      console.error(e?.stack || e);
    }
    app.exit(code);
  });
} else app.whenReady().then(() => {
  const userData = app.getPath("userData");
  const vault = new KeyVault(path.join(userData, "keys.json"), {
    isAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
    encrypt: (s) => safeStorage.encryptStringAsync(s),
    decrypt: async (b) => (await safeStorage.decryptStringAsync(b)).result,
    backend: () => (process.platform === "linux" ? safeStorage.getSelectedStorageBackend() : process.platform === "win32" ? "Windows DPAPI" : "macOS Keychain"),
  });
  const settings = new SettingsStore(path.join(userData, "settings.json"));
  const registry = buildRegistry(() => settings.data.custom);
  const fetchImpl: FetchLike = (url, init) => fetch(url, init as RequestInit) as any;
  const runner = new JobRunner({
    getProvider: (id) => registry.get(id),
    getKeys: (id) => vault.get(id),
    getBaseUrl: (id) => settings.data.baseUrls[id] || registry.get(id)?.info.defaultBaseUrl || "",
    fetch: fetchImpl,
    onUpdate: (job) => win?.webContents.send("ai:update", job),
    onResult: (job, files) => win?.webContents.send("ai:result", job, files),
  });

  ipcMain.handle("app:info", async () => {
    const available = await safeStorage.isAsyncEncryptionAvailable();
    return {
      version: app.getVersion(),
      encryption: process.platform === "win32" ? "Windows DPAPI" : process.platform === "linux" ? `safeStorage (${safeStorage.getSelectedStorageBackend()})` : "macOS Keychain",
      encryptionAvailable: available,
      userData,
    };
  });
  ipcMain.handle("file:open", async (_e, filters, title) => {
    const r = await dialog.showOpenDialog(win!, { title, properties: ["openFile"], filters });
    if (r.canceled || !r.filePaths[0]) return null;
    const p = r.filePaths[0];
    return { name: path.basename(p), path: p, data: new Uint8Array(fs.readFileSync(p)) };
  });
  ipcMain.handle("file:save", async (_e, name: string, data: Uint8Array, filters) => {
    const r = await dialog.showSaveDialog(win!, { defaultPath: name, filters });
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, Buffer.from(data));
    return r.filePath;
  });
  ipcMain.handle("file:write", async (_e, p: string, data: Uint8Array) => {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, Buffer.from(data));
  });
  ipcMain.handle("ai:providers", () => [...registry.values()].map((p) => p.info));
  const fieldIds = (id: string) => registry.get(id)?.info.keyFields.map((f) => f.id) || [];
  ipcMain.handle("keys:status", (_e, id: string) => vault.status(id, fieldIds(id)));
  ipcMain.handle("keys:set", async (_e, id: string, field: string, value: string) => {
    await vault.set(id, field, value);
    return vault.status(id, fieldIds(id));
  });
  ipcMain.handle("keys:remove", async (_e, id: string, field: string) => {
    vault.remove(id, field);
    return vault.status(id, fieldIds(id));
  });
  ipcMain.handle("keys:test", async (_e, id: string) => {
    const p = registry.get(id);
    if (!p?.testKey) return { ok: false, message: "This provider has no key test." };
    try {
      const message = await p.testKey({ keys: await vault.get(id), baseUrl: settings.data.baseUrls[id] || p.info.defaultBaseUrl, fetch: fetchImpl });
      return { ok: true, message };
    } catch (e: any) {
      return { ok: false, message: e?.message || String(e) };
    }
  });
  registerVgIpc(() => win, log);
  ipcMain.handle("settings:get", () => settings.data);
  ipcMain.handle("settings:set", (_e, patch) => {
    settings.update(patch);
    return settings.data;
  });
  ipcMain.handle("ai:start", (_e, id: string, req: JobRequest, label: string) => runner.start(id, req, label));
  ipcMain.handle("ai:cancel", (_e, id: string) => runner.cancel(id));
  ipcMain.handle("ai:list", () => runner.list());
  ipcMain.handle("ai:meshyAnimations", async (_e, search: string) =>
    listMeshyAnimations({ keys: await vault.get("meshy"), baseUrl: settings.data.baseUrls.meshy || "https://api.meshy.ai", fetch: fetchImpl }, search),
  );
  const meshyCtx = async () => ({ keys: await vault.get("meshy"), baseUrl: settings.data.baseUrls.meshy || "https://api.meshy.ai", fetch: fetchImpl });
  ipcMain.handle("meshy:list", async (_e, opts) => listMeshyModels(await meshyCtx(), opts));
  ipcMain.handle("meshy:download", async (_e, id: string, type: string, fmt?: MeshyFormat) => {
    const r = await downloadMeshyModel(await meshyCtx(), String(id), String(type), fmt);
    return { name: r.name, data: r.data, format: r.format, item: r.item };
  });
  ipcMain.handle("meshy:thumb", async (_e, url: string) => fetchMeshyThumbnail(await meshyCtx(), String(url)));
  // ---- Local AI rigger (optional; installs into %LOCALAPPDATA%\\RigForge\\local-ai) ----
  const bridgeDir = app.isPackaged ? path.join(process.resourcesPath, "local-rig") : path.join(app.getAppPath(), "tools", "local-rig");
  const localRig = new LocalRigManager({
    bridgeDir,
    fetch,
    emit: (ch, payload) => win?.webContents.send(ch, payload),
    exec: (cmd, args, timeoutMs) => new Promise((resolve, reject) => {
      execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err: any, stdout, stderr) => {
        if (err && err.code === "ENOENT") return reject(err);
        resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
      });
    }),
    installerDeps: () => ({
      fetch: fetch as any,
      platform: process.platform,
      bridgeDir,
      rigforgeVersion: app.getVersion(),
      run: (cmd, args, o) => new Promise((resolve) => {
        const p = spawn(cmd, args, { cwd: o.cwd, env: { ...process.env, ...(o.env || {}) }, windowsHide: true });
        let out = "";
        const onData = (d: Buffer) => { const t = d.toString(); out = (out + t).slice(-20000); for (const l of t.split(/\r?\n/)) if (l.trim()) o.onLine?.(l); };
        p.stdout.on("data", onData);
        p.stderr.on("data", onData);
        o.signal?.addEventListener("abort", () => p.kill(), { once: true });
        p.on("error", (e) => resolve({ code: -1, output: `${out}\n${e.message}` }));
        p.on("close", (code) => resolve({ code: code ?? -1, output: out }));
      }),
    }),
  });
  ipcMain.handle("localrig:detect", async (_e, gpuIndex?: number) => localRig.detect(gpuIndex === undefined || gpuIndex === null ? {} : { gpuIndex }));
  ipcMain.handle("localrig:state", () => localRig.state());
  ipcMain.handle("localrig:install", (_e, gpuIndex?: number) => localRig.runInstall(gpuIndex === undefined || gpuIndex === null ? {} : { gpuIndex }));
  ipcMain.handle("localrig:cancelInstall", () => localRig.cancelInstall());
  ipcMain.handle("localrig:uninstall", () => localRig.uninstall());
  ipcMain.handle("localrig:serverState", () => localRig.serverState());
  ipcMain.handle("localrig:serverStart", () => localRig.startServer());
  ipcMain.handle("localrig:serverStop", () => localRig.stopServer());
  ipcMain.handle("localrig:rig", (_e, req: LocalRigRequest, key: string) => localRig.rig(req, String(key)));
  ipcMain.handle("localrig:cancelRig", (_e, key: string) => localRig.cancelRig(String(key)));
  ipcMain.handle("localrig:openDir", () => shell.openPath(localRig.dir));
  localRig.launchCheck().catch(() => null);
  app.on("before-quit", () => { localRig.stopServer().catch(() => null); });
  ipcMain.on("app:title", (_e, t: string) => win?.setTitle(t));
  ipcMain.handle("ai:estimate", (_e, id: string, req: JobRequest) => registry.get(id)?.estimate?.(req) ?? null);

  // Prompt / reference-sheet library: %APPDATA%/RigForge/library on Windows.
  const library = new LibraryStore(path.join(userData, "library"));
  ipcMain.handle("lib:dir", () => library.dir);
  ipcMain.handle("lib:list", (_e, q: string) => library.list(q || ""));
  ipcMain.handle("lib:get", (_e, id: string) => library.get(id));
  ipcMain.handle("lib:save", (_e, entry, files) => library.save(entry, files || []));
  ipcMain.handle("lib:duplicate", (_e, id: string) => library.duplicate(id));
  ipcMain.handle("lib:remove", (_e, id: string) => library.remove(id));
  ipcMain.handle("lib:addResult", (_e, id: string, result, files) => library.addResult(id, result, files || {}));
  ipcMain.handle("lib:attach", (_e, id: string, patch) => library.attachToLatestResult(id, patch));
  ipcMain.handle("lib:read", (_e, id: string, name: string) => library.readFile(id, name));
  ipcMain.handle("lib:filePath", (_e, id: string, name: string) => library.filePath(id, name));
  ipcMain.handle("lib:reveal", (_e, id?: string) => shell.openPath(id ? path.dirname(library.filePath(id, "entry.json")) : (fs.mkdirSync(library.dir, { recursive: true }), library.dir)));
  // Images referenced by a prompt file, resolved next to it. Only image files.
  ipcMain.handle("gen:readRelative", (_e, baseFile: string, rel: string) => {
    if (!/\.(png|jpe?g|webp)$/i.test(rel)) throw new Error(`Not an image: ${rel}`);
    const p = path.resolve(path.dirname(baseFile), rel);
    return { name: path.basename(p), path: p, data: new Uint8Array(fs.readFileSync(p)) };
  });

  Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    width: Number(argVal("width") || 1600),
    height: Number(argVal("height") || 950),
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: "#1d1d1f",
    title: "RigForge",
    show: false,
    webPreferences: { preload: path.join(__dirname, "preload.cjs"), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.once("ready-to-show", () => win?.show());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("console-message", (event: any) => {
    const level = event.level ?? 0;
    if (level === "error" || level === 3) log(`renderer error: ${event.message}`);
  });
  if (process.env.VITE_DEV_SERVER_URL) win.loadURL(process.env.VITE_DEV_SERVER_URL);
  else win.loadFile(path.join(__dirname, "..", "dist", "index.html"));

  // Automation for screenshots / smoke tests: --automation=<script.json>
  const automation = argVal("automation");
  if (automation) {
    win.webContents.once("did-finish-load", async () => {
      const steps: { js?: string; shot?: string; wait?: number; input?: any[] }[] = JSON.parse(fs.readFileSync(automation, "utf8"));
      for (const s of steps) {
        try {
          if (s.wait) await new Promise((r) => setTimeout(r, s.wait));
          let input = s.input;
          if (s.js) {
            const r = await win!.webContents.executeJavaScript(s.js, true);
            // A js step may return { __input: [...] } to send input events at coordinates measured in the page.
            if (r && Array.isArray(r.__input)) input = r.__input;
            else if (r !== undefined) log(`step result: ${JSON.stringify(r)}`);
          }
          if (input) {
            // Real OS-level input events (keyboard + mouse), used by the smoke test.
            win!.focus();
            win!.webContents.focus();
            for (const ev of input) {
              win!.webContents.sendInputEvent(ev);
              await new Promise((r) => setTimeout(r, 40));
            }
          }
          if (s.shot) {
            const img = await win!.webContents.capturePage();
            fs.mkdirSync(path.dirname(s.shot), { recursive: true });
            fs.writeFileSync(s.shot, img.toPNG());
            log(`screenshot ${s.shot}`);
          }
        } catch (e: any) {
          log(`automation step failed: ${e?.message}`);
          process.exitCode = 2;
        }
      }
      app.quit();
    });
  }

  initAutoUpdate(log);
});

app.on("window-all-closed", () => app.quit());
