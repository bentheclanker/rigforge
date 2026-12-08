import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { mirrorBoneName, mirrorMatrixX, mirrorDelta, trianglesFrom, lineHits, centreAlong, centreJoint, perpendiculars } from "../src/rig/skeleton-tools";
import { Editor, mergeWeights } from "../src/editor/editor";
import type { ArmatureObject, MeshObject } from "../src/core/scene";

/** Axis-aligned box mesh (quads) from min to max. */
function boxTris(min: [number, number, number], max: [number, number, number]) {
  const [x0, y0, z0] = min, [x1, y1, z1] = max;
  const p = [x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0, x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1];
  const f = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [2, 3, 7, 6], [1, 2, 6, 5], [0, 4, 7, 3]];
  return trianglesFrom(p, f);
}
const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);

describe("X-mirror naming", () => {
  it.each([
    ["mixamorig:LeftArm", "mixamorig:RightArm"], ["mixamorig:RightHandIndex1", "mixamorig:LeftHandIndex1"],
    ["upper_arm.L", "upper_arm.R"], ["hand.r", "hand.l"], ["thigh_L", "thigh_R"], ["foot-R", "foot-L"], ["arm.L.001", "arm.R.001"],
    ["L_hand", "R_hand"], ["left_eye", "right_eye"], ["Spine", null], ["Hips", null], ["Head", null],
  ])("%s ↔ %s", (a, b) => expect(mirrorBoneName(a)).toBe(b));
  it("is an involution", () => {
    for (const n of ["mixamorig:LeftFoot", "shin.L", "R_toe", "leftHand"]) expect(mirrorBoneName(mirrorBoneName(n)!)).toBe(n);
  });
});

describe("mirror transforms", () => {
  it("reflects across the armature's local X even when the armature is moved and rotated", () => {
    const A = new THREE.Matrix4().compose(V(5, 0, 2), new THREE.Quaternion().setFromAxisAngle(V(0, 1, 0), Math.PI / 2), V(1, 1, 1));
    const M = mirrorMatrixX(A);
    const local = V(0.3, 1, 0.2);
    const w = local.clone().applyMatrix4(A);
    const mirrored = w.clone().applyMatrix4(M).applyMatrix4(A.clone().invert());
    expect(mirrored.x).toBeCloseTo(-0.3);
    expect(mirrored.y).toBeCloseTo(1);
    expect(mirrored.z).toBeCloseTo(0.2);
  });
  it("mirrors a world delta: +X move becomes −X, rotations flip handedness", () => {
    const M = mirrorMatrixX(new THREE.Matrix4());
    const d = new THREE.Matrix4().makeTranslation(0.5, 0.1, 0);
    expect(V(1, 0, 0).applyMatrix4(mirrorDelta(d, M)).toArray().map((v) => +v.toFixed(6))).toEqual([0.5, 0.1, 0]);
    expect(V(-1, 0, 0).applyMatrix4(mirrorDelta(d, M)).toArray().map((v) => +v.toFixed(6))).toEqual([-1.5, 0.1, 0]);
    const r = new THREE.Matrix4().makeRotationZ(0.4);
    const rm = mirrorDelta(r, M);
    const p = V(1, 0, 0).applyMatrix4(r), q = V(-1, 0, 0).applyMatrix4(rm);
    expect(q.x).toBeCloseTo(-p.x);
    expect(q.y).toBeCloseTo(p.y);
  });
});

describe("ray casting and joint centring", () => {
  const tris = boxTris([-0.2, 0, -0.1], [0.2, 2, 0.3]); // centre x 0, z 0.1
  it("finds both walls along a line (double-sided, shared edges merged)", () => {
    expect(lineHits(tris, V(0, 1, 0.1), V(1, 0, 0)).map((t) => +t.toFixed(6))).toEqual([-0.2, 0.2]);
    expect(lineHits(tris, V(0.2, 1, 0.3), V(1, 0, 0)).length).toBeGreaterThanOrEqual(1); // grazing an edge doesn't crash
  });
  it("centres along an axis from inside and from just outside; null when missing", () => {
    expect(centreAlong(tris, V(0.15, 1, 0.1), V(1, 0, 0))!.x).toBeCloseTo(0);
    expect(centreAlong(tris, V(0.5, 1, 0.1), V(-1, 0, 0))!.x).toBeCloseTo(0);
    expect(centreAlong(tris, V(0, 1, 5), V(1, 0, 0))).toBeNull();
  });
  it("centres a joint in the cross-section perpendicular to its bone", () => {
    const q = centreJoint(tris, V(0.12, 0.7, 0.25), V(0, 1, 0));
    expect(q.x).toBeCloseTo(0);
    expect(q.y).toBeCloseTo(0.7);
    expect(q.z).toBeCloseTo(0.1);
    const [u, v] = perpendiculars(V(0, 0, 1));
    expect(Math.abs(u.dot(V(0, 0, 1))) + Math.abs(v.dot(V(0, 0, 1))) + Math.abs(u.dot(v))).toBeLessThan(1e-9);
  });
});

describe("mergeWeights", () => {
  it("replaces edited groups and renormalises the rest", () => {
    const out = mergeWeights({ a: [1, 0.5, 0], b: [0, 0.5, 1] }, { a: [0, 0, 0], b: [0.6, 0.2, 1], c: [0.2, 0, 0] }, new Set(["b"]), 3);
    expect(out.a.map((w) => +w.toFixed(6))).toEqual([0.4, 0.8, 0]);
    expect(out.b).toEqual([0.6, 0.2, 1]);
    expect(out.c).toBeUndefined(); // groups not being re-weighted aren't added
    const sums = [0, 1, 2].map((v) => (out.a[v] || 0) + (out.b[v] || 0));
    for (const s of sums) expect(s).toBeCloseTo(1);
  });
});

// ---------- editor-level: rest edits while bound, centre in mesh, mirror, undo ----------

function skinned(m: MeshObject): Float32Array {
  const sm = m.display as THREE.SkinnedMesh;
  m.object.updateMatrixWorld(true);
  const n = sm.geometry.getAttribute("position").count;
  const out = new Float32Array(n * 3), v = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    sm.getVertexPosition(i, v).applyMatrix4(sm.matrixWorld);
    out.set([v.x, v.y, v.z], i * 3);
  }
  return out;
}
const maxDiff = (a: Float32Array, b: Float32Array) => a.reduce((m, x, i) => Math.max(m, Math.abs(x - b[i])), 0);

async function rigged() {
  const ed = new Editor();
  ed.addPrimitive("mannequin");
  ed.startHumanoidFit();
  await ed.finishHumanoidFit(true);
  const arm = ed.objects.find((o) => o.kind === "armature") as ArmatureObject;
  const mesh = ed.objects.find((o) => o.kind === "mesh") as MeshObject;
  return { ed, arm, mesh };
}

describe("editing a bound skeleton (Editor)", () => {
  it("moving the armature object moves the skin with it", async () => {
    const { arm, mesh } = await rigged();
    const before = skinned(mesh);
    arm.object.position.x += 1;
    arm.object.updateMatrixWorld(true);
    const after = skinned(mesh);
    for (let i = 0; i < before.length; i += 3) expect(after[i] - before[i]).toBeCloseTo(1, 4);
  });

  it("rest-pose joint edits keep the mesh in place (inverse binds recomputed) and are undoable", async () => {
    const { ed, arm, mesh } = await rigged();
    const before = skinned(mesh);
    ed.selectOnly(arm.id);
    ed.setMode("edit");
    const elbow = arm.boneByName("mixamorig:LeftForeArm")!;
    const head0 = arm.headTail(elbow).head.clone();
    ed.history.begin();
    ed.setJointPositions(arm, new Map([[elbow, head0.clone().add(V(0, 0.05, 0.03))]]), new Map());
    arm.storeRest();
    ed.refreshBoundMeshes(arm);
    ed.history.commit("Edit bones");
    ed.setMode("object");
    expect(arm.headTail(elbow).head.distanceTo(head0)).toBeGreaterThan(0.04);
    expect(maxDiff(skinned(mesh), before)).toBeLessThan(1e-4);
    ed.history.undo();
    const arm2 = ed.objects.find((o) => o.kind === "armature") as ArmatureObject;
    arm2.object.updateMatrixWorld(true);
    expect(arm2.headTail(arm2.boneByName("mixamorig:LeftForeArm")!).head.distanceTo(head0)).toBeLessThan(1e-5);
  });

  it("Centre joints in mesh pulls a displaced joint back inside and keeps the skin", async () => {
    const { ed, arm, mesh } = await rigged();
    const knee = arm.boneByName("mixamorig:LeftLeg")!;
    const h0 = arm.headTail(knee).head.clone();
    ed.selectOnly(arm.id);
    ed.setMode("edit");
    ed.setJointPositions(arm, new Map([[knee, h0.clone().add(V(0, 0, 0.08))]]), new Map());
    arm.storeRest();
    ed.refreshBoundMeshes(arm);
    const skin = skinned(mesh);
    ed.selJoints = new Set(["mixamorig:LeftLeg:h"]);
    expect(ed.centreJointsInMesh(arm)).toBeGreaterThan(0);
    const h1 = arm.headTail(knee).head;
    expect(Math.abs(h1.z - h0.z)).toBeLessThan(0.03); // back near the leg's centre line
    expect(Math.abs(h1.y - h0.y)).toBeLessThan(0.02); // along the bone: unchanged
    expect(maxDiff(skinned(mesh), skin)).toBeLessThan(1e-4);
    expect(ed.lastEditedBones.has("mixamorig:LeftLeg")).toBe(true);
  });

  it("X-mirror expands joint selections to the counterpart", async () => {
    const { ed, arm } = await rigged();
    ed.xMirror = true;
    expect([...ed.withMirroredJoints(arm, ["mixamorig:LeftHand:h"])].sort()).toEqual(["mixamorig:LeftHand:h", "mixamorig:RightHand:h"]);
    ed.xMirror = false;
    expect([...ed.withMirroredJoints(arm, ["mixamorig:LeftHand:h"])]).toEqual(["mixamorig:LeftHand:h"]);
  });

  it("Re-weight affected bones recomputes only those groups, normalised, undoable", async () => {
    const { ed, arm, mesh } = await rigged();
    const spine0 = Array.from(mesh.poly.groups["mixamorig:Spine"]);
    const shoulder = arm.boneByName("mixamorig:LeftArm")!;
    ed.setJointPositions(arm, new Map([[shoulder, arm.headTail(shoulder).head.clone().add(V(0.04, -0.03, 0))]]), new Map());
    arm.storeRest();
    ed.refreshBoundMeshes(arm);
    expect(await ed.reweightBones(arm, ["mixamorig:LeftArm"])).toBe(1);
    const g = mesh.poly.groups;
    const n = mesh.poly.vertexCount;
    for (let v = 0; v < n; v += 7) expect(Object.values(g).reduce((s, w) => s + (w[v] || 0), 0)).toBeCloseTo(1, 4);
    // Right-side groups untouched apart from renormalisation where the left arm took weight.
    expect(Array.from(g["mixamorig:Spine"]).filter((w, i) => Math.abs(w - spine0[i]) > 1e-6).length).toBeLessThan(n / 2);
    ed.history.undo();
    const m2 = ed.objects.find((o) => o.kind === "mesh") as MeshObject;
    expect(Array.from(m2.poly.groups["mixamorig:Spine"])).toEqual(spine0);
  });
});
