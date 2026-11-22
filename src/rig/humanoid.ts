import * as THREE from "three";
import { PolyMesh } from "../core/polymesh";

/** Fitting markers, in world space. The character faces +Z with +Y up (glTF convention); its left side is +X. */
export interface HumanoidMarkers {
  chin: THREE.Vector3;
  groin: THREE.Vector3;
  leftWrist: THREE.Vector3;
  rightWrist: THREE.Vector3;
  leftElbow: THREE.Vector3;
  rightElbow: THREE.Vector3;
  leftKnee: THREE.Vector3;
  rightKnee: THREE.Vector3;
}

export const MARKER_NAMES: (keyof HumanoidMarkers)[] = ["chin", "groin", "leftWrist", "rightWrist", "leftElbow", "rightElbow", "leftKnee", "rightKnee"];
export const MARKER_LABELS: Record<keyof HumanoidMarkers, string> = {
  chin: "Chin", groin: "Groin", leftWrist: "L wrist", rightWrist: "R wrist", leftElbow: "L elbow", rightElbow: "R elbow", leftKnee: "L knee", rightKnee: "R knee",
};

export interface BoneDef {
  name: string;
  parent: string | null;
  head: THREE.Vector3;
  tail: THREE.Vector3;
  /** Leaf "end" bones (Mixamo *_End) do not deform the mesh. */
  deform: boolean;
}

export const MIXAMO_PREFIX = "mixamorig:";

/** Canonical name: strips Mixamo/other prefixes so "mixamorig:LeftArm", "mixamorigLeftArm", "mixamorig_LeftArm" all map to "leftarm". */
export function canonicalBoneName(name: string): string {
  return name.replace(/^.*mixamorig[:_]?/i, "").replace(/[^a-z0-9]/gi, "").toLowerCase();
}

/** Estimates marker positions from the mesh shape (A-pose or T-pose). The user then drags them into place. */
export function guessMarkers(m: PolyMesh, world?: THREE.Matrix4): HumanoidMarkers {
  const pts: THREE.Vector3[] = [];
  const v = new THREE.Vector3();
  const step = Math.max(1, Math.floor(m.vertexCount / 60000));
  for (let i = 0; i < m.vertexCount; i += step) {
    m.getVertex(i, v);
    if (world) v.applyMatrix4(world);
    pts.push(v.clone());
  }
  const box = new THREE.Box3().setFromPoints(pts);
  const h = box.max.y - box.min.y || 1;
  const floor = box.min.y;
  const cx = (box.min.x + box.max.x) / 2;
  const cz = (box.min.z + box.max.z) / 2;
  const at = (f: number) => floor + f * h;

  // Hands: furthest points to each side in the arm band.
  const band = pts.filter((p) => p.y > at(0.35) && p.y < at(0.9));
  let lTip = new THREE.Vector3(cx + 0.35 * h, at(0.55), cz), rTip = new THREE.Vector3(cx - 0.35 * h, at(0.55), cz);
  for (const p of band) {
    if (p.x > lTip.x) lTip = p;
    if (p.x < rTip.x) rTip = p;
  }
  const shoulder = (s: number) => new THREE.Vector3(cx + s * 0.11 * h, at(0.81), cz);
  const wrist = (tip: THREE.Vector3, s: number) => tip.clone().lerp(shoulder(s), 0.12);
  const lw = wrist(lTip, 1), rw = wrist(rTip, -1);
  const elbow = (w: THREE.Vector3, s: number) => shoulder(s).lerp(w, 0.5);

  // Knees: average of each side in a thin slice at knee height.
  const knee = (s: number) => {
    const slice = pts.filter((p) => Math.abs(p.y - at(0.28)) < 0.03 * h && (p.x - cx) * s > 0.01 * h);
    if (!slice.length) return new THREE.Vector3(cx + s * 0.08 * h, at(0.28), cz);
    const c = slice.reduce((a, p) => a.add(p), new THREE.Vector3()).multiplyScalar(1 / slice.length);
    return new THREE.Vector3(c.x, at(0.28), c.z);
  };
  return {
    chin: new THREE.Vector3(cx, at(0.87), cz),
    groin: new THREE.Vector3(cx, at(0.48), cz),
    leftWrist: lw,
    rightWrist: rw,
    leftElbow: elbow(lw, 1),
    rightElbow: elbow(rw, -1),
    leftKnee: knee(1),
    rightKnee: knee(-1),
  };
}

/**
 * Builds a Mixamo-named humanoid skeleton (25 bones, no fingers) fitted to the markers.
 * `floorY` and `topY` come from the mesh bounds.
 */
export function fitHumanoid(mk: HumanoidMarkers, floorY: number, topY: number, prefix = MIXAMO_PREFIX): BoneDef[] {
  const h = Math.max(1e-3, topY - floorY);
  const P = (n: string) => prefix + n;
  const defs: BoneDef[] = [];
  const add = (name: string, parent: string | null, head: THREE.Vector3, tail: THREE.Vector3, deform = true) =>
    defs.push({ name: P(name), parent: parent ? P(parent) : null, head: head.clone(), tail: tail.clone(), deform });

  const cz = mk.groin.z;
  const hipsY = mk.groin.y + 0.04 * h;
  const hips = new THREE.Vector3(mk.groin.x, hipsY, cz);

  const shoulderJoint = (elbow: THREE.Vector3, wrist: THREE.Vector3, s: number) => {
    const fore = elbow.clone().sub(wrist);
    const len = fore.length() || 0.15 * h;
    const p = elbow.clone().add(fore.normalize().multiplyScalar(len));
    p.y = Math.min(p.y, mk.chin.y - 0.05 * h);
    p.y = Math.max(p.y, mk.chin.y - 0.14 * h);
    if (p.x * s < mk.groin.x * s + 0.06 * h) p.x = mk.groin.x + s * 0.06 * h;
    p.z = THREE.MathUtils.lerp(p.z, cz, 0.5);
    return p;
  };
  const lSh = shoulderJoint(mk.leftElbow, mk.leftWrist, 1);
  const rSh = shoulderJoint(mk.rightElbow, mk.rightWrist, -1);
  const shoulderY = (lSh.y + rSh.y) / 2;
  const neck = new THREE.Vector3(mk.groin.x, shoulderY + 0.015 * h, THREE.MathUtils.lerp(cz, mk.chin.z, 0.5));
  const head = new THREE.Vector3(mk.chin.x, mk.chin.y + 0.005 * h, THREE.MathUtils.lerp(neck.z, mk.chin.z, 0.5) - 0.01 * h);
  const headTop = new THREE.Vector3(head.x, topY, head.z);
  const spineAt = (t: number) => hips.clone().lerp(neck, t);
  const s1 = spineAt(0.22), s2 = spineAt(0.48), s3 = spineAt(0.74);

  add("Hips", null, hips, s1);
  add("Spine", "Hips", s1, s2);
  add("Spine1", "Spine", s2, s3);
  add("Spine2", "Spine1", s3, neck);
  add("Neck", "Spine2", neck, head);
  add("Head", "Neck", head, headTop);
  add("HeadTop_End", "Head", headTop, headTop.clone().add(new THREE.Vector3(0, 0.05 * h, 0)), false);

  const arm = (side: "Left" | "Right", sh: THREE.Vector3, elbow: THREE.Vector3, wrist: THREE.Vector3, s: number) => {
    const clav = new THREE.Vector3(mk.groin.x + s * 0.025 * h, shoulderY - 0.005 * h, s3.z + 0.01 * h);
    add(`${side}Shoulder`, "Spine2", clav, sh);
    add(`${side}Arm`, `${side}Shoulder`, sh, elbow);
    add(`${side}ForeArm`, `${side}Arm`, elbow, wrist);
    const handDir = wrist.clone().sub(elbow).normalize();
    add(`${side}Hand`, `${side}ForeArm`, wrist, wrist.clone().add(handDir.multiplyScalar(0.08 * h)));
  };
  arm("Left", lSh, mk.leftElbow, mk.leftWrist, 1);
  arm("Right", rSh, mk.rightElbow, mk.rightWrist, -1);

  const leg = (side: "Left" | "Right", knee: THREE.Vector3, s: number) => {
    const hip = new THREE.Vector3(knee.x !== mk.groin.x ? knee.x : mk.groin.x + s * 0.06 * h, hipsY - 0.04 * h, THREE.MathUtils.lerp(cz, knee.z, 0.5));
    if ((hip.x - mk.groin.x) * s < 0.035 * h) hip.x = mk.groin.x + s * 0.035 * h;
    const ankle = new THREE.Vector3(knee.x, floorY + 0.045 * h, knee.z - 0.01 * h);
    const toe = new THREE.Vector3(knee.x, floorY + 0.012 * h, ankle.z + 0.075 * h);
    const toeEnd = toe.clone().add(new THREE.Vector3(0, 0, 0.04 * h));
    add(`${side}UpLeg`, "Hips", hip, knee);
    add(`${side}Leg`, `${side}UpLeg`, knee, ankle);
    add(`${side}Foot`, `${side}Leg`, ankle, toe);
    add(`${side}ToeBase`, `${side}Foot`, toe, toeEnd);
    add(`${side}Toe_End`, `${side}ToeBase`, toeEnd, toeEnd.clone().add(new THREE.Vector3(0, 0, 0.02 * h)), false);
  };
  leg("Left", mk.leftKnee, 1);
  leg("Right", mk.rightKnee, -1);
  return defs;
}

/**
 * Creates THREE.Bone objects from definitions. Rest rotations are identity; each bone's
 * tail is kept in userData.tail (local offset) and deform flag in userData.deform.
 */
export function buildBones(defs: BoneDef[], originWorld = new THREE.Vector3()): { roots: THREE.Bone[]; bones: THREE.Bone[] } {
  const byName = new Map<string, THREE.Bone>();
  const heads = new Map<string, THREE.Vector3>();
  const bones: THREE.Bone[] = [];
  const roots: THREE.Bone[] = [];
  for (const d of defs) {
    const b = new THREE.Bone();
    b.name = d.name;
    const parentHead = d.parent ? heads.get(d.parent)! : originWorld;
    b.position.copy(d.head).sub(parentHead);
    b.userData.tail = d.tail.clone().sub(d.head).toArray();
    b.userData.deform = d.deform;
    heads.set(d.name, d.head);
    byName.set(d.name, b);
    bones.push(b);
    if (d.parent) byName.get(d.parent)!.add(b);
    else roots.push(b);
  }
  return { roots, bones };
}
