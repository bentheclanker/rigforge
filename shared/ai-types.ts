// Types shared by the main process (which runs AI jobs) and the renderer (which shows them).

export type JobKind = "textTo3D" | "imageTo3D" | "multiImageTo3D" | "autoRig" | "animate";
export type JobState = "queued" | "running" | "succeeded" | "failed" | "canceled";

export interface OptionField {
  id: string;
  label: string;
  type: "select" | "number" | "boolean" | "text";
  options?: { value: string; label: string }[];
  default: string | number | boolean;
  help?: string;
  /** Which job kinds this option applies to. */
  kinds: JobKind[];
}

export interface KeyField {
  id: string;
  label: string;
  secret: boolean;
  help?: string;
}

export interface ProviderInfo {
  id: string;
  name: string;
  website: string;
  keyHelp: string;
  defaultBaseUrl: string;
  capabilities: Partial<Record<JobKind, boolean>>;
  /** Paid providers show a cost estimate and ask before sending. */
  paid?: boolean;
  /** Max images for multiImageTo3D, and which view labels the provider understands. */
  multiView?: { max: number; min: number; labels?: string[] };
  keyFields: KeyField[];
  options: OptionField[];
}

export interface JobRequest {
  kind: JobKind;
  prompt?: string;
  /** data: URI of an input image (image-to-3D). */
  imageDataUri?: string;
  /** GLB bytes of the model to rig (auto-rig). */
  modelGlb?: Uint8Array;
  heightMeters?: number;
  /** Provider task id of an earlier rigging job (animate). */
  rigTaskId?: string;
  actionIds?: number[];
  options?: Record<string, string | number | boolean>;
  /** Multi-view input (multiImageTo3D): data: URIs with their view labels, front first. */
  images?: { dataUri: string; view: string }[];
  negativePrompt?: string;
  /** Provider-neutral generation settings from the Generate dialog / prompt file (override options). */
  gen?: GenSettings;
}

export interface GenSettings {
  model?: string;
  pose?: "A" | "T" | "none";
  /** Target face count, 0 = provider default. */
  polycount?: number;
  texture?: boolean;
  seed?: number;
}

/** Shown before a paid job is sent. */
export interface CostEstimate {
  /** Provider's own unit. */
  amount: number;
  unit: "credits" | "USD" | "free";
  /** Rough USD equivalent, when the provider publishes one. */
  usd?: number;
  /** Itemised lines, e.g. ["Shape 20", "Texture 10"]. */
  breakdown: string[];
  note?: string;
  /** Problems found while building the request (e.g. unsupported view labels); not fatal. */
  warnings?: string[];
}

export interface JobFile {
  name: string;
  /** Raw bytes of a downloaded GLB. */
  data: Uint8Array;
}

export interface JobSnapshot {
  id: string;
  providerId: string;
  kind: JobKind;
  label: string;
  state: JobState;
  progress: number;
  message: string;
  createdAt: number;
  providerTaskId?: string;
  /** Extra ids the renderer may reuse, e.g. the rig task id for animation. */
  meta?: Record<string, string>;
  error?: string;
}

export interface KeyStatus {
  providerId: string;
  fieldId: string;
  saved: boolean;
  last4?: string;
}
