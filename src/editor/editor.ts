import * as THREE from "three";
import { Emitter } from "./events";
import { History } from "./history";
import { ArmatureObject, MeshObject, SceneObject, newId } from "../core/scene";
import { PolyMesh, edgeKey, parseEdgeKey } from "../core/polymesh";
import * as ops from "../core/meshops";
import { decimate } from "../core/decimate";
import { serializeProject, deserializeProject, TextureStore, ProjectData } from "../io/project";
import { importFile, IMPORT_EXTENSIONS } from "../io/import";
import { exportGLB } from "../io/export";
import { HumanoidMarkers, MARKER_NAMES, buildBones, fitHumanoid, guessMarkers, BoneDef } from "../rig/humanoid";
import { computeAutoWeights, AutoWeightInput, AutoWeightResult } from "../rig/autoweights";
import { ClipData, KeyClipboard, applyClipAt, cloneClip, copyKeys, deleteKeysAt, insertKey, moveKeys, newClip, pasteKeys } from "../rig/anim";
import { bakePreset } from "../rig/presets";
import { makeMannequin } from "../rig/mannequin";
import { mirrorBoneName, trianglesFrom, centreJoint } from "../rig/skeleton-tools";

export type Mode = "object" | "edit" | "pose" | "weight";
export type SelectMode = "vert" | "edge" | "face";
export type Tool = "select" | "move" | "rotate" | "scale";
export type BrushMode = "add" | "subtract" | "smooth" | "draw";

export interface EditorEvents extends Record<string, unknown> {
  scene: void;        // objects added/removed/renamed
  selection: void;
  mode: void;
  geometry: string;   // object id whose geometry changed
  time: number;
  status: { text: string; tone?: "info" | "ok" | "warn" | "error" };
  tool: void;
  clips: void;
  fitting: void;
  busy: string | null;
}

export interface FittingState {
  meshId: string;
  markers: HumanoidMarkers;
  selected: keyof HumanoidMarkers | null;
}

export interface AppSettingsLite {
  decimateThreshold: number;
  decimateTarget: number;
}

/** Hooks the editor needs from the UI (dialogs) — injected so the core stays testable. */
export interface UIHooks {
  confirm(title: string, message: string, ok?: string, cancel?: string): Promise<boolean>;
}

export class Editor {
  events = new Emitter<EditorEvents>();
  scene = new THREE.Scene();
  overlay = new THREE.Group();
  objects: SceneObject[] = [];
  selected = new Set<string>();
  activeId: string | null = null;
  mode: Mode = "object";
  selectMode: SelectMode = "vert";
  tool: Tool = "select";

  selVerts = new Set<number>();
  selEdges = new Set<string>();
  selFaces = new Set<number>();

  selJoints = new Set<string>(); // `${bone}:h` | `${bone}:t` (armature edit)
  selBones = new Set<string>();  // pose mode / armature edit
  activeBone: string | null = null;

  /** Skeleton editing options (header toggles). */
  xMirror = false;
  transformSpace: "global" | "local" = "global";
  snapToVolume = false;
  /** Bones whose rest pose changed in the last armature edit (for "Re-weight affected bones"). */
  lastEditedBones = new Set<string>();

  activeGroup: string | null = null;
  brush = { mode: "add" as BrushMode, radius: 60, strength: 0.35, weight: 1, autoNormalize: true };

  fitting: FittingState | null = null;
  time = 0;
  playing = false;
  fps = 30;
  projectPath: string | null = null;
  projectName = "Untitled";
  dirty = false;

  textures: TextureStore = { live: new Map() };
  history: History;
  settings: AppSettingsLite = { decimateThreshold: 200000, decimateTarget: 100000 };
  ui: UIHooks = { confirm: async () => true };
  private savedPose: Map<ArmatureObject, ReturnType<ArmatureObject["savePose"]>> = new Map();

  constructor() {
    this.scene.name = "RigForge";
    this.history = new History(() => this.snapshot(), (s) => this.restoreSnapshot(s));
  }

  // ---------- object access ----------

  get active(): SceneObject | null {
    return this.objects.find((o) => o.id === this.activeId) || null;
  }
  get activeMesh(): MeshObject | null {
    const a = this.active;
    return a && a.kind === "mesh" ? a : null;
  }
  /** Armature in focus: the active armature, or the armature the active mesh is bound to. */
  get activeArmature(): ArmatureObject | null {
    const a = this.active;
    if (!a) return null;
    return a.kind === "armature" ? a : a.armature;
  }
  byId(id: string) {
    return this.objects.find((o) => o.id === id) || null;
  }
  selectedObjects(): SceneObject[] {
    return this.objects.filter((o) => this.selected.has(o.id));
  }
  status(text: string, tone: "info" | "ok" | "warn" | "error" = "info") {
    this.events.emit("status", { text, tone });
  }
  markDirty() {
    this.dirty = true;
  }

  addObject(o: SceneObject, select = true) {
    this.objects.push(o);
    this.scene.add(o.object);
    if (select) this.selectOnly(o.id);
    this.markDirty();
    this.events.emit("scene", undefined);
  }

  removeObject(o: SceneObject) {
    this.objects = this.objects.filter((x) => x !== o);
    o.object.removeFromParent();
    if (o.kind === "armature") {
      for (const m of this.objects) if (m.kind === "mesh" && m.armature === o) m.bindTo(null);
    }
    this.selected.delete(o.id);
    if (this.activeId === o.id) this.activeId = null;
    if (this.fitting?.meshId === o.id) this.fitting = null;
    this.markDirty();
    this.events.emit("scene", undefined);
  }

  uniqueName(base: string) {
    const names = new Set(this.objects.map((o) => o.name));
    if (!names.has(base)) return base;
    let i = 1;
    while (names.has(`${base}.${String(i).padStart(3, "0")}`)) i++;
    return `${base}.${String(i).padStart(3, "0")}`;
  }

  rename(o: SceneObject, name: string) {
    this.history.run("Rename", () => {
      o.name = name;
      o.object.name = name;
      if (o.kind === "mesh") o.display.name = name;
    });
    this.events.emit("scene", undefined);
  }

  // ---------- selection ----------

  selectOnly(id: string | null) {
    this.selected.clear();
    if (id) this.selected.add(id);
    this.activeId = id;
    this.events.emit("selection", undefined);
  }
  toggleSelect(id: string) {
    if (this.selected.has(id) && this.activeId === id) {
      this.selected.delete(id);
      this.activeId = [...this.selected].pop() || null;
    } else {
      this.selected.add(id);
      this.activeId = id;
    }
    this.events.emit("selection", undefined);
  }
  selectAll(on = true) {
    if (this.mode === "object") {
      this.selected = new Set(on ? this.objects.map((o) => o.id) : []);
      if (!on) this.activeId = null;
      else if (!this.activeId && this.objects.length) this.activeId = this.objects[0].id;
    } else if (this.mode === "edit") {
      const m = this.activeMesh;
      if (m) {
        this.selVerts = new Set(on ? [...Array(m.poly.vertexCount).keys()] : []);
        this.selFaces = new Set(on ? m.poly.faces.map((_, i) => i) : []);
        this.selEdges = new Set(on ? ops.allEdges(m.poly).map(([a, b]) => edgeKey(a, b)) : []);
      }
      const arm = this.active?.kind === "armature" ? this.active : null;
      if (arm) {
        this.selJoints = new Set(on ? arm.bones.flatMap((b) => [`${b.name}:h`, `${b.name}:t`]) : []);
        this.selBones = new Set(on ? arm.bones.map((b) => b.name) : []);
      }
    } else if (this.mode === "pose") {
      const arm = this.activeArmature;
      this.selBones = new Set(on && arm ? arm.bones.map((b) => b.name) : []);
      if (!on) this.activeBone = null;
    }
    this.events.emit("selection", undefined);
  }

  // ---------- modes ----------

  canEnter(mode: Mode): string | null {
    const a = this.active;
    if (mode === "object") return null;
    if (!a) return "Select an object first.";
    if (mode === "edit") return null;
    if (mode === "pose") return this.activeArmature ? null : "Pose mode needs an armature (or a mesh bound to one).";
    if (mode === "weight") return a.kind === "mesh" && a.armature ? null : "Weight Paint needs a mesh bound to an armature (Rig tab → Bind).";
    return null;
  }

  setMode(mode: Mode) {
    if (mode === this.mode) return;
    const why = this.canEnter(mode);
    if (why) {
      this.status(why, "warn");
      return;
    }
    this.leaveMode();
    this.mode = mode;
    const a = this.active!;
    if (mode === "edit") {
      if (a.kind === "mesh") {
        if (a.armature) {
          this.savedPose.set(a.armature, a.armature.savePose());
          a.armature.toRest();
        }
        this.selVerts.clear();
        this.selEdges.clear();
        this.selFaces.clear();
      } else {
        this.savedPose.set(a, a.savePose());
        a.toRest();
        this.selJoints.clear();
      }
    }
    if (mode === "pose") {
      this.selBones.clear();
      this.activeBone = null;
      this.selectOnly(this.activeArmature!.id);
    }
    if (mode === "weight") {
      const m = a as MeshObject;
      const groups = Object.keys(m.poly.groups);
      if (!this.activeGroup || !groups.includes(this.activeGroup)) this.activeGroup = groups.find((g) => m.armature?.boneByName(g)?.userData.deform !== false) || groups[0] || null;
    }
    this.events.emit("mode", undefined);
    this.events.emit("selection", undefined);
  }

  private leaveMode() {
    const prev = this.mode;
    if (prev === "edit") {
      for (const [arm, pose] of this.savedPose) {
        // Armature edit changed the rest pose: rebind and stay in the new rest pose.
        if (this.active === arm) this.rebindArmatureMeshes(arm);
        else arm.loadPose(pose);
      }
      this.savedPose.clear();
    }
    this.mode = "object";
  }

  /** After the rest pose of an armature changed: recompute inverse bind matrices for bound meshes. */
  rebindArmatureMeshes(arm: ArmatureObject) {
    arm.storeRest();
    for (const o of this.objects) {
      if (o.kind === "mesh" && o.armature === arm) {
        o.inverses = arm.restInverses();
        o.object.updateMatrixWorld(true);
        o.bindMatrix = o.object.matrixWorld.clone();
        o.rebuild();
      }
    }
  }

  setSelectMode(sm: SelectMode) {
    const m = this.activeMesh;
    if (m && sm !== this.selectMode) {
      const verts = this.selectedVertSet();
      this.selectMode = sm;
      this.selVerts = new Set(verts);
      this.selFaces = new Set();
      this.selEdges = new Set();
      m.poly.faces.forEach((f, i) => {
        if (f.v.every((v) => verts.has(v))) this.selFaces.add(i);
      });
      for (const [a, b] of ops.allEdges(m.poly)) if (verts.has(a) && verts.has(b)) this.selEdges.add(edgeKey(a, b));
    }
    this.selectMode = sm;
    this.events.emit("selection", undefined);
  }

  setTool(t: Tool) {
    this.tool = t;
    this.events.emit("tool", undefined);
  }

  /** Vertex indices affected by the current edit-mode selection. */
  selectedVertSet(): Set<number> {
    const m = this.activeMesh;
    const out = new Set<number>();
    if (!m) return out;
    if (this.selectMode === "vert") for (const v of this.selVerts) out.add(v);
    else if (this.selectMode === "edge") for (const e of this.selEdges) parseEdgeKey(e).forEach((v) => out.add(v));
    else for (const f of this.selFaces) m.poly.faces[f]?.v.forEach((v) => out.add(v));
    return out;
  }

  /** Faces implied by the selection (faces whose vertices are all selected, or selected faces). */
  selectedFaceSet(): Set<number> {
    const m = this.activeMesh;
    if (!m) return new Set();
    if (this.selectMode === "face") return new Set(this.selFaces);
    const verts = this.selectedVertSet();
    const out = new Set<number>();
    m.poly.faces.forEach((f, i) => {
      if (f.v.every((v) => verts.has(v))) out.add(i);
    });
    return out;
  }

  // ---------- adding things ----------

  addPrimitive(kind: "cube" | "sphere" | "cylinder" | "plane" | "cone" | "mannequin") {
    this.history.run(`Add ${kind}`, () => {
      if (this.mode !== "object") this.setMode("object");
      let poly: PolyMesh;
      const names: Record<string, string> = { cube: "Cube", sphere: "Sphere", cylinder: "Cylinder", plane: "Plane", cone: "Cone", mannequin: "Mannequin" };
      switch (kind) {
        case "cube": poly = ops.makeCube(); break;
        case "sphere": poly = ops.makeUVSphere(); break;
        case "cylinder": poly = ops.makeCylinder(); break;
        case "plane": poly = ops.makePlane(); break;
        case "cone": poly = ops.makeCone(); break;
        case "mannequin": {
          poly = makeMannequin().mesh;
          ops.recalcNormalsOutside(poly);
          break;
        }
      }
      const o = new MeshObject(newId("mesh"), this.uniqueName(names[kind]), poly);
      if (kind === "cube" || kind === "sphere" || kind === "cylinder" || kind === "cone") o.object.position.y = 1;
      this.addObject(o);
    });
    this.status(`Added ${kind}`, "ok");
  }

  deleteSelected() {
    if (this.mode === "edit") return this.editDelete();
    const objs = this.selectedObjects();
    if (!objs.length) return;
    this.history.run("Delete", () => objs.forEach((o) => this.removeObject(o)));
    this.status(`Deleted ${objs.length} object(s)`);
  }

  duplicateSelected() {
    const objs = this.selectedObjects().filter((o): o is MeshObject => o.kind === "mesh");
    if (!objs.length) return;
    this.history.run("Duplicate", () => {
      for (const o of objs) {
        const c = new MeshObject(newId("mesh"), this.uniqueName(o.name), o.poly.clone());
        c.materials = o.materials;
        c.object.position.copy(o.object.position).add(new THREE.Vector3(0.5, 0, 0));
        c.object.quaternion.copy(o.object.quaternion);
        c.object.scale.copy(o.object.scale);
        c.rebuild();
        this.addObject(c);
      }
    });
  }

  /** Bakes object transform into vertices (like Blender's Apply All Transforms). */
  applyTransform(o: MeshObject) {
    if (o.armature) {
      this.status("Unbind the mesh before applying its transform.", "warn");
      return;
    }
    this.history.run("Apply transform", () => {
      o.object.updateMatrixWorld(true);
      ops.applyMatrix(o.poly, o.object.matrixWorld);
      o.object.position.set(0, 0, 0);
      o.object.quaternion.identity();
      o.object.scale.set(1, 1, 1);
      o.rebuild();
    });
    this.events.emit("geometry", o.id);
  }

  // ---------- edit-mode mesh operators ----------

  /** Wraps a geometry change on the active mesh with undo, rebuild and events. */
  meshOp<T>(label: string, fn: (m: MeshObject) => T): T | undefined {
    const m = this.activeMesh;
    if (!m) {
      this.status("Select a mesh first.", "warn");
      return undefined;
    }
    let r: T | undefined;
    this.history.run(label, () => {
      r = fn(m);
      m.rebuild();
    });
    this.markDirty();
    this.events.emit("geometry", m.id);
    this.events.emit("selection", undefined);
    return r;
  }

  editExtrude(): number[] {
    const faces = this.selectedFaceSet();
    if (!faces.size) {
      this.status("Select faces to extrude (face mode: 3).", "warn");
      return [];
    }
    let moved: number[] = [];
    this.history.begin();
    const m = this.activeMesh!;
    moved = ops.extrudeFaces(m.poly, faces);
    m.rebuild();
    this.selectMode = "face";
    this.selFaces = faces;
    this.selVerts = new Set(moved);
    this.events.emit("geometry", m.id);
    this.events.emit("selection", undefined);
    return moved;
  }

  editSubdivide() {
    const faces = this.selectedFaceSet();
    this.meshOp("Subdivide", (m) => {
      const nf = ops.subdivide(m.poly, faces.size ? faces : null);
      this.selFaces = new Set(faces.size ? nf : []);
      this.selVerts = new Set();
      this.selEdges = new Set();
      if (faces.size) for (const f of nf) m.poly.faces[f].v.forEach((v) => this.selVerts.add(v));
    });
    this.status(faces.size ? "Subdivided selected faces" : "Subdivided whole mesh", "ok");
  }

  editDelete() {
    const m = this.activeMesh;
    if (!m) {
      const arm = this.active?.kind === "armature" ? this.active : null;
      if (arm) this.deleteBones(arm);
      return;
    }
    const mode = this.selectMode;
    this.meshOp("Delete", (mm) => {
      if (mode === "vert") ops.deleteVerts(mm.poly, this.selVerts);
      else if (mode === "edge") ops.deleteEdges(mm.poly, this.selEdges);
      else ops.deleteFaces(mm.poly, this.selFaces);
      this.selVerts.clear();
      this.selEdges.clear();
      this.selFaces.clear();
    });
  }

  editMergeByDistance(dist: number) {
    const sel = this.mode === "edit" ? this.selectedVertSet() : new Set<number>();
    const n = this.meshOp("Merge by distance", (m) => {
      const r = ops.mergeByDistance(m.poly, dist, sel.size ? sel : undefined);
      this.selVerts.clear();
      this.selEdges.clear();
      this.selFaces.clear();
      return r;
    });
    if (n !== undefined) this.status(`Merged ${n} vertices`, "ok");
  }

  editRecalcNormals(inside = false) {
    const faces = this.mode === "edit" ? this.selectedFaceSet() : new Set<number>();
    this.meshOp("Recalculate normals", (m) => {
      ops.recalcNormalsOutside(m.poly, faces.size ? faces : undefined);
      if (inside) ops.flipNormals(m.poly, faces.size ? faces : undefined);
    });
    this.status("Normals recalculated", "ok");
  }

  editFlipNormals() {
    const faces = this.mode === "edit" ? this.selectedFaceSet() : new Set<number>();
    this.meshOp("Flip normals", (m) => ops.flipNormals(m.poly, faces.size ? faces : undefined));
  }

  setSmooth(o: MeshObject, smooth: boolean) {
    this.history.run("Shading", () => {
      o.poly.smooth = smooth;
      o.rebuild();
    });
    this.events.emit("geometry", o.id);
  }

  // ---------- AI cleanup ----------

  cleanupRemoveLoose(minSizeRatio = 0.05) {
    const n = this.meshOp("Remove loose parts", (m) => ops.removeLooseParts(m.poly, { minFaces: 8, minSizeRatio }));
    if (n !== undefined) this.status(`Removed ${n} loose piece(s)`, "ok");
  }

  cleanupCenterGround() {
    this.meshOp("Centre and ground", (m) => {
      m.object.updateMatrixWorld(true);
      if (!m.armature) {
        ops.applyMatrix(m.poly, m.object.matrixWorld);
        m.object.position.set(0, 0, 0);
        m.object.quaternion.identity();
        m.object.scale.set(1, 1, 1);
      }
      ops.centerAndGround(m.poly);
    });
    this.status("Centred on the origin and placed on the ground", "ok");
  }

  cleanupScaleToHeight(h: number) {
    const s = this.meshOp("Scale to height", (m) => {
      m.object.updateMatrixWorld(true);
      ops.applyMatrix(m.poly, m.object.matrixWorld);
      m.object.position.set(0, 0, 0);
      m.object.quaternion.identity();
      m.object.scale.set(1, 1, 1);
      const b = m.poly.boundingBox();
      const f = ops.scaleToHeight(m.poly, h);
      const b2 = m.poly.boundingBox();
      ops.applyMatrix(m.poly, new THREE.Matrix4().makeTranslation(0, b.min.y - b2.min.y, 0));
      return f;
    });
    if (s !== undefined) this.status(`Scaled by ${s.toFixed(3)} to ${h} m tall`, "ok");
  }

  async cleanupDecimate(target: number, m = this.activeMesh) {
    if (!m) return;
    this.events.emit("busy", "Decimating…");
    try {
      this.history.begin();
      const r = await decimate(m.poly, target);
      m.rebuild();
      this.history.commit("Decimate");
      this.events.emit("geometry", m.id);
      this.status(`Decimated ${r.before.toLocaleString()} → ${r.after.toLocaleString()} triangles`, "ok");
    } finally {
      this.events.emit("busy", null);
    }
  }

  /** One-click cleanup for messy AI meshes. */
  cleanupAll() {
    const m = this.activeMesh;
    if (!m) return this.status("Select a mesh first.", "warn");
    const before = ops.meshStats(m.poly);
    let merged = 0, loose = 0;
    this.meshOp("Clean up AI mesh", (mm) => {
      const diag = mm.poly.boundingBox().getSize(new THREE.Vector3()).length();
      merged = ops.mergeByDistance(mm.poly, diag * 1e-5);
      loose = ops.removeLooseParts(mm.poly, { minFaces: 8, minSizeRatio: 0.03 });
      ops.recalcNormalsOutside(mm.poly);
      if (!mm.armature) {
        mm.object.updateMatrixWorld(true);
        ops.applyMatrix(mm.poly, mm.object.matrixWorld);
        mm.object.position.set(0, 0, 0);
        mm.object.quaternion.identity();
        mm.object.scale.set(1, 1, 1);
        ops.centerAndGround(mm.poly);
      }
    });
    const after = ops.meshStats(m.poly);
    this.status(`Cleaned up: merged ${merged} verts, removed ${loose} loose pieces, fixed normals (${before.tris.toLocaleString()} → ${after.tris.toLocaleString()} tris)`, "ok");
  }

  // ---------- import / export / project ----------

  async importBytes(name: string, data: Uint8Array, opts: { select?: boolean; offerDecimate?: boolean } = {}): Promise<SceneObject[]> {
    const ext = name.split(".").pop()!.toLowerCase();
    if (!IMPORT_EXTENSIONS.includes(ext)) throw new Error(`Can't import .${ext} files.`);
    this.events.emit("busy", `Importing ${name}…`);
    try {
      const res = await importFile(name, data);
      if (this.mode !== "object") this.setMode("object");
      this.history.begin();
      for (const o of res.objects) {
        o.name = this.uniqueName(o.name);
        o.object.name = o.name;
        this.addObject(o, false);
      }
      this.history.commit(`Import ${name}`);
      const meshes = res.objects.filter((o): o is MeshObject => o.kind === "mesh");
      if (opts.select !== false && res.objects.length) {
        this.selected = new Set(res.objects.map((o) => o.id));
        this.activeId = (meshes[0] || res.objects[0]).id;
        this.events.emit("selection", undefined);
      }
      for (const w of res.warnings) this.status(w, "warn");
      const tris = meshes.reduce((s, m) => s + m.poly.triangleCount(), 0);
      this.status(`Imported ${name}: ${meshes.length} mesh(es), ${tris.toLocaleString()} triangles${res.objects.some((o) => o.kind === "armature") ? ", with skeleton" : ""}`, "ok");
      if (opts.offerDecimate !== false) {
        for (const m of meshes) {
          const t = m.poly.triangleCount();
          if (t > this.settings.decimateThreshold) {
            const ok = await this.ui.confirm(
              "Heavy mesh",
              `"${m.name}" has ${t.toLocaleString()} triangles, above your ${this.settings.decimateThreshold.toLocaleString()} limit. Decimate it to about ${this.settings.decimateTarget.toLocaleString()} now? Rigging and painting are much faster on lighter meshes.`,
              "Decimate",
              "Keep full detail",
            );
            if (ok) await this.cleanupDecimate(this.settings.decimateTarget, m);
          }
        }
      }
      return res.objects;
    } finally {
      this.events.emit("busy", null);
    }
  }

  async exportGLB(selectedOnly: boolean): Promise<ArrayBuffer> {
    const objs = selectedOnly && this.selected.size ? this.selectedObjects() : this.objects;
    if (!objs.length) throw new Error("Nothing to export.");
    return exportGLB(objs.filter((o) => o.object.visible || selectedOnly));
  }

  snapshot(): string {
    return JSON.stringify(serializeProject(this.objects, this.textures, false));
  }

  restoreSnapshot(s: string) {
    const data = JSON.parse(s) as ProjectData;
    this.loadObjects(deserializeProject(data, this.textures), true);
  }

  private loadObjects(objs: SceneObject[], keepSelection: boolean) {
    const prevSel = new Set(this.selected);
    const prevActive = this.activeId;
    const prevMode = this.mode;
    for (const o of this.objects) o.object.removeFromParent();
    this.objects = [];
    for (const o of objs) {
      this.objects.push(o);
      this.scene.add(o.object);
    }
    this.savedPose.clear();
    if (keepSelection) {
      this.selected = new Set([...prevSel].filter((id) => this.byId(id)));
      this.activeId = prevActive && this.byId(prevActive) ? prevActive : null;
      if (prevMode === "edit" && this.active) {
        const a = this.active;
        const arm = a.kind === "armature" ? a : a.armature;
        if (arm) {
          this.savedPose.set(arm, arm.savePose());
          arm.toRest();
        }
        const m = this.activeMesh;
        if (m) {
          const n = m.poly.vertexCount, f = m.poly.faces.length;
          this.selVerts = new Set([...this.selVerts].filter((v) => v < n));
          this.selFaces = new Set([...this.selFaces].filter((x) => x < f));
          this.selEdges = new Set([...this.selEdges].filter((e) => parseEdgeKey(e).every((v) => v < n)));
        }
      } else if (prevMode !== "object" && this.canEnter(prevMode)) this.mode = "object";
      if (this.fitting && !this.byId(this.fitting.meshId)) this.fitting = null;
    } else {
      this.selected.clear();
      this.activeId = null;
      this.mode = "object";
      this.fitting = null;
    }
    if (!this.active && this.mode !== "object") this.mode = "object";
    this.events.emit("scene", undefined);
    this.events.emit("mode", undefined);
    this.events.emit("selection", undefined);
    this.events.emit("clips", undefined);
    this.applyTime();
  }

  newProject() {
    if (this.mode !== "object") this.setMode("object");
    this.loadObjects([], false);
    this.history.clear();
    this.projectPath = null;
    this.projectName = "Untitled";
    this.dirty = false;
    this.time = 0;
  }

  serializeForSave(): string {
    const data = serializeProject(this.objects, this.textures, true, { savedAt: new Date().toISOString(), app: `RigForge ${__APP_VERSION__}`, time: this.time });
    return JSON.stringify(data);
  }

  openProject(text: string, path: string | null) {
    const data = JSON.parse(text) as ProjectData;
    if (this.mode !== "object") this.setMode("object");
    const objs = deserializeProject(data, this.textures);
    this.loadObjects(objs, false);
    this.history.clear();
    this.projectPath = path;
    this.projectName = path ? path.split(/[\\/]/).pop()!.replace(/\.rigforge$/, "") : "Untitled";
    this.dirty = false;
    this.time = Number((data.meta as any)?.time || 0);
    this.applyTime();
  }

  // ---------- rigging: humanoid template ----------

  startHumanoidFit() {
    const m = this.activeMesh;
    if (!m) return this.status("Select the character mesh first.", "warn");
    if (this.mode !== "object") this.setMode("object");
    m.object.updateMatrixWorld(true);
    this.fitting = { meshId: m.id, markers: guessMarkers(m.poly, m.object.matrixWorld), selected: null };
    this.events.emit("fitting", undefined);
    this.status("Drag the markers onto the chin, groin, elbows, wrists and knees (click a marker, then G or the gizmo), then press Fit rig.", "info");
  }

  reguessMarkers() {
    const f = this.fitting;
    const m = f && this.byId(f.meshId);
    if (!f || !m || m.kind !== "mesh") return;
    m.object.updateMatrixWorld(true);
    f.markers = guessMarkers(m.poly, m.object.matrixWorld);
    this.events.emit("fitting", undefined);
  }

  mirrorMarkers(fromLeft: boolean) {
    const f = this.fitting;
    if (!f) return;
    const mk = f.markers;
    const cx = (mk.chin.x + mk.groin.x) / 2;
    const mir = (src: THREE.Vector3, dst: THREE.Vector3) => dst.set(2 * cx - src.x, src.y, src.z);
    const pairs: [keyof HumanoidMarkers, keyof HumanoidMarkers][] = [["leftWrist", "rightWrist"], ["leftElbow", "rightElbow"], ["leftKnee", "rightKnee"]];
    for (const [l, r] of pairs) fromLeft ? mir(mk[l], mk[r]) : mir(mk[r], mk[l]);
    this.events.emit("fitting", undefined);
  }

  cancelFit() {
    this.fitting = null;
    this.events.emit("fitting", undefined);
  }

  /** Creates the Mixamo-named armature from the markers, optionally binding with automatic weights. */
  async finishHumanoidFit(bind: boolean) {
    const f = this.fitting;
    const m = f && (this.byId(f.meshId) as MeshObject | null);
    if (!f || !m) return;
    const box = new THREE.Box3();
    const pos = m.worldPositions();
    for (let i = 0; i < pos.length; i += 3) box.expandByPoint(new THREE.Vector3(pos[i], pos[i + 1], pos[i + 2]));
    const defs = fitHumanoid(f.markers, box.min.y, box.max.y);
    this.history.begin();
    const arm = new ArmatureObject(newId("arm"), this.uniqueName("Armature"));
    const { roots } = buildBones(defs);
    arm.setBones(roots);
    this.fitting = null;
    if (m.armature) m.bindTo(null);
    this.addObject(arm, false);
    this.events.emit("fitting", undefined);
    if (bind) await this.bindWithAutoWeights(m, arm, defs, false);
    this.history.commit("Humanoid rig");
    this.selectOnly(arm.id);
    this.status(bind ? "Rig fitted and skinned. Try Pose mode (Ctrl+Tab) or the Animation tab presets." : "Rig fitted. Select the mesh and the armature, then Bind with automatic weights.", "ok");
  }

  /** Runs the local heat-diffusion weighting in a Web Worker (falls back to the main thread). */
  async computeWeights(input: AutoWeightInput): Promise<AutoWeightResult> {
    if (typeof Worker !== "undefined") {
      try {
        return await new Promise<AutoWeightResult>((resolve, reject) => {
          const w = new Worker(new URL("../rig/autoweights.worker.ts", import.meta.url), { type: "module" });
          w.onmessage = (e: MessageEvent) => {
            if (e.data.progress !== undefined) {
              this.events.emit("busy", `Computing automatic weights… ${Math.round(e.data.progress * 100)}%`);
              return;
            }
            w.terminate();
            if (e.data.error) reject(new Error(e.data.error));
            else resolve(e.data.result);
          };
          w.onerror = (e) => {
            w.terminate();
            reject(new Error(e.message || "worker failed"));
          };
          w.postMessage(input);
        });
      } catch (e) {
        console.warn("auto-weight worker failed, running inline", e);
      }
    }
    return computeAutoWeights(input);
  }

  async bindWithAutoWeights(m: MeshObject, arm: ArmatureObject, defs?: BoneDef[], useHistory = true) {
    if (useHistory) this.history.begin();
    this.events.emit("busy", "Computing automatic weights…");
    try {
      const pose = arm.savePose();
      arm.toRest();
      if (m.armature) {
        // Compute weights against the rest shape.
        m.bindTo(null);
      }
      const h = new THREE.Vector3(), t = new THREE.Vector3();
      const bones = defs
        ? defs.map((d) => ({ name: d.name, head: d.head.toArray() as [number, number, number], tail: d.tail.toArray() as [number, number, number], deform: d.deform }))
        : arm.bones.map((b) => {
            arm.headTail(b, h, t);
            return { name: b.name, head: h.toArray() as [number, number, number], tail: t.toArray() as [number, number, number], deform: b.userData.deform !== false };
          });
      const input: AutoWeightInput = { positions: m.worldPositions(), faces: m.poly.faces.map((f) => f.v), bones };
      const w = await this.computeWeights(input);
      m.poly.groups = w;
      m.bindTo(arm);
      arm.loadPose(pose);
      this.markDirty();
      this.events.emit("geometry", m.id);
      this.status(`Bound "${m.name}" to "${arm.name}" with automatic weights (${bones.filter((b) => b.deform).length} deforming bones)`, "ok");
    } finally {
      this.events.emit("busy", null);
      if (useHistory) this.history.commit("Bind with automatic weights");
    }
  }

  unbind(m: MeshObject) {
    this.history.run("Unbind", () => m.bindTo(null));
    this.events.emit("geometry", m.id);
  }

  // ---------- armature edit ----------

  addBone(arm: ArmatureObject, at = new THREE.Vector3(0, 1, 0)) {
    this.history.run("Add bone", () => {
      const b = new THREE.Bone();
      b.name = this.uniqueBoneName(arm, "Bone");
      arm.object.updateMatrixWorld(true);
      b.position.copy(arm.object.worldToLocal(at.clone()));
      b.userData.tail = [0, 0.3 / (arm.object.scale.y || 1), 0];
      b.userData.deform = true;
      arm.object.add(b);
      arm.refreshBoneList();
      arm.storeRest();
      this.selJoints = new Set([`${b.name}:t`]);
      this.selBones = new Set([b.name]);
      this.activeBone = b.name;
      this.refreshBoundMeshes(arm);
    });
    this.events.emit("scene", undefined);
    this.events.emit("selection", undefined);
  }

  uniqueBoneName(arm: ArmatureObject, base: string) {
    const names = new Set(arm.bones.map((b) => b.name));
    if (!names.has(base)) return base;
    let i = 1;
    while (names.has(`${base}.${String(i).padStart(3, "0")}`)) i++;
    return `${base}.${String(i).padStart(3, "0")}`;
  }

  /** E in armature edit: new child bone from the selected tail joint(s). Returns the new bones. */
  extrudeBones(arm: ArmatureObject): THREE.Bone[] {
    const tails = [...this.selJoints].filter((j) => j.endsWith(":t")).map((j) => j.slice(0, -2));
    const fromBones = tails.length ? tails : this.activeBone ? [this.activeBone] : [];
    if (!fromBones.length) {
      this.status("Select a bone (or its tail joint) to extrude from.", "warn");
      return [];
    }
    this.history.begin();
    const created: THREE.Bone[] = [];
    arm.object.updateMatrixWorld(true);
    for (const name of fromBones) {
      const parent = arm.boneByName(name);
      if (!parent) continue;
      const tail = new THREE.Vector3().fromArray(parent.userData.tail || [0, 0.2, 0]);
      const b = new THREE.Bone();
      b.name = this.uniqueBoneName(arm, name.replace(/\.\d+$/, "") + ".001");
      b.position.copy(tail);
      b.userData.tail = tail.clone().multiplyScalar(0.6).toArray();
      b.userData.deform = true;
      parent.add(b);
      created.push(b);
    }
    arm.refreshBoneList();
    arm.storeRest();
    this.selJoints = new Set(created.map((b) => `${b.name}:t`));
    this.selBones = new Set(created.map((b) => b.name));
    this.activeBone = created[0]?.name || null;
    this.refreshBoundMeshes(arm);
    this.events.emit("scene", undefined);
    this.events.emit("selection", undefined);
    return created;
  }

  deleteBones(arm: ArmatureObject) {
    const names = new Set(this.selBones);
    for (const j of this.selJoints) if (j.endsWith(":h")) names.add(j.slice(0, -2));
    if (!names.size) return;
    this.history.run("Delete bones", () => {
      for (const n of names) {
        const b = arm.boneByName(n);
        if (!b) continue;
        const parent = b.parent!;
        // Re-parent children to keep them in place.
        for (const c of [...b.children]) parent.attach(c);
        b.removeFromParent();
        for (const o of this.objects) if (o.kind === "mesh") delete o.poly.groups[n];
      }
      arm.refreshBoneList();
      arm.storeRest();
      this.selJoints.clear();
      this.selBones.clear();
      this.activeBone = null;
      this.refreshBoundMeshes(arm, true);
    });
    this.events.emit("scene", undefined);
    this.events.emit("selection", undefined);
  }

  setBoneParent(arm: ArmatureObject, boneName: string, parentName: string | null) {
    const b = arm.boneByName(boneName);
    if (!b) return;
    const p = parentName ? arm.boneByName(parentName) : null;
    if (p && (p === b || b.getObjectById(p.id))) return this.status("A bone can't be parented to itself or its children.", "warn");
    this.history.run("Parent bone", () => {
      (p || arm.object).attach(b);
      arm.refreshBoneList();
      arm.storeRest();
      this.refreshBoundMeshes(arm, true);
    });
    this.events.emit("scene", undefined);
  }

  renameBone(arm: ArmatureObject, oldName: string, newName: string) {
    if (!newName || arm.boneByName(newName)) return this.status("That bone name is taken.", "warn");
    const b = arm.boneByName(oldName);
    if (!b) return;
    this.history.run("Rename bone", () => {
      b.name = newName;
      for (const o of this.objects) if (o.kind === "mesh" && o.armature === arm) {
        if (o.poly.groups[oldName]) {
          o.poly.groups[newName] = o.poly.groups[oldName];
          delete o.poly.groups[oldName];
        }
        if (o.inverses?.has(oldName)) {
          o.inverses.set(newName, o.inverses.get(oldName)!);
          o.inverses.delete(oldName);
        }
      }
      for (const c of arm.clips) if (c.tracks[oldName]) {
        c.tracks[newName] = c.tracks[oldName];
        delete c.tracks[oldName];
      }
      if (this.activeGroup === oldName) this.activeGroup = newName;
      this.selBones = new Set([...this.selBones].map((n) => (n === oldName ? newName : n)));
      if (this.activeBone === oldName) this.activeBone = newName;
      this.refreshBoundMeshes(arm, true);
    });
    this.events.emit("scene", undefined);
  }

  /** Rebuilds skinning of meshes bound to `arm` (after bones were added/removed/edited). */
  // ---------- skeleton editing tools ----------

  setSkeletonOption(k: "xMirror" | "snapToVolume", v: boolean) {
    this[k] = v;
    this.status(`${k === "xMirror" ? "X-axis mirror" : "Snap joints into mesh"} ${v ? "on" : "off"}`, "info");
    this.events.emit("tool", undefined);
  }
  setTransformSpace(s: "global" | "local") {
    this.transformSpace = s;
    this.status(`Transform orientation: ${s === "local" ? "Local" : "Global"}`, "info");
    this.events.emit("tool", undefined);
  }

  /** The bone's mirrored counterpart (by name), if it exists in the armature. */
  mirrorBone(arm: ArmatureObject, name: string): THREE.Bone | null {
    const n = mirrorBoneName(name);
    return (n && arm.boneByName(n)) || null;
  }

  /** Joint keys plus their X-mirror counterparts (when the toggle is on). */
  withMirroredJoints(arm: ArmatureObject, keys: Iterable<string>): Set<string> {
    const out = new Set(keys);
    if (!this.xMirror) return out;
    for (const k of [...out]) {
      const b = this.mirrorBone(arm, k.slice(0, -2));
      if (b) out.add(`${b.name}${k.slice(-2)}`);
    }
    return out;
  }

  /** Meshes bound to the armature (or all meshes if none are bound). */
  skinMeshes(arm: ArmatureObject): MeshObject[] {
    const meshes = this.objects.filter((o): o is MeshObject => o.kind === "mesh");
    const bound = meshes.filter((m) => m.armature === arm);
    return bound.length ? bound : meshes.filter((m) => m.object.visible);
  }

  /** World-space rest triangles of the meshes around the skeleton (for joint snapping). */
  volumeTriangles(arm: ArmatureObject): Float32Array | null {
    const parts = this.skinMeshes(arm).map((m) => trianglesFrom(m.worldPositions(), m.poly.faces.map((f) => f.v)));
    const n = parts.reduce((a, p) => a + p.length, 0);
    if (!n) return null;
    const out = new Float32Array(n);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }

  /** Sets world-space rest heads/tails for every bone (missing entries keep their current position). */
  setJointPositions(arm: ArmatureObject, heads: Map<THREE.Bone, THREE.Vector3>, tails: Map<THREE.Bone, THREE.Vector3>) {
    const cur = new Map(arm.bones.map((b) => [b, arm.headTail(b, new THREE.Vector3(), new THREE.Vector3())] as const));
    for (const b of arm.bones) {
      const head = heads.get(b) || cur.get(b)!.head;
      const tail = tails.get(b) || cur.get(b)!.tail;
      const parent = b.parent!;
      parent.updateMatrixWorld(true);
      b.position.copy(parent.worldToLocal(head.clone()));
      b.updateMatrixWorld(true);
      b.userData.tail = b.worldToLocal(tail.clone()).toArray();
    }
  }

  /**
   * "Centre joints in mesh": moves the selected joints (all joints when none are selected) to the middle of
   * the mesh cross-section perpendicular to their bone. Works on the rest pose; bound meshes stay put.
   */
  centreJointsInMesh(arm: ArmatureObject = this.activeArmature!): number {
    if (!arm) { this.status("Select an armature first.", "warn"); return 0; }
    const pose = arm.savePose();
    arm.toRest();
    const tris = this.volumeTriangles(arm);
    if (!tris) { arm.loadPose(pose); this.status("No mesh to centre the joints in.", "warn"); return 0; }
    const keys = this.mode === "edit" && this.selJoints.size ? this.withMirroredJoints(arm, this.selJoints) : new Set(arm.bones.flatMap((b) => [`${b.name}:h`, `${b.name}:t`]));
    const ht = new Map(arm.bones.map((b) => [b, arm.headTail(b, new THREE.Vector3(), new THREE.Vector3())] as const));
    const heads = new Map<THREE.Bone, THREE.Vector3>(), tails = new Map<THREE.Bone, THREE.Vector3>();
    let moved = 0;
    this.history.run("Centre joints in mesh", () => {
      for (const b of arm.bones) {
        const { head, tail } = ht.get(b)!;
        const dir = tail.clone().sub(head);
        const kids = b.children.filter((c) => (c as THREE.Bone).isBone) as THREE.Bone[];
        if (keys.has(`${b.name}:h`)) {
          const q = centreJoint(tris, head, dir);
          if (q.distanceTo(head) > 1e-6) moved++;
          heads.set(b, q);
          // The parent's tail usually sits on this head: keep them together.
          const p = b.parent as THREE.Bone;
          if (p?.isBone && ht.get(p)!.tail.distanceTo(head) < 1e-4) tails.set(p, q.clone());
        }
        if (keys.has(`${b.name}:t`) && !tails.has(b)) {
          const q = centreJoint(tris, tail, dir);
          if (q.distanceTo(tail) > 1e-6) moved++;
          tails.set(b, q);
          for (const c of kids) if (ht.get(c)!.head.distanceTo(tail) < 1e-4 && !heads.has(c)) heads.set(c, q.clone());
        }
      }
      this.setJointPositions(arm, heads, tails);
      arm.storeRest();
      for (const b of [...heads.keys(), ...tails.keys()]) this.lastEditedBones.add(b.name);
      this.refreshBoundMeshes(arm);
    });
    this.markDirty();
    this.events.emit("scene", undefined);
    this.events.emit("selection", undefined);
    this.status(`Centred ${moved} joint(s) inside the mesh. Bound meshes stay put; use "Re-weight affected bones" if the skin needs it.`, "ok");
    return moved;
  }

  /**
   * Recomputes automatic weights and replaces only the groups of the given bones (default: the bones edited
   * since the last re-weight), renormalising each vertex. Undoable.
   */
  async reweightBones(arm: ArmatureObject = this.activeArmature!, names: Iterable<string> = this.lastEditedBones): Promise<number> {
    const target = new Set(names);
    const meshes = arm ? this.objects.filter((o): o is MeshObject => o.kind === "mesh" && o.armature === arm) : [];
    if (!arm || !meshes.length) { this.status("Bind a mesh to this armature first.", "warn"); return 0; }
    if (!target.size) { this.status("No edited bones to re-weight. Edit joints first (or select bones).", "warn"); return 0; }
    this.history.begin();
    this.events.emit("busy", "Re-weighting affected bones…");
    try {
      const pose = arm.savePose();
      arm.toRest();
      const h = new THREE.Vector3(), t = new THREE.Vector3();
      const bones = arm.bones.map((b) => {
        arm.headTail(b, h, t);
        return { name: b.name, head: h.toArray() as [number, number, number], tail: t.toArray() as [number, number, number], deform: b.userData.deform !== false };
      });
      for (const m of meshes) {
        const fresh = await this.computeWeights({ positions: m.worldPositions(), faces: m.poly.faces.map((f) => f.v), bones });
        m.poly.groups = mergeWeights(m.poly.groups as Record<string, ArrayLike<number>>, fresh, target, m.poly.vertexCount);
        m.rebuild();
        this.events.emit("geometry", m.id);
      }
      arm.loadPose(pose);
      this.lastEditedBones.clear();
      this.markDirty();
      this.status(`Re-weighted ${target.size} bone(s) on ${meshes.length} mesh(es).`, "ok");
      return target.size;
    } finally {
      this.events.emit("busy", null);
      this.history.commit("Re-weight affected bones");
    }
  }

  refreshBoundMeshes(arm: ArmatureObject, rebuildGeometry = true) {
    for (const o of this.objects) {
      if (o.kind !== "mesh" || o.armature !== arm) continue;
      const pose = arm.savePose();
      arm.toRest();
      const inv = arm.restInverses();
      // Keep existing inverses for unchanged bones only when not in edit (they match the rest pose).
      o.inverses = inv;
      o.object.updateMatrixWorld(true);
      o.bindMatrix = o.object.matrixWorld.clone();
      arm.loadPose(pose);
      if (rebuildGeometry) o.rebuild();
    }
  }

  // ---------- pose & animation ----------

  activeClip(arm = this.activeArmature): ClipData | null {
    if (!arm) return null;
    return arm.clips[arm.activeClip] || null;
  }

  ensureClip(arm: ArmatureObject): ClipData {
    let c = this.activeClip(arm);
    if (!c) {
      c = newClip("Action", 2, this.fps);
      arm.clips.push(c);
      arm.activeClip = arm.clips.length - 1;
      this.events.emit("clips", undefined);
    }
    return c;
  }

  insertKeyframe(all = false) {
    const arm = this.activeArmature;
    if (!arm) return this.status("Select an armature.", "warn");
    const names = all || !this.selBones.size ? arm.bones.map((b) => b.name) : [...this.selBones];
    this.history.run("Insert keyframe", () => {
      const clip = this.ensureClip(arm);
      for (const n of names) {
        const b = arm.boneByName(n);
        if (b) insertKey(clip, b, this.time, { rotation: true, position: true });
      }
    });
    this.markDirty();
    this.events.emit("clips", undefined);
    this.status(`Keyed ${names.length} bone(s) at frame ${Math.round(this.time * this.fps)}`, "ok");
  }

  deleteKeyframe() {
    const arm = this.activeArmature;
    const clip = this.activeClip(arm);
    if (!arm || !clip) return;
    const names = this.selBones.size ? [...this.selBones] : arm.bones.map((b) => b.name);
    this.history.run("Delete keyframe", () => deleteKeysAt(clip, names, this.time));
    this.events.emit("clips", undefined);
  }

  /** Keys copied with copyKeyframes (Ctrl+C in Pose mode / timeline). */
  keyClipboard: KeyClipboard | null = null;

  /** Bones the timeline/key ops act on: the selected bones, or every bone when none are selected. */
  private keyBones(arm: ArmatureObject) {
    return this.selBones.size ? [...this.selBones] : arm.bones.map((b) => b.name);
  }

  /** Moves the keys at frame `from` to frame `to` (selected bones, or all) as one undo step. */
  moveKeyframes(from: number, to: number): number {
    const arm = this.activeArmature;
    const clip = this.activeClip(arm);
    if (!arm || !clip) return 0;
    const n = this.history.run("Move keyframes", () => moveKeys(clip, from / this.fps, to / this.fps, this.keyBones(arm)));
    if (n) this.afterKeyEdit();
    return n;
  }

  private keyDrag: { clip: ClipData; original: ClipData["tracks"]; duration: number; from: number; to: number } | null = null;

  /** Starts dragging the keys at `frame`. Returns false when there are no keys there (for the acting bones). */
  beginKeyDrag(frame: number): boolean {
    const arm = this.activeArmature;
    const clip = this.activeClip(arm);
    if (!arm || !clip || !copyKeys(clip, frame / this.fps, this.keyBones(arm))) return false;
    this.history.begin();
    this.keyDrag = { clip, original: cloneClip(clip).tracks, duration: clip.duration, from: frame, to: frame };
    return true;
  }

  /** Moves the dragged keys to `frame`, always from the drag-start state so passing over other keys never eats them. */
  dragKeysTo(frame: number) {
    const d = this.keyDrag;
    const arm = this.activeArmature;
    if (!d || !arm) return;
    frame = Math.max(0, Math.round(frame));
    if (frame === d.to) return;
    d.to = frame;
    d.clip.tracks = JSON.parse(JSON.stringify(d.original));
    d.clip.duration = d.duration;
    moveKeys(d.clip, d.from / this.fps, frame / this.fps, this.keyBones(arm));
    this.time = frame / this.fps;
    this.afterKeyEdit();
    this.events.emit("time", this.time);
  }

  /** Ends a key drag; `cancel` restores the keys. */
  endKeyDrag(cancel = false) {
    const d = this.keyDrag;
    if (!d) return;
    this.keyDrag = null;
    if (cancel) {
      d.clip.tracks = d.original;
      d.clip.duration = d.duration;
      this.history.cancel();
      this.afterKeyEdit();
      return;
    }
    this.history.commit("Move keyframes");
    if (d.to !== d.from) this.status(`Moved keys from frame ${d.from} to ${d.to}`, "ok");
  }

  get draggingKeys() {
    return !!this.keyDrag;
  }

  private afterKeyEdit() {
    this.markDirty();
    this.applyTime();
    this.events.emit("clips", undefined);
  }

  copyKeyframes(): number {
    const arm = this.activeArmature;
    const clip = this.activeClip(arm);
    if (!arm || !clip) return 0;
    const cb = copyKeys(clip, this.time, this.keyBones(arm));
    if (!cb) {
      this.status("No keyframes at this frame to copy.", "warn");
      return 0;
    }
    this.keyClipboard = cb;
    const bones = Object.keys(cb.bones).length;
    this.status(`Copied keys of ${bones} bone(s) from frame ${Math.round(this.time * this.fps)}`, "ok");
    return bones;
  }

  pasteKeyframes(): number {
    const arm = this.activeArmature;
    if (!arm) return 0;
    if (!this.keyClipboard) {
      this.status("Nothing copied yet: select a frame with keys and press Ctrl+C.", "warn");
      return 0;
    }
    const cb = this.keyClipboard;
    const available = new Set(arm.bones.map((b) => b.name));
    const n = this.history.run("Paste keyframes", () => pasteKeys(this.ensureClip(arm), cb, this.time, this.selBones.size ? [...this.selBones] : undefined, available));
    if (!n) {
      this.status("None of the copied bones exist on this rig (or are selected).", "warn");
      return 0;
    }
    this.afterKeyEdit();
    this.status(`Pasted ${n} key(s) at frame ${Math.round(this.time * this.fps)}`, "ok");
    return n;
  }

  clearPose(selectedOnly: boolean) {
    const arm = this.activeArmature;
    if (!arm) return;
    this.history.run("Clear pose", () => {
      for (const b of arm.bones) {
        if (selectedOnly && this.selBones.size && !this.selBones.has(b.name)) continue;
        const r = arm.rest.get(b);
        if (r) {
          b.position.copy(r.p);
          b.quaternion.copy(r.q);
          b.scale.copy(r.s);
        }
      }
    });
  }

  addPresetClip(id: "walk" | "run" | "idle") {
    const arm = this.activeArmature;
    if (!arm) return this.status("Select an armature (or a rigged mesh) first.", "warn");
    this.history.run(`Add ${id} preset`, () => {
      const pose = arm.savePose();
      arm.toRest();
      const clip = bakePreset(id, arm.object, arm.bones, arm.height() || 1.8, { fps: this.fps });
      arm.loadPose(pose);
      const names = new Set(arm.clips.map((c) => c.name));
      let n = clip.name, k = 2;
      while (names.has(n)) n = `${clip.name}.${k++}`;
      clip.name = n;
      arm.clips.push(clip);
      arm.activeClip = arm.clips.length - 1;
    });
    this.markDirty();
    this.time = 0;
    this.events.emit("clips", undefined);
    this.applyTime();
    this.status(`Added "${arm.clips[arm.activeClip].name}" (${arm.clips[arm.activeClip].duration.toFixed(2)} s loop). Press Space to play.`, "ok");
  }

  newClip(arm: ArmatureObject) {
    this.history.run("New clip", () => {
      const names = new Set(arm.clips.map((c) => c.name));
      let n = "Action", k = 1;
      while (names.has(n)) n = `Action.${String(k++).padStart(3, "0")}`;
      arm.clips.push(newClip(n, 2, this.fps));
      arm.activeClip = arm.clips.length - 1;
    });
    this.events.emit("clips", undefined);
  }

  deleteClip(arm: ArmatureObject, index: number) {
    this.history.run("Delete clip", () => {
      arm.clips.splice(index, 1);
      arm.activeClip = Math.max(0, Math.min(arm.activeClip, arm.clips.length - 1));
    });
    this.events.emit("clips", undefined);
  }

  setActiveClip(arm: ArmatureObject, index: number) {
    arm.activeClip = index;
    this.time = 0;
    this.events.emit("clips", undefined);
    this.applyTime();
  }

  setTime(t: number) {
    this.time = Math.max(0, t);
    this.applyTime();
    this.events.emit("time", this.time);
  }

  /** Evaluates every armature's active clip at the current time. */
  applyTime() {
    if (this.mode === "edit") return;
    for (const o of this.objects) {
      if (o.kind !== "armature") continue;
      const c = o.clips[o.activeClip];
      if (!c || !Object.keys(c.tracks).length) continue;
      const t = c.loop && c.duration > 0 && this.playing ? this.time % c.duration : Math.min(this.time, c.duration);
      applyClipAt(c, t, o.nameMap());
      o.object.updateMatrixWorld(true);
    }
  }

  // ---------- weights ----------

  normalizeAllWeights(m: MeshObject) {
    this.history.run("Normalize weights", () => {
      const names = Object.keys(m.poly.groups);
      for (let v = 0; v < m.poly.vertexCount; v++) {
        let s = 0;
        for (const n of names) s += m.poly.groups[n][v] || 0;
        if (s > 0) for (const n of names) m.poly.groups[n][v] = (m.poly.groups[n][v] || 0) / s;
      }
      m.rebuild();
    });
    this.events.emit("geometry", m.id);
  }

  // ---------- markers list helper ----------
  markerEntries() {
    return this.fitting ? MARKER_NAMES.map((k) => [k, this.fitting!.markers[k]] as const) : [];
  }
}

/**
 * Replaces the weight groups named in `bones` with fresh values and renormalises each vertex so that the
 * kept groups are scaled to fill the remaining weight. Pure; exported for tests.
 */
export function mergeWeights(old: Record<string, ArrayLike<number>>, fresh: Record<string, ArrayLike<number>>, bones: Set<string>, vertexCount: number): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  const keep = Object.keys(old).filter((k) => !bones.has(k));
  for (const k of keep) out[k] = Array.from(old[k]);
  for (const k of bones) out[k] = fresh[k] ? Array.from(fresh[k]) : new Array(vertexCount).fill(0);
  for (let v = 0; v < vertexCount; v++) {
    let newSum = 0, keptSum = 0;
    for (const k of bones) newSum += out[k][v] || 0;
    for (const k of keep) keptSum += out[k][v] || 0;
    if (newSum >= 1) {
      for (const k of bones) out[k][v] = (out[k][v] || 0) / newSum;
      for (const k of keep) out[k][v] = 0;
    } else if (keptSum > 0) {
      const f = (1 - newSum) / keptSum;
      for (const k of keep) out[k][v] = (out[k][v] || 0) * f;
    } else if (newSum > 0) {
      for (const k of bones) out[k][v] = (out[k][v] || 0) / newSum;
    }
  }
  for (const k of Object.keys(out)) if (out[k].every((w) => !w)) delete out[k];
  return out;
}
