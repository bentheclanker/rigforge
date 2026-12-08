import type { InstallState, LocalRigRequest, LocalRigResult, LocalRigServerState, RigPlan, SystemInfo } from "./local-rig-types";
import type { MeshyFormat, MeshyListPage, MeshyListType, MeshyModelItem } from "./meshy-library-types";
import type { CostEstimate, JobRequest, JobSnapshot, KeyStatus, ProviderInfo } from "./ai-types";
import type { LibraryEntry, LibraryFile, LibraryResult, LibrarySummary } from "./library-types";

export interface OpenedFile { name: string; path: string; data: Uint8Array }

export interface RigForgeBridge {
  platform: string;
  appInfo(): Promise<{ version: string; encryption: string; encryptionAvailable: boolean; userData: string }>;
  openFile(filters: { name: string; extensions: string[] }[], title?: string): Promise<OpenedFile | null>;
  saveFile(defaultName: string, data: Uint8Array, filters: { name: string; extensions: string[] }[]): Promise<string | null>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  providers(): Promise<ProviderInfo[]>;
  keyStatus(providerId: string): Promise<KeyStatus[]>;
  setKey(providerId: string, fieldId: string, value: string): Promise<KeyStatus[]>;
  removeKey(providerId: string, fieldId: string): Promise<KeyStatus[]>;
  testKey(providerId: string): Promise<{ ok: boolean; message: string }>;
  getSettings(): Promise<any>;
  setSettings(patch: any): Promise<any>;
  startJob(providerId: string, req: JobRequest, label: string): Promise<JobSnapshot>;
  cancelJob(id: string): Promise<void>;
  listJobs(): Promise<JobSnapshot[]>;
  meshyList(opts: { type?: MeshyListType; page?: number; pageSize?: number }): Promise<MeshyListPage>;
  meshyDownload(id: string, type: string, format?: MeshyFormat): Promise<{ name: string; data: Uint8Array; format: MeshyFormat; item: MeshyModelItem }>;
  meshyThumb(url: string): Promise<string | null>;
  meshyAnimations(search: string): Promise<{ action_id: number; name: string; category: string }[]>;
  onJobUpdate(cb: (job: JobSnapshot) => void): void;
  onJobResult(cb: (job: JobSnapshot, files: { name: string; data: Uint8Array }[]) => void): void;
  localRigDetect(gpuIndex?: number | null): Promise<{ sys: SystemInfo; plan: RigPlan }>;
  localRigState(): Promise<InstallState>;
  localRigInstall(gpuIndex?: number | null): Promise<InstallState>;
  localRigCancelInstall(): Promise<void>;
  localRigUninstall(): Promise<InstallState>;
  localRigServerState(): Promise<LocalRigServerState>;
  localRigServerStart(): Promise<LocalRigServerState>;
  localRigServerStop(): Promise<LocalRigServerState>;
  localRigRun(req: LocalRigRequest, key: string): Promise<LocalRigResult>;
  localRigCancel(key: string): Promise<void>;
  localRigOpenDir(): Promise<string>;
  /** kind: "install" (InstallState) | "log" (string) | "server" (LocalRigServerState) | "progress" (job state + key). */
  onLocalRig(cb: (kind: string, payload: any) => void): void;
  setTitle(title: string): void;
  vgPickInput(): Promise<string | null>;
  vgPickRfvg(): Promise<string | null>;
  vgPickOutput(defaultName: string): Promise<string | null>;
  vgBuildFile(id: string, input: string, output: string): Promise<VGBuildResult>;
  vgBuildMesh(id: string, name: string, mesh: { positions: Float32Array; indices: Uint32Array; colors?: Uint8Array }, output: string): Promise<VGBuildResult>;
  vgOpen(path: string): Promise<{ handle: number; size: number; name: string; path: string; tables: Uint8Array }>;
  vgRead(handle: number, offset: number, length: number): Promise<Uint8Array>;
  vgClose(handle: number): Promise<void>;
  onVgProgress(cb: (id: string, msg: string, fraction: number | null) => void): void;
  estimateCost(providerId: string, req: JobRequest): Promise<CostEstimate | null>;
  libDir(): Promise<string>;
  libList(query: string): Promise<LibrarySummary[]>;
  libGet(id: string): Promise<LibraryEntry>;
  libSave(entry: Partial<LibraryEntry> & Pick<LibraryEntry, "name" | "spec" | "sources" | "views" | "results">, files?: LibraryFile[]): Promise<LibraryEntry>;
  libDuplicate(id: string): Promise<LibraryEntry>;
  libRemove(id: string): Promise<void>;
  libAddResult(id: string, result: Omit<LibraryResult, "model" | "thumbnail" | "rfvg">, files?: { model?: LibraryFile; thumbnail?: LibraryFile }): Promise<LibraryEntry>;
  libAttach(id: string, patch: { rfvg?: string }): Promise<LibraryEntry>;
  libRead(id: string, name: string): Promise<Uint8Array>;
  libFilePath(id: string, name: string): Promise<string>;
  libReveal(id?: string): Promise<string>;
  /** Absolute path of a dropped/picked File (Electron webUtils), or "" in tests. */
  pathForFile(file: File): string;
  genReadRelative(baseFile: string, rel: string): Promise<OpenedFile>;
}

export interface VGBuildResult {
  stats: Record<string, number>;
  prep: Record<string, number>;
  seconds: number;
  bytes: number;
  workers: number;
  loadSeconds?: number;
  inputBytes?: number;
  warnings?: string[];
}
