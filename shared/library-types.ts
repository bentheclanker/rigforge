import type { GenSpec, ViewLabel } from "./gen-spec";

export interface LibrarySource { file: string; name: string; kind: "sheet" | "image" }
export interface LibraryView { source: number; label: ViewLabel; crop: { x: number; y: number; w: number; h: number } }
export interface LibraryResult {
  at: number;
  providerId: string;
  jobId?: string;
  taskId?: string;
  /** Files inside the entry folder. */
  model?: string;
  rfvg?: string;
  thumbnail?: string;
  cost?: string;
  /** Post-steps that ran, e.g. "Clean up: ok". */
  steps?: string[];
  /** Absolute path of the entry folder's model file, filled in by list/get for the renderer. */
  modelPath?: string;
}
export interface LibraryEntry {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  spec: GenSpec;
  sources: LibrarySource[];
  views: LibraryView[];
  results: LibraryResult[];
  tags?: string[];
}
export interface LibrarySummary {
  id: string;
  name: string;
  prompt: string;
  provider?: string;
  createdAt: number;
  updatedAt: number;
  views: number;
  results: number;
  /** data: URI of the latest result thumbnail or the first source image (downscaled by the renderer when saved). */
  thumbnail?: string;
  tags: string[];
}
export interface LibraryFile { name: string; data: Uint8Array }
