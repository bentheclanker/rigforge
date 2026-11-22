import * as THREE from "three";
import { GLTFExporter } from "three/examples/jsm/exporters/GLTFExporter.js";
import { ArmatureObject, MeshObject, SceneObject } from "../core/scene";
import { toThreeClip } from "../rig/anim";

/**
 * Exports meshes, armatures, skins and all animation clips as a binary GLB.
 * Armatures are put into their rest pose so node transforms match the inverse bind matrices.
 */
export async function exportGLB(objects: SceneObject[]): Promise<ArrayBuffer> {
  const arms = new Set<ArmatureObject>();
  for (const o of objects) {
    if (o.kind === "armature") arms.add(o);
    else if (o.armature) arms.add(o.armature);
  }
  const meshes = objects.filter((o): o is MeshObject => o.kind === "mesh");
  const poses = new Map<ArmatureObject, ReturnType<ArmatureObject["savePose"]>>();
  for (const a of arms) {
    poses.set(a, a.savePose());
    a.toRest();
  }
  const overrides = meshes.filter((m) => m.overrideMaterial);
  for (const m of overrides) {
    const mats = m.materials.length === 1 ? m.materials[0] : m.materials;
    m.display.material = mats;
  }
  const root = new THREE.Scene();
  const parents = new Map<THREE.Object3D, THREE.Object3D | null>();
  const nodes = [...arms].map((a) => a.object).concat(meshes.map((m) => m.object));
  for (const n of nodes) parents.set(n, n.parent);
  const animations: THREE.AnimationClip[] = [];
  const usedNames = new Set<string>();
  for (const a of arms) {
    for (const c of a.clips) {
      const clip = toThreeClip(c, a.nameMap());
      let name = arms.size > 1 ? `${a.name}|${c.name}` : c.name;
      let k = 2;
      while (usedNames.has(name)) name = `${c.name}.${k++}`;
      usedNames.add(name);
      clip.name = name;
      if (clip.tracks.length) animations.push(clip);
    }
  }
  try {
    for (const n of nodes) root.add(n);
    root.updateMatrixWorld(true);
    const exporter = new GLTFExporter();
    const result = await exporter.parseAsync(root, { binary: true, animations, onlyVisible: false, trs: false });
    return result as ArrayBuffer;
  } finally {
    for (const [n, p] of parents) {
      if (p) p.add(n);
      else root.remove(n);
    }
    for (const [a, pose] of poses) a.loadPose(pose);
    for (const m of overrides) m.display.material = m.overrideMaterial!;
  }
}
