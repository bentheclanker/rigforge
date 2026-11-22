import { describe, expect, it } from "vitest";
import * as THREE from "three";
import { PolyMesh } from "../src/core/polymesh";
import {
  makeCube, makePlane, makeUVSphere, makeCylinder, makeCone, extrudeFaces, subdivide, deleteFaces, deleteVerts, deleteEdges,
  mergeByDistance, recalcNormalsOutside, flipNormals, removeLooseParts, centerAndGround, scaleToHeight, meshStats, mergeInto, components, regionNormal,
} from "../src/core/meshops";
import { decimate } from "../src/core/decimate";
import { edgeKey } from "../src/core/polymesh";

function signedVolume(m: PolyMesh) {
  let vol = 0;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
  for (const f of m.faces) {
    m.getVertex(f.v[0], a);
    for (let k = 1; k < f.v.length - 1; k++) {
      m.getVertex(f.v[k], b);
      m.getVertex(f.v[k + 1], c);
      vol += a.dot(b.clone().cross(c)) / 6;
    }
  }
  return vol;
}

describe("primitives", () => {
  it("cube is closed, 8 verts, 6 quads, outward volume 8", () => {
    const m = makeCube();
    const s = meshStats(m);
    expect(s.verts).toBe(8);
    expect(s.faces).toBe(6);
    expect(s.boundaryEdges).toBe(0);
    expect(signedVolume(m)).toBeCloseTo(8, 5);
  });
  it("sphere, cylinder and cone are closed with outward normals", () => {
    for (const m of [makeUVSphere(), makeCylinder(), makeCone()]) {
      expect(meshStats(m).boundaryEdges).toBe(0);
      expect(signedVolume(m)).toBeGreaterThan(0);
    }
    expect(signedVolume(makeUVSphere(1, 64, 32))).toBeCloseTo((4 / 3) * Math.PI, 1);
  });
  it("plane has one quad facing +Y", () => {
    const m = makePlane();
    expect(m.faceNormal(m.faces[0]).y).toBeCloseTo(1);
  });
});

describe("edit-mode operators", () => {
  it("extrudes the top face of a cube into a closed 10-face box", () => {
    const m = makeCube();
    const top = m.faces.findIndex((f) => m.faceNormal(f).y > 0.9);
    const n = regionNormal(m, [top]);
    const newVerts = extrudeFaces(m, new Set([top]));
    expect(newVerts.length).toBe(4);
    for (const v of newVerts) {
      const p = m.getVertex(v);
      m.setVertex(v, p.x + n.x, p.y + n.y, p.z + n.z);
    }
    const s = meshStats(m);
    expect(s.faces).toBe(10);
    expect(s.verts).toBe(12);
    expect(s.boundaryEdges).toBe(0);
    expect(signedVolume(m)).toBeCloseTo(12, 5);
  });

  it("subdivides all cube faces into 24 quads, still closed", () => {
    const m = makeCube();
    subdivide(m, null);
    const s = meshStats(m);
    expect(s.faces).toBe(24);
    expect(s.verts).toBe(26);
    expect(s.boundaryEdges).toBe(0);
    expect(signedVolume(m)).toBeCloseTo(8, 5);
  });

  it("subdivides one face without cracks (neighbours get the split vertices)", () => {
    const m = makeCube();
    subdivide(m, new Set([0]));
    expect(meshStats(m).boundaryEdges).toBe(0);
    expect(m.faces.length).toBe(5 + 4);
  });

  it("subdivides triangles into 4", () => {
    const m = new PolyMesh();
    m.pos.push(0, 0, 0, 1, 0, 0, 0, 1, 0);
    m.faces.push({ v: [0, 1, 2] });
    subdivide(m, null);
    expect(m.faces.length).toBe(4);
    expect(m.vertexCount).toBe(6);
  });

  it("deletes faces, vertices and edges and drops unused vertices", () => {
    const a = makeCube();
    deleteFaces(a, new Set([0]));
    expect(a.faces.length).toBe(5);
    expect(meshStats(a).boundaryEdges).toBe(4);
    const b = makeCube();
    deleteVerts(b, new Set([0]));
    expect(b.faces.length).toBe(3);
    expect(b.vertexCount).toBe(7);
    const c = makeCube();
    deleteEdges(c, new Set([edgeKey(0, 1)]));
    expect(c.faces.length).toBe(4);
  });

  it("merges by distance (welds a split cube) and keeps faces valid", () => {
    const m = new PolyMesh();
    // Cube with every face using its own 4 vertices (24 verts), like many AI exports.
    const src = makeCube();
    for (const f of src.faces) {
      const v = f.v.map((i) => {
        const p = src.getVertex(i);
        return m.addVertex(p.x + (Math.random() - 0.5) * 1e-6, p.y, p.z);
      });
      m.faces.push({ v, uv: f.uv });
    }
    expect(m.vertexCount).toBe(24);
    expect(meshStats(m).boundaryEdges).toBe(24);
    const removed = mergeByDistance(m, 0.001);
    expect(removed).toBe(16);
    expect(m.vertexCount).toBe(8);
    expect(meshStats(m).boundaryEdges).toBe(0);
  });

  it("recalculates normals outward on a cube with flipped faces", () => {
    const m = makeCube();
    flipNormals(m, new Set([1, 3]));
    expect(Math.abs(signedVolume(m))).toBeLessThan(8);
    recalcNormalsOutside(m);
    expect(signedVolume(m)).toBeCloseTo(8, 5);
    const inside = makeCube();
    flipNormals(inside);
    recalcNormalsOutside(inside);
    expect(signedVolume(inside)).toBeCloseTo(8, 5);
  });
});

describe("AI cleanup", () => {
  it("removes small loose pieces but keeps the main body", () => {
    const m = makeUVSphere(1, 16, 8);
    mergeInto(m, makeCube(0.02), new THREE.Matrix4().makeTranslation(3, 0, 0));
    mergeInto(m, makeCube(0.02), new THREE.Matrix4().makeTranslation(-3, 0, 0));
    expect(components(m).length).toBe(3);
    const removed = removeLooseParts(m, { minFaces: 8, minSizeRatio: 0.05 });
    expect(removed).toBe(2);
    expect(components(m).length).toBe(1);
  });

  it("centres, grounds and scales to a real height", () => {
    const m = makeCube();
    for (let i = 0; i < m.vertexCount; i++) {
      const p = m.getVertex(i);
      m.setVertex(i, p.x + 5, p.y + 3, p.z - 2);
    }
    centerAndGround(m);
    const b = m.boundingBox();
    expect(b.min.y).toBeCloseTo(0);
    expect((b.min.x + b.max.x) / 2).toBeCloseTo(0);
    expect((b.min.z + b.max.z) / 2).toBeCloseTo(0);
    scaleToHeight(m, 1.8);
    const b2 = m.boundingBox();
    expect(b2.max.y - b2.min.y).toBeCloseTo(1.8);
  });

  it("decimates with meshoptimizer and keeps vertex groups", async () => {
    const m = makeUVSphere(1, 64, 32);
    m.groups.bone = new Array(m.vertexCount).fill(1);
    const before = m.triangleCount();
    const r = await decimate(m, Math.floor(before / 4));
    expect(r.after).toBeLessThan(before / 2);
    expect(r.after).toBeGreaterThan(before / 10);
    expect(m.groups.bone.length).toBe(m.vertexCount);
    expect(m.groups.bone.every((w) => w === 1)).toBe(true);
  });

  it("round-trips a BufferGeometry (UV seams become per-corner UVs)", () => {
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const m = PolyMesh.fromBufferGeometry(geo);
    expect(m.vertexCount).toBe(8);
    expect(m.faces.length).toBe(12);
    expect(meshStats(m).boundaryEdges).toBe(0);
    const { geometry, triToFace } = m.toBufferGeometry();
    expect(geometry.getIndex()!.count).toBe(36);
    expect(triToFace.length).toBe(12);
  });
});
