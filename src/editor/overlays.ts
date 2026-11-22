import * as THREE from "three";
import { CSS2DObject } from "three/examples/jsm/renderers/CSS2DRenderer.js";
import type { Editor } from "./editor";
import { ArmatureObject, MeshObject } from "../core/scene";
import { allEdges } from "../core/meshops";
import { edgeKey } from "../core/polymesh";
import { HumanoidMarkers, MARKER_LABELS, MARKER_NAMES } from "../rig/humanoid";

const ORANGE = new THREE.Color(0xffa033);
const WHITE = new THREE.Color(0xffffff);
const DARK = new THREE.Color(0x111111);

export const editMaterial = new THREE.MeshStandardMaterial({ color: 0x9a9a9a, roughness: 0.75, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1, side: THREE.DoubleSide });
export const weightMaterial = new THREE.MeshLambertMaterial({ vertexColors: true });

/** Blue → cyan → green → yellow → red, like Blender's weight colours. */
export function weightColor(w: number, out: THREE.Color) {
  const t = Math.max(0, Math.min(1, w));
  const stops = [[0, 0, 0.55], [0, 0.6, 1], [0, 1, 0.2], [1, 1, 0], [1, 0, 0]];
  const x = t * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  const f = x - i;
  out.setRGB(stops[i][0] + (stops[i + 1][0] - stops[i][0]) * f, stops[i][1] + (stops[i + 1][1] - stops[i][1]) * f, stops[i][2] + (stops[i + 1][2] - stops[i][2]) * f);
  return out;
}

export function applyWeightColors(m: MeshObject, group: string | null) {
  const g = group ? m.poly.groups[group] : null;
  const geo = m.display.geometry;
  const n = m.cornerToVert.length;
  let attr = geo.getAttribute("color") as THREE.BufferAttribute | undefined;
  if (!attr || attr.count !== n) {
    attr = new THREE.BufferAttribute(new Float32Array(n * 3), 3);
    geo.setAttribute("color", attr);
  }
  const c = new THREE.Color();
  const arr = attr.array as Float32Array;
  for (let k = 0; k < n; k++) {
    weightColor(g ? g[m.cornerToVert[k]] || 0 : 0, c);
    arr[k * 3] = c.r;
    arr[k * 3 + 1] = c.g;
    arr[k * 3 + 2] = c.b;
  }
  attr.needsUpdate = true;
}

/** Wireframe, vertex dots and face highlight for the mesh in Edit mode. */
export class EditMeshOverlay {
  group = new THREE.Group();
  private lines: THREE.LineSegments;
  private points: THREE.Points;
  private faces: THREE.Mesh;
  edges: [number, number][] = [];
  constructor() {
    this.group.matrixAutoUpdate = false;
    this.lines = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ vertexColors: true, depthTest: true }));
    this.points = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial({ size: 6, sizeAttenuation: false, vertexColors: true }));
    this.faces = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({ color: 0xffa033, transparent: true, opacity: 0.28, depthWrite: false, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1 }));
    this.group.add(this.faces, this.lines, this.points);
    this.group.renderOrder = 2;
  }
  update(ed: Editor, m: MeshObject | null) {
    this.group.visible = !!m;
    if (!m) return;
    m.object.updateMatrixWorld(true);
    this.group.matrix.copy(m.object.matrixWorld);
    this.group.matrixWorldNeedsUpdate = true;
    const p = m.poly;
    this.edges = allEdges(p);
    const verts = ed.selectedVertSet();
    const lp = new Float32Array(this.edges.length * 6);
    const lc = new Float32Array(this.edges.length * 6);
    this.edges.forEach(([a, b], i) => {
      lp.set([p.pos[a * 3], p.pos[a * 3 + 1], p.pos[a * 3 + 2], p.pos[b * 3], p.pos[b * 3 + 1], p.pos[b * 3 + 2]], i * 6);
      const sel = ed.selectMode === "edge" ? ed.selEdges.has(edgeKey(a, b)) : verts.has(a) && verts.has(b);
      const c = sel ? ORANGE : DARK;
      lc.set([c.r, c.g, c.b, c.r, c.g, c.b], i * 6);
    });
    const lg = this.lines.geometry;
    lg.setAttribute("position", new THREE.BufferAttribute(lp, 3));
    lg.setAttribute("color", new THREE.BufferAttribute(lc, 3));
    lg.computeBoundingSphere();
    this.points.visible = ed.selectMode === "vert";
    if (this.points.visible) {
      const pc = new Float32Array(p.vertexCount * 3);
      for (let i = 0; i < p.vertexCount; i++) {
        const c = verts.has(i) ? ORANGE : DARK;
        pc[i * 3] = c.r;
        pc[i * 3 + 1] = c.g;
        pc[i * 3 + 2] = c.b;
      }
      const pg = this.points.geometry;
      pg.setAttribute("position", new THREE.BufferAttribute(new Float32Array(p.pos), 3));
      pg.setAttribute("color", new THREE.BufferAttribute(pc, 3));
      pg.computeBoundingSphere();
    }
    const fsel = ed.selectedFaceSet();
    const tri: number[] = [];
    for (const fi of fsel) {
      const f = p.faces[fi];
      if (!f) continue;
      for (let k = 1; k < f.v.length - 1; k++) for (const vi of [f.v[0], f.v[k], f.v[k + 1]]) tri.push(p.pos[vi * 3], p.pos[vi * 3 + 1], p.pos[vi * 3 + 2]);
    }
    const fg = this.faces.geometry;
    fg.setAttribute("position", new THREE.BufferAttribute(new Float32Array(tri), 3));
    fg.computeBoundingSphere();
    this.faces.visible = tri.length > 0;
  }
}

const boneGeo = (() => {
  const w = 0.1, h = 0.1;
  const v = [0, 0, 0, w, h, w, -w, h, w, -w, h, -w, w, h, -w, 0, 1, 0];
  const idx = [0, 2, 1, 0, 3, 2, 0, 4, 3, 0, 1, 4, 5, 1, 2, 5, 2, 3, 5, 3, 4, 5, 4, 1];
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(v, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
})();
const boneEdges = new THREE.EdgesGeometry(boneGeo);
const jointGeo = new THREE.SphereGeometry(1, 10, 8);

export interface BonePick { arm: ArmatureObject; bone: THREE.Bone; joint?: "h" | "t" }

/** Draws bones (always in front, like Blender's X-ray bones) and joints in armature edit mode. */
export class BoneOverlay {
  group = new THREE.Group();
  private items = new Map<ArmatureObject, { meshes: THREE.Mesh[]; lines: THREE.LineSegments[]; joints: THREE.Mesh[] }>();
  pickables: THREE.Object3D[] = [];

  sync(ed: Editor) {
    const arms = ed.objects.filter((o): o is ArmatureObject => o.kind === "armature");
    for (const [a, it] of this.items) {
      if (!arms.includes(a) || it.meshes.length !== a.bones.length) {
        for (const o of [...it.meshes, ...it.lines, ...it.joints]) o.removeFromParent();
        this.items.delete(a);
      }
    }
    for (const a of arms) {
      if (this.items.has(a)) continue;
      const it = { meshes: [] as THREE.Mesh[], lines: [] as THREE.LineSegments[], joints: [] as THREE.Mesh[] };
      for (const b of a.bones) {
        const mesh = new THREE.Mesh(boneGeo, new THREE.MeshBasicMaterial({ color: 0x8a8a8a, transparent: true, opacity: 0.55, depthTest: false, depthWrite: false }));
        mesh.renderOrder = 10;
        mesh.userData.pick = { arm: a, bone: b } as BonePick;
        const line = new THREE.LineSegments(boneEdges, new THREE.LineBasicMaterial({ color: 0x111111, depthTest: false, transparent: true }));
        line.renderOrder = 11;
        mesh.add(line);
        const jh = new THREE.Mesh(jointGeo, new THREE.MeshBasicMaterial({ color: 0x333333, depthTest: false, transparent: true }));
        const jt = new THREE.Mesh(jointGeo, new THREE.MeshBasicMaterial({ color: 0x333333, depthTest: false, transparent: true }));
        jh.renderOrder = jt.renderOrder = 12;
        jh.userData.pick = { arm: a, bone: b, joint: "h" } as BonePick;
        jt.userData.pick = { arm: a, bone: b, joint: "t" } as BonePick;
        this.group.add(mesh, jh, jt);
        it.meshes.push(mesh);
        it.lines.push(line);
        it.joints.push(jh, jt);
      }
      this.items.set(a, it);
    }
  }

  update(ed: Editor) {
    this.sync(ed);
    this.pickables = [];
    const head = new THREE.Vector3(), tail = new THREE.Vector3(), dir = new THREE.Vector3();
    const up = new THREE.Vector3(0, 1, 0);
    for (const [a, it] of this.items) {
      a.object.updateMatrixWorld(true);
      const visible = a.object.visible;
      const isActive = ed.activeArmature === a;
      const armEdit = ed.mode === "edit" && ed.active === a;
      const poseLike = (ed.mode === "pose" || ed.mode === "weight") && isActive;
      const objSelected = ed.selected.has(a.id);
      a.bones.forEach((b, i) => {
        a.headTail(b, head, tail);
        dir.subVectors(tail, head);
        const len = dir.length() || 1e-4;
        const mesh = it.meshes[i];
        mesh.visible = visible;
        mesh.position.copy(head);
        mesh.quaternion.setFromUnitVectors(up, dir.clone().normalize());
        mesh.scale.set(len, len, len);
        const mat = mesh.material as THREE.MeshBasicMaterial;
        const lineMat = it.lines[i].material as THREE.LineBasicMaterial;
        const sel = ed.selBones.has(b.name);
        const deform = b.userData.deform !== false;
        let color = deform ? 0x8a8a8a : 0x5a5a5a;
        if (poseLike) color = sel ? (ed.activeBone === b.name ? 0x7fd7ff : 0x3c9bd6) : 0x4f7a92;
        else if (armEdit) color = sel ? 0xffa033 : 0x8a8a8a;
        else if (objSelected) color = 0xe08a2c;
        mat.color.setHex(color);
        mat.opacity = poseLike || armEdit ? 0.75 : 0.5;
        lineMat.color.setHex(sel && (poseLike || armEdit) ? 0xffffff : 0x111111);
        const r = Math.max(len * 0.07, 0.006);
        const [jh, jt] = [it.joints[i * 2], it.joints[i * 2 + 1]];
        jh.visible = jt.visible = visible && armEdit;
        jh.position.copy(head);
        jt.position.copy(tail);
        jh.scale.setScalar(r);
        jt.scale.setScalar(r * 0.85);
        (jh.material as THREE.MeshBasicMaterial).color.copy(ed.selJoints.has(`${b.name}:h`) ? ORANGE : DARK);
        (jt.material as THREE.MeshBasicMaterial).color.copy(ed.selJoints.has(`${b.name}:t`) ? ORANGE : DARK);
        if (visible) {
          if (armEdit) this.pickables.push(jh, jt);
          this.pickables.push(mesh);
        }
      });
    }
  }
}

/** Marker spheres with labels for humanoid fitting. */
export class MarkerOverlay {
  group = new THREE.Group();
  private spheres = new Map<keyof HumanoidMarkers, THREE.Mesh>();
  private lines: THREE.LineSegments;
  constructor() {
    for (const k of MARKER_NAMES) {
      const s = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), new THREE.MeshBasicMaterial({ color: 0x22d3a6, depthTest: false, transparent: true, opacity: 0.9 }));
      s.renderOrder = 20;
      s.userData.marker = k;
      const div = document.createElement("div");
      div.className = "marker-label";
      div.textContent = MARKER_LABELS[k];
      const label = new CSS2DObject(div);
      label.position.set(0, 1.8, 0);
      s.add(label);
      this.spheres.set(k, s);
      this.group.add(s);
    }
    this.lines = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: 0x22d3a6, depthTest: false, transparent: true, opacity: 0.6 }));
    this.lines.renderOrder = 19;
    this.group.add(this.lines);
  }
  get pickables() {
    return [...this.spheres.values()].filter((s) => s.visible);
  }
  update(ed: Editor) {
    const f = ed.fitting;
    this.group.visible = !!f;
    for (const s of this.spheres.values()) {
      s.visible = !!f;
      (s.children[0] as CSS2DObject).visible = !!f;
    }
    if (!f) return;
    const m = ed.byId(f.meshId) as MeshObject | null;
    const size = m ? m.poly.boundingBox().getSize(new THREE.Vector3()).y * (m.object.scale.y || 1) : 1.8;
    for (const [k, s] of this.spheres) {
      s.position.copy(f.markers[k]);
      s.scale.setScalar(size * 0.014);
      (s.material as THREE.MeshBasicMaterial).color.setHex(f.selected === k ? 0xffa033 : 0x22d3a6);
    }
    const mk = f.markers;
    const pairs: [THREE.Vector3, THREE.Vector3][] = [
      [mk.chin, mk.groin], [mk.leftElbow, mk.leftWrist], [mk.rightElbow, mk.rightWrist], [mk.groin, mk.leftKnee], [mk.groin, mk.rightKnee],
    ];
    const arr = new Float32Array(pairs.length * 6);
    pairs.forEach(([a, b], i) => arr.set([a.x, a.y, a.z, b.x, b.y, b.z], i * 6));
    this.lines.geometry.setAttribute("position", new THREE.BufferAttribute(arr, 3));
    this.lines.geometry.computeBoundingSphere();
  }
}

export { WHITE };
