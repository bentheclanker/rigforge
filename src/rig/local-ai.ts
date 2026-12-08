// Local AI rigger, renderer side: proxy mesh for inference, aligning the model's output frame back onto the
// mesh, weight transfer from the proxy to the full mesh, optional Mixamo naming for humanoids and
// geometric finger bones. Pure functions (unit-tested).
import * as THREE from "three";
import { MeshoptSimplifier } from "meshoptimizer";
import type { BoneDef } from "./humanoid";
import { MIXAMO_PREFIX } from "./humanoid";
import type { LocalRigResult } from "../../shared/local-rig-types";

export type Vec3 = [number, number, number];

// ---------------------------------------------------------------- proxy
/** Decimates a triangle mesh to about `targetTris` for inference (no-op when already small). */
export async function buildProxy(positions: Float32Array, tris: Uint32Array, targetTris: number): Promise<{ positions: Float32Array; faces: Uint32Array; decimated: boolean }> {
  let idx = tris;
  let decimated = false;
  if (tris.length / 3 > targetTris) {
    await MeshoptSimplifier.ready;
    const [out] = MeshoptSimplifier.simplify(tris, positions, 3, Math.max(3, Math.floor(targetTris) * 3), 0.5, []);
    idx = out;
    decimated = true;
    // meshopt stops early on very constrained meshes; fall back to sloppy simplification.
    if (idx.length / 3 > targetTris * 1.5 && (MeshoptSimplifier as any).simplifySloppy) {
      idx = (MeshoptSimplifier as any).simplifySloppy(tris, positions, 3, null, Math.floor(targetTris) * 3, 0.5)[0];
    }
  }
  // Compact unused vertices.
  const remap = new Int32Array(positions.length / 3).fill(-1);
  const pos: number[] = [];
  const faces = new Uint32Array(idx.length);
  for (let i = 0; i < idx.length; i++) {
    const v = idx[i];
    if (remap[v] < 0) {
      remap[v] = pos.length / 3;
      pos.push(positions[v * 3], positions[v * 3 + 1], positions[v * 3 + 2]);
    }
    faces[i] = remap[v];
  }
  return { positions: new Float32Array(pos), faces, decimated };
}

// ---------------------------------------------------------------- spatial grid (nearest neighbours)
export class PointGrid {
  private cells = new Map<string, number[]>();
  private cell: number;
  private min: Vec3;
  constructor(private pts: ArrayLike<number>, cellsPerAxis = 32) {
    let lo: Vec3 = [Infinity, Infinity, Infinity], hi: Vec3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < pts.length; i += 3) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], pts[i + k]); hi[k] = Math.max(hi[k], pts[i + k]); }
    if (!Number.isFinite(lo[0])) lo = hi = [0, 0, 0];
    this.min = lo;
    this.cell = Math.max(1e-6, Math.max(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / cellsPerAxis);
    for (let i = 0; i < pts.length / 3; i++) {
      const key = this.key(pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2]);
      let c = this.cells.get(key);
      if (!c) this.cells.set(key, (c = []));
      c.push(i);
    }
  }
  private ijk(x: number, y: number, z: number): Vec3 {
    return [Math.floor((x - this.min[0]) / this.cell), Math.floor((y - this.min[1]) / this.cell), Math.floor((z - this.min[2]) / this.cell)];
  }
  private key(x: number, y: number, z: number) {
    const [i, j, k] = this.ijk(x, y, z);
    return `${i},${j},${k}`;
  }
  /** k nearest points: [index, distance²][] (searches growing shells until k found and the shell can't beat them). */
  nearest(x: number, y: number, z: number, k: number): [number, number][] {
    const [ci, cj, ck] = this.ijk(x, y, z);
    const best: [number, number][] = [];
    const total = this.pts.length / 3;
    for (let r = 0; r < 4096; r++) {
      for (let i = ci - r; i <= ci + r; i++) for (let j = cj - r; j <= cj + r; j++) for (let kk = ck - r; kk <= ck + r; kk++) {
        if (Math.max(Math.abs(i - ci), Math.abs(j - cj), Math.abs(kk - ck)) !== r) continue;
        const c = this.cells.get(`${i},${j},${kk}`);
        if (!c) continue;
        for (const p of c) {
          const dx = this.pts[p * 3] - x, dy = this.pts[p * 3 + 1] - y, dz = this.pts[p * 3 + 2] - z;
          best.push([p, dx * dx + dy * dy + dz * dz]);
        }
      }
      if (best.length >= Math.min(k, total)) {
        best.sort((a, b) => a[1] - b[1]);
        best.length = Math.min(best.length, Math.max(k, 1));
        const reach = r * this.cell;
        if (best.length >= Math.min(k, total) && best[best.length - 1][1] <= reach * reach) return best;
        if (best.length === total) return best;
      }
    }
    return best.sort((a, b) => a[1] - b[1]).slice(0, k);
  }
}

// ---------------------------------------------------------------- frame alignment
/** The 24 proper axis-aligned rotations as 3×3 row-major matrices. */
export function axisRotations(): number[][] {
  const out: number[][] = [];
  const perms = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  for (const p of perms) for (let s = 0; s < 8; s++) {
    const m = new Array(9).fill(0);
    for (let r = 0; r < 3; r++) m[r * 3 + p[r]] = s & (1 << r) ? -1 : 1;
    const det = m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
    if (det > 0) out.push(m);
  }
  return out;
}

export interface Alignment { rot: number[]; scale: number; offset: Vec3; error: number; apply(p: ArrayLike<number>, o?: number): Vec3 }

function bbox(p: ArrayLike<number>) {
  const lo: Vec3 = [Infinity, Infinity, Infinity], hi: Vec3 = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) for (let k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], p[i + k]); hi[k] = Math.max(hi[k], p[i + k]); }
  return { lo, hi, size: [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]] as Vec3, centre: [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2] as Vec3 };
}
function sampleIdx(n: number, max: number) {
  const step = Math.max(1, Math.floor(n / max));
  const out: number[] = [];
  for (let i = 0; i < n; i += step) out.push(i);
  return out;
}

/**
 * Finds the similarity transform (axis rotation + uniform scale + offset) that maps the model's vertices onto the
 * proxy we sent. Models normalise and may switch to Z-up (Blender), so we test all 24 axis rotations and keep the
 * one with the smallest symmetric nearest-point error.
 */
export function alignToProxy(modelVerts: ArrayLike<number>, proxy: ArrayLike<number>): Alignment {
  const pb = bbox(proxy);
  const diag = Math.hypot(...pb.size) || 1;
  const grid = new PointGrid(proxy, 24);
  const mIdx = sampleIdx(modelVerts.length / 3, 500);
  const mb = bbox(modelVerts);
  let best: Alignment | null = null;
  for (const rot of axisRotations()) {
    const rp = new Float32Array(mIdx.length * 3);
    mIdx.forEach((v, i) => {
      const x = modelVerts[v * 3], y = modelVerts[v * 3 + 1], z = modelVerts[v * 3 + 2];
      rp[i * 3] = rot[0] * x + rot[1] * y + rot[2] * z;
      rp[i * 3 + 1] = rot[3] * x + rot[4] * y + rot[5] * z;
      rp[i * 3 + 2] = rot[6] * x + rot[7] * y + rot[8] * z;
    });
    const rb = { size: [0, 1, 2].map((r) => Math.abs(rot[r * 3]) * mb.size[0] + Math.abs(rot[r * 3 + 1]) * mb.size[1] + Math.abs(rot[r * 3 + 2]) * mb.size[2]) as Vec3, centre: [0, 1, 2].map((r) => rot[r * 3] * mb.centre[0] + rot[r * 3 + 1] * mb.centre[1] + rot[r * 3 + 2] * mb.centre[2]) as Vec3 };
    const ratios = [0, 1, 2].filter((k) => rb.size[k] > 1e-9 && pb.size[k] > 1e-9).map((k) => pb.size[k] / rb.size[k]);
    if (!ratios.length) continue;
    const scale = ratios.reduce((a, b) => a + b, 0) / ratios.length;
    const spread = Math.max(...ratios) / Math.min(...ratios);
    if (spread > 1.6) continue; // proportions don't match this orientation
    const offset: Vec3 = [pb.centre[0] - rb.centre[0] * scale, pb.centre[1] - rb.centre[1] * scale, pb.centre[2] - rb.centre[2] * scale];
    let err = 0;
    for (let i = 0; i < mIdx.length; i++) {
      const [[, d2]] = grid.nearest(rp[i * 3] * scale + offset[0], rp[i * 3 + 1] * scale + offset[1], rp[i * 3 + 2] * scale + offset[2], 1);
      err += Math.sqrt(d2);
    }
    // reverse direction (proxy → model) on a small sample keeps symmetric shapes honest
    const mg = new PointGrid(Array.from(rp, (v, i) => v * scale + offset[i % 3]), 24);
    const pIdx = sampleIdx(proxy.length / 3, 300);
    for (const v of pIdx) err += Math.sqrt(mg.nearest(proxy[v * 3], proxy[v * 3 + 1], proxy[v * 3 + 2], 1)[0][1]);
    const error = err / (mIdx.length + pIdx.length) / diag;
    if (!best || error < best.error - 1e-9) {
      const r = rot, s = scale, o = offset;
      best = { rot, scale, offset, error, apply: (p, off = 0) => {
        const x = p[off], y = p[off + 1], z = p[off + 2];
        return [(r[0] * x + r[1] * y + r[2] * z) * s + o[0], (r[3] * x + r[4] * y + r[5] * z) * s + o[1], (r[6] * x + r[7] * y + r[8] * z) * s + o[2]];
      } };
    }
  }
  if (!best) throw new Error("Couldn't align the rig with the mesh (the model returned a mesh of different proportions).");
  return best;
}

// ---------------------------------------------------------------- result → bones
const v3 = (a: ArrayLike<number>) => new THREE.Vector3(a[0], a[1], a[2]);

/** Converts the bridge result into BoneDefs in world space (parents first, unique names, non-zero lengths). */
export function resultToBoneDefs(res: LocalRigResult, align: Alignment): BoneDef[] {
  return resultToBones(res, align).defs;
}

/** Like resultToBoneDefs, plus the bone name for each joint index (for mapping skin indices). */
export function resultToBones(res: LocalRigResult, align: Alignment): { defs: BoneDef[]; jointNames: string[] } {
  const n = res.joints.length;
  if (!n) throw new Error("The model returned no joints.");
  const used = new Set<string>();
  const names = res.joints.map((j, i) => {
    let base = (j.name || `bone_${i}`).replace(/[^\w.:-]+/g, "_").slice(0, 60) || `bone_${i}`;
    let name = base, k = 1;
    while (used.has(name)) name = `${base}.${String(k++).padStart(3, "0")}`;
    used.add(name);
    return name;
  });
  // Topological order (parents before children); break cycles by making the joint a root.
  const order: number[] = [];
  const state = new Uint8Array(n);
  const visit = (i: number) => {
    if (state[i] === 2) return;
    state[i] = 1;
    const p = res.joints[i].parent;
    if (p === null || p === undefined || p < 0 || p >= n || p === i || state[p] === 1) res.joints[i].parent = null;
    else visit(p);
    state[i] = 2;
    order.push(i);
  };
  for (let i = 0; i < n; i++) visit(i);
  const heads = res.joints.map((j) => v3(align.apply(j.head)));
  let size = 0;
  for (const h of heads) size = Math.max(size, h.length());
  const minLen = Math.max(1e-4, align.scale * 0.002, size * 0.002);
  const defs = order.map((i) => {
    const j = res.joints[i];
    const head = heads[i];
    let tail = v3(align.apply(j.tail));
    if (tail.distanceTo(head) < minLen) {
      const kids = res.joints.map((c, ci) => (c.parent === i ? ci : -1)).filter((ci) => ci >= 0);
      tail = kids.length ? heads[kids[0]].clone() : head.clone().add(new THREE.Vector3(0, minLen * 10, 0));
      if (tail.distanceTo(head) < minLen) tail = head.clone().add(new THREE.Vector3(0, minLen * 10, 0));
    }
    return { name: names[i], parent: j.parent === null ? null : names[j.parent], head, tail, deform: true };
  });
  return { defs, jointNames: names };
}

// ---------------------------------------------------------------- weights
/**
 * Transfers sparse skin weights from the points the model ran on to the full mesh: inverse-distance blend of the
 * k nearest source points, top 4 influences, normalised. Returns RigForge vertex groups (bone name → weights).
 */
export function transferWeights(target: ArrayLike<number>, source: ArrayLike<number>, index: number[][], weight: number[][], boneNames: string[], k = 4): Record<string, number[]> {
  const nT = target.length / 3;
  const groups: Record<string, number[]> = {};
  for (const b of boneNames) groups[b] = new Array(nT).fill(0);
  const grid = new PointGrid(source, 40);
  const acc = new Map<number, number>();
  for (let v = 0; v < nT; v++) {
    acc.clear();
    const nn = grid.nearest(target[v * 3], target[v * 3 + 1], target[v * 3 + 2], k);
    let wsum = 0;
    for (const [s, d2] of nn) {
      const w = 1 / (Math.sqrt(d2) + 1e-6);
      wsum += w;
      const idx = index[s] || [], wt = weight[s] || [];
      for (let q = 0; q < idx.length; q++) acc.set(idx[q], (acc.get(idx[q]) || 0) + w * (wt[q] || 0));
    }
    const top = [...acc.entries()].filter(([b]) => b >= 0 && b < boneNames.length).sort((a, b) => b[1] - a[1]).slice(0, 4);
    const tot = top.reduce((a, [, w]) => a + w, 0) || wsum || 1;
    for (const [b, w] of top) groups[boneNames[b]][v] = w / tot;
  }
  for (const b of boneNames) if (!groups[b].some((w) => w > 0)) delete groups[b];
  return groups;
}

// ---------------------------------------------------------------- Mixamo naming
export interface MixamoMapping { ok: boolean; reason?: string; map: Map<string, string>; fingers: { left: boolean; right: boolean } }

interface Node { def: BoneDef; kids: Node[]; parent: Node | null }

function tree(defs: BoneDef[]) {
  const by = new Map<string, Node>();
  for (const d of defs) by.set(d.name, { def: d, kids: [], parent: null });
  const roots: Node[] = [];
  for (const d of defs) {
    const n = by.get(d.name)!;
    const p = d.parent ? by.get(d.parent) : undefined;
    if (p) { n.parent = p; p.kids.push(n); } else roots.push(n);
  }
  return { by, roots };
}
const leafPath = (n: Node): Node[] => {
  // longest chain (by joint count, then length) from n down to a leaf
  let best: Node[] = [n];
  for (const k of n.kids) {
    const p = [n, ...leafPath(k)];
    if (p.length > best.length) best = p;
  }
  return best;
};
const lowest = (n: Node): number => Math.min(n.def.head.y, n.def.tail.y, ...n.kids.map(lowest));
const highest = (n: Node): number => Math.max(n.def.head.y, n.def.tail.y, ...n.kids.map(highest));

/**
 * Maps a free-form skeleton to Mixamo names when it looks humanoid (hips with two legs and a spine; a chest with
 * two arms; a head). Character faces +Z, so "Left" is +X (same as RigForge's humanoid template).
 */
export function mapToMixamo(defs: BoneDef[]): MixamoMapping {
  const map = new Map<string, string>();
  const fail = (reason: string): MixamoMapping => ({ ok: false, reason, map: new Map(), fingers: { left: false, right: false } });
  if (defs.length < 12) return fail("Too few bones for a humanoid.");
  const { by } = tree(defs);
  let minY = Infinity, maxY = -Infinity;
  for (const d of defs) { minY = Math.min(minY, d.head.y, d.tail.y); maxY = Math.max(maxY, d.head.y, d.tail.y); }
  const H = maxY - minY || 1;
  // Hips: a joint with ≥ 2 child branches reaching near the floor and ≥ 1 reaching near the top.
  let hips: Node | null = null, legs: Node[] = [], up: Node | null = null;
  for (const n of by.values()) {
    const hy = n.def.head.y;
    if (hy < minY + 0.3 * H || hy > minY + 0.75 * H) continue;
    let down = n.kids.filter((k) => lowest(k) < minY + 0.15 * H && highest(k) <= hy + 0.1 * H);
    const upward = n.kids.filter((k) => highest(k) > minY + 0.8 * H);
    if (down.length === 1) {
      // Pelvis segment between the hips joint and the leg split (common in free-form skeletons).
      let m = down[0];
      while (m.kids.length === 1 && m.def.head.y > hy - 0.15 * H) m = m.kids[0];
      const split = m.kids.filter((k) => lowest(k) < minY + 0.15 * H);
      if (split.length >= 2 && m.def.head.y > hy - 0.15 * H) down = split;
    }
    if (down.length >= 2 && upward.length >= 1) {
      if (!hips || Math.abs(hy - (minY + 0.5 * H)) < Math.abs(hips.def.head.y - (minY + 0.5 * H))) {
        hips = n;
        legs = down.sort((a, b) => Math.abs(b.def.head.x - n.def.head.x) - Math.abs(a.def.head.x - n.def.head.x)).slice(0, 2);
        up = upward.sort((a, b) => highest(b) - highest(a))[0];
      }
    }
  }
  if (!hips || legs.length < 2 || !up) return fail("No hips with two legs and a spine (not a biped?).");
  const P = (s: string) => MIXAMO_PREFIX + s;
  map.set(hips.def.name, P("Hips"));
  const cx = hips.def.head.x;
  const sideOf = (n: Node) => (leafPath(n).reduce((a, x) => a + x.def.head.x, 0) / leafPath(n).length > cx ? "Left" : "Right");
  const [l0, l1] = legs;
  if (sideOf(l0) === sideOf(l1)) return fail("Both legs are on the same side.");
  for (const leg of legs) {
    const side = sideOf(leg);
    const chain = leafPath(leg);
    const top = chain[0].def.head, bottom = Math.min(...chain.map((c) => c.def.head.y));
    map.set(chain[0].def.name, P(`${side}UpLeg`));
    const kneeY = (top.y + bottom) / 2;
    const footIdx = chain.findIndex((c, i) => i > 0 && c.def.head.y < bottom + 0.12 * (top.y - bottom));
    const fi = footIdx > 0 ? footIdx : chain.length - 1;
    let ki = 1, kd = Infinity;
    for (let i = 1; i < fi; i++) { const d = Math.abs(chain[i].def.head.y - kneeY); if (d < kd) { kd = d; ki = i; } }
    if (ki < fi) map.set(chain[ki].def.name, P(`${side}Leg`));
    map.set(chain[fi].def.name, P(`${side}Foot`));
    if (fi + 1 < chain.length) map.set(chain[fi + 1].def.name, P(`${side}ToeBase`));
  }
  // Upper body: the head is the highest leaf above the hips; hands are the most lateral leaves on each side.
  const leaves = (n: Node): Node[] => (n.kids.length ? n.kids.flatMap(leaves) : [n]);
  const pathTo = (from: Node, to: Node): Node[] => { const p: Node[] = []; for (let x: Node | null = to; x && x !== from.parent; x = x.parent) { p.unshift(x); if (x === from) break; } return p; };
  const upLeaves = leaves(up);
  const headTip = upLeaves.reduce((a, b) => (Math.max(b.def.head.y, b.def.tail.y) > Math.max(a.def.head.y, a.def.tail.y) ? b : a));
  const spinePath = pathTo(up, headTip); // up … headTip
  const onSpine = new Set(spinePath);
  const lat = (n: Node) => n.def.tail.x - cx;
  const armTip = (sgn: number) => upLeaves.filter((l) => !onSpine.has(l) && sgn * lat(l) > 0.15 * H).sort((x, y) => sgn * lat(y) - sgn * lat(x))[0];
  const tips = { Left: armTip(1), Right: armTip(-1) };
  if (!tips.Left || !tips.Right) return fail("No chest with two arms.");
  const junction = (tip: Node) => { let x: Node | null = tip; while (x && !onSpine.has(x)) x = x.parent; return x; };
  const jL = junction(tips.Left), jR = junction(tips.Right);
  if (!jL || !jR) return fail("Arms are not attached to the spine.");
  const chestIdx = Math.max(spinePath.indexOf(jL), spinePath.indexOf(jR));
  const chest = spinePath[chestIdx];
  const sp = spinePath.slice(0, chestIdx + 1);
  if (sp.length === 1) map.set(sp[0].def.name, P("Spine2"));
  else if (sp.length === 2) { map.set(sp[0].def.name, P("Spine")); map.set(sp[1].def.name, P("Spine2")); }
  else { map.set(sp[0].def.name, P("Spine")); map.set(sp[Math.floor(sp.length / 2)].def.name, P("Spine1")); map.set(sp[sp.length - 1].def.name, P("Spine2")); }
  const hc = spinePath.slice(chestIdx + 1);
  const topY = Math.max(headTip.def.head.y, headTip.def.tail.y);
  if (!hc.length || topY < chest.def.head.y + 0.05 * H) return fail("No head above the chest.");
  if (hc.length === 1) map.set(hc[0].def.name, P("Head"));
  else {
    map.set(hc[0].def.name, P("Neck"));
    const thr = chest.def.head.y + 0.5 * (topY - chest.def.head.y);
    const found = hc.findIndex((x, i) => i > 0 && x.def.head.y >= thr);
    const headIdx = hc.length <= 3 ? 1 : found > 0 ? found : hc.length - 1;
    map.set(hc[headIdx].def.name, P("Head"));
    if (headIdx < hc.length - 1) map.set(hc[hc.length - 1].def.name, P("HeadTop_End"));
  }
  // Arms and fingers.
  const fingers = { left: false, right: false };
  for (const side of ["Left", "Right"] as const) {
    const tip = tips[side];
    const j = side === "Left" ? jL : jR;
    const full = pathTo(j, tip).slice(1); // after the junction
    // A hand with fingers: first joint (≥ 3rd in the chain) with ≥ 4 branches of ≥ 2 joints.
    let fi = full.findIndex((x, i) => i >= 2 && x.kids.filter((k) => leafPath(k).length >= 2).length >= 4);
    const chain = fi >= 0 ? full.slice(0, fi + 1) : full;
    if (chain.length < 3) return fail(`${side} arm is too short.`);
    const blen = (n: Node) => n.def.head.distanceTo(n.def.tail);
    const hasShoulder = chain.length >= 4 && (Math.abs(chain[0].def.head.x - cx) < 0.075 * H || blen(chain[0]) < 0.6 * blen(chain[1]));
    if (hasShoulder) map.set(chain[0].def.name, P(`${side}Shoulder`));
    const ai = hasShoulder ? 1 : 0;
    const armJ = chain[ai];
    map.set(armJ.def.name, P(`${side}Arm`));
    const cum: number[] = [0];
    for (let i = ai + 1; i < chain.length; i++) cum.push(cum[cum.length - 1] + chain[i].def.head.distanceTo(chain[i - 1].def.head));
    let hand: Node;
    if (fi >= 0) hand = chain[chain.length - 1];
    else {
      const total = cum[cum.length - 1] + blen(chain[chain.length - 1]);
      let best = chain.length - 1, bd = Infinity;
      for (let i = ai + 2; i < chain.length; i++) { const d = Math.abs(cum[i - ai] / total - 0.8); if (d < bd) { bd = d; best = i; } }
      hand = chain[best];
    }
    const hiI = chain.indexOf(hand);
    const handDist = cum[hiI - ai];
    let ei = ai + 1, ed = Infinity;
    for (let i = ai + 1; i < hiI; i++) { const d = Math.abs(cum[i - ai] / handDist - 0.5); if (d < ed) { ed = d; ei = i; } }
    if (ei >= hiI) return fail(`${side} arm has no elbow.`);
    map.set(chain[ei].def.name, P(`${side}ForeArm`));
    map.set(hand.def.name, P(`${side}Hand`));
    if (fi >= 0) {
      const branches = hand.kids.filter((k) => leafPath(k).length >= 2);
      const w = hand.def.head, armDir = w.clone().sub(armJ.def.head).normalize();
      const sorted = [...branches].sort((x, y) => x.def.head.clone().sub(w).dot(armDir) - y.def.head.clone().sub(w).dot(armDir));
      const thumb = sorted[0];
      const rest = branches.filter((b) => b !== thumb);
      const across = rest[0].def.head.clone().sub(thumb.def.head);
      across.sub(armDir.clone().multiplyScalar(across.dot(armDir))).normalize();
      rest.sort((x, y) => x.def.head.clone().sub(thumb.def.head).dot(across) - y.def.head.clone().sub(thumb.def.head).dot(across));
      const fnames = ["Index", "Middle", "Ring", "Pinky"];
      const name = (b: Node, f: string) => leafPath(b).slice(0, 4).forEach((x, i) => map.set(x.def.name, P(`${side}Hand${f}${i + 1}`)));
      name(thumb, "Thumb");
      rest.slice(0, 4).forEach((b, i) => name(b, fnames[i]));
      fingers[side === "Left" ? "left" : "right"] = true;
    }
  }
  return { ok: true, map, fingers };
}

/** Applies a name map to defs (names + parents). */
export function renameDefs(defs: BoneDef[], map: Map<string, string>): BoneDef[] {
  const n = (s: string | null) => (s === null ? null : map.get(s) ?? s);
  return defs.map((d) => ({ ...d, name: n(d.name)!, parent: n(d.parent) }));
}

// ---------------------------------------------------------------- geometric finger bones
/**
 * Adds Mixamo finger chains under a hand bone from the mesh shape: finds up to five fingertips among the
 * vertices beyond the wrist (farthest-point picks), takes the one at the widest angle from the forearm as the
 * thumb, orders the rest across the palm and builds 3-joint chains (+ end). Returns the new defs.
 */
export function fingerBonesFromMesh(defs: BoneDef[], positions: ArrayLike<number>, side: "Left" | "Right"): BoneDef[] {
  const P = (s: string) => MIXAMO_PREFIX + s;
  const hand = defs.find((d) => d.name === P(`${side}Hand`));
  const fore = defs.find((d) => d.name === P(`${side}ForeArm`));
  if (!hand || !fore) return [];
  const w = hand.head, armDir = hand.head.clone().sub(fore.head).normalize();
  const foreLen = hand.head.distanceTo(fore.head) || 0.25;
  const R = foreLen * 0.95;
  const pts: THREE.Vector3[] = [];
  const v = new THREE.Vector3();
  for (let i = 0; i < positions.length; i += 3) {
    v.set(positions[i], positions[i + 1], positions[i + 2]);
    const d = v.clone().sub(w);
    if (d.length() < R && d.dot(armDir) > foreLen * 0.04) pts.push(v.clone());
  }
  if (pts.length < 20) return [];
  const dist = (p: THREE.Vector3) => p.distanceTo(w);
  const maxD = Math.max(...pts.map(dist));
  const tips: THREE.Vector3[] = [];
  for (const p of [...pts].sort((a, b) => dist(b) - dist(a))) {
    if (dist(p) < 0.45 * maxD || tips.length >= 5) break;
    if (tips.every((t) => t.distanceTo(p) > 0.2 * maxD)) tips.push(p);
  }
  if (tips.length < 3) return [];
  const angle = (t: THREE.Vector3) => t.clone().sub(w).normalize().angleTo(armDir);
  tips.sort((a, b) => angle(b) - angle(a));
  const thumb = tips.length >= 5 || angle(tips[0]) > 0.6 ? tips.shift()! : null;
  const ref = thumb ?? tips[0];
  const across = tips[tips.length - 1].clone().sub(ref);
  across.sub(armDir.clone().multiplyScalar(across.dot(armDir))).normalize();
  tips.sort((a, b) => a.clone().sub(ref).dot(across) - b.clone().sub(ref).dot(across));
  const out: BoneDef[] = [];
  const chain = (f: string, tip: THREE.Vector3, stops: number[]) => {
    const pts3 = stops.map((s) => w.clone().lerp(tip, s));
    for (let i = 0; i < 3; i++) out.push({ name: P(`${side}Hand${f}${i + 1}`), parent: i ? P(`${side}Hand${f}${i}`) : hand.name, head: pts3[i], tail: pts3[i + 1], deform: true });
    out.push({ name: P(`${side}Hand${f}4`), parent: P(`${side}Hand${f}3`), head: pts3[3], tail: pts3[3].clone().add(tip.clone().sub(w).normalize().multiplyScalar(0.02 * foreLen)), deform: false });
  };
  if (thumb) chain("Thumb", thumb, [0.22, 0.5, 0.75, 0.95]);
  const names = tips.length >= 4 ? ["Index", "Middle", "Ring", "Pinky"] : ["Index", "Middle", "Ring"];
  tips.slice(0, 4).forEach((t, i) => chain(names[i], t, [0.48, 0.68, 0.84, 0.96]));
  return out;
}

/** Fan-triangulates RigForge faces (quads/ngons) into an index buffer. */
export function triangulateFaces(faces: { v: number[] }[]): Uint32Array {
  const out: number[] = [];
  for (const f of faces) for (let i = 1; i + 1 < f.v.length; i++) out.push(f.v[0], f.v[i], f.v[i + 1]);
  return new Uint32Array(out);
}
