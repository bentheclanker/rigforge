import * as fs from "node:fs";
import * as path from "node:path";
import { CustomConfig, defaultCustomConfig } from "./ai/custom";

export interface AppSettings {
  baseUrls: Record<string, string>;
  custom: CustomConfig;
  decimateThreshold: number;
  decimateTarget: number;
  defaultProvider: string;
}

export const defaultSettings: AppSettings = {
  baseUrls: {},
  custom: defaultCustomConfig,
  decimateThreshold: 200000,
  decimateTarget: 100000,
  defaultProvider: "meshy",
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
