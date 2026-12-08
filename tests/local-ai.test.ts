import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { makeMannequin, makeTube } from "../src/rig/mannequin";
import { fitHumanoid, canonicalBoneName, MIXAMO_PREFIX, type BoneDef } from "../src/rig/humanoid";
import { alignToProxy, axisRotations, buildProxy, fingerBonesFromMesh, mapToMixamo, renameDefs, resultToBoneDefs, transferWeights, triangulateFaces, PointGrid } from "../src/rig/local-ai";
import type { LocalRigResult } from "../shared/local-rig-types";

function mannequin() {
  const { mesh, markers } = makeMannequin();
  const box = mesh.boundingBox();
  const defs = fitHumanoid(markers, box.min.y, box.max.y);
  const pos = new Float32Array(mesh.pos);
  return { mesh, defs, pos };
}

/** Free-form names like a model would return (bone_0…), shuffled order kept topological. */
function anonymise(defs: BoneDef[]) {
  const names = new Map(defs.map((d, i) => [d.name, `bone_${(i * 7) % defs.length}_${i}`]));
  return { defs: renameDefs(defs, names), back: new Map([...names].map(([a, b]) => [b, a])) };
}

describe("local AI rig: helpers", () => {
  it("has 24 proper axis rotations", () => {
    const r = axisRotations();
    expect(r.length).toBe(24);
    expect(new Set(r.map((m) => m.join())).size).toBe(24);
  });

  it("grid nearest matches brute force", () => {
    const pts = Array.from({ length: 900 }, (_, i) => Math.sin(i * 12.9898) * 43758.5453 % 1);
    const g = new PointGrid(pts, 8);
    for (const q of [[0.1, 0.2, 0.3], [-0.5, 0.9, 0], [2, 2, 2]]) {
      const brute = Array.from({ length: 300 }, (_, i) => [i, (pts[i * 3] - q[0]) ** 2 + (pts[i * 3 + 1] - q[1]) ** 2 + (pts[i * 3 + 2] - q[2]) ** 2] as [number, number]).sort((a, b) => a[1] - b[1]);
      expect(g.nearest(q[0], q[1], q[2], 3).map((x) => x[0])).toEqual(brute.slice(0, 3).map((x) => x[0]));
    }
  });

  it("triangulates quads/ngons", () => {
    expect(Array.from(triangulateFaces([{ v: [0, 1, 2, 3] }, { v: [4, 5, 6] }]))).toEqual([0, 1, 2, 0, 2, 3, 4, 5, 6]);
  });

  it("decimates a proxy and compacts vertices", async () => {
    const { mesh, pos } = mannequin();
    const tris = triangulateFaces(mesh.faces);
    const p = await buildProxy(pos, tris, 800);
    expect(p.decimated).toBe(true);
    expect(p.faces.length / 3).toBeLessThanOrEqual(1200);
    expect(Math.max(...p.faces)).toBe(p.positions.length / 3 - 1);
    const small = await buildProxy(pos, tris, 1e9);
    expect(small.decimated).toBe(false);
    expect(small.faces.length).toBe(tris.length);
  });
});

describe("local AI rig: frame alignment", () => {
  it("recovers a normalised Z-up output frame", () => {
    const { pos } = mannequin();
    // Model output: centred, scaled to unit size, Y-up → Z-up (x, -z, y).
    const s = 1 / 1.8;
    const model = new Float32Array(pos.length);
    for (let i = 0; i < pos.length; i += 3) {
      const x = pos[i] * s, y = (pos[i + 1] - 0.9) * s, z = pos[i + 2] * s;
      model[i] = x; model[i + 1] = -z; model[i + 2] = y;
    }
    const a = alignToProxy(model, pos);
    expect(a.error).toBeLessThan(0.01);
    expect(a.scale).toBeCloseTo(1.8, 1);
    for (const i of [0, 300, 900]) {
      const p = a.apply(model, i * 3);
      expect(Math.hypot(p[0] - pos[i * 3], p[1] - pos[i * 3 + 1], p[2] - pos[i * 3 + 2])).toBeLessThan(0.03);
    }
  });

  it("identity frame stays identity", () => {
    const { pos } = mannequin();
    const a = alignToProxy(pos, pos);
    expect(a.rot).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    expect(a.scale).toBeCloseTo(1, 5);
  });
});

describe("local AI rig: result → bones", () => {
  const id = { rot: [1, 0, 0, 0, 1, 0, 0, 0, 1], scale: 1, offset: [0, 0, 0] as [number, number, number], error: 0, apply: (p: ArrayLike<number>, o = 0) => [p[o], p[o + 1], p[o + 2]] as [number, number, number] };
  it("orders parents first, de-duplicates names, fixes zero-length bones and cycles", () => {
    const res: LocalRigResult = {
      joints: [
        { name: "b", parent: 2, head: [0, 1, 0], tail: [0, 1, 0] },
        { name: "b", parent: 0, head: [0, 2, 0], tail: [0, 3, 0] },
        { name: "root", parent: null, head: [0, 0, 0], tail: [0, 1, 0] },
        { name: "x y", parent: 4, head: [1, 0, 0], tail: [2, 0, 0] },
        { name: "z", parent: 3, head: [2, 0, 0], tail: [3, 0, 0] },
      ],
      vertices: [], model: "unirig", device: "cpu", seconds: 1, warnings: [],
    };
    const defs = resultToBoneDefs(res, id);
    const seen = new Set<string>();
    for (const d of defs) { if (d.parent) expect(seen.has(d.parent)).toBe(true); seen.add(d.name); }
    expect(new Set(defs.map((d) => d.name)).size).toBe(5);
    expect(defs.map((d) => d.name)).toContain("x_y");
    const b = defs.find((d) => d.name === "b")!;
    expect(b.tail.distanceTo(b.head)).toBeGreaterThan(0.5); // snapped to its child
  });
});

describe("local AI rig: weight transfer", () => {
  it("blends nearest sources, keeps ≤4 influences, normalised", () => {
    const src: number[] = [], index: number[][] = [], weight: number[][] = [];
    for (let i = 0; i <= 20; i++) {
      src.push(i / 10, 0, 0);
      const t = i / 20;
      index.push([0, 1, 2, 3, 4]);
      weight.push([1 - t, t, 0.01, 0.01, 0.005]);
    }
    const target = [0, 0.01, 0, 2, 0.01, 0, 1, 0, 0.01];
    const g = transferWeights(target, src, index, weight, ["a", "b", "c", "d", "e"]);
    expect(g.a[0]).toBeGreaterThan(0.9);
    expect(g.b[1]).toBeGreaterThan(0.9);
    expect(Math.abs(g.a[2] - g.b[2])).toBeLessThan(0.1);
    for (let v = 0; v < 3; v++) {
      const ws = Object.values(g).map((w) => w[v]).filter((w) => w > 0);
      expect(ws.length).toBeLessThanOrEqual(4);
      expect(ws.reduce((x, y) => x + y, 0)).toBeCloseTo(1, 5);
    }
  });
});

describe("local AI rig: Mixamo mapping", () => {
  it("recovers Mixamo names from an anonymous humanoid skeleton", () => {
    const { defs } = mannequin();
    const { defs: anon, back } = anonymise(defs);
    const m = mapToMixamo(anon);
    expect(m.ok, m.reason).toBe(true);
    const key = ["Hips", "Spine2", "Head", "LeftUpLeg", "LeftLeg", "LeftFoot", "RightUpLeg", "RightFoot", "LeftArm", "LeftForeArm", "LeftHand", "RightArm", "RightForeArm", "RightHand"];
    const got = new Map<string, string>();
    for (const [anonName, mix] of m.map) got.set(canonicalBoneName(mix), canonicalBoneName(back.get(anonName)!));
    for (const k of key) expect(got.get(k.toLowerCase()), k).toBe(k.toLowerCase());
    const renamed = renameDefs(anon, m.map);
    expect(renamed.find((d) => d.name === MIXAMO_PREFIX + "Hips")?.parent).toBeNull();
  });

  it("refuses a quadruped (lion-like) skeleton", () => {
    const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
    const d = (name: string, parent: string | null, h: THREE.Vector3, t: THREE.Vector3): BoneDef => ({ name, parent, head: h, tail: t, deform: true });
    const defs: BoneDef[] = [d("root", null, V(0, 1, -0.8), V(0, 1, -0.4)), d("s1", "root", V(0, 1, -0.4), V(0, 1, 0)), d("s2", "s1", V(0, 1, 0), V(0, 1, 0.4)), d("neck", "s2", V(0, 1, 0.4), V(0, 1.3, 0.7)), d("head", "neck", V(0, 1.3, 0.7), V(0, 1.3, 1.0)), d("tail1", "root", V(0, 1, -0.8), V(0, 0.9, -1.3))];
    for (const [s, x] of [["L", 0.25], ["R", -0.25]] as const) for (const [end, z, par] of [["f", 0.4, "s2"], ["b", -0.8, "root"]] as const) {
      defs.push(d(`${end}${s}1`, par, V(x, 1, z), V(x, 0.5, z)), d(`${end}${s}2`, `${end}${s}1`, V(x, 0.5, z), V(x, 0.05, z)), d(`${end}${s}3`, `${end}${s}2`, V(x, 0.05, z), V(x, 0, z + 0.15)));
    }
    expect(mapToMixamo(defs).ok).toBe(false);
  });
});

describe("local AI rig: finger bones from the mesh", () => {
  it("finds thumb + four fingers on a simple hand", () => {
    const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
    const parts = [
      makeTube([V(0.45, 1.4, 0), V(0.7, 1.4, 0)], [[0.04, 0.035], [0.035, 0.03]], 10), // forearm
      makeTube([V(0.7, 1.4, 0), V(0.8, 1.4, 0)], [[0.045, 0.015], [0.045, 0.015]], 10), // palm (flat in Z)
      ...[-0.03, -0.01, 0.01, 0.03].map((y, i) => makeTube([V(0.8, 1.4 + y * 1.2, 0), V(0.87 + (i === 1 ? 0.01 : 0), 1.4 + y * 1.4, 0)], [[0.008, 0.008], [0.007, 0.007]], 8)),
      makeTube([V(0.73, 1.44, 0.01), V(0.78, 1.49, 0.03)], [[0.009, 0.009], [0.008, 0.008]], 8), // thumb up/forward
    ];
    const pos: number[] = [];
    for (const p of parts) pos.push(...p.pos);
    const P = MIXAMO_PREFIX;
    const defs: BoneDef[] = [
      { name: P + "LeftForeArm", parent: null, head: V(0.45, 1.4, 0), tail: V(0.7, 1.4, 0), deform: true },
      { name: P + "LeftHand", parent: P + "LeftForeArm", head: V(0.7, 1.4, 0), tail: V(0.78, 1.4, 0), deform: true },
    ];
    const f = fingerBonesFromMesh(defs, pos, "Left");
    const names = f.map((d) => d.name.replace(P, ""));
    for (const n of ["LeftHandThumb1", "LeftHandIndex1", "LeftHandMiddle3", "LeftHandRing1", "LeftHandPinky4"]) expect(names).toContain(n);
    expect(f.find((d) => d.name === P + "LeftHandIndex1")!.parent).toBe(P + "LeftHand");
    // Thumb is the upward digit (+Y), index next to it, pinky at the bottom.
    expect(f.find((d) => d.name === P + "LeftHandThumb3")!.head.y).toBeGreaterThan(1.43);
    expect(f.find((d) => d.name === P + "LeftHandIndex3")!.head.y).toBeGreaterThan(f.find((d) => d.name === P + "LeftHandPinky3")!.head.y);
  });
});
