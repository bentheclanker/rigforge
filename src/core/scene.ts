import * as THREE from "three";
import { PolyMesh } from "./polymesh";
import { ClipData } from "../rig/anim";

let nextId = 1;
export const newId = (p: string) => `${p}${Date.now().toString(36)}${(nextId++).toString(36)}`;

export function defaultMaterial(): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({ color: 0xb4b4b4, roughness: 0.6, metalness: 0.0, name: "Default" });
}

export interface RestTransform { p: THREE.Vector3; q: THREE.Quaternion; s: THREE.Vector3 }

/** An armature: a Group holding a hierarchy of THREE.Bone with stored rest pose and animation clips. */
export class ArmatureObject {
  readonly kind = "armature" as const;
  object = new THREE.Group();
  bones: THREE.Bone[] = [];
  rest = new Map<THREE.Bone, RestTransform>();
  clips: ClipData[] = [];
  activeClip = 0;
  constructor(public id: string, public name: string) {
    this.object.name = name;
    this.object.userData.rfId = id;
  }
  boneByName(n: string) {
    return this.bones.find((b) => b.name === n);
  }
  nameMap(): Map<string, THREE.Object3D> {
    return new Map(this.bones.map((b) => [b.name, b]));
  }
  setBones(roots: THREE.Bone[]) {
    for (const r of roots) this.object.add(r);
    this.bones = [];
    for (const r of roots) r.traverse((o) => {
      if ((o as THREE.Bone).isBone) this.bones.push(o as THREE.Bone);
    });
    this.storeRest();
  }
  refreshBoneList() {
    this.bones = [];
    this.object.traverse((o) => {
      if ((o as THREE.Bone).isBone) this.bones.push(o as THREE.Bone);
    });
  }
  storeRest() {
    this.rest.clear();
    for (const b of this.bones) this.rest.set(b, { p: b.position.clone(), q: b.quaternion.clone(), s: b.scale.clone() });
  }
  toRest() {
    for (const b of this.bones) {
      const r = this.rest.get(b);
      if (r) {
        b.position.copy(r.p);
        b.quaternion.copy(r.q);
        b.scale.copy(r.s);
      }
    }
    this.object.updateMatrixWorld(true);
  }
  savePose(): Map<THREE.Bone, RestTransform> {
    const m = new Map<THREE.Bone, RestTransform>();
    for (const b of this.bones) m.set(b, { p: b.position.clone(), q: b.quaternion.clone(), s: b.scale.clone() });
    return m;
  }
  loadPose(m: Map<THREE.Bone, RestTransform>) {
    for (const [b, t] of m) {
      b.position.copy(t.p);
      b.quaternion.copy(t.q);
      b.scale.copy(t.s);
    }
    this.object.updateMatrixWorld(true);
  }
  /** World-space head and tail of a bone (tail from userData.tail local offset). */
  headTail(b: THREE.Bone, head = new THREE.Vector3(), tail = new THREE.Vector3()) {
    b.getWorldPosition(head);
    const t = (b.userData.tail as number[] | undefined) || [0, 0.1, 0];
    tail.fromArray(t).applyMatrix4(b.matrixWorld);
    return { head, tail };
  }
  /** Inverse bind matrices from the rest pose. */
  restInverses(): Map<string, THREE.Matrix4> {
    const pose = this.savePose();
    this.toRest();
    const out = new Map<string, THREE.Matrix4>();
    for (const b of this.bones) out.set(b.name, b.matrixWorld.clone().invert());
    this.loadPose(pose);
    return out;
  }
  height(): number {
    const pose = this.savePose();
    this.toRest();
    const box = new THREE.Box3();
    const h = new THREE.Vector3(), t = new THREE.Vector3();
    for (const b of this.bones) {
      this.headTail(b, h, t);
      box.expandByPoint(h).expandByPoint(t);
    }
    this.loadPose(pose);
    return box.max.y - box.min.y;
  }
}

/** A mesh: transform holder Group + display Mesh/SkinnedMesh rebuilt from the editable PolyMesh. */
export class MeshObject {
  readonly kind = "mesh" as const;
  object = new THREE.Group();
  display!: THREE.Mesh;
  materials: THREE.Material[] = [defaultMaterial()];
  armature: ArmatureObject | null = null;
  bindMatrix: THREE.Matrix4 | null = null;
  inverses: Map<string, THREE.Matrix4> | null = null;
  cornerToVert: Uint32Array = new Uint32Array(0);
  triToFace: Uint32Array = new Uint32Array(0);
  overrideMaterial: THREE.Material | null = null;
  constructor(public id: string, public name: string, public poly: PolyMesh) {
    this.object.name = name;
    this.object.userData.rfId = id;
    this.rebuild();
  }

  /** Rebuilds render geometry (and skinning) from the PolyMesh. */
  rebuild() {
    const old = this.display;
    const arm = this.armature;
    const { geometry, cornerToVert, triToFace } = this.poly.toBufferGeometry(arm ? arm.bones.map((b) => b.name) : undefined);
    this.cornerToVert = cornerToVert;
    this.triToFace = triToFace;
    const mat = this.overrideMaterial ? this.overrideMaterial : this.materials.length === 1 ? this.materials[0] : this.materials;
    let mesh: THREE.Mesh;
    if (arm) {
      const sm = new THREE.SkinnedMesh(geometry, mat);
      this.object.add(sm);
      this.object.updateMatrixWorld(true);
      if (!this.inverses) this.inverses = arm.restInverses();
      if (!this.bindMatrix) this.bindMatrix = sm.matrixWorld.clone();
      const inv = arm.bones.map((b) => this.inverses!.get(b.name) || new THREE.Matrix4());
      sm.bind(new THREE.Skeleton(arm.bones, inv), this.bindMatrix);
      sm.frustumCulled = false;
      mesh = sm;
    } else {
      mesh = new THREE.Mesh(geometry, mat);
      this.object.add(mesh);
    }
    mesh.name = this.name;
    mesh.userData.rfId = this.id;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    if (old) {
      this.object.remove(old);
      old.geometry.dispose();
    }
    this.display = mesh;
  }

  /** Binds to an armature with the given vertex groups (rest pose → new bind). */
  bindTo(arm: ArmatureObject | null) {
    this.armature = arm;
    this.object.updateMatrixWorld(true);
    this.bindMatrix = arm ? this.object.matrixWorld.clone() : null;
    this.inverses = arm ? arm.restInverses() : null;
    this.rebuild();
  }

  /** Vertex position in world space at rest (ignores skinning). */
  worldPositions(): Float32Array {
    this.object.updateMatrixWorld(true);
    const out = new Float32Array(this.poly.pos.length);
    const v = new THREE.Vector3();
    for (let i = 0; i < this.poly.vertexCount; i++) {
      this.poly.getVertex(i, v).applyMatrix4(this.object.matrixWorld);
      out[i * 3] = v.x;
      out[i * 3 + 1] = v.y;
      out[i * 3 + 2] = v.z;
    }
    return out;
  }
}

export type SceneObject = MeshObject | ArmatureObject;
