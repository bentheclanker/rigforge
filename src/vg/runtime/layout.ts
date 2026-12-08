// Shared GPU layout constants (TS side mirrors the WGSL in shaders.ts).
export const PAGE_SLOT_VERTS = 8192;
export const MAX_ASSETS = 64;
export const ASSET_WORDS = 8; // sphere(4) clusterBase nodeBase pageBase maxDepth
export const INSTANCE_BYTES = 80; // mat4 + asset, scale, flags, color

// counters buffer (u32)
export const CTR = {
  q0: 0, q1: 1, q2: 2, leafMain: 3, leafPost: 4, occInst: 5, occClusters: 6, requests: 7,
  vis0: 8, vis1: 9, vis2: 10, vis3: 11,
  nodesVisited: 12, clustersTested: 13, trisHW: 14, trisSW: 15, instVisible: 16, instFrustumCulled: 17,
  instOccluded: 18, clustersOccluded: 19, nodesOccluded: 20, overflow: 21, clustersFrustumCulled: 22, clustersLodRejected: 23,
} as const;
export const COUNTER_WORDS = 32;

// args buffer slots (4 u32 each)
export const ARG = { node: 0, leaf: 1, occInst: 2, occClusters: 3, drawMain: 4, drawPost: 5, swMain: 6, swPost: 7 } as const;
export const ARG_SLOTS = 8;

export const DEBUG_VIEWS = ["Lit", "Clusters", "Triangles", "LOD level", "HW / SW raster", "Overdraw", "Residency", "Instances"] as const;
export type DebugView = (typeof DEBUG_VIEWS)[number];

export const FLAG_OCCLUSION = 1, FLAG_FRUSTUM = 2, FLAG_SW = 4, FLAG_OVERDRAW = 8, FLAG_LOD = 16;

/** Frame uniform layout in floats (must match struct Frame in WGSL). */
export const FRAME_FLOATS = 136; // 4 mat4 + 6 planes + 12 vec4
