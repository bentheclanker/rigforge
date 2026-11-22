import * as THREE from "three";
import type { Editor } from "../editor/editor";
import type { Viewport } from "../editor/viewport";
import { ArmatureObject, MeshObject } from "../core/scene";
import { IMPORT_EXTENSIONS } from "../io/import";
import { confirmDialog, popupMenu, MenuItem } from "./dialogs";
import { exportGLB } from "../io/export";

/** User-facing actions shared by menus, buttons and hotkeys. */
export class Commands {
  onOpenSettings: () => void = () => {};
  onShowTab: (tab: string) => void = () => {};

  constructor(public ed: Editor, public vp: Viewport) {}

  private get rf() {
    return window.rf;
  }

  async guardUnsaved(): Promise<boolean> {
    if (!this.ed.dirty || !this.ed.objects.length) return true;
    return confirmDialog("Unsaved changes", `"${this.ed.projectName}" has unsaved changes. Discard them?`, "Discard", "Keep editing");
  }

  async newProject() {
    if (!(await this.guardUnsaved())) return;
    this.ed.newProject();
    this.ed.status("New project", "ok");
  }

  async importModel() {
    const f = await this.rf.openFile([{ name: "3D models", extensions: IMPORT_EXTENSIONS }, { name: "All files", extensions: ["*"] }], "Import model");
    if (!f) return;
    await this.importBytes(f.name, f.data);
  }

  async importBytes(name: string, data: Uint8Array) {
    try {
      await this.ed.importBytes(name, data);
      this.vp.frame();
    } catch (e: any) {
      this.ed.status(`Import failed: ${e?.message || e}`, "error");
    }
  }

  async exportGLB(selectedOnly = false) {
    try {
      const buf = await this.ed.exportGLB(selectedOnly);
      const p = await this.rf.saveFile(`${this.ed.projectName || "model"}.glb`, new Uint8Array(buf), [{ name: "glTF binary", extensions: ["glb"] }]);
      if (p) this.ed.status(`Exported ${p} (${(buf.byteLength / 1024).toFixed(0)} KB, skin + ${this.clipCount()} animation(s))`, "ok");
    } catch (e: any) {
      this.ed.status(`Export failed: ${e?.message || e}`, "error");
    }
  }

  private clipCount() {
    return this.ed.objects.reduce((n, o) => n + (o.kind === "armature" ? o.clips.filter((c) => Object.keys(c.tracks).length).length : 0), 0);
  }

  async save(saveAs = false) {
    if (this.ed.mode === "edit") this.ed.setMode("object");
    const text = this.ed.serializeForSave();
    const bytes = new TextEncoder().encode(text);
    let path = this.ed.projectPath;
    if (!path || saveAs) {
      path = await this.rf.saveFile(`${this.ed.projectName || "Untitled"}.rigforge`, bytes, [{ name: "RigForge project", extensions: ["rigforge"] }]);
      if (!path) return;
    } else await this.rf.writeFile(path, bytes);
    this.ed.projectPath = path;
    this.ed.projectName = path.split(/[\\/]/).pop()!.replace(/\.rigforge$/, "");
    this.ed.dirty = false;
    this.ed.status(`Saved ${path}`, "ok");
    this.ed.events.emit("scene", undefined);
  }

  async open() {
    if (!(await this.guardUnsaved())) return;
    const f = await this.rf.openFile([{ name: "RigForge project", extensions: ["rigforge"] }], "Open project");
    if (!f) return;
    try {
      this.ed.openProject(new TextDecoder().decode(f.data), f.path);
      this.vp.frame();
      this.ed.status(`Opened ${f.path}`, "ok");
    } catch (e: any) {
      this.ed.status(`Couldn't open project: ${e?.message || e}`, "error");
    }
  }

  undo() {
    if (this.vp.modal) return;
    const l = this.ed.history.undo();
    this.ed.status(l ? `Undo: ${l}` : "Nothing to undo");
  }
  redo() {
    if (this.vp.modal) return;
    const l = this.ed.history.redo();
    this.ed.status(l ? `Redo: ${l}` : "Nothing to redo");
  }

  addMenuItems(): MenuItem[] {
    const ed = this.ed;
    const items: MenuItem[] = [
      { label: "Cube", action: () => ed.addPrimitive("cube") },
      { label: "UV Sphere", action: () => ed.addPrimitive("sphere") },
      { label: "Cylinder", action: () => ed.addPrimitive("cylinder") },
      { label: "Cone", action: () => ed.addPrimitive("cone") },
      { label: "Plane", action: () => ed.addPrimitive("plane") },
      { separator: true, label: "" },
      { label: "Mannequin (test character)", action: () => { ed.addPrimitive("mannequin"); this.vp.frame(); } },
      { separator: true, label: "" },
      { label: "Humanoid rig (fit to selected mesh)", action: () => this.startRig(), disabled: !ed.activeMesh },
    ];
    if (ed.mode === "edit" && ed.active?.kind === "armature") {
      const arm = ed.active;
      return [{ label: "Single bone", action: () => ed.addBone(arm, this.vp.controls.target.clone()) }];
    }
    return items;
  }

  addMenu(x: number, y: number) {
    popupMenu(x, y, this.addMenuItems(), "Add");
  }

  startRig() {
    this.ed.startHumanoidFit();
    this.onShowTab("rig");
  }

  /** Ctrl+P: bind the selected mesh to the selected armature with automatic weights. */
  async bind() {
    const ed = this.ed;
    const sel = ed.selectedObjects();
    const mesh = (ed.activeMesh || sel.find((o) => o.kind === "mesh")) as MeshObject | undefined;
    const arm = (sel.find((o) => o.kind === "armature") as ArmatureObject | undefined) || mesh?.armature || (ed.objects.filter((o) => o.kind === "armature").length === 1 ? (ed.objects.find((o) => o.kind === "armature") as ArmatureObject) : undefined);
    if (!mesh || !arm) return ed.status("Select a mesh and an armature (Shift+click), then bind.", "warn");
    if (ed.mode !== "object") ed.setMode("object");
    try {
      await ed.bindWithAutoWeights(mesh, arm);
    } catch (e: any) {
      ed.status(`Binding failed: ${e?.message || e}`, "error");
    }
  }

  toggleEdit() {
    const ed = this.ed;
    ed.setMode(ed.mode === "edit" ? "object" : "edit");
  }
  togglePose() {
    const ed = this.ed;
    ed.setMode(ed.mode === "pose" ? "object" : "pose");
  }

  togglePlay() {
    const ed = this.ed;
    if (ed.mode === "edit") return ed.status("Leave Edit mode to play animation.", "warn");
    ed.playing = !ed.playing;
    if (!ed.playing) ed.applyTime();
    ed.events.emit("time", ed.time);
  }

  stepFrame(n: number) {
    const ed = this.ed;
    ed.playing = false;
    ed.setTime(Math.max(0, Math.round(ed.time * ed.fps + n) / ed.fps));
  }

  /** GLB of one mesh (rest shape, no skin) for Meshy auto-rigging. */
  async meshGlbForRigging(m: MeshObject): Promise<Uint8Array> {
    const copy = new MeshObject("tmp", m.name, m.poly.clone());
    copy.materials = m.materials;
    m.object.updateMatrixWorld(true);
    copy.object.applyMatrix4(m.object.matrixWorld);
    copy.poly.groups = {};
    copy.rebuild();
    const buf = await exportGLB([copy]);
    return new Uint8Array(buf);
  }

  frameSelected() {
    this.vp.frame();
  }
  frameAll() {
    const box = new THREE.Box3();
    for (const o of this.ed.objects) box.expandByObject(o.object);
    this.vp.frame(box.isEmpty() ? undefined : box);
  }
}
