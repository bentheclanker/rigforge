// Types shared by the main process (which runs AI jobs) and the renderer (which shows them).

export type JobKind = "textTo3D" | "imageTo3D" | "autoRig" | "animate";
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
