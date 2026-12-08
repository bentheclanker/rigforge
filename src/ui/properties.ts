import * as THREE from "three";
import type { Editor } from "../editor/editor";
import type { Commands } from "./commands";
import { ArmatureObject, MeshObject } from "../core/scene";
import { meshStats, MeshStats } from "../core/meshops";
import { MARKER_LABELS, MARKER_NAMES } from "../rig/humanoid";
import { PRESET_IDS } from "../rig/presets";
import { h, clear, button, numberField, textField, checkbox, select, section, row } from "./dom";
import { promptDialog } from "./dialogs";
import { AIPanel } from "./ai";
import type { LocalRigPanel } from "./local-rig";

export const TABS: { id: string; label: string; icon: string }[] = [
  { id: "object", label: "Object", icon: "▣" },
  { id: "mesh", label: "Mesh", icon: "◭" },
  { id: "cleanup", label: "Cleanup", icon: "✧" },
  { id: "material", label: "Material", icon: "●" },
  { id: "rig", label: "Rig", icon: "Ψ" },
  { id: "weights", label: "Weights", icon: "▤" },
  { id: "anim", label: "Animation", icon: "▶" },
  { id: "ai", label: "AI", icon: "✦" },
];

const R2D = THREE.MathUtils.RAD2DEG;

export class PropertiesPanel {
  el: HTMLElement;
  private tabsEl: HTMLElement;
  private body: HTMLElement;
  tab = "object";
  private statsCache = new Map<string, { key: string; stats: MeshStats }>();
  private pending = false;

  constructor(private ed: Editor, private cmds: Commands, private ai: AIPanel, private localRig?: LocalRigPanel) {
    this.tabsEl = h("div.prop-tabs");
    this.body = h("div.prop-body");
    this.el = h("div.properties", null, this.tabsEl, this.body);
    for (const ev of ["scene", "selection", "mode", "clips", "fitting", "geometry"] as const) ed.events.on(ev, () => this.schedule());
    ai.onChange = () => this.tab === "ai" && this.schedule();
    if (localRig) localRig.onChange = () => this.tab === "rig" && this.schedule();
    this.render();
  }

  show(tab: string) {
    this.tab = tab;
    this.render();
  }

  schedule() {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(() => {
      this.pending = false;
      // Don't yank an input from under the user's caret.
      const a = document.activeElement as HTMLElement | null;
      if (a && this.body.contains(a) && (a.tagName === "INPUT" || a.tagName === "TEXTAREA") && (a as HTMLInputElement).type !== "checkbox" && (a as HTMLInputElement).type !== "range") {
        a.addEventListener("blur", () => this.schedule(), { once: true });
        return;
      }
      this.render();
    });
  }

  render() {
    clear(this.tabsEl);
    for (const t of TABS)
      this.tabsEl.appendChild(h("button.tab", { class: t.id === this.tab ? "active" : "", title: t.label, "data-tab": t.id, onclick: () => this.show(t.id) }, h("span.tab-icon", null, t.icon), h("span.tab-label", null, t.label)));
    const scroll = this.body.scrollTop;
    clear(this.body);
    const fn: Record<string, () => HTMLElement | HTMLElement[]> = {
      object: () => this.objectTab(), mesh: () => this.meshTab(), cleanup: () => this.cleanupTab(), material: () => this.materialTab(),
      rig: () => this.rigTab(), weights: () => this.weightsTab(), anim: () => this.animTab(), ai: () => this.ai.render(),
    };
    const out = fn[this.tab]();
    for (const e of Array.isArray(out) ? out : [out]) this.body.appendChild(e);
    this.body.scrollTop = scroll;
  }

  private empty(msg: string) {
    return h("div.empty", null, msg);
  }

  // ---------- Object ----------
  private objectTab(): HTMLElement[] {
    const ed = this.ed;
    const o = ed.active;
    if (!o) return [this.empty("Nothing selected. Click an object in the viewport or the outliner, or add one with Shift+A.")];
    const obj = o.object;
    const set = (label: string, fn: () => void) => {
      ed.history.run(label, fn);
      obj.updateMatrixWorld(true);
      ed.markDirty();
      ed.events.emit("selection", undefined);
    };
    const vec = (label: string, v: THREE.Vector3 | THREE.Euler, k: "position" | "rotation" | "scale") =>
      h("div.vec", null, h("div.vec-label", null, label), ...(["x", "y", "z"] as const).map((ax) =>
        numberField(ax.toUpperCase(), k === "rotation" ? (v as any)[ax] * R2D : (v as any)[ax], (val) => set(`Set ${k}`, () => {
          (obj[k] as any)[ax] = k === "rotation" ? val / R2D : val;
        }), { step: k === "rotation" ? 5 : 0.05, digits: k === "rotation" ? 1 : 3 })));
    const info: HTMLElement[] = [];
    if (o.kind === "mesh") {
      info.push(h("div.kv", null, h("span", null, "Vertices"), h("b", null, o.poly.vertexCount.toLocaleString())));
      info.push(h("div.kv", null, h("span", null, "Faces"), h("b", null, o.poly.faces.length.toLocaleString())));
      info.push(h("div.kv", null, h("span", null, "Triangles"), h("b", null, o.poly.triangleCount().toLocaleString())));
      info.push(h("div.kv", null, h("span", null, "Armature"), h("b", null, o.armature ? o.armature.name : "none")));
      info.push(h("div.kv", null, h("span", null, "Vertex groups"), h("b", null, String(Object.keys(o.poly.groups).length))));
    } else {
      info.push(h("div.kv", null, h("span", null, "Bones"), h("b", null, String(o.bones.length))));
      info.push(h("div.kv", null, h("span", null, "Clips"), h("b", null, String(o.clips.length))));
      info.push(h("div.kv", null, h("span", null, "Height"), h("b", null, `${o.height().toFixed(2)} m`)));
    }
    return [
      section("Object", textField("Name", o.name, (v) => v && ed.rename(o, v)), checkbox("Visible", obj.visible, (v) => set("Visibility", () => (obj.visible = v)))),
      section("Transform", vec("Location", obj.position, "position"), vec("Rotation (°)", obj.rotation, "rotation"), vec("Scale", obj.scale, "scale"),
        o.kind === "mesh" ? row(button("Apply transform", () => ed.applyTransform(o), { title: "Bake location/rotation/scale into the vertices" })) : null),
      section("Info", ...info),
    ];
  }

  // ---------- Mesh (edit mode) ----------
  private meshTab(): HTMLElement[] {
    const ed = this.ed;
    const m = ed.activeMesh;
    const add = section("Add", h("div.grid3", null,
      button("Cube", () => ed.addPrimitive("cube")), button("Sphere", () => ed.addPrimitive("sphere")), button("Cylinder", () => ed.addPrimitive("cylinder")),
      button("Cone", () => ed.addPrimitive("cone")), button("Plane", () => ed.addPrimitive("plane")), button("Mannequin", () => { ed.addPrimitive("mannequin"); this.cmds.vp.frame(); })));
    if (!m) return [add, this.empty("Select a mesh to edit it.")];
    if (ed.mode !== "edit")
      return [section("Edit mode", h("p.hint", null, "Tab enters Edit mode to work on vertices, edges and faces."), row(button("Enter Edit mode (Tab)", () => ed.setMode("edit"), { cls: "primary" }))),
        section("Shading", row(button("Shade smooth", () => ed.setSmooth(m, true)), button("Shade flat", () => ed.setSmooth(m, false)))), add];
    const nSel = ed.selectedVertSet().size;
    let mergeDist = 0.001;
    return [
      section("Selection",
        row(...(["vert", "edge", "face"] as const).map((s, i) => button(`${i + 1} ${s[0].toUpperCase()}${s.slice(1)}`, () => ed.setSelectMode(s), { cls: ed.selectMode === s ? "active" : "" }))),
        h("p.hint", null, `${nSel.toLocaleString()} vertices selected · A all · Alt+A none · drag to box-select`)),
      section("Operators",
        h("div.grid2", null,
          button("Extrude (E)", () => this.cmds.vp.extrude()),
          button("Subdivide", () => ed.editSubdivide()),
          button("Delete (X)", () => ed.editDelete()),
          button("Recalc normals (Shift+N)", () => ed.editRecalcNormals(false)),
          button("Flip normals", () => ed.editFlipNormals()),
          button("Merge by distance (M)", () => ed.editMergeByDistance(mergeDist))),
        numberField("Merge distance", mergeDist, (v) => (mergeDist = v), { step: 0.0005, min: 0 }),
        h("p.hint", null, "Move/rotate/scale with G / R / S, then X/Y/Z to lock an axis.")),
      section("Shading", row(button("Shade smooth", () => ed.setSmooth(m, true)), button("Shade flat", () => ed.setSmooth(m, false)))),
    ];
  }

  // ---------- Cleanup ----------
  private stats(m: MeshObject): MeshStats {
    const key = `${m.poly.vertexCount}:${m.poly.faces.length}:${m.poly.pos.length}`;
    const c = this.statsCache.get(m.id);
    if (c && c.key === key) return c.stats;
    const stats = meshStats(m.poly);
    this.statsCache.set(m.id, { key, stats });
    return stats;
  }

  private cleanupTab(): HTMLElement[] {
    const ed = this.ed;
    const m = ed.activeMesh;
    if (!m) return [this.empty("Select an imported or AI-made mesh to clean it up.")];
    const s = this.stats(m);
    let height = 1.8, target = Math.min(ed.settings.decimateTarget, Math.max(100, Math.floor(s.tris / 2))), ratio = 0.05;
    const warn = (n: number) => (n ? "warn" : "ok");
    return [
      section("Mesh health",
        h("div.kv", null, h("span", null, "Triangles"), h("b", null, s.tris.toLocaleString())),
        h("div.kv", null, h("span", null, "Vertices"), h("b", null, s.verts.toLocaleString())),
        h("div.kv", null, h("span", null, "Separate pieces"), h("b", { class: s.pieces > 1 ? "warn" : "ok" }, String(s.pieces))),
        h("div.kv", null, h("span", null, "Open (boundary) edges"), h("b", { class: warn(s.boundaryEdges) }, s.boundaryEdges.toLocaleString())),
        h("div.kv", null, h("span", null, "Non-manifold edges"), h("b", { class: warn(s.nonManifoldEdges) }, s.nonManifoldEdges.toLocaleString()))),
      section("One click",
        h("p.hint", null, "Merges duplicate vertices, removes floating bits, fixes normals, centres the model and puts its feet on the ground."),
        row(button("Clean up AI mesh", () => ed.cleanupAll(), { cls: "primary" }))),
      section("Individual steps",
        row(button("Merge by distance", () => {
          const diag = m.poly.boundingBox().getSize(new THREE.Vector3()).length();
          if (ed.mode === "edit") ed.setMode("object");
          ed.editMergeByDistance(diag * 1e-5);
        })),
        numberField("Loose part size (fraction of largest)", ratio, (v) => (ratio = v), { step: 0.01, min: 0, max: 1 }),
        row(button("Remove loose parts", () => ed.cleanupRemoveLoose(ratio))),
        row(button("Recalculate normals (outside)", () => ed.editRecalcNormals(false))),
        row(button("Centre & ground", () => ed.cleanupCenterGround())),
        h("div.row", null, numberField("Height (m)", height, (v) => (height = v), { step: 0.05, min: 0.01 }), button("Scale to height", () => ed.cleanupScaleToHeight(height)))),
      section("Decimate",
        h("p.hint", null, `Imports above ${ed.settings.decimateThreshold.toLocaleString()} triangles offer to decimate automatically (Settings → Import).`),
        h("div.row", null, numberField("Target triangles", target, (v) => (target = Math.max(4, Math.round(v))), { step: 1000, min: 4 }),
          button("Decimate", () => ed.cleanupDecimate(target)))),
    ];
  }

  // ---------- Material ----------
  private materialTab(): HTMLElement[] {
    const ed = this.ed;
    const m = ed.activeMesh;
    if (!m) return [this.empty("Select a mesh to see its materials.")];
    return m.materials.map((mat, i) => {
      const s = mat as THREE.MeshStandardMaterial;
      const color = h("input", { type: "color", value: s.color ? `#${s.color.getHexString()}` : "#ffffff" }) as HTMLInputElement;
      color.addEventListener("change", () => ed.history.run("Material color", () => { s.color.set(color.value); ed.markDirty(); }));
      const maps = ["map", "normalMap", "roughnessMap", "metalnessMap", "emissiveMap", "aoMap"].filter((k) => (s as any)[k]);
      return section(`${i}: ${mat.name || "Material"}`,
        h("label.field", null, h("span", null, "Base colour"), color),
        numberField("Roughness", s.roughness ?? 0.7, (v) => ed.history.run("Roughness", () => { s.roughness = v; ed.markDirty(); }), { step: 0.05, min: 0, max: 1, digits: 2 }),
        numberField("Metalness", s.metalness ?? 0, (v) => ed.history.run("Metalness", () => { s.metalness = v; ed.markDirty(); }), { step: 0.05, min: 0, max: 1, digits: 2 }),
        h("p.hint", null, maps.length ? `Textures: ${maps.join(", ")}` : "No textures"));
    });
  }

  // ---------- Rig ----------
  private rigTab(): HTMLElement[] {
    const ed = this.ed;
    const out: HTMLElement[] = [];
    if (ed.fitting) {
      const f = ed.fitting;
      out.push(section("Fit humanoid rig",
        h("p.hint", null, "Click a marker in the viewport (or below), then move it with G or the Move tool (W). Markers sit inside the body: check from the front (Numpad 1) and side (Numpad 3)."),
        h("div.marker-list", null, MARKER_NAMES.map((k) => h("button.marker-btn", { class: f.selected === k ? "active" : "", onclick: () => { f.selected = k; ed.events.emit("fitting", undefined); this.cmds.vp.refreshGizmo(); } }, MARKER_LABELS[k]))),
        row(button("Re-guess", () => ed.reguessMarkers()), button("Mirror L → R", () => ed.mirrorMarkers(true)), button("Mirror R → L", () => ed.mirrorMarkers(false))),
        row(button("Fit rig + bind (auto weights)", () => ed.finishHumanoidFit(true), { cls: "primary" })),
        row(button("Fit rig only", () => ed.finishHumanoidFit(false)), button("Cancel", () => ed.cancelFit()))));
      return out;
    }
    const m = ed.activeMesh;
    out.push(section("Humanoid template",
      h("p.hint", null, "25 Mixamo-named bones (mixamorig:Hips … ToeBase). Animations and tools that expect Mixamo names work with the result."),
      row(button("Add humanoid rig…", () => this.cmds.startRig(), { cls: "primary", disabled: !m, title: m ? "" : "Select the character mesh first" }))));
    out.push(section("Binding",
      h("p.hint", null, "Select the mesh and the armature (Shift+click), then bind. Weights are computed locally with a heat-diffusion solver."),
      row(button("Bind with automatic weights (Ctrl+P)", () => this.cmds.bind())),
      m && m.armature ? row(button(`Unbind from ${m.armature.name}`, () => ed.unbind(m))) : null));
    const lr = this.localRig?.section();
    if (lr) out.push(lr);
    const arm = ed.activeArmature;
    if (arm) out.push(this.boneSection(arm));
    return out;
  }

  private boneSection(arm: ArmatureObject): HTMLElement {
    const ed = this.ed;
    const inArmEdit = ed.mode === "edit" && ed.active === arm;
    const depth = (b: THREE.Object3D) => {
      let d = 0, p = b.parent;
      while (p && (p as THREE.Bone).isBone) { d++; p = p.parent; }
      return d;
    };
    const list = h("div.bone-list", null, arm.bones.map((b) =>
      h("div.bone-row", {
        class: (ed.selBones.has(b.name) ? "selected " : "") + (ed.activeBone === b.name ? "active" : ""),
        style: { paddingLeft: `${6 + depth(b) * 10}px` },
        onclick: (e: MouseEvent) => {
          if (!e.shiftKey) ed.selBones.clear();
          ed.selBones.add(b.name);
          ed.activeBone = b.name;
          if (inArmEdit) ed.selJoints = new Set([...ed.selBones].flatMap((n) => [`${n}:h`, `${n}:t`]));
          ed.events.emit("selection", undefined);
        },
      }, h("span", null, b.name), b.userData.deform === false ? h("span.tag", null, "no deform") : null)));
    const active = ed.activeBone ? arm.boneByName(ed.activeBone) : null;
    const parentOptions = [{ value: "", label: "(none)" }, ...arm.bones.filter((b) => b !== active).map((b) => ({ value: b.name, label: b.name }))];
    return section(`Bones · ${arm.name}`,
      inArmEdit ? row(button("Add bone (Shift+A)", () => ed.addBone(arm, this.cmds.vp.controls.target.clone())), button("Extrude (E)", () => this.cmds.vp.extrude()), button("Delete (X)", () => ed.deleteBones(arm)))
        : h("p.hint", null, "Tab with the armature selected edits bones (joints move with G/R/S). Ctrl+Tab poses them."),
      list,
      active ? h("div.bone-props", null,
        row(h("b", null, active.name), button("Rename", async () => {
          const n = await promptDialog("Rename bone", "New name", active.name);
          if (n && n !== active.name) ed.renameBone(arm, active.name, n);
        })),
        select("Parent", (active.parent as THREE.Bone)?.isBone ? active.parent!.name : "", parentOptions, (v) => ed.setBoneParent(arm, active.name, v || null)),
        checkbox("Deforms the mesh", active.userData.deform !== false, (v) => {
          ed.history.run("Bone deform", () => (active.userData.deform = v));
          ed.events.emit("selection", undefined);
        })) : null);
  }

  // ---------- Weights ----------
  private weightsTab(): HTMLElement[] {
    const ed = this.ed;
    const m = ed.activeMesh;
    if (!m || !m.armature) return [this.empty("Select a mesh bound to an armature. (Rig tab → Bind)")];
    const out: HTMLElement[] = [];
    if (ed.mode !== "weight")
      out.push(section("Weight Paint", row(button("Enter Weight Paint", () => ed.setMode("weight"), { cls: "primary" })), h("p.hint", null, "Or choose Weight Paint in the mode menu (top left).")));
    const b = ed.brush;
    out.push(section("Brush",
      row(...(["add", "subtract", "draw", "smooth"] as const).map((k) => button(k[0].toUpperCase() + k.slice(1), () => { b.mode = k; this.render(); }, { cls: b.mode === k ? "active" : "" }))),
      numberField("Radius (px) · F", b.radius, (v) => (b.radius = Math.max(4, v)), { step: 5, min: 4, max: 400, digits: 0 }),
      numberField("Strength · Shift+F", b.strength, (v) => (b.strength = Math.min(1, Math.max(0.01, v))), { step: 0.05, min: 0.01, max: 1, digits: 2 }),
      b.mode === "draw" ? numberField("Weight", b.weight, (v) => (b.weight = Math.min(1, Math.max(0, v))), { step: 0.1, min: 0, max: 1, digits: 2 }) : null,
      checkbox("Auto-normalize (keep total weight at 1)", b.autoNormalize, (v) => (b.autoNormalize = v)),
      row(button("Normalize all", () => ed.normalizeAllWeights(m)))));
    const arm = m.armature;
    const groups = arm.bones.filter((bn) => bn.userData.deform !== false).map((bn) => bn.name);
    for (const g of Object.keys(m.poly.groups)) if (!groups.includes(g)) groups.push(g);
    out.push(section("Vertex groups",
      h("p.hint", null, "Ctrl+click a bone in the viewport to paint its group. Blue = 0, red = 1."),
      h("div.bone-list", null, groups.map((g) => {
        const w = m.poly.groups[g];
        const n = w ? w.reduce((c, x) => c + (x > 0.001 ? 1 : 0), 0) : 0;
        return h("div.bone-row", { class: ed.activeGroup === g ? "active selected" : "", onclick: () => { ed.activeGroup = g; ed.selBones = new Set([g]); ed.activeBone = g; ed.events.emit("selection", undefined); } },
          h("span", null, g), h("span.tag", null, `${n.toLocaleString()} v`));
      }))));
    return out;
  }

  // ---------- Animation ----------
  private animTab(): HTMLElement[] {
    const ed = this.ed;
    const arm = ed.activeArmature;
    if (!arm) return [this.empty("Select an armature or a rigged mesh to animate it.")];
    const clip = ed.activeClip(arm);
    return [
      section("Presets (offline, no Mixamo assets)",
        h("p.hint", null, "Procedural loops retargeted to your rig's proportions. Needs Mixamo bone names (the humanoid template)."),
        h("div.grid3", null, PRESET_IDS.map((id) => button(id[0].toUpperCase() + id.slice(1), () => ed.addPresetClip(id), { cls: "primary" })))),
      section("Clips",
        h("div.bone-list", null, arm.clips.map((c, i) => h("div.bone-row", { class: i === arm.activeClip ? "active selected" : "", onclick: () => ed.setActiveClip(arm, i) },
          h("span", null, c.name), h("span.tag", null, `${c.duration.toFixed(2)} s · ${Object.keys(c.tracks).length} bones`)))),
        row(button("New clip", () => ed.newClip(arm)), clip ? button("Delete clip", () => ed.deleteClip(arm, arm.activeClip)) : null)),
      clip ? section("Active clip",
        textField("Name", clip.name, (v) => { if (v) { ed.history.run("Rename clip", () => (clip.name = v)); ed.events.emit("clips", undefined); } }),
        numberField("Length (s)", clip.duration, (v) => { ed.history.run("Clip length", () => (clip.duration = Math.max(1 / ed.fps, v))); ed.events.emit("clips", undefined); }, { step: 0.1, min: 0.05, digits: 2 }),
        checkbox("Loop", clip.loop, (v) => ed.history.run("Clip loop", () => (clip.loop = v)))) : null,
      section("Keyframes",
        h("p.hint", null, "Pose mode (Ctrl+Tab): rotate bones with R, then I to key the selected bones at the playhead."),
        row(button("Insert key (I)", () => ed.insertKeyframe()), button("Key all bones", () => ed.insertKeyframe(true))),
        row(button("Delete key (Alt+I)", () => ed.deleteKeyframe()), button("Clear pose (Alt+R)", () => ed.clearPose(true)))),
      section("Export", h("p.hint", null, "File → Export GLB (Ctrl+E) writes the mesh, skin and every clip."), row(button("Export GLB…", () => this.cmds.exportGLB()))),
    ].filter(Boolean) as HTMLElement[];
  }
}
