import type { JobRequest, JobSnapshot, KeyStatus, ProviderInfo } from "./ai-types";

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
  meshyAnimations(search: string): Promise<{ action_id: number; name: string; category: string }[]>;
  onJobUpdate(cb: (job: JobSnapshot) => void): void;
  onJobResult(cb: (job: JobSnapshot, files: { name: string; data: Uint8Array }[]) => void): void;
  setTitle(title: string): void;
}
