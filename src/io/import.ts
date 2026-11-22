import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { FBXLoader } from "three/examples/jsm/loaders/FBXLoader.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import { PolyMesh } from "../core/polymesh";
import { ArmatureObject, MeshObject, SceneObject, defaultMaterial, newId } from "../core/scene";
import { fromThreeClip } from "../rig/anim";

export const IMPORT_EXTENSIONS = ["glb", "gltf", "fbx", "obj", "stl"];

export interface ImportResult {
  objects: SceneObject[];
  warnings: string[];
}

function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
}

export async function parseFile(name: string, data: Uint8Array): Promise<{ root: THREE.Object3D; animations: THREE.AnimationClip[] }> {
  const ext = name.split(".").pop()!.toLowerCase();
  const buf = toArrayBuffer(data);
  switch (ext) {
    case "glb":
    case "gltf": {
      const loader = new GLTFLoader();
      const gltf = await loader.parseAsync(ext === "gltf" ? new TextDecoder().decode(data) : buf, "");
      return { root: gltf.scene, animations: gltf.animations };
    }
    case "fbx": {
      const g = new FBXLoader().parse(buf, "");
      return { root: g, animations: g.animations || [] };
    }
    case "obj": {
      const g = new OBJLoader().parse(new TextDecoder().decode(data));
      return { root: g, animations: [] };
    }
    case "stl": {
      const geo = new STLLoader().parse(buf);
      const m = new THREE.Mesh(geo, defaultMaterial());
      return { root: m, animations: [] };
    }
  }
  throw new Error(`Unsupported file type .${ext}`);
}

function topBone(b: THREE.Object3D): THREE.Bone {
  let cur = b as THREE.Bone;
  while (cur.parent && (cur.parent as THREE.Bone).isBone) cur = cur.parent as THREE.Bone;
  return cur;
}

function setFromWorld(target: THREE.Object3D, world: THREE.Matrix4) {
  world.decompose(target.position, target.quaternion, target.scale);
}

function cleanMaterial(m: THREE.Material): THREE.Material {
  // Phong/Lambert from OBJ/FBX are fine in three; just make sure skinned/vertex-colour flags don't break.
  (m as any).skinning = undefined;
  return m;
}

/** Converts a loaded three.js hierarchy into editor objects (meshes, armatures, clips). */
export function convertImported(baseName: string, root: THREE.Object3D, animations: THREE.AnimationClip[]): ImportResult {
  const warnings: string[] = [];
  root.updateMatrixWorld(true);
  const meshes: THREE.Mesh[] = [];
  root.traverse((o) => {
    if ((o as THREE.Mesh).isMesh && (o as THREE.Mesh).geometry?.getAttribute("position")) meshes.push(o as THREE.Mesh);
  });
  if (!meshes.length) warnings.push("The file has no meshes.");

  // Armatures, one per top-level bone hierarchy used by skinned meshes.
  const armByTop = new Map<THREE.Bone, ArmatureObject>();
  const objects: SceneObject[] = [];
  const getArmature = (sk: THREE.Skeleton): ArmatureObject => {
    const top = topBone(sk.bones[0]);
    let arm = armByTop.get(top);
    if (arm) return arm;
    arm = new ArmatureObject(newId("arm"), top.parent && top.parent !== root && top.parent.name ? top.parent.name : `${baseName} Armature`);
    const parentWorld = top.parent ? top.parent.matrixWorld.clone() : new THREE.Matrix4();
    setFromWorld(arm.object, parentWorld);
    const localTop = top.matrix.clone();
    top.removeFromParent();
    localTop.decompose(top.position, top.quaternion, top.scale);
    arm.setBones([top]);
    // Tails: first child bone, else continue the parent direction.
    for (const b of arm.bones) {
      const child = b.children.find((c) => (c as THREE.Bone).isBone);
      if (child) b.userData.tail = child.position.toArray();
      else {
        const p = b.position.clone();
        const len = Math.max(p.length() * 0.5, 1e-3);
        const dir = p.lengthSq() > 0 ? p.clone().normalize() : new THREE.Vector3(0, 1, 0);
        // Express the parent's direction in this bone's local frame.
        dir.applyQuaternion(b.quaternion.clone().invert());
        b.userData.tail = dir.multiplyScalar(len).toArray();
      }
      b.userData.deform = false;
    }
    for (const b of sk.bones) b.userData.deform = true;
    armByTop.set(top, arm);
    objects.push(arm);
    return arm;
  };

  // Skinned meshes first so their skeletons exist.
  const skinnedInfo = new Map<THREE.Mesh, { arm: ArmatureObject; names: string[]; inverses: Map<string, THREE.Matrix4>; bindMatrix: THREE.Matrix4 }>();
  for (const m of meshes) {
    const sm = m as THREE.SkinnedMesh;
    if (!sm.isSkinnedMesh || !sm.skeleton) continue;
    const names = sm.skeleton.bones.map((b) => b.name);
    const inverses = new Map<string, THREE.Matrix4>();
    sm.skeleton.bones.forEach((b, i) => inverses.set(b.name, sm.skeleton.boneInverses[i].clone()));
    skinnedInfo.set(m, { arm: null as any, names, inverses, bindMatrix: sm.bindMatrix.clone() });
  }
  for (const m of meshes) {
    const info = skinnedInfo.get(m);
    if (info) info.arm = getArmature((m as THREE.SkinnedMesh).skeleton);
  }

  let n = 0;
  for (const m of meshes) {
    const info = skinnedInfo.get(m);
    const geo = m.geometry as THREE.BufferGeometry;
    const poly = PolyMesh.fromBufferGeometry(geo, info?.names);
    if (!poly.faces.length) continue;
    const name = m.name || (meshes.length > 1 ? `${baseName}.${++n}` : baseName);
    const obj = new MeshObject(newId("mesh"), name, poly);
    const mats = (Array.isArray(m.material) ? m.material : [m.material]).filter(Boolean).map(cleanMaterial);
    obj.materials = mats.length ? mats : [defaultMaterial()];
    setFromWorld(obj.object, m.matrixWorld);
    if (info) {
      obj.object.updateMatrixWorld(true);
      obj.armature = info.arm;
      obj.inverses = info.inverses;
      obj.bindMatrix = info.bindMatrix;
    }
    obj.rebuild();
    objects.push(obj);
  }

  // Animations go to the armature whose bones they drive.
  for (const clip of animations) {
    let placed = false;
    for (const arm of armByTop.values()) {
      const c = fromThreeClip(clip, arm.bones);
      if (Object.keys(c.tracks).length) {
        arm.clips.push(c);
        placed = true;
        break;
      }
    }
    if (!placed) warnings.push(`Animation "${clip.name}" does not drive a skeleton and was skipped.`);
  }
  return { objects, warnings };
}

export async function importFile(name: string, data: Uint8Array): Promise<ImportResult> {
  const base = name.replace(/\.[^.]+$/, "");
  const { root, animations } = await parseFile(name, data);
  return convertImported(base, root, animations);
}
