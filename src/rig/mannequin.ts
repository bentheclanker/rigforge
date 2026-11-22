import * as THREE from "three";
import { PolyMesh } from "../core/polymesh";
import { makeCube, makeUVSphere, mergeInto } from "../core/meshops";
import { HumanoidMarkers } from "./humanoid";

/**
 * Builds a tube of rings along a polyline (each ring an ellipse with radii rx, rz in the ring's frame).
 * Used for the test mannequin's limbs and torso so joints bend smoothly.
 */
export function makeTube(points: THREE.Vector3[], radii: [number, number][], segments = 16, capStart = true, capEnd = true): PolyMesh {
  const m = new PolyMesh();
  const ringsPerSpan = 4;
  // Densify so bends deform smoothly.
  const P: THREE.Vector3[] = [];
  const R: [number, number][] = [];
  for (let i = 0; i < points.length - 1; i++) {
    for (let k = 0; k < ringsPerSpan; k++) {
      const t = k / ringsPerSpan;
      P.push(points[i].clone().lerp(points[i + 1], t));
      R.push([THREE.MathUtils.lerp(radii[i][0], radii[i + 1][0], t), THREE.MathUtils.lerp(radii[i][1], radii[i + 1][1], t)]);
    }
  }
  P.push(points[points.length - 1].clone());
  R.push(radii[radii.length - 1]);
  let prevSide = new THREE.Vector3(1, 0, 0);
  for (let i = 0; i < P.length; i++) {
    const dir = (i < P.length - 1 ? P[i + 1].clone().sub(P[i]) : P[i].clone().sub(P[i - 1])).normalize();
    // Parallel-transport-ish frame: keep "side" close to the previous one.
    let side = prevSide.clone().sub(dir.clone().multiplyScalar(prevSide.dot(dir)));
    if (side.lengthSq() < 1e-6) side = new THREE.Vector3(0, 0, 1).cross(dir);
    side.normalize();
    prevSide = side;
    const fwd = new THREE.Vector3().crossVectors(side, dir).normalize();
    for (let s = 0; s < segments; s++) {
      const a = (s / segments) * Math.PI * 2;
      const p = P[i].clone().addScaledVector(side, Math.cos(a) * R[i][0]).addScaledVector(fwd, Math.sin(a) * R[i][1]);
      m.pos.push(p.x, p.y, p.z);
    }
  }
  const rings = P.length;
  for (let i = 0; i < rings - 1; i++) {
    for (let s = 0; s < segments; s++) {
      const a = i * segments + s, b = i * segments + ((s + 1) % segments);
      const c = (i + 1) * segments + ((s + 1) % segments), d = (i + 1) * segments + s;
      m.faces.push({ v: [a, d, c, b], uv: [s / segments, i / (rings - 1), s / segments, (i + 1) / (rings - 1), (s + 1) / segments, (i + 1) / (rings - 1), (s + 1) / segments, i / (rings - 1)] });
    }
  }
  if (capStart) {
    const v: number[] = [];
    for (let s = 0; s < segments; s++) v.push(s);
    m.faces.push({ v });
  }
  if (capEnd) {
    const v: number[] = [];
    for (let s = segments - 1; s >= 0; s--) v.push((rings - 1) * segments + s);
    m.faces.push({ v });
  }
  return m;
}

const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);

/** A 1.8 m A-pose test character (single mesh) plus the true joint positions for its markers. */
export function makeMannequin(): { mesh: PolyMesh; markers: HumanoidMarkers } {
  const m = new PolyMesh();
  // Torso from pelvis to neck base.
  mergeInto(m, makeTube([V(0, 0.86, 0), V(0, 0.98, 0), V(0, 1.12, 0.005), V(0, 1.3, 0.0), V(0, 1.44, -0.01)], [[0.16, 0.11], [0.15, 0.1], [0.14, 0.1], [0.18, 0.115], [0.16, 0.1]], 20));
  // Neck and head.
  mergeInto(m, makeTube([V(0, 1.42, -0.01), V(0, 1.55, 0.0)], [[0.055, 0.055], [0.05, 0.05]], 12));
  mergeInto(m, makeUVSphere(1, 20, 12), new THREE.Matrix4().compose(V(0, 1.66, 0.01), new THREE.Quaternion(), V(0.1, 0.125, 0.11)));
  const markers: HumanoidMarkers = {
    chin: V(0, 1.565, 0.06),
    groin: V(0, 0.82, 0),
    leftWrist: V(0.53, 0.98, -0.01), rightWrist: V(-0.53, 0.98, -0.01),
    leftElbow: V(0.37, 1.16, -0.03), rightElbow: V(-0.37, 1.16, -0.03),
    leftKnee: V(0.1, 0.48, 0.01), rightKnee: V(-0.1, 0.48, 0.01),
  };
  for (const s of [1, -1]) {
    // Arm: shoulder → elbow → wrist (A-pose, about 40° below horizontal).
    mergeInto(m, makeTube([V(0.12 * s, 1.38, -0.01), V(0.2 * s, 1.34, -0.02), V(0.37 * s, 1.16, -0.03), V(0.53 * s, 0.98, -0.01)], [[0.06, 0.055], [0.052, 0.05], [0.04, 0.04], [0.032, 0.028]], 12));
    // Hand.
    const hand = new THREE.Matrix4().compose(V(0.585 * s, 0.92, -0.005), new THREE.Quaternion().setFromAxisAngle(V(0, 0, 1), s * 0.75), V(0.022, 0.05, 0.04));
    mergeInto(m, makeCube(2), hand);
    // Leg: hip → knee → ankle.
    mergeInto(m, makeTube([V(0.095 * s, 0.9, 0), V(0.1 * s, 0.48, 0.01), V(0.1 * s, 0.09, -0.005)], [[0.085, 0.085], [0.055, 0.055], [0.04, 0.04]], 14));
    // Foot.
    mergeInto(m, makeCube(2), new THREE.Matrix4().compose(V(0.1 * s, 0.04, 0.05), new THREE.Quaternion(), V(0.045, 0.04, 0.11)));
  }
  return { mesh: m, markers };
}
