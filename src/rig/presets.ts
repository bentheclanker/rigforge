import * as THREE from "three";
import { ClipData, newClip } from "./anim";
import { canonicalBoneName } from "./humanoid";

// Procedural walk / run / idle cycles, authored as world-space rotations (degrees) at the bone heads
// for a character facing +Z, then retargeted onto any rig's rest pose. No third-party animation data.
// Key format per bone: phase (0..1) → [x, y, z] degrees. Right side is the left side shifted by half a cycle, mirrored.

type Keys = [number, [number, number, number]][];
interface PresetDef {
  name: string;
  duration: number;
  bones: Record<string, Keys>;
  hipsBob: [number, number][]; // phase → height fraction
  mirror: boolean;             // derive right side from left with half-cycle offset
}

const walk: PresetDef = {
  name: "Walk",
  duration: 1.0,
  mirror: true,
  hipsBob: [[0, -0.012], [0.25, 0.008], [0.5, -0.012], [0.75, 0.008]],
  bones: {
    hips: [[0, [0, 6, 2]], [0.25, [0, 0, 0]], [0.5, [0, -6, -2]], [0.75, [0, 0, 0]]],
    spine: [[0, [3, -3, 0]], [0.25, [3, 0, 0]], [0.5, [3, 3, 0]], [0.75, [3, 0, 0]]],
    spine2: [[0, [0, -4, 0]], [0.25, [0, 0, 0]], [0.5, [0, 4, 0]], [0.75, [0, 0, 0]]],
    head: [[0, [-2, 3, 0]], [0.5, [-2, -3, 0]]],
    leftupleg: [[0, [-28, 0, 0]], [0.25, [-5, 0, 0]], [0.5, [18, 0, 0]], [0.75, [-12, 0, 0]]],
    leftleg: [[0, [4, 0, 0]], [0.15, [14, 0, 0]], [0.5, [6, 0, 0]], [0.7, [55, 0, 0]], [0.85, [30, 0, 0]]],
    leftfoot: [[0, [-12, 0, 0]], [0.15, [4, 0, 0]], [0.5, [18, 0, 0]], [0.7, [8, 0, 0]], [0.85, [-8, 0, 0]]],
    leftarm: [[0, [22, 0, 0]], [0.25, [0, 0, 0]], [0.5, [-22, 0, 0]], [0.75, [0, 0, 0]]],
    leftforearm: [[0, [-8, 0, 0]], [0.5, [-28, 0, 0]]],
  },
};

const run: PresetDef = {
  name: "Run",
  duration: 0.66,
  mirror: true,
  hipsBob: [[0, -0.02], [0.25, 0.025], [0.5, -0.02], [0.75, 0.025]],
  bones: {
    hips: [[0, [8, 10, 3]], [0.25, [8, 0, 0]], [0.5, [8, -10, -3]], [0.75, [8, 0, 0]]],
    spine: [[0, [6, -6, 0]], [0.25, [6, 0, 0]], [0.5, [6, 6, 0]], [0.75, [6, 0, 0]]],
    spine2: [[0, [2, -8, 0]], [0.25, [2, 0, 0]], [0.5, [2, 8, 0]], [0.75, [2, 0, 0]]],
    head: [[0, [-10, 4, 0]], [0.5, [-10, -4, 0]]],
    leftupleg: [[0, [-55, 0, 0]], [0.25, [-15, 0, 0]], [0.5, [25, 0, 0]], [0.75, [-25, 0, 0]]],
    leftleg: [[0, [20, 0, 0]], [0.15, [30, 0, 0]], [0.45, [25, 0, 0]], [0.65, [100, 0, 0]], [0.85, [80, 0, 0]]],
    leftfoot: [[0, [-10, 0, 0]], [0.2, [10, 0, 0]], [0.5, [30, 0, 0]], [0.75, [0, 0, 0]]],
    leftarm: [[0, [45, 0, 0]], [0.25, [0, 0, 0]], [0.5, [-50, 0, 0]], [0.75, [0, 0, 0]]],
    leftforearm: [[0, [-60, 0, 0]], [0.5, [-90, 0, 0]]],
  },
};

const idle: PresetDef = {
  name: "Idle",
  duration: 2.4,
  mirror: false,
  hipsBob: [[0, 0], [0.5, -0.004]],
  bones: {
    hips: [[0, [0, 0, 1.5]], [0.5, [0, 0, -1.5]]],
    spine: [[0, [1, 0, -1]], [0.5, [-1, 0, 1]]],
    spine1: [[0, [-1.5, 0, 0]], [0.5, [1.5, 0, 0]]],
    spine2: [[0, [-1, 0, 0]], [0.5, [1.5, 0, 0]]],
    neck: [[0, [1, 2, 0]], [0.5, [-1, -2, 0]]],
    head: [[0, [2, 4, 0]], [0.5, [0, -3, 0]]],
    leftarm: [[0, [3, 0, 2]], [0.5, [-3, 0, -1]]],
    rightarm: [[0, [-3, 0, -2]], [0.5, [3, 0, 1]]],
    leftforearm: [[0, [-10, 0, 0]], [0.5, [-14, 0, 0]]],
    rightforearm: [[0, [-12, 0, 0]], [0.5, [-8, 0, 0]]],
    leftupleg: [[0, [0, 0, 1.5]], [0.5, [0, 0, -1.5]]],
    rightupleg: [[0, [0, 0, 1.5]], [0.5, [0, 0, -1.5]]],
  },
};

export const PRESETS: Record<string, PresetDef> = { walk, run, idle };
export const PRESET_IDS = Object.keys(PRESETS) as ("walk" | "run" | "idle")[];

/** Periodic Catmull-Rom sample of phase keys. */
function samplePeriodic(keys: Keys, phase: number): [number, number, number] {
  const ks = [...keys].sort((a, b) => a[0] - b[0]);
  const n = ks.length;
  if (n === 1) return ks[0][1];
  let i = n - 1;
  for (let k = 0; k < n; k++) if (ks[k][0] <= phase) i = k;
  const p1 = ks[i], p2 = ks[(i + 1) % n];
  const p0 = ks[(i - 1 + n) % n], p3 = ks[(i + 2) % n];
  let span = p2[0] - p1[0];
  if (span <= 0) span += 1;
  let local = phase - p1[0];
  if (local < 0) local += 1;
  const t = span > 0 ? local / span : 0;
  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const a = p0[1][c], b = p1[1][c], d = p2[1][c], e = p3[1][c];
    out[c] = 0.5 * (2 * b + (-a + d) * t + (2 * a - 5 * b + 4 * d - e) * t * t + (-a + 3 * b - 3 * d + e) * t * t * t);
  }
  return out;
}

function mirrorName(c: string): string | null {
  if (c.startsWith("left")) return "right" + c.slice(4);
  return null;
}

export interface RetargetOptions {
  /** Bring arms down to this angle from vertical (degrees) when the rest pose is a T- or wide A-pose. */
  armsDownTo?: number;
  fps?: number;
}

/**
 * Bakes a preset onto a rig in its current rest pose. Bones are matched by canonical Mixamo-style names
 * (works for this app's template and for Mixamo/Meshy/Tripo-style rigs).
 */
export function bakePreset(id: string, rootObject: THREE.Object3D, bones: THREE.Bone[], height: number, opts: RetargetOptions = {}): ClipData {
  const def = PRESETS[id];
  if (!def) throw new Error(`Unknown preset ${id}`);
  const fps = opts.fps ?? 30;
  const clip = newClip(def.name, def.duration, fps);
  rootObject.updateMatrixWorld(true);
  const byCanon = new Map<string, THREE.Bone>();
  for (const b of bones) byCanon.set(canonicalBoneName(b.name), b);

  // Expand mirrored keys.
  const keysFor = new Map<string, { keys: Keys; offset: number; mirror: boolean }>();
  for (const [name, keys] of Object.entries(def.bones)) {
    keysFor.set(name, { keys, offset: 0, mirror: false });
    const m = def.mirror ? mirrorName(name) : null;
    if (m && !def.bones[m]) keysFor.set(m, { keys, offset: 0.5, mirror: true });
  }

  // Arms-down correction from the rest pose.
  const armDown = new Map<string, THREE.Quaternion>();
  const target = THREE.MathUtils.degToRad(opts.armsDownTo ?? 12);
  for (const side of ["left", "right"]) {
    const arm = byCanon.get(`${side}arm`), fore = byCanon.get(`${side}forearm`);
    if (!arm || !fore) continue;
    const a = arm.getWorldPosition(new THREE.Vector3()), f = fore.getWorldPosition(new THREE.Vector3());
    const dir = f.sub(a);
    dir.z = 0;
    if (dir.lengthSq() < 1e-10) continue;
    dir.normalize();
    const fromVertical = Math.acos(THREE.MathUtils.clamp(-dir.y, -1, 1));
    const delta = fromVertical - target;
    if (delta <= 0.05) continue;
    const sign = side === "left" ? -1 : 1;
    armDown.set(`${side}arm`, new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), sign * delta));
  }

  const frames = Math.round(def.duration * fps);
  const restLocal = new Map<THREE.Bone, THREE.Quaternion>();
  const restWorld = new Map<THREE.Bone, THREE.Quaternion>();
  for (const b of bones) {
    restLocal.set(b, b.quaternion.clone());
    restWorld.set(b, b.getWorldQuaternion(new THREE.Quaternion()));
  }
  const euler = new THREE.Euler();
  const D = new THREE.Quaternion();
  const tmp = new THREE.Quaternion();

  const canonNames = new Set([...keysFor.keys(), ...armDown.keys()]);
  for (const canon of canonNames) {
    const bone = byCanon.get(canon);
    if (!bone) continue;
    const entry = keysFor.get(canon);
    const times: number[] = [];
    const values: number[] = [];
    for (let f = 0; f <= frames; f++) {
      const phase = (f / frames) % 1;
      let deg: [number, number, number] = [0, 0, 0];
      if (entry) {
        deg = samplePeriodic(entry.keys, (phase + entry.offset) % 1);
        if (entry.mirror) deg = [deg[0], -deg[1], -deg[2]];
      }
      euler.set(THREE.MathUtils.degToRad(deg[0]), THREE.MathUtils.degToRad(deg[1]), THREE.MathUtils.degToRad(deg[2]), "XYZ");
      D.setFromEuler(euler);
      const down = armDown.get(canon);
      if (down) D.multiply(down);
      // local' = restLocal * (restWorld^-1 * D * restWorld)
      const Rw = restWorld.get(bone)!;
      tmp.copy(Rw).invert().multiply(D).multiply(Rw);
      const q = restLocal.get(bone)!.clone().multiply(tmp);
      times.push(f / fps);
      values.push(q.x, q.y, q.z, q.w);
    }
    clip.tracks[bone.name] = { rotation: { times, values } };
  }

  // Hips bob, converted into the hips' parent space.
  const hips = byCanon.get("hips");
  if (hips) {
    const parentInv = new THREE.Matrix3();
    if (hips.parent) parentInv.setFromMatrix4(hips.parent.matrixWorld).invert();
    const rest = hips.position.clone();
    const bob = def.hipsBob.map(([p, v]) => [p, [v, 0, 0]] as [number, [number, number, number]]);
    const times: number[] = [];
    const values: number[] = [];
    for (let f = 0; f <= frames; f++) {
      const dy = samplePeriodic(bob, (f / frames) % 1)[0] * height;
      const off = new THREE.Vector3(0, dy, 0).applyMatrix3(parentInv);
      times.push(f / fps);
      values.push(rest.x + off.x, rest.y + off.y, rest.z + off.z);
    }
    clip.tracks[hips.name] = { ...(clip.tracks[hips.name] || {}), position: { times, values } };
  }
  return clip;
}
