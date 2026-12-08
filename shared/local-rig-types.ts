/** Optional local AI auto-rigger: shared types (main process ↔ renderer). */

export type GpuVendor = "nvidia" | "amd" | "intel" | "other";

export interface GpuInfo {
  /** nvidia-smi index (PCI bus order) for NVIDIA GPUs, else the adapter's position. */
  index: number;
  vendor: GpuVendor;
  name: string;
  /** Total / free memory in MiB (null if unknown: WMI caps AdapterRAM at 4 GiB). */
  vramMiB: number | null;
  freeMiB: number | null;
  driver: string | null;
  /** CUDA compute capability, e.g. "12.0" (NVIDIA only). */
  computeCap: string | null;
  pciBusId?: string | null;
}

export interface SystemInfo {
  platform: string;
  arch: string;
  os: string;
  cpu: { model: string; cores: number; threads: number };
  ramMiB: number;
  freeRamMiB: number;
  /** Free space where local-ai is installed, MiB (null if unknown). */
  diskFreeMiB: number | null;
  installDir: string;
  gpus: GpuInfo[];
  /** Max CUDA version the NVIDIA driver supports, from nvidia-smi's header ("13.0"). */
  driverCuda: string | null;
  nvidiaSmi: boolean;
  /** Messages about detection itself (missing tools, timeouts). */
  notes: string[];
  detectedAt: number;
}

export type Precision = "bf16" | "fp16" | "fp32";
export type RigModelId = "unirig" | "skintokens";
export type FitStrategy = "full" | "sequential" | "chunked" | "offload" | "cpu";
export type TorchBuild = "cu128" | "cu126" | "cpu";

export interface RigModelChoice {
  id: RigModelId;
  label: string;
  /** Peak VRAM estimate (MiB) for the chosen precision/strategy. */
  peakMiB: number;
  downloadMiB: number;
  weightsAi: boolean;
}

export interface RequirementCheck {
  id: string;
  label: string;
  value: string;
  status: "ok" | "warn" | "fail" | "info";
  detail?: string;
}

export interface RigPlan {
  supported: boolean;
  /** One-line summary for the UI. */
  summary: string;
  /** Why it isn't supported (or why it fell back). */
  reasons: string[];
  warnings: string[];
  checks: RequirementCheck[];
  device: "cuda" | "cpu" | null;
  gpu: GpuInfo | null;
  /** Value for CUDA_VISIBLE_DEVICES (with CUDA_DEVICE_ORDER=PCI_BUS_ID). */
  cudaVisibleDevices: string | null;
  torch: { build: TorchBuild; version: string; indexUrl: string; pygUrl: string | null; spconv: string | null };
  precision: Precision;
  strategy: FitStrategy;
  /** UniRig extract step: target face count for the proxy sent to the model. */
  proxyFaces: number;
  /** Skinning-model vertex chunk (0 = whole mesh at once). */
  skinChunk: number;
  models: RigModelChoice[];
  defaultModel: RigModelId | null;
  diskNeededMiB: number;
  /** Always true: RigForge's built-in rigger stays available. */
  builtinFallback: true;
}

export interface InstallStepInfo {
  id: string;
  label: string;
  status: "pending" | "running" | "done" | "skipped" | "failed";
  detail?: string;
  progress?: number | null;
}

export interface InstallState {
  installed: boolean;
  dir: string;
  manifest: LocalRigManifest | null;
  running: boolean;
  steps: InstallStepInfo[];
  error?: string;
  /** Set when the launch re-check found the hardware/driver changed since install. */
  recheck?: { changed: boolean; messages: string[] };
}

export interface LocalRigManifest {
  version: 1;
  installedAt: number;
  rigforgeVersion: string;
  plan: RigPlan;
  steps: Record<string, { at: number; sha256?: string }>;
  sources: { name: string; url: string; revision?: string; licence: string }[];
}

export interface LocalRigServerState {
  running: boolean;
  port: number | null;
  mock: boolean;
  device?: string;
  models?: string[];
  error?: string;
  log?: string[];
}

export type RigWeightsMode = "ai" | "heat";

export interface LocalRigRequest {
  /** Proxy mesh in world space (decimated for inference). */
  positions: Float32Array | number[];
  faces: Uint32Array | number[];
  model?: RigModelId;
  weights: RigWeightsMode;
  seed?: number;
  /** Hint for the mock and for naming ("humanoid" | "creature" | "prop" | "auto"). */
  category?: string;
}

export interface LocalRigJoint {
  name: string;
  parent: number | null;
  head: [number, number, number];
  tail: [number, number, number];
}

export interface LocalRigResult {
  joints: LocalRigJoint[];
  /** Vertices the model ran on (same frame as the joints). Used to align back onto the proxy. */
  vertices: number[];
  /** Optional AI skin weights: per-vertex sparse lists over `skinVertices` (or `vertices`). */
  skin?: { vertices?: number[]; index: number[][]; weight: number[][] } | null;
  model: string;
  device: string;
  seconds: number;
  warnings?: string[];
}

export interface LocalRigJobState {
  id: string;
  status: "queued" | "running" | "done" | "error" | "canceled";
  progress: number;
  stage: string;
  message?: string;
}
