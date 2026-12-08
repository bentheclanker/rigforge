// WGSL for the virtual geometry runtime. See docs in README "Virtual geometry" and runtime/renderer.ts.
//
// Visibility buffer packing (no 64-bit atomics in WebGPU):
//   id  = (visibleIndex << 7) | triangle     (25 bits visible-list index, 7 bits triangle in cluster)
//   HW raster : depth32float (reversed infinite Z, compare greater) + r32uint id target.
//   SW raster : two compute passes over the same triangles:
//       pass A  atomicMax(swDepth[p], bitcast<u32>(z))   (z in (0,1], positive floats order like u32)
//       pass B  if bitcast<u32>(z) == swDepth[p]  -> swId[p] = id
//   shade     : per pixel picks the nearer of HW and SW (larger reversed z).
import { CTR } from "./layout";

const C = Object.entries(CTR).map(([k, v]) => `const CTR_${k}: u32 = ${v}u;`).join("\n");

export const COMMON = /* wgsl */ `
${C}
const NONE: u32 = 0xffffffffu;
const MAXERR: f32 = 1e38;
const SLOT_VERTS: u32 = 8192u;
const CW: u32 = 24u; // cluster words
const NW: u32 = 12u; // node words

struct Frame {
  viewProj: mat4x4f,
  cullViewProj: mat4x4f,
  prevCullViewProj: mat4x4f,
  invViewProj: mat4x4f,
  planes: array<vec4f, 6>,
  camPos: vec4f,
  cullCamPos: vec4f,
  screen: vec4f,      // w, h, 1/w, 1/h
  hzb: vec4f,         // mip0 w, h, mip count, valid
  params: vec4f,      // errorScale(px), threshold(px), swMaxPx, znear
  flags: vec4u,       // debug view, frame, flag bits, instance count
  geoLayout: vec4u,   // clusters start, nodes start, tri pool base (words), total pages
  workA: vec4u,       // R0, R1, R2 offsets (words), queue capacity (items)
  workB: vec4u,       // leafMain, leafPost offsets, leaf capacity, occInst offset
  workC: vec4u,       // occInst cap, occClusters offset, occClusters cap, requests offset
  workD: vec4u,       // requests cap, visible region capacity, -, -
  light: vec4f,
};

struct Instance { m: mat4x4f, asset: u32, scale: f32, flags: u32, color: u32 };
struct Pass { a: u32, b: u32, c: u32, d: u32 };


fn worldSphere(inst: Instance, s: vec4f) -> vec4f {
  let c = inst.m * vec4f(s.xyz, 1.0);
  return vec4f(c.xyz, s.w * inst.scale);
}

fn projErr(s: vec4f, err: f32, scale: f32, cam: vec3f) -> f32 {
  if (err >= MAXERR) { return 3.0e38; }
  let d = distance(s.xyz, cam) - s.w;
  return err * scale / max(d, F.params.w) * F.params.x;
}

fn hash(x: u32) -> u32 {
  var h = x * 747796405u + 2891336453u;
  h = ((h >> ((h >> 28u) + 4u)) ^ h) * 277803737u;
  return (h >> 22u) ^ h;
}
fn hashColor(x: u32) -> vec3f {
  let h = hash(x);
  return vec3f(f32(h & 255u), f32((h >> 8u) & 255u), f32((h >> 16u) & 255u)) / 255.0 * 0.8 + 0.2;
}
`;

const GEOFN = /* wgsl */ `
fn geoF(i: u32) -> f32 { return bitcast<f32>(geo[i]); }
fn geoSphere(i: u32) -> vec4f { return vec4f(geoF(i), geoF(i + 1u), geoF(i + 2u), geoF(i + 3u)); }
fn clusterWord(c: u32) -> u32 { return F.geoLayout.x + c * CW; }
fn nodeWord(n: u32) -> u32 { return F.geoLayout.y + n * NW; }
fn assetWord(a: u32) -> u32 { return a * 8u; }
`;

const CULL_BINDINGS = /* wgsl */ `
@group(0) @binding(0) var<uniform> F: Frame;
@group(0) @binding(1) var<storage, read> geo: array<u32>;
@group(0) @binding(2) var<storage, read> instances: array<Instance>;
@group(0) @binding(3) var<storage, read> pageSlot: array<u32>;
@group(0) @binding(4) var<storage, read_write> pageState: array<atomic<u32>>; // [used frame | requested frame]
@group(0) @binding(5) var<storage, read_write> work: array<u32>;
@group(0) @binding(6) var<storage, read_write> counters: array<atomic<u32>>;
@group(0) @binding(7) var<storage, read_write> visible: array<vec2u>;
@group(0) @binding(8) var hzb: texture_2d<f32>;
@group(1) @binding(0) var<uniform> P: Pass;
${GEOFN}
`;

export const CULL = /* wgsl */ `
${COMMON}
${CULL_BINDINGS}

fn flag(bit: u32) -> bool { return (F.flags.z & bit) != 0u; }

fn frustumVisible(s: vec4f) -> bool {
  if (!flag(2u)) { return true; }
  for (var i = 0u; i < 6u; i++) {
    let p = F.planes[i];
    if (dot(p.xyz, s.xyz) + p.w < -s.w) { return false; }
  }
  return true;
}

// Conservative HZB test. post=false: previous frame's HZB + previous cull matrix; post=true: this frame's.
fn occluded(s: vec4f, post: bool) -> bool {
  if (!flag(1u) || F.hzb.w < 0.5) { return false; }
  var vp = F.prevCullViewProj;
  if (post) { vp = F.cullViewProj; }
  var mn = vec2f(1e9);
  var mx = vec2f(-1e9);
  var zmax = 0.0;
  for (var i = 0u; i < 8u; i++) {
    let o = vec3f(select(-s.w, s.w, (i & 1u) != 0u), select(-s.w, s.w, (i & 2u) != 0u), select(-s.w, s.w, (i & 4u) != 0u));
    let p = vp * vec4f(s.xyz + o, 1.0);
    if (p.w <= F.params.w) { return false; }
    let n = p.xyz / p.w;
    mn = min(mn, n.xy);
    mx = max(mx, n.xy);
    zmax = max(zmax, n.z);
  }
  let size = F.hzb.xy;
  let a = vec2f(mn.x * 0.5 + 0.5, 0.5 - mx.y * 0.5) * size;
  let b = vec2f(mx.x * 0.5 + 0.5, 0.5 - mn.y * 0.5) * size;
  if (b.x < 0.0 || b.y < 0.0 || a.x >= size.x || a.y >= size.y) { return false; }
  let p0 = clamp(a, vec2f(0.0), size - 1.0);
  let p1 = clamp(b, vec2f(0.0), size - 1.0);
  let ext = max(p1.x - p0.x, p1.y - p0.y);
  let lvl = min(u32(ceil(log2(max(ext, 1.0)))), u32(F.hzb.z) - 1u);
  let dims = textureDimensions(hzb, lvl) - vec2u(1u);
  let t0 = min(vec2u(p0) >> vec2u(lvl), dims);
  let t1 = min(vec2u(p1) >> vec2u(lvl), dims);
  let d = min(min(textureLoad(hzb, t0, i32(lvl)).x, textureLoad(hzb, vec2u(t1.x, t0.y), i32(lvl)).x),
              min(textureLoad(hzb, vec2u(t0.x, t1.y), i32(lvl)).x, textureLoad(hzb, t1, i32(lvl)).x));
  return zmax < d;
}

fn pushItem(ctr: u32, base: u32, cap: u32, item: vec2u) {
  let i = atomicAdd(&counters[ctr], 1u);
  if (i < cap) { work[base + i * 2u] = item.x; work[base + i * 2u + 1u] = item.y; }
  else { atomicOr(&counters[CTR_overflow], 1u); }
}
fn regionOffset(r: u32) -> u32 { return select(select(F.workA.z, F.workA.y, r == 1u), F.workA.x, r == 0u); }

// ---------------- instances ----------------
fn instanceTest(i: u32, post: bool) {
  let inst = instances[i];
  let aw = assetWord(inst.asset);
  let s = worldSphere(inst, geoSphere(aw));
  if (!frustumVisible(s)) { atomicAdd(&counters[CTR_instFrustumCulled], 1u); return; }
  if (occluded(s, post)) {
    if (post) { atomicAdd(&counters[CTR_instOccluded], 1u); }
    else { pushItem(CTR_occInst, F.workB.w, F.workC.x, vec2u(i, 0u)); }
    return;
  }
  atomicAdd(&counters[CTR_instVisible], 1u);
  let root = geo[aw + 5u];
  // main pass seeds queue R1; post pass seeds R0 (alongside nodes occluded in the main pass)
  if (post) { pushItem(CTR_q0, F.workA.x, F.workA.w, vec2u(i, root)); }
  else { pushItem(CTR_q1, F.workA.y, F.workA.w, vec2u(i, root)); }
}

@compute @workgroup_size(64)
fn instance_main(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= F.flags.w) { return; }
  instanceTest(g.x, false);
}

@compute @workgroup_size(64)
fn instance_post(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let i = (wg.x + wg.y * 65535u) * 64u + li;
  if (i >= min(atomicLoad(&counters[CTR_occInst]), F.workC.x)) { return; }
  instanceTest(work[F.workB.w + i * 2u], true);
}

// ---------------- BVH traversal: P.a = input region, P.b = output region, P.c = post ----------------
@compute @workgroup_size(64)
fn node_pass(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let i = (wg.x + wg.y * 65535u) * 64u + li;
  let count = min(atomicLoad(&counters[CTR_q0 + P.a]), F.workA.w);
  if (i >= count) { return; }
  let post = P.c != 0u;
  let base = regionOffset(P.a);
  let instId = work[base + i * 2u];
  let node = work[base + i * 2u + 1u];
  let inst = instances[instId];
  let aw = assetWord(inst.asset);
  let nw = nodeWord(node);
  atomicAdd(&counters[CTR_nodesVisited], 1u);
  let cull = worldSphere(inst, geoSphere(nw));
  if (!frustumVisible(cull)) { return; }
  if (flag(16u)) {
    let lod = worldSphere(inst, geoSphere(nw + 4u));
    if (!(projErr(lod, geoF(nw + 8u), inst.scale, F.cullCamPos.xyz) > F.params.y)) { return; }
  }
  if (occluded(cull, post)) {
    if (post) { atomicAdd(&counters[CTR_nodesOccluded], 1u); }
    else { pushItem(CTR_q0, F.workA.x, F.workA.w, vec2u(instId, node)); }
    return;
  }
  let first = geo[nw + 9u];
  let n = geo[nw + 10u];
  if (geo[nw + 11u] != 0u) {
    if (post) { pushItem(CTR_leafPost, F.workB.y, F.workB.z, vec2u(instId, node)); }
    else { pushItem(CTR_leafMain, F.workB.x, F.workB.z, vec2u(instId, node)); }
  } else {
    let nodeBase = geo[aw + 5u];
    let outBase = regionOffset(P.b);
    for (var k = 0u; k < n; k++) { pushItem(CTR_q0 + P.b, outBase, F.workA.w, vec2u(instId, nodeBase + first + k)); }
  }
}

// ---------------- clusters ----------------
fn resident(page: u32) -> bool { return page < F.geoLayout.w && pageSlot[page] != NONE; }

fn clusterTest(instId: u32, c: u32, post: bool, fromOccluded: bool) {
  let inst = instances[instId];
  let aw = assetWord(inst.asset);
  let pageBase = geo[aw + 6u];
  let cw = clusterWord(c);
  let b = worldSphere(inst, geoSphere(cw));
  if (!fromOccluded) {
    atomicAdd(&counters[CTR_clustersTested], 1u);
    let own = pageBase + geo[cw + 14u];
    let childLocal = geo[cw + 15u];
    let child = select(pageBase + childLocal, NONE, childLocal == NONE);
    let inFrustum = frustumVisible(b);
    var renderLod = true;
    if (flag(16u)) {
      let cam = F.cullCamPos.xyz;
      let refine = projErr(worldSphere(inst, geoSphere(cw + 4u)), geoF(cw + 8u), inst.scale, cam) > F.params.y;
      let canRefine = child != NONE && resident(child);
      let parentOk = projErr(worldSphere(inst, geoSphere(cw + 9u)), geoF(cw + 13u), inst.scale, cam) > F.params.y;
      renderLod = resident(own) && (!refine || !canRefine) && parentOk;
      // streaming feedback: only for clusters in view (off-screen detail is not worth the budget)
      if (inFrustum && refine && child != NONE && !canRefine && resident(own) && parentOk) {
        let prev = atomicMax(&pageState[F.geoLayout.w + child], F.flags.y + 1u);
        if (prev != F.flags.y + 1u) {
          let r = atomicAdd(&counters[CTR_requests], 1u);
          if (r < F.workD.x) { work[F.workC.w + r] = child; }
        }
      }
    } else {
      // LOD disabled (debug): draw the finest resident level everywhere
      renderLod = resident(own) && geo[cw + 19u] == 0u;
    }
    if (!renderLod) { atomicAdd(&counters[CTR_clustersLodRejected], 1u); return; }
    if (!inFrustum) { atomicAdd(&counters[CTR_clustersFrustumCulled], 1u); return; }
    // LRU: pages of in-view clusters of the cut (occluded ones too, to avoid thrashing) are "used"
    atomicMax(&pageState[own], F.flags.y + 1u);
  }
  if (occluded(b, post)) {
    if (post) { atomicAdd(&counters[CTR_clustersOccluded], 1u); }
    else { pushItem(CTR_occClusters, F.workC.y, F.workC.z, vec2u(instId, c)); }
    return;
  }
  // classify: small clusters fully in front of the camera go to the compute rasterizer
  let d = distance(b.xyz, F.camPos.xyz);
  let px = 2.0 * b.w / max(d - b.w, F.params.w) * F.params.x;
  let sw = flag(4u) && d - b.w > F.params.w * 4.0 && px < F.params.z;
  let tris = geo[cw + 18u] >> 16u;
  let region = select(0u, 2u, sw) + select(0u, 1u, post);
  let idx = atomicAdd(&counters[CTR_vis0 + region], 1u);
  if (idx < F.workD.y) {
    visible[region * F.workD.y + idx] = vec2u(instId, c);
    atomicAdd(&counters[select(CTR_trisHW, CTR_trisSW, sw)], tris);
  } else { atomicOr(&counters[CTR_overflow], 2u); }
}

@compute @workgroup_size(32)
fn cluster_leaf(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let i = wg.x + wg.y * 65535u;
  let post = P.c != 0u;
  let count = min(atomicLoad(&counters[select(CTR_leafMain, CTR_leafPost, post)]), F.workB.z);
  if (i >= count) { return; }
  let base = select(F.workB.x, F.workB.y, post);
  let instId = work[base + i * 2u];
  let node = work[base + i * 2u + 1u];
  let nw = nodeWord(node);
  if (li >= geo[nw + 10u]) { return; }
  let inst = instances[instId];
  let clusterBase = geo[assetWord(inst.asset) + 4u];
  clusterTest(instId, clusterBase + geo[nw + 9u] + li, post, false);
}

@compute @workgroup_size(64)
fn cluster_post(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let i = (wg.x + wg.y * 65535u) * 64u + li;
  if (i >= min(atomicLoad(&counters[CTR_occClusters]), F.workC.z)) { return; }
  clusterTest(work[F.workC.y + i * 2u], work[F.workC.y + i * 2u + 1u], true, true);
}
`;

// Writes indirect args from a counter. P.a = counter, P.b = args slot, P.c = workgroup size (0 => draw args), P.d = counter to reset (NONE = none)
export const PREP = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> counters: array<u32>;
@group(0) @binding(1) var<storage, read_write> args: array<u32>;
@group(0) @binding(2) var<uniform> caps: vec4u; // queue cap, leaf cap, visible cap, other cap
struct Pass { a: u32, b: u32, c: u32, d: u32 };
@group(1) @binding(0) var<uniform> P: Pass;
@compute @workgroup_size(1)
fn prep() {
  let n = counters[P.a];
  let o = P.b * 4u;
  if (P.c == 0u) {
    args[o] = 128u * 3u; args[o + 1u] = min(n, caps.z); args[o + 2u] = 0u; args[o + 3u] = 0u;
  } else {
    let groups = (n + P.c - 1u) / P.c;
    args[o] = min(groups, 65535u); args[o + 1u] = max(1u, (groups + 65534u) / 65535u); args[o + 2u] = 1u; args[o + 3u] = 0u;
    if (groups == 0u) { args[o] = 0u; }
  }
  if (P.d != 0xffffffffu) { counters[P.d] = 0u; }
}
`;

const GEO_READ = /* wgsl */ `
@group(0) @binding(0) var<uniform> F: Frame;
@group(0) @binding(1) var<storage, read> geo: array<u32>;
@group(0) @binding(2) var<storage, read> instances: array<Instance>;
@group(0) @binding(3) var<storage, read> pageSlot: array<u32>;
@group(0) @binding(4) var<storage, read> pool: array<u32>;
@group(0) @binding(5) var<storage, read> visible: array<vec2u>;
${GEOFN}

struct Tri { p0: vec3f, p1: vec3f, p2: vec3f, v0: u32, v1: u32, v2: u32, count: u32 };

// Fetches triangle 'tri' of the visible entry (object-space positions and pool vertex indices).
fn fetchTri(item: vec2u, tri: u32) -> Tri {
  var t: Tri;
  let inst = instances[item.x];
  let aw = assetWord(inst.asset);
  let cw = clusterWord(item.y);
  t.count = geo[cw + 18u] >> 16u;
  if (tri >= t.count) { return t; }
  let slot = pageSlot[geo[aw + 6u] + geo[cw + 14u]];
  let vbase = slot * SLOT_VERTS + geo[cw + 16u];
  let packed = pool[F.geoLayout.z + slot * SLOT_VERTS + geo[cw + 17u] + tri];
  t.v0 = vbase + (packed & 255u);
  t.v1 = vbase + ((packed >> 8u) & 255u);
  t.v2 = vbase + ((packed >> 16u) & 255u);
  t.p0 = vec3f(bitcast<f32>(pool[t.v0 * 5u]), bitcast<f32>(pool[t.v0 * 5u + 1u]), bitcast<f32>(pool[t.v0 * 5u + 2u]));
  t.p1 = vec3f(bitcast<f32>(pool[t.v1 * 5u]), bitcast<f32>(pool[t.v1 * 5u + 1u]), bitcast<f32>(pool[t.v1 * 5u + 2u]));
  t.p2 = vec3f(bitcast<f32>(pool[t.v2 * 5u]), bitcast<f32>(pool[t.v2 * 5u + 1u]), bitcast<f32>(pool[t.v2 * 5u + 2u]));
  return t;
}
`;

export const SW = /* wgsl */ `
${COMMON}
${GEO_READ}
@group(0) @binding(6) var<storage, read_write> swvis: array<atomic<u32>>; // [depth | id | overdraw] W*H each
@group(0) @binding(7) var<storage, read> counters: array<u32>;
@group(1) @binding(0) var<uniform> P: Pass; // a = region

fn rasterTri(idx: u32, li: u32, writeId: bool) {
  let vi = P.a * F.workD.y + idx;
  let item = visible[vi];
  let t = fetchTri(item, li);
  if (li >= t.count) { return; }
  let m = F.viewProj * instances[item.x].m;
  let c0 = m * vec4f(t.p0, 1.0);
  let c1 = m * vec4f(t.p1, 1.0);
  let c2 = m * vec4f(t.p2, 1.0);
  if (c0.w <= F.params.w || c1.w <= F.params.w || c2.w <= F.params.w) { return; }
  let W = F.screen.x; let H = F.screen.y;
  let s0 = vec3f((c0.x / c0.w * 0.5 + 0.5) * W, (0.5 - c0.y / c0.w * 0.5) * H, c0.z / c0.w);
  let s1 = vec3f((c1.x / c1.w * 0.5 + 0.5) * W, (0.5 - c1.y / c1.w * 0.5) * H, c1.z / c1.w);
  let s2 = vec3f((c2.x / c2.w * 0.5 + 0.5) * W, (0.5 - c2.y / c2.w * 0.5) * H, c2.z / c2.w);
  let area = (s1.x - s0.x) * (s2.y - s0.y) - (s1.y - s0.y) * (s2.x - s0.x);
  if (abs(area) < 1e-12) { return; }
  let mn = max(floor(min(min(s0.xy, s1.xy), s2.xy)), vec2f(0.0));
  let mx = min(ceil(max(max(s0.xy, s1.xy), s2.xy)), vec2f(W - 1.0, H - 1.0));
  if (mx.x < mn.x || mx.y < mn.y) { return; }
  let inv = 1.0 / area;
  let id = (vi << 7u) | li;
  let wi = u32(W);
  let overdraw = F.flags.x == 5u && !writeId;
  for (var y = mn.y; y <= mx.y; y += 1.0) {
    for (var x = mn.x; x <= mx.x; x += 1.0) {
      let p = vec2f(x + 0.5, y + 0.5);
      let w0 = ((s1.x - p.x) * (s2.y - p.y) - (s1.y - p.y) * (s2.x - p.x)) * inv;
      let w1 = ((s2.x - p.x) * (s0.y - p.y) - (s2.y - p.y) * (s0.x - p.x)) * inv;
      let w2 = 1.0 - w0 - w1;
      if (w0 < 0.0 || w1 < 0.0 || w2 < 0.0) { continue; }
      let z = w0 * s0.z + w1 * s1.z + w2 * s2.z;
      let pix = u32(y) * wi + u32(x);
      let zb = bitcast<u32>(max(z, 0.0));
      if (writeId) {
        if (atomicLoad(&swvis[pix]) == zb) { atomicStore(&swvis[pix + wi * u32(H)], id); }
      } else {
        atomicMax(&swvis[pix], zb);
        if (overdraw) { atomicAdd(&swvis[pix + 2u * wi * u32(H)], 1u); }
      }
    }
  }
}

@compute @workgroup_size(128)
fn sw_depth(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let idx = wg.x + wg.y * 65535u;
  if (idx >= min(counters[CTR_vis0 + P.a], F.workD.y)) { return; }
  rasterTri(idx, li, false);
}
@compute @workgroup_size(128)
fn sw_id(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let idx = wg.x + wg.y * 65535u;
  if (idx >= min(counters[CTR_vis0 + P.a], F.workD.y)) { return; }
  rasterTri(idx, li, true);
}
`;

export const HW = /* wgsl */ `
${COMMON}
${GEO_READ}
@group(0) @binding(6) var<storage, read_write> swvis: array<atomic<u32>>;
@group(1) @binding(0) var<uniform> P: Pass; // a = region

struct VOut { @builtin(position) pos: vec4f, @interpolate(flat) @location(0) id: u32 };

@vertex
fn vs(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32) -> VOut {
  var o: VOut;
  let vi = P.a * F.workD.y + i;
  let item = visible[vi];
  let tri = v / 3u;
  let t = fetchTri(item, tri);
  if (tri >= t.count) { o.pos = vec4f(0.0); o.id = 0u; return o; }
  let corner = v % 3u;
  let p = select(select(t.p2, t.p1, corner == 1u), t.p0, corner == 0u);
  o.pos = F.viewProj * instances[item.x].m * vec4f(p, 1.0);
  o.id = (vi << 7u) | tri;
  return o;
}

@fragment
fn fs(in: VOut) -> @location(0) u32 {
  if (F.flags.x == 5u) {
    let pix = u32(in.pos.y) * u32(F.screen.x) + u32(in.pos.x);
    atomicAdd(&swvis[pix + 2u * u32(F.screen.x) * u32(F.screen.y)], 1u);
  }
  return in.id + 1u; // 0 = empty
}
`;

export const HZB = /* wgsl */ `
${COMMON}
@group(0) @binding(0) var<uniform> F: Frame;
@group(0) @binding(1) var depthTex: texture_depth_2d;
@group(0) @binding(2) var<storage, read> swvis: array<u32>;
@group(0) @binding(3) var dst: texture_storage_2d<r32float, write>;

fn depthAt(p: vec2u) -> f32 {
  let q = min(p, vec2u(F.screen.xy) - vec2u(1u));
  let sw = bitcast<f32>(swvis[q.y * u32(F.screen.x) + q.x]);
  return max(textureLoad(depthTex, q, 0), sw);
}

@compute @workgroup_size(8, 8)
fn hzb0(@builtin(global_invocation_id) g: vec3u) {
  let size = textureDimensions(dst);
  if (g.x >= size.x || g.y >= size.y) { return; }
  let p = g.xy * 2u;
  let d = min(min(depthAt(p), depthAt(p + vec2u(1u, 0u))), min(depthAt(p + vec2u(0u, 1u)), depthAt(p + vec2u(1u, 1u))));
  textureStore(dst, g.xy, vec4f(d, 0.0, 0.0, 0.0));
}
`;

export const HZB_DOWN = /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var dst: texture_storage_2d<r32float, write>;
@compute @workgroup_size(8, 8)
fn down(@builtin(global_invocation_id) g: vec3u) {
  let size = textureDimensions(dst);
  if (g.x >= size.x || g.y >= size.y) { return; }
  let s = textureDimensions(src) - vec2u(1u);
  let p = g.xy * 2u;
  let d = min(min(textureLoad(src, min(p, s), 0).x, textureLoad(src, min(p + vec2u(1u, 0u), s), 0).x),
              min(textureLoad(src, min(p + vec2u(0u, 1u), s), 0).x, textureLoad(src, min(p + vec2u(1u, 1u), s), 0).x));
  textureStore(dst, g.xy, vec4f(d, 0.0, 0.0, 0.0));
}
`;

export const SHADE = /* wgsl */ `
${COMMON}
${GEO_READ}
@group(0) @binding(6) var<storage, read> swvis: array<u32>;
@group(0) @binding(7) var depthTex: texture_depth_2d;
@group(0) @binding(8) var idTex: texture_2d<u32>;

@vertex
fn vs(@builtin(vertex_index) v: u32) -> @builtin(position) vec4f {
  let p = vec2f(f32((v << 1u) & 2u), f32(v & 2u));
  return vec4f(p * 2.0 - 1.0, 0.0, 1.0);
}

fn octDecode(w: u32) -> vec3f {
  let x = f32(bitcast<i32>(w << 16u) >> 16u) / 32767.0;
  let y = f32(bitcast<i32>(w) >> 16u) / 32767.0;
  var n = vec3f(x, y, 1.0 - abs(x) - abs(y));
  let t = max(-n.z, 0.0);
  n.x += select(t, -t, n.x >= 0.0);
  n.y += select(t, -t, n.y >= 0.0);
  return normalize(n);
}
fn srgbToLinear(c: vec3f) -> vec3f { return select(pow((c + 0.055) / 1.055, vec3f(2.4)), c / 12.92, c <= vec3f(0.04045)); }
fn linearToSrgb(c: vec3f) -> vec3f { return select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, c * 12.92, c <= vec3f(0.0031308)); }
fn lodColor(l: u32) -> vec3f {
  var pal = array<vec3f, 10>(vec3f(0.95, 0.25, 0.2), vec3f(0.98, 0.6, 0.15), vec3f(0.95, 0.9, 0.2), vec3f(0.45, 0.85, 0.25), vec3f(0.2, 0.8, 0.7),
    vec3f(0.25, 0.55, 0.95), vec3f(0.5, 0.35, 0.95), vec3f(0.85, 0.35, 0.85), vec3f(0.9, 0.9, 0.9), vec3f(0.5, 0.5, 0.5));
  return pal[min(l, 9u)];
}
fn heat(t: f32) -> vec3f {
  let x = clamp(t, 0.0, 1.0);
  return clamp(vec3f(1.5 - abs(4.0 * x - 3.0), 1.5 - abs(4.0 * x - 2.0), 1.5 - abs(4.0 * x - 1.0)), vec3f(0.0), vec3f(1.0));
}

@fragment
fn fs(@builtin(position) fp: vec4f) -> @location(0) vec4f {
  let pix = vec2u(fp.xy);
  let W = u32(F.screen.x); let H = u32(F.screen.y);
  let bg = mix(vec3f(0.11, 0.115, 0.13), vec3f(0.2, 0.21, 0.24), 1.0 - fp.y * F.screen.w);
  if (F.flags.x == 5u) {
    let n = swvis[pix.y * W + pix.x + 2u * W * H];
    if (n == 0u) { return vec4f(bg * 0.5, 1.0); }
    return vec4f(heat(f32(n) / 12.0), 1.0);
  }
  let hwD = textureLoad(depthTex, pix, 0);
  let hwId = textureLoad(idTex, pix, 0).x;
  let swD = bitcast<f32>(swvis[pix.y * W + pix.x]);
  let swId = swvis[pix.y * W + pix.x + W * H];
  var id = NONE;
  var isSW = false;
  if (hwId != 0u && hwD >= swD) { id = hwId - 1u; }
  else if (swD > 0.0) { id = swId; isSW = true; }
  if (id == NONE) { return vec4f(linearToSrgb(bg * bg), 1.0); }
  let vi = id >> 7u;
  let tri = id & 127u;
  let item = visible[vi];
  let t = fetchTri(item, tri);
  let inst = instances[item.x];
  let w0 = (inst.m * vec4f(t.p0, 1.0)).xyz;
  let w1 = (inst.m * vec4f(t.p1, 1.0)).xyz;
  let w2 = (inst.m * vec4f(t.p2, 1.0)).xyz;
  // camera ray through the pixel centre -> barycentrics (Moller-Trumbore)
  let ndc = vec2f(fp.x * F.screen.z * 2.0 - 1.0, 1.0 - fp.y * F.screen.w * 2.0);
  let far = F.invViewProj * vec4f(ndc, 0.0001, 1.0);
  let ro = F.camPos.xyz;
  let rd = normalize(far.xyz / far.w - ro);
  let e1 = w1 - w0; let e2 = w2 - w0;
  let pv = cross(rd, e2);
  let det = dot(e1, pv);
  var b = vec3f(1.0 / 3.0);
  if (abs(det) > 1e-20) {
    let tv = ro - w0;
    let u = dot(tv, pv) / det;
    let v = dot(rd, cross(tv, e1)) / det;
    b = clamp(vec3f(1.0 - u - v, u, v), vec3f(0.0), vec3f(1.0));
    b /= max(b.x + b.y + b.z, 1e-6);
  }
  let cw = clusterWord(item.y);
  let mode = F.flags.x;
  var col: vec3f;
  if (mode == 1u) { col = hashColor(item.y * 7919u + item.x); }
  else if (mode == 2u) { col = hashColor(id); }
  else if (mode == 3u) { col = lodColor(geo[cw + 19u]); }
  else if (mode == 4u) { col = select(vec3f(0.25, 0.55, 1.0), vec3f(1.0, 0.45, 0.15), isSW); }
  else if (mode == 6u) {
    let page = geo[assetWord(inst.asset) + 6u] + geo[cw + 14u];
    let isRoot = geo[cw + 14u] < (geo[assetWord(inst.asset) + 7u] & 0xffffu);
    col = select(hashColor(page) * vec3f(0.4, 1.0, 0.5), vec3f(0.3, 0.4, 1.0), isRoot);
  }
  else if (mode == 7u) { col = hashColor(item.x * 31u + 17u); }
  else {
    let c0 = unpack4x8unorm(pool[t.v0 * 5u + 4u]).rgb;
    let c1 = unpack4x8unorm(pool[t.v1 * 5u + 4u]).rgb;
    let c2 = unpack4x8unorm(pool[t.v2 * 5u + 4u]).rgb;
    col = srgbToLinear(c0 * b.x + c1 * b.y + c2 * b.z);
    if (inst.color != 0xffffffffu) { col *= srgbToLinear(unpack4x8unorm(inst.color).rgb); }
  }
  let n0 = octDecode(pool[t.v0 * 5u + 3u]);
  let n1 = octDecode(pool[t.v1 * 5u + 3u]);
  let n2 = octDecode(pool[t.v2 * 5u + 3u]);
  var n = normalize((inst.m * vec4f(normalize(n0 * b.x + n1 * b.y + n2 * b.z), 0.0)).xyz);
  if (dot(n, rd) > 0.0) { n = -n; }
  let L = normalize(F.light.xyz);
  let diff = max(dot(n, L), 0.0);
  let hemi = mix(vec3f(0.07, 0.065, 0.06), vec3f(0.2, 0.22, 0.26), n.y * 0.5 + 0.5);
  let h = normalize(L - rd);
  let spec = pow(max(dot(n, h), 0.0), 48.0) * 0.15;
  var lit = col * (hemi + diff * vec3f(1.0, 0.95, 0.88) * 0.75) + spec;
  if (mode != 0u) { lit = col * (0.45 + 0.55 * diff); }
  // wireframe hint for cluster/triangle modes
  if (mode == 1u || mode == 2u) {
    let edge = min(min(b.x, b.y), b.z);
    lit *= mix(0.6, 1.0, smoothstep(0.0, 0.06, edge));
  }
  return vec4f(linearToSrgb(lit), 1.0);
}
`;
