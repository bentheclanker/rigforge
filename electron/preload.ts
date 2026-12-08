import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { RigForgeBridge } from "../shared/bridge";

const api: RigForgeBridge = {
  platform: process.platform,
  appInfo: () => ipcRenderer.invoke("app:info"),
  openFile: (filters, title) => ipcRenderer.invoke("file:open", filters, title),
  saveFile: (name, data, filters) => ipcRenderer.invoke("file:save", name, data, filters),
  writeFile: (p, data) => ipcRenderer.invoke("file:write", p, data),
  providers: () => ipcRenderer.invoke("ai:providers"),
  keyStatus: (id) => ipcRenderer.invoke("keys:status", id),
  setKey: (id, f, v) => ipcRenderer.invoke("keys:set", id, f, v),
  removeKey: (id, f) => ipcRenderer.invoke("keys:remove", id, f),
  testKey: (id) => ipcRenderer.invoke("keys:test", id),
  getSettings: () => ipcRenderer.invoke("settings:get"),
  setSettings: (p) => ipcRenderer.invoke("settings:set", p),
  startJob: (id, req, label) => ipcRenderer.invoke("ai:start", id, req, label),
  cancelJob: (id) => ipcRenderer.invoke("ai:cancel", id),
  listJobs: () => ipcRenderer.invoke("ai:list"),
  meshyList: (o) => ipcRenderer.invoke("meshy:list", o),
  meshyDownload: (id, t, f) => ipcRenderer.invoke("meshy:download", id, t, f),
  meshyThumb: (u) => ipcRenderer.invoke("meshy:thumb", u),
  meshyAnimations: (s) => ipcRenderer.invoke("ai:meshyAnimations", s),
  onJobUpdate: (cb) => {
    ipcRenderer.on("ai:update", (_e, job) => cb(job));
  },
  onJobResult: (cb) => {
    ipcRenderer.on("ai:result", (_e, job, files) => cb(job, files));
  },
  localRigDetect: (g) => ipcRenderer.invoke("localrig:detect", g),
  localRigState: () => ipcRenderer.invoke("localrig:state"),
  localRigInstall: (g) => ipcRenderer.invoke("localrig:install", g),
  localRigCancelInstall: () => ipcRenderer.invoke("localrig:cancelInstall"),
  localRigUninstall: () => ipcRenderer.invoke("localrig:uninstall"),
  localRigServerState: () => ipcRenderer.invoke("localrig:serverState"),
  localRigServerStart: () => ipcRenderer.invoke("localrig:serverStart"),
  localRigServerStop: () => ipcRenderer.invoke("localrig:serverStop"),
  localRigRun: (req, key) => ipcRenderer.invoke("localrig:rig", req, key),
  localRigCancel: (key) => ipcRenderer.invoke("localrig:cancelRig", key),
  localRigOpenDir: () => ipcRenderer.invoke("localrig:openDir"),
  onLocalRig: (cb) => {
    for (const ch of ["localrig:install", "localrig:log", "localrig:server", "localrig:progress"]) ipcRenderer.on(ch, (_e, payload) => cb(ch.slice(9), payload));
  },
  setTitle: (t) => ipcRenderer.send("app:title", t),
  vgPickInput: () => ipcRenderer.invoke("vg:pickInput"),
  vgPickRfvg: () => ipcRenderer.invoke("vg:pickRfvg"),
  vgPickOutput: (n) => ipcRenderer.invoke("vg:pickOutput", n),
  vgBuildFile: (id, i, o) => ipcRenderer.invoke("vg:buildFile", id, i, o),
  vgBuildMesh: (id, n, m, o) => ipcRenderer.invoke("vg:buildMesh", id, n, m, o),
  vgOpen: (p) => ipcRenderer.invoke("vg:open", p),
  vgRead: (h, o, l) => ipcRenderer.invoke("vg:read", h, o, l),
  vgClose: (h) => ipcRenderer.invoke("vg:close", h),
  onVgProgress: (cb) => {
    ipcRenderer.on("vg:progress", (_e, id, msg, f) => cb(id, msg, f));
  },
  estimateCost: (id, req) => ipcRenderer.invoke("ai:estimate", id, req),
  libDir: () => ipcRenderer.invoke("lib:dir"),
  libList: (q) => ipcRenderer.invoke("lib:list", q),
  libGet: (id) => ipcRenderer.invoke("lib:get", id),
  libSave: (e, f) => ipcRenderer.invoke("lib:save", e, f),
  libDuplicate: (id) => ipcRenderer.invoke("lib:duplicate", id),
  libRemove: (id) => ipcRenderer.invoke("lib:remove", id),
  libAddResult: (id, r, f) => ipcRenderer.invoke("lib:addResult", id, r, f),
  libAttach: (id, p) => ipcRenderer.invoke("lib:attach", id, p),
  libRead: (id, n) => ipcRenderer.invoke("lib:read", id, n),
  libFilePath: (id, n) => ipcRenderer.invoke("lib:filePath", id, n),
  libReveal: (id) => ipcRenderer.invoke("lib:reveal", id),
  pathForFile: (f) => {
    try {
      return webUtils.getPathForFile(f);
    } catch {
      return "";
    }
  },
  genReadRelative: (b, r) => ipcRenderer.invoke("gen:readRelative", b, r),
};

contextBridge.exposeInMainWorld("rf", api);
