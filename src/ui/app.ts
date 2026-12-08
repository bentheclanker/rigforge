import * as THREE from "three";
import { Editor, Mode } from "../editor/editor";
import { Viewport } from "../editor/viewport";
import { Commands } from "./commands";
import { PropertiesPanel } from "./properties";
import { Timeline } from "./timeline";
import { AIPanel } from "./ai";
import { LocalRigPanel } from "./local-rig";
import { openSettings } from "./settings";
import { h, clear } from "./dom";
import { VGWorkspace } from "./vg";
import { GenerateDialog, openLibrary, trackedJobs, IMAGE_EXT, PROMPT_EXT } from "./generate";
import { runPostSteps } from "./generate-post";
import { MeshyBrowser } from "./meshy-browser";
import { IMPORT_EXTENSIONS } from "../io/import";
import { confirmDialog, popupMenu, closePopup, MenuItem, openModal, promptDialog } from "./dialogs";

const MODES: { id: Mode; label: string }[] = [
  { id: "object", label: "Object Mode" },
  { id: "edit", label: "Edit Mode" },
  { id: "pose", label: "Pose Mode" },
  { id: "weight", label: "Weight Paint" },
];

export const SHORTCUTS: [string, string][] = [
  ["Middle mouse / Alt+Left drag", "Orbit"], ["Shift+Middle / Alt+Shift+Left", "Pan"], ["Wheel", "Zoom"],
  ["Numpad 1 / 3 / 7 (Ctrl = opposite)", "Front / right / top view"], ["Numpad . / Home", "Frame selected / all"],
  ["Click / Shift+click / drag", "Select / add to selection / box select"], ["A / Alt+A", "Select all / none"],
  ["G / R / S, then X / Y / Z", "Move / rotate / scale, lock axis"], ["Enter or click / Esc or right-click", "Confirm / cancel transform"],
  ["Q / W / Shift+W / Shift+S", "Select / move / rotate / scale tool (gizmo)"],
  ["Tab", "Object ↔ Edit mode"], ["Ctrl+Tab", "Pose mode"], ["1 / 2 / 3 (Edit)", "Vertex / edge / face select"],
  ["E", "Extrude faces or bones"], ["X / Delete", "Delete"], ["M", "Merge by distance"], ["Shift+N", "Recalculate normals"],
  ["Shift+A", "Add menu"], ["Shift+D", "Duplicate"], ["H / Alt+H", "Hide / unhide"], ["Ctrl+P", "Bind with automatic weights"],
  ["I / Alt+I", "Insert / delete keyframe"], ["Alt+R / Alt+G", "Clear pose rotation / location"], ["Space", "Play / pause"],
  ["← / → / ↑ / ↓", "Frame / keyframe step"], ["F / Shift+F (Weight Paint)", "Brush radius / strength"], ["Ctrl+click bone (Weight Paint)", "Paint that bone's group"],
  ["Ctrl+Z / Ctrl+Shift+Z", "Undo / redo"], ["Ctrl+N / O / S / Shift+S", "New / open / save / save as"], ["Ctrl+I / Ctrl+E", "Import / export GLB"], ["Ctrl+G", "Generate from prompt / reference sheet"], [",", "Global / Local orientation"], ["Shift+X", "X-axis mirror (bones / pose)"], ["Shift+Tab", "Snap joints into mesh (also while dragging)"], ["Alt+C", "Centre joints in mesh"], ["X / Y / Z twice (G/R/S)", "Lock to the other orientation (global ↔ local)"], ["Ctrl+,", "Settings"],
];

export class App {
  ed = new Editor();
  vp!: Viewport;
  cmds!: Commands;
  props!: PropertiesPanel;
  timeline!: Timeline;
  ai!: AIPanel;
  localRig!: LocalRigPanel;
  vg!: VGWorkspace;
  generate!: GenerateDialog;
  meshyBrowser!: MeshyBrowser;
  private outliner = h("div.outliner-list");
  private statusText = h("span.status-text", null, "Ready");
  private statusStats = h("span.status-stats");
  private hint = h("span.header-hint");
  private header = h("div.header");
  private toolbar = h("div.toolbar");
  private busy = h("div.busy", null, h("div.spinner"), h("span.busy-text"));
  private mouse = { x: 200, y: 200 };

  constructor(root: HTMLElement) {
    const viewportHost = h("div.viewport");
    const viewportWrap = h("div.viewport-wrap", null, viewportHost, this.busy);
    root.appendChild(h("div.app", null,
      this.menubar(),
      this.header,
      h("div.main", null,
        this.toolbar,
        viewportWrap,
        h("div.sidebar", null, h("div.outliner", null, h("div.panel-title", null, "Scene"), this.outliner), h("div.prop-wrap", { id: "props" }))),
      h("div.timeline-wrap", { id: "timeline" }),
      h("div.statusbar", null, this.statusText, h("span.flex"), this.statusStats)));
    const ed = this.ed;
    this.vp = new Viewport(ed, viewportHost);
    this.vg = new VGWorkspace(this, viewportWrap);
    ed.events.on("selection", () => this.vg.active && this.vg.renderPanel());
    this.cmds = new Commands(ed, this.vp);
    this.ai = new AIPanel(ed, this.cmds);
    this.localRig = new LocalRigPanel(ed);
    this.props = new PropertiesPanel(ed, this.cmds, this.ai, this.localRig);
    document.getElementById("props")!.appendChild(this.props.el);
    this.timeline = new Timeline(ed, this.cmds);
    document.getElementById("timeline")!.appendChild(this.timeline.el);
    this.cmds.onShowTab = (t) => this.props.show(t);
    this.cmds.onOpenSettings = () => this.openSettings();
    this.ai.onOpenSettings = () => this.openSettings();
    this.generate = new GenerateDialog(this);
    this.ai.isTracked = (id) => trackedJobs.has(id);
    this.ai.onImported = async (job, files, objs) => {
      const t = trackedJobs.get(job.id);
      if (!t) return;
      trackedJobs.delete(job.id);
      await runPostSteps(this, job, files, objs, t.steps, t.libraryId);
    };
    this.ai.onOpenGenerate = () => this.generate.open();
    this.meshyBrowser = new MeshyBrowser(this);
    this.ai.onOpenMeshyModels = () => this.meshyBrowser.open();
    this.setupDrop(viewportWrap);
    this.vp.onChangeHint = (t) => (this.hint.textContent = t);
    ed.ui.confirm = confirmDialog;

    ed.events.on("status", ({ text, tone }) => {
      this.statusText.textContent = text;
      this.statusText.className = `status-text ${tone || "info"}`;
      if (tone === "error") console.warn(text);
    });
    ed.events.on("busy", (t) => {
      this.busy.style.display = t ? "flex" : "none";
      this.busy.querySelector(".busy-text")!.textContent = t || "";
    });
    for (const ev of ["scene", "selection", "mode", "geometry", "tool", "fitting"] as const)
      ed.events.on(ev, () => {
        this.renderOutliner();
        this.renderHeader();
        this.renderToolbar();
        this.renderStats();
        this.updateTitle();
      });
    ed.events.on("mode", () => {
      if (ed.mode === "weight") this.props.show("weights");
      else if (ed.mode === "pose" && !["anim", "rig", "ai"].includes(this.props.tab)) this.props.show("anim");
      else if (ed.mode === "edit" && ed.activeMesh && this.props.tab === "object") this.props.show("mesh");
    });
    window.addEventListener("mousemove", (e) => (this.mouse = { x: e.clientX, y: e.clientY }));
    window.addEventListener("keydown", (e) => this.onKey(e));
    this.renderOutliner();
    this.renderHeader();
    this.renderToolbar();
    this.renderStats();
    this.updateTitle();
  }

  async init() {
    const rf = window.rf;
    const s = await rf.getSettings();
    this.ed.settings.decimateThreshold = s.decimateThreshold;
    this.ed.settings.decimateTarget = s.decimateTarget;
    await this.ai.init();
    this.ed.status("Welcome to RigForge. Shift+A adds objects, Ctrl+I imports a model, Settings (Ctrl+,) holds API keys.", "info");
  }

  /** Drag images / prompt files onto the viewport → Generate dialog; model files → import. */
  private setupDrop(target: HTMLElement) {
    const overlay = h("div.drop-overlay", null, h("div", null, "Drop a reference sheet, view images or a prompt file to generate — or a model to import"));
    target.appendChild(overlay);
    let depth = 0;
    const isFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files");
    target.addEventListener("dragenter", (e) => { if (!isFiles(e)) return; e.preventDefault(); depth++; overlay.classList.add("show"); });
    target.addEventListener("dragover", (e) => { if (!isFiles(e)) return; e.preventDefault(); e.dataTransfer!.dropEffect = "copy"; });
    target.addEventListener("dragleave", () => { if (--depth <= 0) { depth = 0; overlay.classList.remove("show"); } });
    target.addEventListener("drop", async (e) => {
      depth = 0;
      overlay.classList.remove("show");
      const files = Array.from(e.dataTransfer?.files || []);
      if (!files.length) return;
      e.preventDefault();
      await this.handleDroppedFiles(files);
    });
    // Stop Electron navigating to a file dropped anywhere else.
    window.addEventListener("dragover", (e) => e.preventDefault());
    window.addEventListener("drop", (e) => e.preventDefault());
  }

  async handleDroppedFiles(files: File[]) {
    const ext = (n: string) => n.split(".").pop()!.toLowerCase();
    const read = async (f: File) => ({ name: f.name, data: new Uint8Array(await f.arrayBuffer()), path: (() => { try { return window.rf.pathForFile(f) || undefined; } catch { return undefined; } })() });
    const models = files.filter((f) => IMPORT_EXTENSIONS.includes(ext(f.name)));
    const gen = files.filter((f) => IMAGE_EXT.includes(ext(f.name)) || PROMPT_EXT.includes(ext(f.name)));
    for (const f of models) {
      try { await this.ed.importBytes(f.name, (await read(f)).data); this.vp.frame(); } catch (err: any) { this.ed.status(`Couldn't import ${f.name}: ${err?.message || err}`, "error"); }
    }
    if (gen.length) await this.generate.addFiles(await Promise.all(gen.map(read)));
    const other = files.length - models.length - gen.length;
    if (other) this.ed.status(`Ignored ${other} file(s): drop images (PNG/JPG/WebP), prompt files (.json/.txt) or models (${IMPORT_EXTENSIONS.join(", ")}).`, "warn");
  }

  openSettings() {
    openSettings(this.ed, this.ai);
  }

  private updateTitle() {
    window.rf?.setTitle(`${this.ed.projectName}${this.ed.dirty ? " •" : ""} — RigForge`);
  }

  // ---------- menubar ----------
  private menubar() {
    const ed = () => this.ed;
    const c = () => this.cmds;
    const menus: Record<string, () => MenuItem[]> = {
      File: () => [
        { label: "New", shortcut: "Ctrl+N", action: () => c().newProject() },
        { label: "Open…", shortcut: "Ctrl+O", action: () => c().open() },
        { label: "Save", shortcut: "Ctrl+S", action: () => c().save() },
        { label: "Save As…", shortcut: "Ctrl+Shift+S", action: () => c().save(true) },
        { separator: true, label: "" },
        { label: "Import (GLB, GLTF, FBX, OBJ, STL)…", shortcut: "Ctrl+I", action: () => c().importModel() },
        { label: "Export GLB…", shortcut: "Ctrl+E", action: () => c().exportGLB(false) },
        { label: "Export selected as GLB…", action: () => c().exportGLB(true), disabled: !ed().selected.size },
        { separator: true, label: "" },
        { label: "Generate from prompt / reference sheet…", shortcut: "Ctrl+G", action: () => this.generate.open() },
        { label: "Prompt library…", action: () => openLibrary(this) },
        { label: "My Meshy models (import)…", action: () => this.meshyBrowser.open() },
        { separator: true, label: "" },
        { label: "Settings & API keys…", shortcut: "Ctrl+,", action: () => this.openSettings() },
      ],
      Edit: () => [
        { label: "Undo", shortcut: "Ctrl+Z", action: () => c().undo(), disabled: !ed().history.canUndo },
        { label: "Redo", shortcut: "Ctrl+Shift+Z", action: () => c().redo(), disabled: !ed().history.canRedo },
        { separator: true, label: "" },
        { label: "Select all", shortcut: "A", action: () => ed().selectAll(true) },
        { label: "Select none", shortcut: "Alt+A", action: () => ed().selectAll(false) },
        { label: "Delete", shortcut: "X", action: () => ed().deleteSelected() },
        { label: "Duplicate", shortcut: "Shift+D", action: () => ed().duplicateSelected(), disabled: ed().mode !== "object" },
      ],
      Add: () => c().addMenuItems(),
      Mesh: () => [
        { label: "Extrude", shortcut: "E", action: () => this.vp.extrude(), disabled: ed().mode !== "edit" },
        { label: "Subdivide", action: () => ed().editSubdivide(), disabled: !ed().activeMesh },
        { label: "Merge by distance", shortcut: "M", action: () => this.mergeShortcut(), disabled: !ed().activeMesh },
        { label: "Recalculate normals", shortcut: "Shift+N", action: () => ed().editRecalcNormals(false), disabled: !ed().activeMesh },
        { label: "Flip normals", action: () => ed().editFlipNormals(), disabled: !ed().activeMesh },
        { separator: true, label: "" },
        { label: "Clean up AI mesh", action: () => ed().cleanupAll(), disabled: !ed().activeMesh },
        { label: "Decimate…", action: () => this.props.show("cleanup"), disabled: !ed().activeMesh },
        { label: "Apply transform", action: () => ed().activeMesh && ed().applyTransform(ed().activeMesh!), disabled: !ed().activeMesh },
      ],
      Rig: () => [
        { label: "Add humanoid rig (Mixamo names)…", action: () => c().startRig(), disabled: !ed().activeMesh },
        { label: "Bind with automatic weights", shortcut: "Ctrl+P", action: () => c().bind() },
        { label: "Unbind", action: () => ed().activeMesh && ed().unbind(ed().activeMesh!), disabled: !ed().activeMesh?.armature },
        { separator: true, label: "" },
        { label: "Pose mode", shortcut: "Ctrl+Tab", action: () => ed().setMode("pose") },
        { label: "Weight Paint mode", action: () => ed().setMode("weight") },
        { separator: true, label: "" },
        { label: "Select whole skeleton (move/rotate/scale it)", action: () => this.selectWholeSkeleton(), disabled: !ed().activeArmature && !ed().objects.some((o) => o.kind === "armature") },
        { label: "Centre joints in mesh", shortcut: "Alt+C", action: () => ed().centreJointsInMesh(), disabled: !ed().activeArmature },
        { label: "Re-weight affected bones", action: () => ed().reweightBones(), disabled: !ed().activeArmature || !ed().lastEditedBones.size },
        { separator: true, label: "" },
        { label: `${ed().xMirror ? "✓ " : ""}X-axis mirror`, shortcut: "Shift+X", action: () => ed().setSkeletonOption("xMirror", !ed().xMirror) },
        { label: `${ed().snapToVolume ? "✓ " : ""}Snap joints into mesh`, shortcut: "Shift+Tab", action: () => ed().setSkeletonOption("snapToVolume", !ed().snapToVolume) },
        { label: `Orientation: ${ed().transformSpace === "local" ? "Local" : "Global"} (toggle)`, shortcut: ",", action: () => ed().setTransformSpace(ed().transformSpace === "local" ? "global" : "local") },
      ],
      Animation: () => [
        { label: "Add Walk preset", action: () => ed().addPresetClip("walk") },
        { label: "Add Run preset", action: () => ed().addPresetClip("run") },
        { label: "Add Idle preset", action: () => ed().addPresetClip("idle") },
        { separator: true, label: "" },
        { label: "Insert keyframe", shortcut: "I", action: () => ed().insertKeyframe() },
        { label: "Delete keyframe", shortcut: "Alt+I", action: () => ed().deleteKeyframe() },
        { label: "Play / pause", shortcut: "Space", action: () => c().togglePlay() },
      ],
      View: () => [
        { label: "Frame selected", shortcut: "Numpad .", action: () => c().frameSelected() },
        { label: "Frame all", shortcut: "Home", action: () => c().frameAll() },
        { separator: true, label: "" },
        { label: "Front", shortcut: "Numpad 1", action: () => this.vp.view("front") },
        { label: "Right", shortcut: "Numpad 3", action: () => this.vp.view("right") },
        { label: "Top", shortcut: "Numpad 7", action: () => this.vp.view("top") },
        { separator: true, label: "" },
        { label: this.vp.grid.visible ? "Hide grid" : "Show grid", action: () => (this.vp.grid.visible = !this.vp.grid.visible) },
      ],
      Geometry: () => [
        { label: this.vg?.active ? "Close Virtual Geometry workspace" : "Virtual Geometry workspace", shortcut: "F9", action: () => this.toggleVG() },
        { separator: true, label: "" },
        { label: "Build virtual geometry from file…", action: async () => { await this.toggleVG(true); this.vg.buildFromFileDialog(); } },
        { label: "Build virtual geometry from selected mesh…", action: async () => { await this.toggleVG(true); this.vg.buildFromSelected(); }, disabled: !ed().activeMesh },
        { label: "Open .rfvg…", action: async () => { await this.toggleVG(true); this.vg.openDialog(); } },
      ],
      Help: () => [
        { label: "Keyboard shortcuts", action: () => this.showShortcuts() },
        { label: "About RigForge", action: () => this.showAbout() },
      ],
    };
    return h("div.menubar", null,
      h("span.logo", null, "◆ RigForge"),
      Object.entries(menus).map(([name, items]) => h("button.menu-btn", {
        onmousedown: (e: MouseEvent) => {
          e.preventDefault();
          const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
          popupMenu(r.left, r.bottom, items());
        },
      }, name)),
      h("span.flex"),
      h("button.menu-btn", { title: "Settings & API keys (Ctrl+,)", onclick: () => this.openSettings() }, "⚙ Settings"));
  }

  private showShortcuts() {
    openModal("Keyboard shortcuts", h("table.shortcuts", null, SHORTCUTS.map(([k, v]) => h("tr", null, h("td", null, h("kbd", null, k)), h("td", null, v)))), { wide: true });
  }
  private async showAbout() {
    const info = await window.rf.appInfo();
    openModal("About RigForge", h("div", null,
      h("p", null, `RigForge ${info.version}: a Blender-style editor for cleaning up, rigging and animating hand-made and AI-made characters.`),
      h("p.hint", null, "Built with Electron and three.js. Mixamo-compatible bone names; no Mixamo assets are bundled.")));
  }

  // ---------- header / toolbar / outliner ----------
  private renderHeader() {
    const ed = this.ed;
    clear(this.header);
    const modeSel = h("select.mode-select", null, MODES.map((m) => h("option", { value: m.id, selected: m.id === ed.mode, disabled: !!ed.canEnter(m.id) && m.id !== ed.mode }, m.label))) as HTMLSelectElement;
    modeSel.addEventListener("change", () => ed.setMode(modeSel.value as Mode));
    modeSel.addEventListener("keydown", (e) => e.preventDefault());
    this.header.appendChild(modeSel);
    if (ed.mode === "edit" && ed.activeMesh) {
      this.header.appendChild(h("div.seg", null, (["vert", "edge", "face"] as const).map((s, i) =>
        h("button", { class: ed.selectMode === s ? "active" : "", title: `${s} select (${i + 1})`, onclick: () => ed.setSelectMode(s) }, ["Vertex", "Edge", "Face"][i]))));
    }
    if (ed.mode === "weight") {
      this.header.appendChild(h("span.header-info", null, `Painting: ${ed.activeGroup || "(pick a bone)"} · ${ed.brush.mode} · r ${Math.round(ed.brush.radius)} px · s ${ed.brush.strength.toFixed(2)}`));
    }
    if (ed.fitting) this.header.appendChild(h("span.header-info.accent", null, "Fitting humanoid rig: place the markers, then Rig tab → Fit"));
    this.header.appendChild(this.hint);
    this.header.appendChild(h("span.flex"));
    // Transform orientation + skeleton editing toggles.
    this.header.appendChild(h("div.seg.skel-opts", null,
      h("button", { class: ed.transformSpace === "local" ? "active" : "", "data-opt": "space", title: "Transform orientation for the gizmo and X/Y/Z locks (,)", onclick: () => ed.setTransformSpace(ed.transformSpace === "local" ? "global" : "local") }, ed.transformSpace === "local" ? "⟲ Local" : "⊕ Global"),
      h("button", { class: ed.xMirror ? "active" : "", "data-opt": "mirror", title: "X-axis mirror: bone edits and poses also apply to the .L/.R (Left/Right) counterpart (Shift+X)", onclick: () => ed.setSkeletonOption("xMirror", !ed.xMirror) }, "⇋ X-Mirror"),
      h("button", { class: ed.snapToVolume ? "active" : "", "data-opt": "snap", title: "Snap dragged joints to the middle of the mesh along the view (Shift+Tab, works while dragging)", onclick: () => ed.setSkeletonOption("snapToVolume", !ed.snapToVolume) }, "◎ Snap in mesh")));
    this.header.appendChild(h("button.vg-toggle", { class: this.vg?.active ? "active" : "", title: "Virtual Geometry workspace (F9): Nanite-style clustered LOD, GPU culling, streaming", onclick: () => this.toggleVG() }, "▦ Virtual Geometry"));
    this.header.appendChild(h("button.icon-btn", { title: "Undo (Ctrl+Z)", onclick: () => this.cmds.undo() }, "↶"));
    this.header.appendChild(h("button.icon-btn", { title: "Redo (Ctrl+Shift+Z)", onclick: () => this.cmds.redo() }, "↷"));
  }

  private renderToolbar() {
    const ed = this.ed;
    clear(this.toolbar);
    const tools: [typeof ed.tool, string, string][] = [["select", "⬚", "Select box (Q)"], ["move", "✥", "Move (W)"], ["rotate", "⟳", "Rotate (Shift+W)"], ["scale", "⤡", "Scale (Shift+S)"]];
    for (const [t, icon, title] of tools) this.toolbar.appendChild(h("button.tool", { class: ed.tool === t ? "active" : "", title, "data-tool": t, onclick: () => ed.setTool(t) }, icon));
    this.toolbar.appendChild(h("div.tool-sep"));
    this.toolbar.appendChild(h("button.tool", { title: "Add (Shift+A)", onclick: (e: MouseEvent) => this.cmds.addMenu(e.clientX + 20, e.clientY) }, "+"));
    this.toolbar.appendChild(h("button.tool", { title: "Frame selected (Numpad .)", onclick: () => this.cmds.frameSelected() }, "◎"));
  }

  private renderOutliner() {
    const ed = this.ed;
    clear(this.outliner);
    if (!ed.objects.length) this.outliner.appendChild(h("div.empty.small", null, "Empty scene. Shift+A to add, Ctrl+I to import."));
    for (const o of ed.objects) {
      const eye = h("button.eye", { title: "Hide/show", onclick: (e: MouseEvent) => { e.stopPropagation(); o.object.visible = !o.object.visible; ed.events.emit("scene", undefined); } }, o.object.visible ? "👁" : "–");
      this.outliner.appendChild(h("div.out-row", {
        class: `${ed.selected.has(o.id) ? "selected" : ""} ${ed.activeId === o.id ? "active" : ""} ${o.object.visible ? "" : "hidden"}`,
        "data-id": o.id,
        onclick: (e: MouseEvent) => {
          if (ed.mode !== "object" && ed.activeId !== o.id) ed.setMode("object");
          e.shiftKey || e.ctrlKey ? ed.toggleSelect(o.id) : ed.selectOnly(o.id);
        },
        ondblclick: async () => {
          const n = await promptDialog("Rename", "Name", o.name);
          if (n) ed.rename(o, n);
        },
      },
      h("span.out-icon", { class: o.kind }, o.kind === "mesh" ? "▲" : "Ψ"),
      h("span.out-name", null, o.name),
      o.kind === "mesh" && o.armature ? h("span.tag", null, `Ψ ${o.armature.name}`) : null,
      o.kind === "armature" ? h("span.tag", null, `${o.bones.length} bones${o.clips.length ? ` · ${o.clips.length} clips` : ""}`) : null,
      eye));
    }
  }

  private renderStats() {
    const ed = this.ed;
    let v = 0, t = 0;
    for (const o of ed.objects) if (o.kind === "mesh") {
      v += o.poly.vertexCount;
      t += o.poly.triangleCount();
    }
    const sel = ed.mode === "edit" && ed.activeMesh ? ` · ${ed.selectedVertSet().size.toLocaleString()} selected` : "";
    this.statusStats.textContent = `${MODES.find((m) => m.id === ed.mode)!.label} · Objects ${ed.objects.length} · Verts ${v.toLocaleString()} · Tris ${t.toLocaleString()}${sel}`;
  }

  // ---------- hotkeys ----------
  private mergeShortcut() {
    const m = this.ed.activeMesh;
    if (!m) return;
    const diag = m.poly.boundingBox().getSize(new THREE.Vector3()).length();
    this.ed.editMergeByDistance(Math.max(1e-6, diag * 1e-4));
  }

  private timelineFocused() {
    return !!document.activeElement && this.timeline.el.contains(document.activeElement);
  }

  /** Selects the active (or first) armature so G/R/S and the gizmo move the whole skeleton: the object in
   * Object/Pose mode, or every joint (rest pose, bound meshes stay put) in Edit mode. */
  selectWholeSkeleton() {
    const ed = this.ed;
    const arm = ed.activeArmature || (ed.objects.find((o) => o.kind === "armature") as any);
    if (!arm) return ed.status("No armature in the scene.", "warn");
    if (ed.mode === "edit" && ed.active === arm) {
      ed.selectAll(true);
    } else {
      if (ed.mode !== "object") ed.setMode("object");
      ed.selectOnly(arm.id);
    }
    if (ed.tool === "select") ed.setTool("move");
    ed.status(ed.mode === "edit" ? "Whole skeleton selected (rest pose): G/R/S or the gizmo; bound meshes stay put." : "Skeleton selected: G/R/S or the gizmo moves it with its bound meshes.", "info");
  }

  async toggleVG(on?: boolean) {
    const next = on ?? !this.vg.active;
    if (next === this.vg.active) return;
    await this.vg.show(next);
    this.renderHeader();
  }

  private onKey(e: KeyboardEvent) {
    const t = e.target as HTMLElement;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    if (e.key === "F9") { e.preventDefault(); this.toggleVG(); return; }
    if (this.vg?.active) return; // the VG workspace has its own controls
    if (document.querySelector(".modal-layer .backdrop")) return;
    const ed = this.ed, vp = this.vp, c = this.cmds;
    const k = e.key.toLowerCase();
    const ctrl = e.ctrlKey || e.metaKey;
    const done = () => {
      e.preventDefault();
      e.stopPropagation();
    };

    if (k === "tab" && e.shiftKey && !ctrl) {
      done();
      ed.setSkeletonOption("snapToVolume", !ed.snapToVolume);
      if (vp.modal) vp.refreshModal();
      return;
    }
    if (vp.modal) {
      if (k === "x" || k === "y" || k === "z") { vp.setModalAxis(k); return done(); }
      if (k === "escape") { vp.cancelModal(); return done(); }
      if (k === "enter" || k === " ") { vp.confirmModal(); return done(); }
      return;
    }
    if (k === "escape") {
      closePopup();
      if (ed.fitting?.selected) {
        ed.fitting.selected = null;
        ed.events.emit("fitting", undefined);
      }
      return;
    }
    if (k === "tab") {
      done();
      return ctrl ? c.togglePose() : c.toggleEdit();
    }
    if (ctrl) {
      if (k === "z" && e.shiftKey) return done(), c.redo();
      if (k === "z") return done(), c.undo();
      if (k === "y") return done(), c.redo();
      if (k === "s") return done(), c.save(e.shiftKey);
      if (k === "o") return done(), c.open();
      if (k === "n") return done(), c.newProject();
      if (k === "e") return done(), c.exportGLB(false);
      if (k === "i") return done(), c.importModel();
      if (k === "p") return done(), c.bind();
      if (k === "c" && (ed.mode === "pose" || this.timelineFocused())) return done(), ed.copyKeyframes();
      if (k === "v" && (ed.mode === "pose" || this.timelineFocused())) return done(), ed.pasteKeyframes();
      if (k === ",") return done(), this.openSettings();
      if (k === "g") return done(), this.generate.open();
      if (e.code === "Numpad1") return done(), vp.view("back");
      if (e.code === "Numpad3") return done(), vp.view("left");
      if (e.code === "Numpad7") return done(), vp.view("bottom");
      return;
    }
    // Views (numpad by code so NumLock state doesn't matter)
    if (e.code === "Numpad1") return done(), vp.view("front");
    if (e.code === "Numpad3") return done(), vp.view("right");
    if (e.code === "Numpad7") return done(), vp.view("top");
    if (e.code === "NumpadDecimal" || e.code === "NumpadComma") return done(), c.frameSelected();
    if (k === "home") return done(), c.frameAll();

    if (e.altKey) {
      if (k === "a") return done(), ed.selectAll(false);
      if (k === "c" && ed.activeArmature) return done(), ed.centreJointsInMesh();
      if (k === "i") return done(), ed.deleteKeyframe();
      if ((k === "r" || k === "g") && ed.mode === "pose") return done(), ed.clearPose(true);
      if (k === "h") {
        done();
        ed.history.run("Unhide", () => ed.objects.forEach((o) => (o.object.visible = true)));
        return ed.events.emit("scene", undefined);
      }
      return;
    }
    if (e.shiftKey) {
      if (k === "a") return done(), c.addMenu(this.mouse.x, this.mouse.y);
      if (k === "x") return done(), ed.setSkeletonOption("xMirror", !ed.xMirror);
      if (k === "d" && ed.mode === "object") {
        done();
        ed.duplicateSelected();
        return vp.startModal("translate");
      }
      if (k === "n" && ed.mode === "edit") return done(), ed.editRecalcNormals(false);
      if (k === "w") return done(), ed.setTool("rotate");
      if (k === "s") return done(), ed.setTool("scale");
      if (k === "f" && ed.mode === "weight") return done(), vp.startBrushAdjust("strength");
      if (e.key === "ArrowLeft") return done(), (ed.playing = false), ed.setTime(0);
      return;
    }
    if (e.key === ",") return done(), ed.setTransformSpace(ed.transformSpace === "local" ? "global" : "local");
    if (e.key === " ") return done(), c.togglePlay();
    if (e.key === "ArrowLeft") return done(), c.stepFrame(-1);
    if (e.key === "ArrowRight") return done(), c.stepFrame(1);
    if (e.key === "ArrowUp") return done(), (this.timeline as any).jumpKey(1);
    if (e.key === "ArrowDown") return done(), (this.timeline as any).jumpKey(-1);
    if (ed.mode === "weight") {
      if (k === "f") return done(), vp.startBrushAdjust("radius");
      return;
    }
    switch (k) {
      case "g": return done(), vp.startModal("translate");
      case "r": return done(), vp.startModal("rotate");
      case "s": return done(), vp.startModal("scale");
      case "q": return done(), ed.setTool("select");
      case "w": return done(), ed.setTool("move");
      case "a": return done(), ed.selectAll(true);
      case "x":
      case "delete":
        if (ed.mode === "pose") return;
        done();
        if (ed.mode === "object" && ed.selected.size > 0) {
          confirmDialog("Delete", `Delete ${ed.selected.size} object(s)?`, "Delete").then((ok) => ok && ed.deleteSelected());
          return;
        }
        return ed.deleteSelected();
      case "e": return done(), vp.extrude();
      case "m": if (ed.mode === "edit") return done(), this.mergeShortcut(); return;
      case "i": return done(), ed.insertKeyframe();
      case "h":
        if (ed.mode !== "object") return;
        done();
        ed.history.run("Hide", () => ed.selectedObjects().forEach((o) => (o.object.visible = false)));
        return ed.events.emit("scene", undefined);
      case "1": case "2": case "3":
        if (ed.mode === "edit" && ed.activeMesh && !e.code.startsWith("Numpad")) return done(), ed.setSelectMode((["vert", "edge", "face"] as const)[+k - 1]);
        return;
    }
  }
}
