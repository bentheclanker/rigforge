import * as fs from "node:fs";
import * as path from "node:path";
import { CustomConfig, defaultCustomConfig } from "./ai/custom";

export interface AppSettings {
  baseUrls: Record<string, string>;
  custom: CustomConfig;
  decimateThreshold: number;
  decimateTarget: number;
  defaultProvider: string;
  /** Generate dialog: post-step toggles remembered per preset id, the last preset, and the last generator. */
  genPresets: Record<string, { cleanup: boolean; rig: "none" | "humanoid" | "meshy"; virtualGeometry: boolean }>;
  genLastPreset: string;
  genProvider: string;
  /** Local AI rigger choices (Rig tab). */
  localRig: { weights: "ai" | "heat"; model: "unirig" | "skintokens"; mixamo: boolean; fingers: boolean };
}

export const defaultSettings: AppSettings = {
  baseUrls: {},
  custom: defaultCustomConfig,
  decimateThreshold: 200000,
  decimateTarget: 100000,
  defaultProvider: "meshy",
  genPresets: {},
  genLastPreset: "character",
  genProvider: "meshy",
  localRig: { weights: "ai", model: "unirig", mixamo: true, fingers: true },
};

export class SettingsStore {
  data: AppSettings;
  constructor(private file: string) {
    let loaded: Partial<AppSettings> = {};
    try {
      loaded = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      /* first run */
    }
    this.data = { ...defaultSettings, ...loaded, custom: { ...defaultCustomConfig, ...(loaded.custom || {}) } };
  }
  update(patch: Partial<AppSettings>) {
    this.data = { ...this.data, ...patch, custom: { ...this.data.custom, ...(patch.custom || {}) } };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
  }
}
