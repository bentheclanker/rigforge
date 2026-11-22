import * as THREE from "three";
import { PolyMesh } from "../core/polymesh";
import { ArmatureObject, MeshObject, SceneObject, defaultMaterial } from "../core/scene";
import { ClipData } from "../rig/anim";

// Native project format (.rigforge): JSON with meshes (polygons, UVs, vertex groups), materials,
// armatures (bones + rest pose + current pose), skin bindings and animation clips. Textures are embedded as data URLs.

export const PROJECT_FORMAT = "rigforge-project";
export const PROJECT_VERSION = 1;

interface TexRef { id: string; flipY: boolean; srgb: boolean; wrapS: number; wrapT: number }

const TEX_SLOTS = ["map", "normalMap", "roughnessMap", "metalnessMap", "emissiveMap", "aoMap", "alphaMap"] as const;

export interface TextureStore {
  /** Keeps live textures by id so undo snapshots don't re-encode images. */
  live: Map<string, THREE.Texture>;
  /** Encodes a texture to a data URL (renderer only). */
  encode?: (t: THREE.Texture) => string | null;
  decode?: (dataUrl: string) => THREE.Texture;
}

function serMaterial(m: THREE.Material, store: TextureStore, textures: Record<string, string> | null) {
  const s = m as THREE.MeshStandardMaterial;
  const out: any = {
    name: m.name, type: m.type,
    color: s.color ? s.color.getHex() : 0xffffff,
    metalness: s.metalness ?? 0, roughness: s.roughness ?? 0.7,
    emissive: s.emissive ? s.emissive.getHex() : 0, emissiveIntensity: s.emissiveIntensity ?? 1,
    opacity: m.opacity, transparent: m.transparent, alphaTest: m.alphaTest, side: m.side,
    maps: {} as Record<string, TexRef>,
  };
  for (const slot of TEX_SLOTS) {
    const t = (s as any)[slot] as THREE.Texture | null;
    if (!t) continue;
    store.live.set(t.uuid, t);
    if (textures && !textures[t.uuid] && store.encode) {
      const url = store.encode(t);
      if (url) textures[t.uuid] = url;
    }
    out.maps[slot] = { id: t.uuid, flipY: t.flipY, srgb: t.colorSpace === THREE.SRGBColorSpace, wrapS: t.wrapS, wrapT: t.wrapT };
  }
  return out;
}

function deMaterial(d: any, store: TextureStore, textures: Record<string, string>): THREE.Material {
  const m = new THREE.MeshStandardMaterial({
    name: d.name, color: d.color, metalness: d.metalness, roughness: d.roughness, emissive: d.emissive, emissiveIntensity: d.emissiveIntensity,
    opacity: d.opacity, transparent: d.transparent, alphaTest: d.alphaTest, side: d.side,
  });
  for (const [slot, ref] of Object.entries(d.maps || {}) as [string, TexRef][]) {
    let t = store.live.get(ref.id);
    if (!t && textures[ref.id] && store.decode) {
      t = store.decode(textures[ref.id]);
      t.flipY = ref.flipY;
      t.colorSpace = ref.srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
      t.wrapS = ref.wrapS as THREE.Wrapping;
      t.wrapT = ref.wrapT as THREE.Wrapping;
      t.needsUpdate = true;
      store.live.set(ref.id, t);
    }
    if (t) (m as any)[slot] = t;
  }
  return m;
}

const mat4 = (m: THREE.Matrix4) => m.toArray();
const trs = (o: THREE.Object3D) => ({ p: o.position.toArray(), q: o.quaternion.toArray(), s: o.scale.toArray() });
const applyTrs = (o: THREE.Object3D, t: any) => {
  o.position.fromArray(t.p);
  o.quaternion.fromArray(t.q);
  o.scale.fromArray(t.s);
};

export interface ProjectData {
  format: string;
  version: number;
  objects: any[];
  textures: Record<string, string>;
  meta?: Record<string, unknown>;
}

/** Serialises the scene. Pass embedTextures=false for fast in-memory undo snapshots. */
export function serializeProject(objects: SceneObject[], store: TextureStore, embedTextures: boolean, meta?: Record<string, unknown>): ProjectData {
  const textures: Record<string, string> = {};
  const out: any[] = [];
  for (const o of objects) {
    if (o.kind === "armature") {
      const rest = o.bones.map((b) => {
        const r = o.rest.get(b)!;
        return { p: r.p.toArray(), q: r.q.toArray(), s: r.s.toArray() };
      });
      out.push({
        kind: "armature", id: o.id, name: o.name, transform: trs(o.object), visible: o.object.visible,
        bones: o.bones.map((b, i) => ({ name: b.name, parent: (b.parent as THREE.Bone)?.isBone ? b.parent!.name : null, pose: trs(b), rest: rest[i], tail: b.userData.tail, deform: b.userData.deform !== false })),
        clips: o.clips, activeClip: o.activeClip,
      });
    } else {
      const p = o.poly;
      out.push({
        kind: "mesh", id: o.id, name: o.name, transform: trs(o.object), visible: o.object.visible,
        poly: { pos: p.pos, faces: p.faces.map((f) => f.v), uvs: p.faces.map((f) => f.uv || null), mats: p.faces.map((f) => f.mat || 0), groups: p.groups, smooth: p.smooth },
        materials: o.materials.map((m) => serMaterial(m, store, embedTextures ? textures : null)),
        armature: o.armature?.id || null,
        bindMatrix: o.bindMatrix ? mat4(o.bindMatrix) : null,
        inverses: o.inverses ? Object.fromEntries([...o.inverses].map(([k, v]) => [k, mat4(v)])) : null,
      });
    }
  }
  return { format: PROJECT_FORMAT, version: PROJECT_VERSION, objects: out, textures, meta };
}

export function deserializeProject(data: ProjectData, store: TextureStore): SceneObject[] {
  if (data.format !== PROJECT_FORMAT) throw new Error("Not a RigForge project file.");
  if (data.version > PROJECT_VERSION) throw new Error("This project was saved by a newer RigForge.");
  const result: SceneObject[] = [];
  const arms = new Map<string, ArmatureObject>();
  for (const d of data.objects) {
    if (d.kind !== "armature") continue;
    const a = new ArmatureObject(d.id, d.name);
    applyTrs(a.object, d.transform);
    a.object.visible = d.visible !== false;
    const byName = new Map<string, THREE.Bone>();
    const roots: THREE.Bone[] = [];
    for (const bd of d.bones) {
      const b = new THREE.Bone();
      b.name = bd.name;
      applyTrs(b, bd.rest);
      b.userData.tail = bd.tail;
      b.userData.deform = bd.deform;
      byName.set(b.name, b);
      if (bd.parent && byName.has(bd.parent)) byName.get(bd.parent)!.add(b);
      else roots.push(b);
    }
    a.setBones(roots);
    for (const bd of d.bones) applyTrs(byName.get(bd.name)!, bd.pose);
    a.clips = (d.clips || []) as ClipData[];
    a.activeClip = d.activeClip || 0;
    arms.set(a.id, a);
    result.push(a);
  }
  for (const d of data.objects) {
    if (d.kind !== "mesh") continue;
    const p = new PolyMesh();
    p.pos = d.poly.pos;
    p.faces = d.poly.faces.map((v: number[], i: number) => ({ v, uv: d.poly.uvs[i] || undefined, mat: d.poly.mats?.[i] || undefined }));
    p.groups = d.poly.groups || {};
    p.smooth = d.poly.smooth !== false;
    const arm = d.armature ? arms.get(d.armature) || null : null;
    // Build without skin first, then attach binding data and rebuild once.
    const m = new MeshObject(d.id, d.name, p);
    applyTrs(m.object, d.transform);
    m.object.visible = d.visible !== false;
    m.materials = (d.materials || []).map((md: any) => deMaterial(md, store, data.textures || {}));
    if (!m.materials.length) m.materials = [defaultMaterial()];
    if (arm) {
      m.armature = arm;
      m.bindMatrix = d.bindMatrix ? new THREE.Matrix4().fromArray(d.bindMatrix) : null;
      m.inverses = d.inverses ? new Map(Object.entries(d.inverses).map(([k, v]) => [k, new THREE.Matrix4().fromArray(v as number[])])) : null;
    }
    m.rebuild();
    result.push(m);
  }
  const order = new Map<string, number>(data.objects.map((d: any, i: number) => [d.id, i]));
  return result.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}
