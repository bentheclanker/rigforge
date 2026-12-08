import type { Sphere } from "../format";

export function sphereOfPoints(pos: Float32Array, verts: ArrayLike<number>): Sphere {
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < verts.length; i++) {
    const o = verts[i] * 3;
    const x = pos[o], y = pos[o + 1], z = pos[o + 2];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
  let r2 = 0;
  for (let i = 0; i < verts.length; i++) {
    const o = verts[i] * 3;
    const dx = pos[o] - cx, dy = pos[o + 1] - cy, dz = pos[o + 2] - cz;
    const d = dx * dx + dy * dy + dz * dz;
    if (d > r2) r2 = d;
  }
  return { x: cx, y: cy, z: cz, r: Math.sqrt(r2) * (1 + 1e-6) + 1e-9 };
}

/** Smallest-ish sphere containing all input spheres (exactly contains each one). */
export function mergeSpheres(spheres: Sphere[]): Sphere {
  if (!spheres.length) return { x: 0, y: 0, z: 0, r: 0 };
  // Start from the AABB of the spheres, then grow to contain each.
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const s of spheres) {
    minX = Math.min(minX, s.x - s.r); maxX = Math.max(maxX, s.x + s.r);
    minY = Math.min(minY, s.y - s.r); maxY = Math.max(maxY, s.y + s.r);
    minZ = Math.min(minZ, s.z - s.r); maxZ = Math.max(maxZ, s.z + s.r);
  }
  const c = { x: (minX + maxX) / 2, y: (minY + maxY) / 2, z: (minZ + maxZ) / 2 };
  let r = 0;
  for (const s of spheres) r = Math.max(r, Math.hypot(s.x - c.x, s.y - c.y, s.z - c.z) + s.r);
  return { x: c.x, y: c.y, z: c.z, r: r * (1 + 1e-6) + 1e-9 };
}

export function sphereContains(outer: Sphere, inner: Sphere, slack = 1e-5): boolean {
  return Math.hypot(outer.x - inner.x, outer.y - inner.y, outer.z - inner.z) + inner.r <= outer.r * (1 + slack) + 1e-7;
}

/** 30-bit Morton code of a point normalised into the given box. */
export function morton3(x: number, y: number, z: number, min: number[], ext: number[]): number {
  const q = (v: number, i: number) => Math.max(0, Math.min(1023, Math.floor(((v - min[i]) / (ext[i] || 1)) * 1023)));
  const spread = (v: number) => {
    v = (v | (v << 16)) & 0x030000ff;
    v = (v | (v << 8)) & 0x0300f00f;
    v = (v | (v << 4)) & 0x030c30c3;
    v = (v | (v << 2)) & 0x09249249;
    return v;
  };
  return (spread(q(x, 0)) | (spread(q(y, 1)) << 1) | (spread(q(z, 2)) << 2)) >>> 0;
}
