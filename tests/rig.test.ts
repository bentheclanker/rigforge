import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { computeAutoWeights } from "../src/rig/autoweights";
import { makeTube, makeMannequin } from "../src/rig/mannequin";
import { fitHumanoid, buildBones, guessMarkers, canonicalBoneName } from "../src/rig/humanoid";
import { ArmatureObject, MeshObject } from "../src/core/scene";
import { bakePreset } from "../src/rig/presets";
import { insertKey, newClip, applyClipAt, keyTimes } from "../src/rig/anim";
import { exportGLB } from "../src/io/export";
import { convertImported } from "../src/io/import";
import { serializeProject, deserializeProject } from "../src/io/project";
import { recalcNormalsOutside } from "../src/core/meshops";

function armTube() {
  // A 2 m vertical tube with two bones: lower (0→1) and upper (1→2).
  const m = makeTube([new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 2, 0)], [[0.2, 0.2], [0.2, 0.2], [0.2, 0.2]], 12);
  const bones = [
    { name: "lower", head: [0, 0, 0] as [number, number, number], tail: [0, 1, 0] as [number, number, number], deform: true },
    { name: "upper", head: [0, 1, 0] as [number, number, number], tail: [0, 2, 0] as [number, number, number], deform: true },
    { name: "end", head: [0, 2, 0] as [number, number, number], tail: [0, 2.2, 0] as [number, number, number], deform: false },
  ];
  return { m, bones };
}

function buildRiggedMannequin() {
  const { mesh, markers } = makeMannequin();
  recalcNormalsOutside(mesh);
  const box = mesh.boundingBox();
  const defs = fitHumanoid(markers, box.min.y, box.max.y);
  const arm = new ArmatureObject("arm1", "Armature");
  const { roots } = buildBones(defs);
  arm.setBones(roots);
  const obj = new MeshObject("mesh1", "Mannequin", mesh);
  const w = computeAutoWeights({
    positions: obj.worldPositions(),
    faces: mesh.faces.map((f) => f.v),
    bones: defs.map((d) => ({ name: d.name, head: d.head.toArray() as any, tail: d.tail.toArray() as any, deform: d.deform })),
  });
  mesh.groups = w;
  obj.bindTo(arm);
  return { arm, obj, defs, mesh };
}

describe("automatic weights", () => {
  it("weights sum to 1, use at most 4 bones, and follow the nearest bone", () => {
    const { m, bones } = armTube();
    const positions = new Float32Array(m.pos);
    const w = computeAutoWeights({ positions, faces: m.faces.map((f) => f.v), bones });
    for (let v = 0; v < m.vertexCount; v++) {
      let sum = 0, used = 0;
      for (const b of Object.keys(w)) {
        sum += w[b][v];
        if (w[b][v] > 0) used++;
      }
      expect(sum).toBeCloseTo(1, 4);
      expect(used).toBeLessThanOrEqual(4);
      const y = m.pos[v * 3 + 1];
      if (y < 0.6) expect(w.lower[v]).toBeGreaterThan(0.85);
      if (y > 1.4) expect(w.upper[v]).toBeGreaterThan(0.85);
    }
    expect(w.end.every((x) => x === 0)).toBe(true);
  });

  it("blends smoothly across the joint", () => {
    const { m, bones } = armTube();
    const w = computeAutoWeights({ positions: new Float32Array(m.pos), faces: m.faces.map((f) => f.v), bones });
    const near = [];
    for (let v = 0; v < m.vertexCount; v++) if (Math.abs(m.pos[v * 3 + 1] - 1) < 0.01) near.push(v);
    expect(near.length).toBeGreaterThan(0);
    for (const v of near) {
      expect(w.lower[v]).toBeGreaterThan(0.2);
      expect(w.upper[v]).toBeGreaterThan(0.2);
    }
  });
});

describe("humanoid template", () => {
  it("builds 25 Mixamo-named bones fitted to the markers", () => {
    const { mesh, markers } = makeMannequin();
    const box = mesh.boundingBox();
    const defs = fitHumanoid(markers, box.min.y, box.max.y);
    expect(defs.length).toBe(25);
    expect(defs[0].name).toBe("mixamorig:Hips");
    const byName = Object.fromEntries(defs.map((d) => [d.name, d]));
    expect(byName["mixamorig:LeftForeArm"].head.distanceTo(markers.leftElbow)).toBeLessThan(1e-6);
    expect(byName["mixamorig:LeftHand"].head.distanceTo(markers.leftWrist)).toBeLessThan(1e-6);
    expect(byName["mixamorig:LeftArm"].head.x).toBeGreaterThan(0);
    expect(byName["mixamorig:RightArm"].head.x).toBeLessThan(0);
    expect(canonicalBoneName("mixamorigLeftArm")).toBe("leftarm");
    expect(canonicalBoneName("mixamorig:LeftArm")).toBe("leftarm");
  });
  it("guesses markers roughly in the right places on the mannequin", () => {
    const { mesh, markers } = makeMannequin();
    const g = guessMarkers(mesh);
    expect(g.leftWrist.distanceTo(markers.leftWrist)).toBeLessThan(0.2);
    expect(g.rightKnee.distanceTo(markers.rightKnee)).toBeLessThan(0.15);
    expect(g.chin.distanceTo(markers.chin)).toBeLessThan(0.15);
  });
});

describe("presets and keyframes", () => {
  it("bakes walk, run and idle onto the template rig", () => {
    const { arm } = buildRiggedMannequin();
    for (const id of ["walk", "run", "idle"]) {
      const clip = bakePreset(id, arm.object, arm.bones, 1.8);
      expect(Object.keys(clip.tracks).length).toBeGreaterThan(8);
      expect(clip.duration).toBeGreaterThan(0.5);
    }
    // Walk: the left thigh swings forward (+Z) at the start.
    const walk = bakePreset("walk", arm.object, arm.bones, 1.8);
    applyClipAt(walk, 0, arm.nameMap());
    arm.object.updateMatrixWorld(true);
    const knee = arm.boneByName("mixamorig:LeftLeg")!.getWorldPosition(new THREE.Vector3());
    const hip = arm.boneByName("mixamorig:LeftUpLeg")!.getWorldPosition(new THREE.Vector3());
    expect(knee.z).toBeGreaterThan(hip.z + 0.1);
  });

  it("inserts, replaces and lists keys", () => {
    const b = new THREE.Bone();
    b.name = "b";
    const c = newClip("Action", 2, 30);
    insertKey(c, b, 0);
    b.rotation.x = 1;
    insertKey(c, b, 1);
    insertKey(c, b, 1.001);
    expect(c.tracks.b.rotation!.times.length).toBe(2);
    expect(keyTimes(c)).toEqual([0, 1]);
  });
});

describe("GLB export round-trip", () => {
  it("re-imports skeleton, skin weights and animations", async () => {
    const { arm, obj } = buildRiggedMannequin();
    arm.clips.push(bakePreset("walk", arm.object, arm.bones, 1.8));
    arm.clips.push(bakePreset("idle", arm.object, arm.bones, 1.8));
    const glb = await exportGLB([arm, obj]);
    expect(glb.byteLength).toBeGreaterThan(10000);
    const gltf = await new GLTFLoader().parseAsync(glb, "");
    let skinned: THREE.SkinnedMesh | null = null;
    gltf.scene.traverse((o) => {
      if ((o as THREE.SkinnedMesh).isSkinnedMesh) skinned = o as THREE.SkinnedMesh;
    });
    expect(skinned).not.toBeNull();
    const sm = skinned! as THREE.SkinnedMesh;
    expect(sm.skeleton.bones.length).toBe(25);
    expect(sm.skeleton.bones.map((b) => canonicalBoneName(b.name))).toContain("leftforearm");
    const sw = sm.geometry.getAttribute("skinWeight");
    let total = 0;
    for (let i = 0; i < sw.count; i++) total += sw.getX(i) + sw.getY(i) + sw.getZ(i) + sw.getW(i);
    expect(total / sw.count).toBeCloseTo(1, 3);
    expect(gltf.animations.map((a) => a.name).sort()).toEqual(["Idle", "Walk"]);
    expect(gltf.animations[0].tracks.length).toBeGreaterThan(8);

    // Through the app's own importer: the armature, binding and clips come back.
    const res = convertImported("roundtrip", gltf.scene, gltf.animations);
    const arm2 = res.objects.find((o) => o.kind === "armature") as ArmatureObject;
    const mesh2 = res.objects.find((o) => o.kind === "mesh") as MeshObject;
    expect(arm2.bones.length).toBe(25);
    expect(arm2.clips.length).toBe(2);
    expect(mesh2.armature).toBe(arm2);
    expect(mesh2.poly.vertexCount).toBe(obj.poly.vertexCount);

    // Posing the re-imported rig moves the skinned hand vertices like the original.
    const walk2 = arm2.clips.find((c) => c.name === "Walk")!;
    applyClipAt(walk2, 0.25, arm2.nameMap());
    applyClipAt(arm.clips[0], 0.25, arm.nameMap());
    arm.object.updateMatrixWorld(true);
    arm2.object.updateMatrixWorld(true);
    mesh2.object.updateMatrixWorld(true);
    obj.object.updateMatrixWorld(true);
    const s1 = obj.display as THREE.SkinnedMesh, s2 = mesh2.display as THREE.SkinnedMesh;
    s1.skeleton.update();
    s2.skeleton.update();
    const box1 = new THREE.Box3(), box2 = new THREE.Box3();
    const v = new THREE.Vector3();
    for (let i = 0; i < s1.geometry.getAttribute("position").count; i++) box1.expandByPoint(s1.getVertexPosition(i, v).applyMatrix4(s1.matrixWorld));
    for (let i = 0; i < s2.geometry.getAttribute("position").count; i++) box2.expandByPoint(s2.getVertexPosition(i, v).applyMatrix4(s2.matrixWorld));
    expect(box1.min.distanceTo(box2.min)).toBeLessThan(0.02);
    expect(box1.max.distanceTo(box2.max)).toBeLessThan(0.02);
  });
});

describe("native project file", () => {
  it("saves and loads meshes, rig, weights, pose and clips", () => {
    const { arm, obj } = buildRiggedMannequin();
    arm.clips.push(bakePreset("run", arm.object, arm.bones, 1.8));
    arm.boneByName("mixamorig:Head")!.rotation.y = 0.5;
    const store = { live: new Map() };
    const data = JSON.parse(JSON.stringify(serializeProject([arm, obj], store, true)));
    const objs = deserializeProject(data, { live: new Map() });
    const a2 = objs.find((o) => o.kind === "armature") as ArmatureObject;
    const m2 = objs.find((o) => o.kind === "mesh") as MeshObject;
    expect(a2.bones.length).toBe(25);
    expect(a2.clips[0].name).toBe("Run");
    expect(a2.boneByName("mixamorig:Head")!.rotation.y).toBeCloseTo(0.5);
    expect(m2.armature).toBe(a2);
    expect(m2.poly.faces.length).toBe(obj.poly.faces.length);
    expect(m2.poly.groups["mixamorig:LeftArm"].length).toBe(obj.poly.vertexCount);
    expect((m2.display as THREE.SkinnedMesh).isSkinnedMesh).toBe(true);
  });
});
