import * as THREE from "three";

export interface Track { times: number[]; values: number[] }
export interface BoneTracks { rotation?: Track; position?: Track; scale?: Track }
export interface ClipData {
  name: string;
  duration: number;
  fps: number;
  loop: boolean;
  tracks: Record<string, BoneTracks>;
}

export function newClip(name: string, duration = 2, fps = 30): ClipData {
  return { name, duration, fps, loop: true, tracks: {} };
}

export function cloneClip(c: ClipData): ClipData {
  return JSON.parse(JSON.stringify(c));
}

function setKey(track: Track, time: number, value: number[], eps: number) {
  const stride = value.length;
  let i = 0;
  while (i < track.times.length && track.times[i] < time - eps) i++;
  if (i < track.times.length && Math.abs(track.times[i] - time) <= eps) {
    for (let k = 0; k < stride; k++) track.values[i * stride + k] = value[k];
  } else {
    track.times.splice(i, 0, time);
    track.values.splice(i * stride, 0, ...value);
  }
}

/** Inserts (or replaces) a key for a bone at `time` seconds. */
export function insertKey(clip: ClipData, bone: THREE.Bone, time: number, opts: { rotation?: boolean; position?: boolean; scale?: boolean } = { rotation: true, position: true }) {
  const eps = 0.5 / clip.fps;
  const t = (clip.tracks[bone.name] = clip.tracks[bone.name] || {});
  if (opts.rotation) setKey((t.rotation = t.rotation || { times: [], values: [] }), time, bone.quaternion.toArray() as number[], eps);
  if (opts.position) setKey((t.position = t.position || { times: [], values: [] }), time, bone.position.toArray(), eps);
  if (opts.scale) setKey((t.scale = t.scale || { times: [], values: [] }), time, bone.scale.toArray(), eps);
  if (time > clip.duration) clip.duration = time;
}

export function deleteKeysAt(clip: ClipData, boneNames: string[], time: number) {
  const eps = 0.5 / clip.fps;
  for (const name of boneNames) {
    const t = clip.tracks[name];
    if (!t) continue;
    for (const [kind, stride] of [["rotation", 4], ["position", 3], ["scale", 3]] as const) {
      const tr = t[kind];
      if (!tr) continue;
      for (let i = tr.times.length - 1; i >= 0; i--) {
        if (Math.abs(tr.times[i] - time) <= eps) {
          tr.times.splice(i, 1);
          tr.values.splice(i * stride, stride);
        }
      }
      if (!tr.times.length) delete t[kind];
    }
    if (!t.rotation && !t.position && !t.scale) delete clip.tracks[name];
  }
}

const KINDS = [["rotation", 4], ["position", 3], ["scale", 3]] as const;
type Kind = (typeof KINDS)[number][0];

/** Keys copied from one frame: per bone, per channel, the key value. */
export interface KeyClipboard { bones: Record<string, Partial<Record<Kind, number[]>>> }

/**
 * Moves every key at `from` (± half a frame) to `to` for the given bones (all when omitted).
 * A key already at `to` on the same channel is replaced. Extends the clip duration if needed.
 * Returns the number of channel keys moved.
 */
export function moveKeys(clip: ClipData, from: number, to: number, boneNames?: string[]): number {
  const eps = 0.5 / clip.fps;
  if (Math.abs(from - to) <= eps * 0.5) return 0;
  to = Math.max(0, to);
  let moved = 0;
  for (const [name, t] of Object.entries(clip.tracks)) {
    if (boneNames && !boneNames.includes(name)) continue;
    for (const [kind, stride] of KINDS) {
      const tr = t[kind];
      if (!tr) continue;
      const i = tr.times.findIndex((x) => Math.abs(x - from) <= eps);
      if (i < 0) continue;
      const value = tr.values.slice(i * stride, i * stride + stride);
      tr.times.splice(i, 1);
      tr.values.splice(i * stride, stride);
      setKey(tr, to, value, eps);
      moved++;
    }
  }
  if (moved && to > clip.duration) clip.duration = to;
  return moved;
}

/** Copies the keys at `time` for the given bones (all when omitted). Returns null when there are none. */
export function copyKeys(clip: ClipData, time: number, boneNames?: string[]): KeyClipboard | null {
  const eps = 0.5 / clip.fps;
  const out: KeyClipboard = { bones: {} };
  let n = 0;
  for (const [name, t] of Object.entries(clip.tracks)) {
    if (boneNames && !boneNames.includes(name)) continue;
    for (const [kind, stride] of KINDS) {
      const tr = t[kind];
      const i = tr ? tr.times.findIndex((x) => Math.abs(x - time) <= eps) : -1;
      if (!tr || i < 0) continue;
      (out.bones[name] = out.bones[name] || {})[kind] = tr.values.slice(i * stride, i * stride + stride);
      n++;
    }
  }
  return n ? out : null;
}

/**
 * Pastes copied keys at `time` (replacing keys there). With `boneNames`, only those bones are pasted.
 * Bones missing from `available` (e.g. a different rig) are skipped. Returns the number of channel keys written.
 */
export function pasteKeys(clip: ClipData, cb: KeyClipboard, time: number, boneNames?: string[], available?: Set<string>): number {
  const eps = 0.5 / clip.fps;
  time = Math.max(0, time);
  let n = 0;
  for (const [name, chans] of Object.entries(cb.bones)) {
    if (boneNames && !boneNames.includes(name)) continue;
    if (available && !available.has(name)) continue;
    const t = (clip.tracks[name] = clip.tracks[name] || {});
    for (const [kind] of KINDS) {
      const v = chans[kind];
      if (!v) continue;
      setKey((t[kind] = t[kind] || { times: [], values: [] }), time, v, eps);
      n++;
    }
  }
  if (n && time > clip.duration) clip.duration = time;
  return n;
}

/** Sorted unique key times (seconds) for the given bones (all bones when omitted). */
export function keyTimes(clip: ClipData, boneNames?: string[]): number[] {
  const set = new Set<number>();
  for (const [name, t] of Object.entries(clip.tracks)) {
    if (boneNames && !boneNames.includes(name)) continue;
    for (const tr of [t.rotation, t.position, t.scale]) tr?.times.forEach((x) => set.add(Math.round(x * clip.fps) / clip.fps));
  }
  return [...set].sort((a, b) => a - b);
}

/**
 * Converts to a THREE.AnimationClip. Track names use bone UUIDs because Mixamo names contain ":",
 * which three's PropertyBinding treats as a separator.
 */
export function toThreeClip(clip: ClipData, nameToBone: Map<string, THREE.Object3D>): THREE.AnimationClip {
  const tracks: THREE.KeyframeTrack[] = [];
  for (const [name, t] of Object.entries(clip.tracks)) {
    const bone = nameToBone.get(name);
    if (!bone) continue;
    if (t.rotation?.times.length) tracks.push(new THREE.QuaternionKeyframeTrack(`${bone.uuid}.quaternion`, t.rotation.times, t.rotation.values));
    if (t.position?.times.length) tracks.push(new THREE.VectorKeyframeTrack(`${bone.uuid}.position`, t.position.times, t.position.values));
    if (t.scale?.times.length) tracks.push(new THREE.VectorKeyframeTrack(`${bone.uuid}.scale`, t.scale.times, t.scale.values));
  }
  return new THREE.AnimationClip(clip.name, clip.duration, tracks);
}

/** Converts an imported THREE.AnimationClip into ClipData; tracks are matched to bones by name or uuid. */
export function fromThreeClip(ac: THREE.AnimationClip, bones: THREE.Object3D[], fps = 30): ClipData {
  const clip = newClip(ac.name || "Clip", ac.duration || 1, fps);
  const byKey = new Map<string, THREE.Object3D>();
  for (const b of bones) {
    byKey.set(b.name, b);
    byKey.set(b.uuid, b);
    byKey.set(THREE.PropertyBinding.sanitizeNodeName(b.name), b);
  }
  for (const tr of ac.tracks) {
    const dot = tr.name.lastIndexOf(".");
    const node = tr.name.slice(0, dot), prop = tr.name.slice(dot + 1);
    const bone = byKey.get(node);
    if (!bone) continue;
    const t = (clip.tracks[bone.name] = clip.tracks[bone.name] || {});
    const data = { times: Array.from(tr.times), values: Array.from(tr.values) };
    if (prop === "quaternion") t.rotation = data;
    else if (prop === "position") t.position = data;
    else if (prop === "scale") t.scale = data;
  }
  return clip;
}

/** Samples a clip at `time` and writes the pose onto bones (used for scrubbing without a mixer). */
export function applyClipAt(clip: ClipData, time: number, nameToBone: Map<string, THREE.Object3D>) {
  const q0 = new THREE.Quaternion(), q1 = new THREE.Quaternion();
  for (const [name, t] of Object.entries(clip.tracks)) {
    const bone = nameToBone.get(name);
    if (!bone) continue;
    const sample = (tr: Track, stride: number): number[] => {
      const T = tr.times;
      if (time <= T[0]) return tr.values.slice(0, stride);
      if (time >= T[T.length - 1]) return tr.values.slice((T.length - 1) * stride, T.length * stride);
      let i = 0;
      while (T[i + 1] < time) i++;
      const f = (time - T[i]) / (T[i + 1] - T[i] || 1);
      const a = tr.values.slice(i * stride, i * stride + stride), b = tr.values.slice((i + 1) * stride, (i + 2) * stride);
      if (stride === 4) {
        q0.fromArray(a);
        q1.fromArray(b);
        return q0.slerp(q1, f).toArray() as number[];
      }
      return a.map((x, k) => x + (b[k] - x) * f);
    };
    if (t.rotation?.times.length) bone.quaternion.fromArray(sample(t.rotation, 4));
    if (t.position?.times.length) bone.position.fromArray(sample(t.position, 3));
    if (t.scale?.times.length) bone.scale.fromArray(sample(t.scale, 3));
  }
}
