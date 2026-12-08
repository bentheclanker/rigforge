import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { TransformControls } from "three/examples/jsm/controls/TransformControls.js";
import { ViewHelper } from "three/examples/jsm/helpers/ViewHelper.js";
import { CSS2DRenderer } from "three/examples/jsm/renderers/CSS2DRenderer.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import type { Editor } from "./editor";
import { ArmatureObject, MeshObject } from "../core/scene";
import { EditMeshOverlay, BoneOverlay, MarkerOverlay, BonePick, editMaterial, weightMaterial, applyWeightColors } from "./overlays";
import { edgeKey } from "../core/polymesh";
import { regionNormal } from "../core/meshops";
import { HumanoidMarkers } from "../rig/humanoid";
import { mirrorMatrixX, mirrorDelta, centreAlong } from "../rig/skeleton-tools";

type TKind = "translate" | "rotate" | "scale";

interface TransformTarget {
  label: string;
  pivot: THREE.Vector3;
  apply(delta: THREE.Matrix4): void;
  cancel(): void;
  commit(): void;
  /** World orientation for the Local transform space (gizmo and X/Y/Z axis locks). */
  orientation?: THREE.Quaternion;
}

interface Modal {
  kind: TKind;
  target: TransformTarget;
  startMouse: THREE.Vector2;
  startHit: THREE.Vector3;
  axis: THREE.Vector3 | null;
  axisName: string;
  fixedAxis?: THREE.Vector3; // extrude along normal
  onEnd?: (ok: boolean) => void;
}

const AXES: Record<string, THREE.Vector3> = { x: new THREE.Vector3(1, 0, 0), y: new THREE.Vector3(0, 1, 0), z: new THREE.Vector3(0, 0, 1) };

export class Viewport {
  renderer: THREE.WebGLRenderer;
  labelRenderer = new CSS2DRenderer();
  camera = new THREE.PerspectiveCamera(40, 1, 0.01, 2000);
  controls: OrbitControls;
  gizmo: TransformControls;
  gizmoProxy = new THREE.Object3D();
  viewHelper: ViewHelper;
  editOverlay = new EditMeshOverlay();
  boneOverlay = new BoneOverlay();
  markerOverlay = new MarkerOverlay();
  raycaster = new THREE.Raycaster();
  mouse = new THREE.Vector2();
  mousePx = new THREE.Vector2();
  modal: Modal | null = null;
  private gizmoTarget: TransformTarget | null = null;
  private gizmoStart = new THREE.Matrix4();
  private down: { x: number; y: number; button: number; shift: boolean; ctrl: boolean } | null = null;
  private boxDiv: HTMLDivElement;
  private brushDiv: HTMLDivElement;
  private painting = false;
  private lastDab: THREE.Vector2 | null = null;
  private adjacency: number[][] | null = null;
  private adjFor: string | null = null;
  private clock = new THREE.Clock();
  private brushAdjust: { kind: "radius" | "strength"; startX: number; start: number } | null = null;
  grid: THREE.Group;
  onContext?: (x: number, y: number) => void;
  onChangeHint?: (text: string) => void;

  constructor(private ed: Editor, private host: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    this.renderer.autoClear = false;
    host.appendChild(this.renderer.domElement);
    this.labelRenderer.domElement.className = "label-layer";
    host.appendChild(this.labelRenderer.domElement);
    this.boxDiv = document.createElement("div");
    this.boxDiv.className = "box-select";
    host.appendChild(this.boxDiv);
    this.brushDiv = document.createElement("div");
    this.brushDiv.className = "brush-cursor";
    host.appendChild(this.brushDiv);

    const scene = ed.scene;
    scene.background = new THREE.Color(0x3a3a3a);
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environmentIntensity = 0.55;
    const hemi = new THREE.HemisphereLight(0xffffff, 0x50505a, 1.1);
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(3, 6, 4);
    const fill = new THREE.DirectionalLight(0xbfd4ff, 0.5);
    fill.position.set(-4, 2, -3);
    const lights = new THREE.Group();
    lights.name = "__lights";
    lights.add(hemi, sun, fill);
    scene.add(lights);

    this.grid = this.makeGrid();
    scene.add(this.grid);
    ed.overlay.add(this.editOverlay.group, this.boneOverlay.group, this.markerOverlay.group);
    scene.add(ed.overlay);

    this.camera.position.set(4.2, 2.8, 6.2);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(0, 0.9, 0);
    this.controls.mouseButtons = { LEFT: null as any, MIDDLE: THREE.MOUSE.ROTATE, RIGHT: null as any };
    this.controls.enableDamping = false;
    this.controls.zoomToCursor = true;
    this.controls.screenSpacePanning = true;
    this.controls.update();

    this.gizmo = new TransformControls(this.camera, this.renderer.domElement);
    this.gizmo.setSpace("world");
    this.gizmo.setSize(0.9);
    scene.add(this.gizmoProxy);
    scene.add(this.gizmo.getHelper());
    this.gizmo.addEventListener("dragging-changed", (e: any) => {
      this.controls.enabled = !e.value;
      if (e.value) this.beginGizmo();
      else this.endGizmo();
    });
    this.gizmo.addEventListener("objectChange", () => this.gizmoChanged());

    this.viewHelper = new ViewHelper(this.camera, this.renderer.domElement);
    this.viewHelper.center = this.controls.target;

    this.bindInput();
    new ResizeObserver(() => this.resize()).observe(host);
    this.resize();
    ed.events.on("selection", () => this.refreshOverlays());
    ed.events.on("mode", () => this.onModeChange());
    ed.events.on("geometry", () => this.refreshOverlays());
    ed.events.on("scene", () => this.refreshOverlays());
    ed.events.on("tool", () => this.refreshGizmo());
    ed.events.on("fitting", () => this.refreshGizmo());
    this.loop();
  }

  private makeGrid(): THREE.Group {
    const g = new THREE.Group();
    g.name = "__grid";
    const fine = new THREE.GridHelper(40, 160, 0x444444, 0x404040);
    (fine.material as THREE.Material).transparent = true;
    (fine.material as THREE.LineBasicMaterial).opacity = 0.35;
    const main = new THREE.GridHelper(40, 40, 0x555555, 0x4a4a4a);
    const axisMat = (c: number) => new THREE.LineBasicMaterial({ color: c });
    const line = (a: THREE.Vector3, b: THREE.Vector3, c: number) => new THREE.Line(new THREE.BufferGeometry().setFromPoints([a, b]), axisMat(c));
    g.add(fine, main, line(new THREE.Vector3(-20, 0.001, 0), new THREE.Vector3(20, 0.001, 0), 0xc4473f), line(new THREE.Vector3(0, 0.001, -20), new THREE.Vector3(0, 0.001, 20), 0x6a9c2c));
    return g;
  }

  resize() {
    const w = this.host.clientWidth, h = this.host.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h);
    this.labelRenderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  private loop = () => {
    requestAnimationFrame(this.loop);
    const dt = this.clock.getDelta();
    if (this.ed.playing) {
      this.ed.time += dt;
      const clip = this.ed.activeClip();
      if (clip && clip.loop && this.ed.time > clip.duration && clip.duration > 0) this.ed.time = this.ed.time % clip.duration;
      this.ed.applyTime();
      this.ed.events.emit("time", this.ed.time);
    }
    if (this.viewHelper.animating) this.viewHelper.update(dt);
    this.boneOverlay.update(this.ed);
    this.markerOverlay.update(this.ed);
    if (this.ed.mode === "edit" && this.ed.activeMesh) {
      const m = this.ed.activeMesh;
      m.object.updateMatrixWorld(true);
      this.editOverlay.group.matrix.copy(m.object.matrixWorld);
    }
    this.renderer.clear();
    this.renderer.render(this.ed.scene, this.camera);
    this.viewHelper.render(this.renderer);
    this.labelRenderer.render(this.ed.scene, this.camera);
  };

  /** Renders a frame immediately (used before screenshots). */
  renderNow() {
    this.boneOverlay.update(this.ed);
    this.markerOverlay.update(this.ed);
    this.renderer.clear();
    this.renderer.render(this.ed.scene, this.camera);
    this.viewHelper.render(this.renderer);
    this.labelRenderer.render(this.ed.scene, this.camera);
  }

  // ---------- modes & overlays ----------

  private onModeChange() {
    const ed = this.ed;
    for (const o of ed.objects) {
      if (o.kind !== "mesh") continue;
      let want: THREE.Material | null = null;
      if (ed.mode === "edit" && o === ed.activeMesh) want = editMaterial;
      if (ed.mode === "weight" && o === ed.activeMesh) want = weightMaterial;
      if (o.overrideMaterial !== want) {
        o.overrideMaterial = want;
        o.rebuild();
      }
    }
    this.cancelModal();
    this.refreshOverlays();
    this.brushDiv.style.display = ed.mode === "weight" ? "block" : "none";
  }

  refreshOverlays() {
    const ed = this.ed;
    // Keep override materials in sync after rebuilds/undo.
    for (const o of ed.objects) {
      if (o.kind !== "mesh") continue;
      const want = ed.mode === "edit" && o === ed.activeMesh ? editMaterial : ed.mode === "weight" && o === ed.activeMesh ? weightMaterial : null;
      if (o.overrideMaterial !== want) {
        o.overrideMaterial = want;
        o.rebuild();
      }
    }
    this.editOverlay.update(ed, ed.mode === "edit" ? ed.activeMesh : null);
    if (ed.mode === "weight" && ed.activeMesh) applyWeightColors(ed.activeMesh, ed.activeGroup);
    this.refreshGizmo();
  }

  private gizmoAllowed(): boolean {
    const ed = this.ed;
    if (ed.tool === "select" || ed.mode === "weight") return false;
    if (ed.fitting && ed.fitting.selected) return true;
    if (ed.mode === "object") return ed.selected.size > 0;
    if (ed.mode === "edit") return ed.activeMesh ? ed.selectedVertSet().size > 0 : ed.selJoints.size > 0;
    if (ed.mode === "pose") return ed.selBones.size > 0;
    return false;
  }

  refreshGizmo() {
    if (this.gizmo.dragging) return;
    if (!this.gizmoAllowed()) {
      this.gizmo.detach();
      return;
    }
    const t = this.makeTarget();
    if (!t) {
      this.gizmo.detach();
      return;
    }
    t.cancel();
    this.gizmoProxy.position.copy(t.pivot);
    const local = this.ed.transformSpace === "local" && !!t.orientation;
    if (local) this.gizmoProxy.quaternion.copy(t.orientation!);
    else this.gizmoProxy.quaternion.identity();
    this.gizmo.setSpace(local ? "local" : "world");
    this.gizmoProxy.scale.set(1, 1, 1);
    this.gizmoProxy.updateMatrixWorld(true);
    this.gizmo.setMode(this.ed.tool === "move" ? "translate" : this.ed.tool === "rotate" ? "rotate" : "scale");
    this.gizmo.attach(this.gizmoProxy);
  }

  private beginGizmo() {
    this.gizmoTarget = this.makeTarget();
    this.gizmoProxy.updateMatrixWorld(true);
    this.gizmoStart.copy(this.gizmoProxy.matrixWorld).invert();
    if (this.gizmoTarget) this.ed.history.begin();
  }
  private gizmoChanged() {
    if (!this.gizmoTarget || !this.gizmo.dragging) return;
    this.gizmoProxy.updateMatrixWorld(true);
    const delta = this.gizmoProxy.matrixWorld.clone().multiply(this.gizmoStart);
    this.gizmoTarget.apply(delta);
    this.afterTransformStep();
  }
  private endGizmo() {
    if (!this.gizmoTarget) return;
    this.gizmoTarget.commit();
    this.ed.history.commit(this.gizmoTarget.label);
    this.ed.markDirty();
    this.gizmoTarget = null;
    this.afterTransformCommit();
  }

  private afterTransformStep() {
    if (this.ed.mode === "edit" && this.ed.activeMesh) this.editOverlay.update(this.ed, this.ed.activeMesh);
  }
  private afterTransformCommit() {
    this.ed.events.emit("selection", undefined);
    const m = this.ed.activeMesh;
    if (m) this.ed.events.emit("geometry", m.id);
  }

  // ---------- transform targets ----------

  makeTarget(): TransformTarget | null {
    const ed = this.ed;
    if (ed.fitting && ed.fitting.selected) return this.markerTarget(ed.fitting.selected);
    if (ed.mode === "object") return this.objectTarget();
    if (ed.mode === "edit") return ed.activeMesh ? this.vertTarget(ed.activeMesh) : ed.active?.kind === "armature" ? this.jointTarget(ed.active) : null;
    if (ed.mode === "pose") return ed.activeArmature ? this.poseTarget(ed.activeArmature) : null;
    return null;
  }

  private markerTarget(k: keyof HumanoidMarkers): TransformTarget | null {
    const f = this.ed.fitting!;
    const start = f.markers[k].clone();
    return {
      label: "Move marker",
      pivot: start.clone(),
      apply: (d) => f.markers[k].copy(start).applyMatrix4(d),
      cancel: () => f.markers[k].copy(start),
      commit: () => this.ed.events.emit("fitting", undefined),
    };
  }

  private objectTarget(): TransformTarget | null {
    const objs = this.ed.selectedObjects();
    if (!objs.length) return null;
    const starts = objs.map((o) => {
      o.object.updateMatrixWorld(true);
      return o.object.matrixWorld.clone();
    });
    const pivot = new THREE.Vector3();
    for (const o of objs) pivot.add(o.object.getWorldPosition(new THREE.Vector3()));
    pivot.multiplyScalar(1 / objs.length);
    const set = (i: number, m: THREE.Matrix4) => {
      const o = objs[i].object;
      const local = o.parent ? new THREE.Matrix4().copy(o.parent.matrixWorld).invert().multiply(m) : m;
      local.decompose(o.position, o.quaternion, o.scale);
      o.updateMatrixWorld(true);
    };
    const act = this.ed.active && objs.includes(this.ed.active) ? this.ed.active : objs[0];
    return {
      label: "Transform",
      pivot,
      orientation: act.object.getWorldQuaternion(new THREE.Quaternion()),
      apply: (d) => objs.forEach((_, i) => set(i, d.clone().multiply(starts[i]))),
      cancel: () => objs.forEach((_, i) => set(i, starts[i])),
      commit: () => {
        for (const o of objs) if (o.kind === "mesh" && o.armature) this.ed.status("Moving a bound mesh separates it from its armature; move the armature instead.", "warn");
        this.ed.events.emit("scene", undefined);
      },
    };
  }

  private vertTarget(m: MeshObject): TransformTarget | null {
    const verts = [...this.ed.selectedVertSet()];
    if (!verts.length) return null;
    m.object.updateMatrixWorld(true);
    const world = m.object.matrixWorld.clone();
    const inv = world.clone().invert();
    const starts = verts.map((v) => m.poly.getVertex(v).applyMatrix4(world));
    const pivot = starts.reduce((a, p) => a.add(p), new THREE.Vector3()).multiplyScalar(1 / starts.length);
    const vertSet = new Set(verts);
    const posAttr = () => m.display.geometry.getAttribute("position") as THREE.BufferAttribute;
    const writeDisplay = () => {
      const attr = posAttr();
      const arr = attr.array as Float32Array;
      const c2v = m.cornerToVert;
      for (let k = 0; k < c2v.length; k++) {
        const v = c2v[k];
        if (!vertSet.has(v)) continue;
        arr[k * 3] = m.poly.pos[v * 3];
        arr[k * 3 + 1] = m.poly.pos[v * 3 + 1];
        arr[k * 3 + 2] = m.poly.pos[v * 3 + 2];
      }
      attr.needsUpdate = true;
    };
    const p = new THREE.Vector3();
    const set = (d: THREE.Matrix4 | null) => {
      verts.forEach((v, i) => {
        p.copy(starts[i]);
        if (d) p.applyMatrix4(d);
        p.applyMatrix4(inv);
        m.poly.setVertex(v, p.x, p.y, p.z);
      });
      writeDisplay();
    };
    return {
      label: "Move vertices",
      pivot,
      apply: (d) => set(d),
      cancel: () => set(null),
      commit: () => m.rebuild(),
    };
  }

  private jointTarget(arm: ArmatureObject): TransformTarget | null {
    if (!this.ed.selJoints.size) return null;
    arm.object.updateMatrixWorld(true);
    const heads = new Map<THREE.Bone, THREE.Vector3>();
    const tails = new Map<THREE.Bone, THREE.Vector3>();
    for (const b of arm.bones) {
      const { head, tail } = arm.headTail(b);
      heads.set(b, head);
      tails.set(b, tail);
    }
    // Selected joints, plus coincident joints (a parent's tail and its child's head move together).
    const selH = new Set<THREE.Bone>(), selT = new Set<THREE.Bone>();
    const primary = new Set<string>(this.ed.selJoints);
    for (const j of this.ed.withMirroredJoints(arm, primary)) {
      const b = arm.boneByName(j.slice(0, -2));
      if (!b) continue;
      (j.endsWith(":h") ? selH : selT).add(b);
    }
    // X-mirror: counterpart joints get the mirrored delta.
    const M = mirrorMatrixX(arm.object.matrixWorld);
    const isMirror = (b: THREE.Bone, end: "h" | "t") => this.ed.xMirror && !primary.has(`${b.name}:${end}`) && ![...primary].some((k) => {
      // A coincident joint of a primary joint is primary too.
      const pb = arm.boneByName(k.slice(0, -2));
      if (!pb) return false;
      const pp = k.endsWith(":h") ? heads.get(pb)! : tails.get(pb)!;
      return (end === "h" ? heads.get(b)! : tails.get(b)!).distanceTo(pp) < 1e-4 * Math.max(1, arm.height());
    });
    const eps = 1e-4 * Math.max(1, arm.height());
    for (const b of arm.bones) {
      const p = b.parent as THREE.Bone;
      if (p?.isBone) {
        if (selT.has(p) && heads.get(b)!.distanceTo(tails.get(p)!) < eps) selH.add(b);
        if (selH.has(b) && heads.get(b)!.distanceTo(tails.get(p)!) < eps) selT.add(p);
      }
    }
    const mirH = new Set([...selH].filter((b) => isMirror(b, "h"))), mirT = new Set([...selT].filter((b) => isMirror(b, "t")));
    const moving = [...[...selH].filter((b) => !mirH.has(b)).map((b) => heads.get(b)!), ...[...selT].filter((b) => !mirT.has(b)).map((b) => tails.get(b)!)];
    if (!moving.length) return null;
    const pivot = moving.reduce((a, p) => a.add(p.clone()), new THREE.Vector3()).multiplyScalar(1 / moving.length);
    // Snap into the mesh: centre moved joints along the view direction (entry/exit midpoint).
    let tris: Float32Array | null | undefined;
    const viewDir = this.camera.getWorldDirection(new THREE.Vector3());
    const snap = (p: THREE.Vector3) => {
      if (!this.ed.snapToVolume) return p;
      if (tris === undefined) tris = this.ed.volumeTriangles(arm);
      return (tris && centreAlong(tris, p, viewDir)) || p;
    };
    const ref = this.ed.activeBone ? arm.boneByName(this.ed.activeBone) : [...selH, ...selT][0];
    const apply = (d: THREE.Matrix4 | null) => {
      const dm = d ? mirrorDelta(d, M) : null;
      for (const b of arm.bones) {
        let head = heads.get(b)!.clone();
        let tail = tails.get(b)!.clone();
        if (d && selH.has(b)) head = snap(head.applyMatrix4(mirH.has(b) ? dm! : d));
        if (d && selT.has(b)) tail = snap(tail.applyMatrix4(mirT.has(b) ? dm! : d));
        const parent = b.parent!;
        parent.updateMatrixWorld(true);
        b.position.copy(parent.worldToLocal(head));
        b.updateMatrixWorld(true);
        b.userData.tail = b.worldToLocal(tail).toArray();
      }
    };
    return {
      label: "Edit bones",
      pivot,
      orientation: ref ? ref.getWorldQuaternion(new THREE.Quaternion()) : undefined,
      apply: (d) => apply(d),
      cancel: () => apply(null),
      commit: () => {
        for (const b of [...selH, ...selT]) this.ed.lastEditedBones.add(b.name);
        arm.storeRest();
        this.ed.refreshBoundMeshes(arm);
      },
    };
  }

  private poseTarget(arm: ArmatureObject): TransformTarget | null {
    const sel = arm.bones.filter((b) => this.ed.selBones.has(b.name));
    const top = sel.filter((b) => {
      let p = b.parent;
      while (p && (p as THREE.Bone).isBone) {
        if (sel.includes(p as THREE.Bone)) return false;
        p = p.parent;
      }
      return true;
    });
    if (!top.length) return null;
    arm.object.updateMatrixWorld(true);
    // X-mirror: the counterpart of each moved bone gets the mirrored world delta.
    const mirrored = this.ed.xMirror ? top.map((b) => this.ed.mirrorBone(arm, b.name)).filter((m): m is THREE.Bone => !!m && !top.includes(m) && !sel.includes(m)) : [];
    const M = mirrorMatrixX(arm.object.matrixWorld);
    const all = [...top.map((b) => ({ b, mir: false })), ...mirrored.map((b) => ({ b, mir: true }))];
    const starts = all.map(({ b, mir }) => ({ b, mir, world: b.matrixWorld.clone(), p: b.position.clone(), q: b.quaternion.clone(), s: b.scale.clone() }));
    const pivot = top.reduce((a, b) => a.add(b.getWorldPosition(new THREE.Vector3())), new THREE.Vector3()).multiplyScalar(1 / top.length);
    const act = (this.ed.activeBone && arm.boneByName(this.ed.activeBone)) || top[0];
    return {
      label: "Pose bones",
      pivot,
      orientation: act.getWorldQuaternion(new THREE.Quaternion()),
      apply: (d) => {
        const dm = mirrorDelta(d, M);
        for (const s of starts) {
          const nw = (s.mir ? dm : d).clone().multiply(s.world);
          const local = new THREE.Matrix4().copy(s.b.parent!.matrixWorld).invert().multiply(nw);
          local.decompose(s.b.position, s.b.quaternion, s.b.scale);
          s.b.updateMatrixWorld(true);
        }
      },
      cancel: () => {
        for (const s of starts) {
          s.b.position.copy(s.p);
          s.b.quaternion.copy(s.q);
          s.b.scale.copy(s.s);
          s.b.updateMatrixWorld(true);
        }
      },
      commit: () => {},
    };
  }

  // ---------- modal G / R / S ----------

  startModal(kind: TKind, opts: { fixedAxis?: THREE.Vector3; onEnd?: (ok: boolean) => void; noHistory?: boolean } = {}) {
    if (this.modal) return;
    const target = this.makeTarget();
    if (!target) {
      opts.onEnd?.(false);
      this.ed.status("Nothing selected to transform.", "warn");
      return;
    }
    if (!opts.noHistory) this.ed.history.begin();
    this.gizmo.detach();
    this.modal = {
      kind,
      target,
      startMouse: this.mousePx.clone(),
      startHit: this.planeHit(target.pivot),
      axis: opts.fixedAxis ? opts.fixedAxis.clone() : null,
      axisName: opts.fixedAxis ? "normal" : "",
      fixedAxis: opts.fixedAxis,
      onEnd: opts.onEnd,
    };
    this.renderer.domElement.style.cursor = kind === "translate" ? "move" : "crosshair";
    this.hintModal();
  }

  private hintModal() {
    const m = this.modal;
    if (!m) return;
    const name = { translate: "Move", rotate: "Rotate", scale: "Scale" }[m.kind];
    this.onChangeHint?.(`${name}${m.axisName ? ` along ${m.axisName.toUpperCase()}` : ""} · X/Y/Z lock axis · Click or Enter to confirm · Esc or right-click to cancel`);
  }

  private planeHit(pivot: THREE.Vector3): THREE.Vector3 {
    const n = new THREE.Vector3();
    this.camera.getWorldDirection(n);
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(n, pivot);
    this.raycaster.setFromCamera(this.mouse, this.camera);
    const out = new THREE.Vector3();
    return this.raycaster.ray.intersectPlane(plane, out) || pivot.clone();
  }

  private toScreen(p: THREE.Vector3): THREE.Vector2 {
    const v = p.clone().project(this.camera);
    const r = this.renderer.domElement.getBoundingClientRect();
    return new THREE.Vector2((v.x * 0.5 + 0.5) * r.width, (-v.y * 0.5 + 0.5) * r.height);
  }

  /** Re-applies the running G/R/S (e.g. after toggling snapping mid-drag). */
  refreshModal() {
    this.updateModal();
  }

  private updateModal() {
    const m = this.modal;
    if (!m) return;
    const p = m.target.pivot;
    const T = (v: THREE.Vector3) => new THREE.Matrix4().makeTranslation(v.x, v.y, v.z);
    let core = new THREE.Matrix4();
    if (m.kind === "translate") {
      let d = this.planeHit(p).sub(m.startHit);
      if (m.axis) {
        // Closest point on the axis line through the pivot to the mouse ray.
        this.raycaster.setFromCamera(this.mouse, this.camera);
        const ray = this.raycaster.ray;
        const a = m.axis.clone().normalize();
        const w0 = p.clone().sub(ray.origin);
        const b = a.dot(ray.direction), dd = a.dot(w0), e = ray.direction.dot(w0);
        const denom = 1 - b * b;
        if (Math.abs(denom) > 1e-6) {
          const sAxis = (b * e - dd) / denom;
          // Offset relative to where the drag started on the axis.
          const startRay = new THREE.Raycaster();
          const r = this.renderer.domElement.getBoundingClientRect();
          startRay.setFromCamera(new THREE.Vector2((m.startMouse.x / r.width) * 2 - 1, -(m.startMouse.y / r.height) * 2 + 1), this.camera);
          const sr = startRay.ray;
          const b0 = a.dot(sr.direction), w1 = p.clone().sub(sr.origin), dd0 = a.dot(w1), e0 = sr.direction.dot(w1);
          const den0 = 1 - b0 * b0;
          const s0 = Math.abs(den0) > 1e-6 ? (b0 * e0 - dd0) / den0 : 0;
          d = a.multiplyScalar(sAxis - s0);
        } else d = a.multiplyScalar(d.dot(a));
      }
      core = T(d);
    } else if (m.kind === "rotate") {
      const c = this.toScreen(p);
      const a0 = Math.atan2(m.startMouse.y - c.y, m.startMouse.x - c.x);
      const a1 = Math.atan2(this.mousePx.y - c.y, this.mousePx.x - c.x);
      const angle = -(a1 - a0);
      const toViewer = this.camera.position.clone().sub(p).normalize();
      let axis = toViewer;
      if (m.axis) axis = m.axis.clone().multiplyScalar(m.axis.dot(toViewer) >= 0 ? 1 : -1);
      core = new THREE.Matrix4().makeRotationAxis(axis.normalize(), angle);
    } else {
      const c = this.toScreen(p);
      const f = Math.max(0.001, this.mousePx.distanceTo(c) / Math.max(1, m.startMouse.distanceTo(c)));
      if (m.axis) {
        const a = m.axis.clone().normalize();
        const k = f - 1;
        core = new THREE.Matrix4().set(
          1 + k * a.x * a.x, k * a.x * a.y, k * a.x * a.z, 0,
          k * a.y * a.x, 1 + k * a.y * a.y, k * a.y * a.z, 0,
          k * a.z * a.x, k * a.z * a.y, 1 + k * a.z * a.z, 0,
          0, 0, 0, 1,
        );
      } else core = new THREE.Matrix4().makeScale(f, f, f);
    }
    const delta = T(p).multiply(core).multiply(T(p.clone().negate()));
    m.target.apply(delta);
    this.afterTransformStep();
  }

  confirmModal() {
    const m = this.modal;
    if (!m) return;
    this.modal = null;
    m.target.commit();
    this.ed.history.commit(m.target.label);
    this.ed.markDirty();
    this.renderer.domElement.style.cursor = "";
    this.onChangeHint?.("");
    m.onEnd?.(true);
    this.afterTransformCommit();
  }

  cancelModal() {
    const m = this.modal;
    if (!m) return;
    this.modal = null;
    m.target.cancel();
    m.target.commit();
    this.ed.history.commit(m.target.label);
    this.renderer.domElement.style.cursor = "";
    this.onChangeHint?.("");
    m.onEnd?.(false);
    this.afterTransformCommit();
  }

  /** X/Y/Z during G/R/S: first press locks to the axis in the current transform space, a second press
   * switches to the other space (global ↔ local, when the target has an orientation), a third clears it. */
  setModalAxis(name: "x" | "y" | "z") {
    const m = this.modal;
    if (!m) return;
    const q = m.target.orientation;
    const localFirst = this.ed.transformSpace === "local" && !!q;
    const first = localFirst ? `local ${name}` : name;
    const second = q ? (localFirst ? `global ${name}` : `local ${name}`) : null;
    const clear = () => { m.axis = m.fixedAxis ? m.fixedAxis.clone() : null; m.axisName = m.fixedAxis ? "normal" : ""; };
    const set = (label: string) => {
      m.axisName = label;
      m.axis = label.startsWith("local") ? AXES[name].clone().applyQuaternion(q!) : AXES[name].clone();
    };
    if (m.axisName === first) second ? set(second) : clear();
    else if (m.axisName === second) clear();
    else set(first);
    this.hintModal();
    this.updateModal();
  }

  /** E: extrude (faces or bones) then move. */
  extrude() {
    const ed = this.ed;
    if (ed.mode !== "edit") return;
    const m = ed.activeMesh;
    if (m) {
      const faces = ed.selectedFaceSet();
      const moved = ed.editExtrude();
      if (!moved.length) return;
      m.object.updateMatrixWorld(true);
      const n = regionNormal(m.poly, faces).transformDirection(m.object.matrixWorld);
      this.selectVertsForMove(moved);
      this.startModal("translate", { fixedAxis: n, noHistory: true });
      return;
    }
    const arm = ed.active?.kind === "armature" ? ed.active : null;
    if (arm) {
      const created = ed.extrudeBones(arm);
      if (created.length) {
        ed.history.commit("Extrude bone");
        ed.history.begin();
        this.startModal("translate", { noHistory: true });
      }
    }
  }

  private selectVertsForMove(verts: number[]) {
    // After extrude, the moved verts are the new cap; keep face selection but transform those verts.
    this.ed.selVerts = new Set(verts);
  }

  // ---------- picking ----------

  private updateMouse(e: PointerEvent | MouseEvent) {
    const r = this.renderer.domElement.getBoundingClientRect();
    this.mousePx.set(e.clientX - r.left, e.clientY - r.top);
    this.mouse.set((this.mousePx.x / r.width) * 2 - 1, -(this.mousePx.y / r.height) * 2 + 1);
  }

  private visibleMeshes(): THREE.Object3D[] {
    return this.ed.objects.filter((o): o is MeshObject => o.kind === "mesh" && o.object.visible).map((o) => o.display);
  }

  private pickBone(onlyArm?: ArmatureObject | null, jointsFirst = false): BonePick | null {
    this.raycaster.setFromCamera(this.mouse, this.camera);
    const hits = this.raycaster.intersectObjects(this.boneOverlay.pickables, false);
    const picks = hits.map((h) => h.object.userData.pick as BonePick).filter((p) => p && (!onlyArm || p.arm === onlyArm));
    if (jointsFirst) {
      const j = picks.find((p) => p.joint);
      if (j) return j;
    }
    return picks.find((p) => !p.joint) || picks[0] || null;
  }

  private pickMarker(): keyof HumanoidMarkers | null {
    if (!this.ed.fitting) return null;
    this.raycaster.setFromCamera(this.mouse, this.camera);
    const hit = this.raycaster.intersectObjects(this.markerOverlay.pickables, false)[0];
    return hit ? (hit.object.userData.marker as keyof HumanoidMarkers) : null;
  }

  private click(shift: boolean, ctrl: boolean) {
    const ed = this.ed;
    const marker = this.pickMarker();
    if (marker) {
      ed.fitting!.selected = ed.fitting!.selected === marker && shift ? null : marker;
      ed.events.emit("fitting", undefined);
      this.refreshGizmo();
      return;
    }
    if (ed.fitting?.selected) {
      ed.fitting.selected = null;
      ed.events.emit("fitting", undefined);
    }
    this.raycaster.setFromCamera(this.mouse, this.camera);
    if (ed.mode === "object") {
      const bp = this.pickBone();
      const meshHit = this.raycaster.intersectObjects(this.visibleMeshes(), false)[0];
      let id: string | null = null;
      if (bp && (!meshHit || ed.selected.has(bp.arm.id) || true)) id = bp.arm.id;
      if (meshHit && (!bp || !ed.selected.has(meshHit.object.userData.rfId) || false)) {
        // Prefer the mesh when clicking its surface unless the click was right on a bone.
        if (!bp) id = meshHit.object.userData.rfId;
      }
      if (id) shift ? ed.toggleSelect(id) : ed.selectOnly(id);
      else if (!shift) ed.selectOnly(null);
      return;
    }
    if (ed.mode === "edit") {
      const m = ed.activeMesh;
      if (m) return this.clickEditMesh(m, shift);
      const arm = ed.active?.kind === "armature" ? ed.active : null;
      if (arm) {
        const bp = this.pickBone(arm, true);
        if (!shift) {
          ed.selJoints.clear();
          ed.selBones.clear();
        }
        if (bp) {
          if (bp.joint) {
            const key = `${bp.bone.name}:${bp.joint}`;
            shift && ed.selJoints.has(key) ? ed.selJoints.delete(key) : ed.selJoints.add(key);
          } else {
            ed.selJoints.add(`${bp.bone.name}:h`);
            ed.selJoints.add(`${bp.bone.name}:t`);
            ed.selBones.add(bp.bone.name);
          }
          ed.activeBone = bp.bone.name;
        }
        ed.events.emit("selection", undefined);
      }
      return;
    }
    if (ed.mode === "pose") {
      const bp = this.pickBone(ed.activeArmature);
      if (bp) {
        if (shift) {
          if (ed.selBones.has(bp.bone.name) && ed.activeBone === bp.bone.name) ed.selBones.delete(bp.bone.name);
          else ed.selBones.add(bp.bone.name);
        } else ed.selBones = new Set([bp.bone.name]);
        ed.activeBone = bp.bone.name;
      } else if (!shift) {
        ed.selBones.clear();
        ed.activeBone = null;
      }
      ed.events.emit("selection", undefined);
      return;
    }
    if (ed.mode === "weight" && ctrl) {
      const bp = this.pickBone(ed.activeArmature);
      if (bp) {
        ed.activeGroup = bp.bone.name;
        ed.selBones = new Set([bp.bone.name]);
        ed.activeBone = bp.bone.name;
        ed.events.emit("selection", undefined);
      }
    }
  }

  private occlusionDepth(m: MeshObject): number {
    this.raycaster.setFromCamera(this.mouse, this.camera);
    const hit = this.raycaster.intersectObject(m.display, false)[0];
    return hit ? hit.distance : Infinity;
  }

  private clickEditMesh(m: MeshObject, shift: boolean) {
    const ed = this.ed;
    m.object.updateMatrixWorld(true);
    const W = m.object.matrixWorld;
    const r = this.renderer.domElement.getBoundingClientRect();
    const size = m.poly.boundingBox().getSize(new THREE.Vector3()).length() * Math.max(m.object.scale.x, 1e-6);
    const occl = this.occlusionDepth(m) + size * 0.02;
    const camPos = this.camera.position;
    const v = new THREE.Vector3();
    const toPx = (p: THREE.Vector3) => {
      const q = p.clone().project(this.camera);
      return new THREE.Vector2((q.x * 0.5 + 0.5) * r.width, (-q.y * 0.5 + 0.5) * r.height);
    };
    if (ed.selectMode === "face") {
      this.raycaster.setFromCamera(this.mouse, this.camera);
      const hit = this.raycaster.intersectObject(m.display, false)[0];
      if (!shift) ed.selFaces.clear();
      if (hit && hit.faceIndex !== undefined && hit.faceIndex !== null) {
        const fi = m.triToFace[hit.faceIndex];
        shift && ed.selFaces.has(fi) ? ed.selFaces.delete(fi) : ed.selFaces.add(fi);
      }
    } else if (ed.selectMode === "vert") {
      let best = -1, bestD = 14;
      for (let i = 0; i < m.poly.vertexCount; i++) {
        m.poly.getVertex(i, v).applyMatrix4(W);
        if (v.distanceTo(camPos) > occl) continue;
        const d = toPx(v).distanceTo(this.mousePx);
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      }
      if (!shift) ed.selVerts.clear();
      if (best >= 0) shift && ed.selVerts.has(best) ? ed.selVerts.delete(best) : ed.selVerts.add(best);
    } else {
      let best: string | null = null, bestD = 10;
      const a = new THREE.Vector3(), b = new THREE.Vector3();
      for (const [i, j] of this.editOverlay.edges) {
        m.poly.getVertex(i, a).applyMatrix4(W);
        m.poly.getVertex(j, b).applyMatrix4(W);
        const mid = a.clone().add(b).multiplyScalar(0.5);
        if (mid.distanceTo(camPos) > occl) continue;
        const pa = toPx(a), pb = toPx(b);
        const ab = pb.clone().sub(pa);
        const t = Math.max(0, Math.min(1, this.mousePx.clone().sub(pa).dot(ab) / Math.max(ab.lengthSq(), 1e-6)));
        const d = pa.clone().addScaledVector(ab, t).distanceTo(this.mousePx);
        if (d < bestD) {
          bestD = d;
          best = edgeKey(i, j);
        }
      }
      if (!shift) ed.selEdges.clear();
      if (best) shift && ed.selEdges.has(best) ? ed.selEdges.delete(best) : ed.selEdges.add(best);
    }
    ed.events.emit("selection", undefined);
  }

  private boxSelect(x0: number, y0: number, x1: number, y1: number, shift: boolean) {
    const ed = this.ed;
    const minX = Math.min(x0, x1), maxX = Math.max(x0, x1), minY = Math.min(y0, y1), maxY = Math.max(y0, y1);
    const inside = (p: THREE.Vector3) => {
      const s = this.toScreen(p);
      const q = p.clone().project(this.camera);
      return q.z < 1 && s.x >= minX && s.x <= maxX && s.y >= minY && s.y <= maxY;
    };
    if (ed.mode === "object") {
      if (!shift) ed.selected.clear();
      for (const o of ed.objects) {
        if (!o.object.visible) continue;
        const box = new THREE.Box3().setFromObject(o.object);
        if (o.kind === "armature") for (const b of o.bones) box.expandByPoint(b.getWorldPosition(new THREE.Vector3()));
        if (!box.isEmpty() && inside(box.getCenter(new THREE.Vector3()))) {
          ed.selected.add(o.id);
          ed.activeId = o.id;
        }
      }
      if (!ed.selected.size) ed.activeId = null;
    } else if (ed.mode === "edit" && ed.activeMesh) {
      const m = ed.activeMesh;
      m.object.updateMatrixWorld(true);
      const W = m.object.matrixWorld;
      const v = new THREE.Vector3();
      const inVert = new Uint8Array(m.poly.vertexCount);
      for (let i = 0; i < m.poly.vertexCount; i++) if (inside(m.poly.getVertex(i, v).applyMatrix4(W))) inVert[i] = 1;
      if (ed.selectMode === "vert") {
        if (!shift) ed.selVerts.clear();
        inVert.forEach((f, i) => f && ed.selVerts.add(i));
      } else if (ed.selectMode === "edge") {
        if (!shift) ed.selEdges.clear();
        for (const [a, b] of this.editOverlay.edges) if (inVert[a] && inVert[b]) ed.selEdges.add(edgeKey(a, b));
      } else {
        if (!shift) ed.selFaces.clear();
        m.poly.faces.forEach((f, i) => {
          if (inside(m.poly.faceCenter(f).applyMatrix4(W))) ed.selFaces.add(i);
        });
      }
    } else if (ed.mode === "edit" && ed.active?.kind === "armature") {
      const arm = ed.active;
      if (!shift) {
        ed.selJoints.clear();
        ed.selBones.clear();
      }
      for (const b of arm.bones) {
        const { head, tail } = arm.headTail(b);
        const h = inside(head), t = inside(tail);
        if (h) ed.selJoints.add(`${b.name}:h`);
        if (t) ed.selJoints.add(`${b.name}:t`);
        if (h && t) ed.selBones.add(b.name);
      }
    } else if (ed.mode === "pose" && ed.activeArmature) {
      if (!shift) ed.selBones.clear();
      for (const b of ed.activeArmature.bones) if (inside(b.getWorldPosition(new THREE.Vector3()))) ed.selBones.add(b.name);
      ed.activeBone = [...ed.selBones][0] || null;
    }
    ed.events.emit("selection", undefined);
  }

  // ---------- weight painting ----------

  private ensureAdjacency(m: MeshObject) {
    const key = `${m.id}:${m.poly.vertexCount}:${m.poly.faces.length}`;
    if (this.adjFor === key && this.adjacency) return this.adjacency;
    const adj: Set<number>[] = Array.from({ length: m.poly.vertexCount }, () => new Set<number>());
    for (const f of m.poly.faces) for (let k = 0; k < f.v.length; k++) {
      const a = f.v[k], b = f.v[(k + 1) % f.v.length];
      adj[a].add(b);
      adj[b].add(a);
    }
    this.adjacency = adj.map((s) => [...s]);
    this.adjFor = key;
    return this.adjacency;
  }

  private dab(m: MeshObject) {
    const ed = this.ed;
    const g = ed.activeGroup;
    if (!g) {
      ed.status("Pick a vertex group (bone) to paint: Weights tab, or Ctrl+click a bone.", "warn");
      return;
    }
    this.raycaster.setFromCamera(this.mouse, this.camera);
    const hit = this.raycaster.intersectObject(m.display, false)[0];
    if (!hit || !hit.face) return;
    const disp = m.display as THREE.SkinnedMesh;
    const a = hit.face.a, b = hit.face.b, c = hit.face.c;
    const pa = new THREE.Vector3(), pb = new THREE.Vector3(), pc = new THREE.Vector3();
    if ((disp as any).isSkinnedMesh) {
      disp.getVertexPosition(a, pa);
      disp.getVertexPosition(b, pb);
      disp.getVertexPosition(c, pc);
    } else {
      const pos = disp.geometry.getAttribute("position");
      pa.fromBufferAttribute(pos, a);
      pb.fromBufferAttribute(pos, b);
      pc.fromBufferAttribute(pos, c);
    }
    const local = disp.worldToLocal(hit.point.clone());
    const bary = new THREE.Vector3();
    THREE.Triangle.getBarycoord(local, pa, pb, pc, bary);
    const va = m.cornerToVert[a], vb = m.cornerToVert[b], vc = m.cornerToVert[c];
    const P = m.poly;
    const rest = P.getVertex(va).multiplyScalar(bary.x).add(P.getVertex(vb).multiplyScalar(bary.y)).add(P.getVertex(vc).multiplyScalar(bary.z));
    const h = this.renderer.domElement.clientHeight || 1;
    const worldPerPx = (2 * hit.distance * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2))) / h;
    const scale = Math.max(m.object.scale.x, m.object.scale.y, m.object.scale.z) || 1;
    const radius = (ed.brush.radius * worldPerPx) / scale;
    const r2 = radius * radius;
    const weights = P.groups[g] || (P.groups[g] = new Array(P.vertexCount).fill(0));
    const others = Object.keys(P.groups).filter((k) => k !== g);
    const s = ed.brush.strength;
    const adj = ed.brush.mode === "smooth" ? this.ensureAdjacency(m) : null;
    const v = new THREE.Vector3();
    const changed: [number, number][] = [];
    for (let i = 0; i < P.vertexCount; i++) {
      P.getVertex(i, v);
      const d2 = v.distanceToSquared(rest);
      if (d2 > r2) continue;
      const t = Math.sqrt(d2) / radius;
      const f = (1 - t * t) * (1 - t * t) * s;
      const w = weights[i] || 0;
      let nw = w;
      switch (ed.brush.mode) {
        case "add": nw = w + f * (1 - w); break;
        case "subtract": nw = w * (1 - f); break;
        case "draw": nw = w + (ed.brush.weight - w) * f; break;
        case "smooth": {
          const nb = adj![i];
          if (nb.length) {
            let avg = 0;
            for (const j of nb) avg += weights[j] || 0;
            avg /= nb.length;
            nw = w + (avg - w) * f;
          }
          break;
        }
      }
      changed.push([i, Math.max(0, Math.min(1, nw))]);
    }
    for (const [i, nw] of changed) {
      const old = weights[i] || 0;
      weights[i] = nw;
      if (ed.brush.autoNormalize && others.length) {
        let sum = 0;
        for (const k of others) sum += P.groups[k][i] || 0;
        if (sum > 1e-6) {
          const target = Math.max(0, 1 - nw);
          const f = target / sum;
          for (const k of others) if (P.groups[k][i]) P.groups[k][i] *= f;
        } else if (nw < old && nw < 1) {
          // Nothing else to give the weight to; leave it (normalised at skinning time).
        }
      }
    }
    applyWeightColors(m, g);
  }

  // ---------- input ----------

  private bindInput() {
    const el = this.renderer.domElement;
    el.tabIndex = 0;
    el.addEventListener("contextmenu", (e) => e.preventDefault());
    el.addEventListener(
      "pointerdown",
      (e) => {
        // Alt+LMB orbits (Alt+Shift+LMB pans) for laptops without a middle button.
        if (e.button === 0 && e.altKey && !this.modal) this.controls.mouseButtons.LEFT = THREE.MOUSE.ROTATE;
        else this.controls.mouseButtons.LEFT = null as any;
      },
      { capture: true },
    );
    el.addEventListener("pointermove", (e) => {
      this.updateMouse(e);
      if (this.ed.mode === "weight") {
        this.brushDiv.style.left = `${this.mousePx.x}px`;
        this.brushDiv.style.top = `${this.mousePx.y}px`;
        this.brushDiv.style.width = this.brushDiv.style.height = `${this.ed.brush.radius * 2}px`;
      }
      if (this.brushAdjust) {
        const dx = e.clientX - this.brushAdjust.startX;
        if (this.brushAdjust.kind === "radius") this.ed.brush.radius = Math.max(4, Math.min(400, this.brushAdjust.start + dx));
        else this.ed.brush.strength = Math.max(0.01, Math.min(1, this.brushAdjust.start + dx / 300));
        this.ed.events.emit("selection", undefined);
        return;
      }
      if (this.modal) {
        this.updateModal();
        return;
      }
      if (this.painting && this.ed.activeMesh) {
        if (!this.lastDab || this.lastDab.distanceTo(this.mousePx) > Math.max(2, this.ed.brush.radius * 0.2)) {
          this.dab(this.ed.activeMesh);
          this.lastDab = this.mousePx.clone();
        }
        return;
      }
      if (this.down && this.down.button === 0) {
        const dx = e.clientX - this.down.x, dy = e.clientY - this.down.y;
        if (Math.hypot(dx, dy) > 4) {
          const r = el.getBoundingClientRect();
          Object.assign(this.boxDiv.style, {
            display: "block",
            left: `${Math.min(this.down.x, e.clientX) - r.left}px`,
            top: `${Math.min(this.down.y, e.clientY) - r.top}px`,
            width: `${Math.abs(dx)}px`,
            height: `${Math.abs(dy)}px`,
          });
        }
      }
    });
    el.addEventListener("pointerdown", (e) => {
      el.focus();
      this.updateMouse(e);
      if (this.brushAdjust) {
        this.brushAdjust = null;
        return;
      }
      if (this.modal) {
        if (e.button === 0) this.confirmModal();
        else if (e.button === 2) this.cancelModal();
        return;
      }
      if (e.button !== 0 || e.altKey) return;
      if (this.gizmo.dragging || (this.gizmo as any).axis) return;
      if (this.viewHelperHit(e)) return;
      if (this.ed.mode === "weight" && !e.ctrlKey && this.ed.activeMesh) {
        this.painting = true;
        this.ed.history.begin();
        this.lastDab = null;
        this.dab(this.ed.activeMesh);
        this.lastDab = this.mousePx.clone();
        try {
          el.setPointerCapture(e.pointerId);
        } catch {
          /* synthetic pointer */
        }
        return;
      }
      this.down = { x: e.clientX, y: e.clientY, button: e.button, shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey };
    });
    el.addEventListener("pointerup", (e) => {
      this.updateMouse(e);
      if (this.painting) {
        this.painting = false;
        const m = this.ed.activeMesh;
        if (m) {
          m.rebuild();
          applyWeightColors(m, this.ed.activeGroup);
          this.ed.history.commit("Weight paint");
          this.ed.markDirty();
        }
        return;
      }
      const d = this.down;
      this.down = null;
      this.boxDiv.style.display = "none";
      if (!d || e.button !== 0) return;
      const moved = Math.hypot(e.clientX - d.x, e.clientY - d.y);
      if (moved <= 4) this.click(d.shift, d.ctrl);
      else {
        const r = el.getBoundingClientRect();
        this.boxSelect(d.x - r.left, d.y - r.top, e.clientX - r.left, e.clientY - r.top, d.shift);
      }
    });
    el.addEventListener("pointerleave", () => {
      if (this.ed.mode === "weight") this.brushDiv.style.display = "none";
    });
    el.addEventListener("pointerenter", () => {
      if (this.ed.mode === "weight") this.brushDiv.style.display = "block";
    });
  }

  private viewHelperHit(e: PointerEvent): boolean {
    const r = this.renderer.domElement.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    if (x > r.width - 128 && y > r.height - 128) {
      this.viewHelper.handleClick(e);
      return true;
    }
    return false;
  }

  startBrushAdjust(kind: "radius" | "strength") {
    if (this.ed.mode !== "weight") return;
    this.brushAdjust = { kind, startX: this.mousePx.x + this.renderer.domElement.getBoundingClientRect().left, start: kind === "radius" ? this.ed.brush.radius : this.ed.brush.strength };
    this.onChangeHint?.(`Move the mouse to change brush ${kind}, click to confirm`);
  }

  // ---------- views ----------

  frame(box?: THREE.Box3) {
    const ed = this.ed;
    if (!box) {
      box = new THREE.Box3();
      const objs = ed.selected.size ? ed.selectedObjects() : ed.objects;
      for (const o of objs) {
        o.object.updateMatrixWorld(true);
        if (o.kind === "mesh") box.expandByObject(o.display);
        else for (const b of o.bones) {
          const { head, tail } = o.headTail(b);
          box.expandByPoint(head).expandByPoint(tail);
        }
      }
      if (ed.mode === "edit" && ed.activeMesh && ed.selectedVertSet().size) {
        box = new THREE.Box3();
        const W = ed.activeMesh.object.matrixWorld;
        for (const v of ed.selectedVertSet()) box.expandByPoint(ed.activeMesh.poly.getVertex(v).applyMatrix4(W));
      }
    }
    if (box.isEmpty()) box = new THREE.Box3(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 2, 1));
    const c = box.getCenter(new THREE.Vector3());
    const size = Math.max(box.getSize(new THREE.Vector3()).length(), 0.1);
    const dir = this.camera.position.clone().sub(this.controls.target).normalize();
    const dist = size / (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2))) * 1.15;
    this.controls.target.copy(c);
    this.camera.position.copy(c).addScaledVector(dir, dist);
    this.camera.near = Math.max(0.001, dist / 1000);
    this.camera.far = dist * 100 + 100;
    this.camera.updateProjectionMatrix();
    this.controls.update();
  }

  view(which: "front" | "back" | "right" | "left" | "top" | "bottom") {
    const t = this.controls.target;
    const d = this.camera.position.distanceTo(t);
    const dirs: Record<string, THREE.Vector3> = {
      front: new THREE.Vector3(0, 0, 1), back: new THREE.Vector3(0, 0, -1), right: new THREE.Vector3(1, 0, 0),
      left: new THREE.Vector3(-1, 0, 0), top: new THREE.Vector3(0, 1, 0.0001), bottom: new THREE.Vector3(0, -1, 0.0001),
    };
    this.camera.position.copy(t).addScaledVector(dirs[which].normalize(), d);
    this.controls.update();
  }

  screenshot(): string {
    this.renderNow();
    return this.renderer.domElement.toDataURL("image/png");
  }
}
