/** "My Meshy models": normalised Meshy task list items (shared by main and renderer). */
export type MeshyFormat = "glb" | "fbx" | "obj" | "usdz" | "stl";
export const MESHY_LIST_TYPES = ["all", "text-to-3d", "image-to-3d", "multi-image-to-3d", "remesh", "retexture", "rig", "animate"] as const;
export type MeshyListType = (typeof MESHY_LIST_TYPES)[number];

export interface MeshyModelItem {
  id: string;
  /** Meshy task type, e.g. "image-to-3d", "text-to-3d-refine", "rig". */
  type: string;
  status: string;
  progress: number;
  name: string;
  createdAt: number;
  /** When the signed URLs (and on non-Enterprise plans, the task) expire; null = unknown/never. */
  expiresAt: number | null;
  thumbnailUrl?: string;
  /** Downloadable model formats this task produced. */
  formats: MeshyFormat[];
  /** Rigging tasks: usable as the rig for Meshy animation. */
  isRig: boolean;
  credits?: number | null;
}

export interface MeshyListPage {
  items: MeshyModelItem[];
  hasMore: boolean;
  page: number;
  /** "v2" = GET /openapi/v2/tasks; "v1" = per-type list endpoints (fallback). */
  api: "v2" | "v1";
}
