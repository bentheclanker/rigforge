// Pure helpers for manual skeleton editing: X-mirror name pairing and transforms, and centring joints
// inside a mesh volume by ray casting (entry/exit midpoint). No editor state; unit-tested.
import * as THREE from "three";

/**
 * Name of the mirrored counterpart, or null. Handles Blender-style suffixes (.L/.R, _L/_R, -L/-R, .l/.r,
 * " L"/" R"), Left/Right words (mixamorig:LeftArm ↔ mixamorig:RightArm, left_arm ↔ right_arm) and
 * l_/r_ prefixes (l_hand ↔ r_hand).
 */
export function mirrorBoneName(name: string): string | null {
  const suf = name.match(/^(.*?)([._\- ])([LlRr])(\.\d+)?$/);
  if (suf) {
    const side = suf[3];
    const flip = side === "L" ? "R" : side === "R" ? "L" : side === "l" ? "r" : "l";
    return `${suf[1]}${suf[2]}${flip}${suf[4] || ""}`;
  }
  const pre = name.match(/^([LlRr])([._\-])(.*)$/);
  if (pre) {
    const side = pre[1];
    const flip = side === "L" ? "R" : side === "R" ? "L" : side === "l" ? "r" : "l";
    return `${flip}${pre[2]}${pre[3]}`;
  }
  const map: [RegExp, Record<string, string>][] = [
    [/Left|Right/, { Left: "Right", Right: "Left" }],
    [/LEFT|RIGHT/, { LEFT: "RIGHT", RIGHT: "LEFT" }],
    [/left|right/, { left: "right", right: "left" }],
  ];
  for (const [re, sw] of map) {
    const m = name.match(re);
    if (m) return name.slice(0, m.index!) + sw[m[0]] + name.slice(m.index! + m[0].length);
  }
  return null;
}

/** World-space reflection across the armature's local X = 0 plane: A · diag(-1,1,1) · A⁻¹. */
export function mirrorMatrixX(armatureWorld: THREE.Matrix4): THREE.Matrix4 {
  const S = new THREE.Matrix4().makeScale(-1, 1, 1);
  return armatureWorld.clone().multiply(S).multiply(armatureWorld.clone().invert());
}

/** The mirrored version of a world-space delta transform: M · d · M (M is its own inverse). */
export function mirrorDelta(d: THREE.Matrix4, M: THREE.Matrix4): THREE.Matrix4 {
  return M.clone().multiply(d).multiply(M);
}

/** Triangles of an n-gon mesh (fan triangulation) as a flat [ax,ay,az,bx,...] array in world space. */
export function trianglesFrom(positions: ArrayLike<number>, faces: number[][]): Float32Array {
  let n = 0;
  for (const f of faces) n += Math.max(0, f.length - 2);
  const out = new Float32Array(n * 9);
  let o = 0;
  for (const f of faces) {
    for (let i = 1; i + 1 < f.length; i++) {
      for (const v of [f[0], f[i], f[i + 1]]) {
        out[o++] = positions[v * 3];
        out[o++] = positions[v * 3 + 1];
        out[o++] = positions[v * 3 + 2];
      }
    }
  }
  return out;
}

/** Parameters t (sorted, both signs) where the line origin + t·dir crosses any triangle (double-sided). */
export function lineHits(tris: Float32Array, origin: THREE.Vector3, dir: THREE.Vector3): number[] {
  const out: number[] = [];
  const ox = origin.x, oy = origin.y, oz = origin.z, dx = dir.x, dy = dir.y, dz = dir.z;
  for (let i = 0; i < tris.length; i += 9) {
    const ax = tris[i], ay = tris[i + 1], az = tris[i + 2];
    const e1x = tris[i + 3] - ax, e1y = tris[i + 4] - ay, e1z = tris[i + 5] - az;
    const e2x = tris[i + 6] - ax, e2y = tris[i + 7] - ay, e2z = tris[i + 8] - az;
    const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (Math.abs(det) < 1e-12) continue;
    const inv = 1 / det;
    const tx = ox - ax, ty = oy - ay, tz = oz - az;
    const u = (tx * px + ty * py + tz * pz) * inv;
    if (u < -1e-9 || u > 1 + 1e-9) continue;
    const qx = ty * e1z - tz * e1y, qy = tz * e1x - tx * e1z, qz = tx * e1y - ty * e1x;
    const v = (dx * qx + dy * qy + dz * qz) * inv;
    if (v < -1e-9 || u + v > 1 + 1e-9) continue;
    out.push((e2x * qx + e2y * qy + e2z * qz) * inv);
  }
  out.sort((a, b) => a - b);
  // Merge duplicates from shared edges.
  return out.filter((t, i) => i === 0 || Math.abs(t - out[i - 1]) > 1e-7);
}

/**
 * Moves p to the midpoint of the mesh surfaces around it along `dir` (nearest entry behind, nearest exit
 * ahead). If p is outside the mesh, uses the nearest wall pair the line crosses (so a joint dragged just
 * outside the skin snaps back in). Returns null when the line misses the mesh.
 */
export function centreAlong(tris: Float32Array, p: THREE.Vector3, dir: THREE.Vector3): THREE.Vector3 | null {
  const d = dir.clone().normalize();
  const ts = lineHits(tris, p, d);
  if (ts.length < 2) return null;
  const before = ts.filter((t) => t <= 0), after = ts.filter((t) => t > 0);
  let a: number, b: number;
  if (before.length % 2 === 1 && after.length) {
    // Inside: odd number of crossings behind.
    a = before[before.length - 1];
    b = after[0];
  } else {
    // Outside: take the closest consecutive pair of crossings (an entry/exit span).
    let best = Infinity;
    a = b = 0;
    for (let i = 0; i + 1 < ts.length; i += 2) {
      const dist = Math.min(Math.abs(ts[i]), Math.abs(ts[i + 1]), ts[i] < 0 && ts[i + 1] > 0 ? 0 : Infinity);
      if (dist < best) { best = dist; a = ts[i]; b = ts[i + 1]; }
    }
    if (!isFinite(best)) return null;
  }
  return p.clone().addScaledVector(d, (a + b) / 2);
}

/** Two unit vectors perpendicular to `axis` (and to each other). */
export function perpendiculars(axis: THREE.Vector3): [THREE.Vector3, THREE.Vector3] {
  const a = axis.clone().normalize();
  const ref = Math.abs(a.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
  const u = new THREE.Vector3().crossVectors(a, ref).normalize();
  const v = new THREE.Vector3().crossVectors(a, u).normalize();
  return [u, v];
}

/** Centres a joint in the mesh cross-section perpendicular to its bone (two passes over both normals). */
export function centreJoint(tris: Float32Array, p: THREE.Vector3, boneDir: THREE.Vector3): THREE.Vector3 {
  const dirs = perpendiculars(boneDir.lengthSq() > 1e-12 ? boneDir : new THREE.Vector3(0, 1, 0));
  let q = p.clone();
  for (let pass = 0; pass < 2; pass++) for (const d of dirs) q = centreAlong(tris, q, d) || q;
  return q;
}
