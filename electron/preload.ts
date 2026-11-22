import { contextBridge, ipcRenderer } from "electron";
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
  meshyAnimations: (s) => ipcRenderer.invoke("ai:meshyAnimations", s),
  onJobUpdate: (cb) => {
    ipcRenderer.on("ai:update", (_e, job) => cb(job));
  },
  onJobResult: (cb) => {
    ipcRenderer.on("ai:result", (_e, job, files) => cb(job, files));
  },
  setTitle: (t) => ipcRenderer.send("app:title", t),
};

contextBridge.exposeInMainWorld("rf", api);
