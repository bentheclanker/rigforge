import * as fs from "node:fs";
import * as path from "node:path";
import type { KeyStatus } from "../shared/ai-types";

export interface Crypto {
  isAvailable(): boolean;
  encrypt(plain: string): Buffer;
  decrypt(cipher: Buffer): string;
  backend(): string;
}

type Store = Record<string, Record<string, string>>; // provider -> field -> base64 ciphertext

/**
 * Stores API keys encrypted with Electron safeStorage (Windows DPAPI on Windows).
 * Plain keys never leave the main process and are never logged.
 */
export class KeyVault {
  private store: Store = {};
  constructor(private file: string, private crypto: Crypto) {
    try {
      this.store = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      this.store = {};
    }
  }

  private persist() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.store, null, 2), { mode: 0o600 });
  }

  set(providerId: string, fieldId: string, value: string) {
    const v = value.trim();
    if (!v) return this.remove(providerId, fieldId);
    if (!this.crypto.isAvailable()) throw new Error("Secure storage is not available on this system, so the key was not saved.");
    this.store[providerId] = this.store[providerId] || {};
    this.store[providerId][fieldId] = this.crypto.encrypt(v).toString("base64");
    this.persist();
  }

  remove(providerId: string, fieldId: string) {
    if (this.store[providerId]) {
      delete this.store[providerId][fieldId];
      if (!Object.keys(this.store[providerId]).length) delete this.store[providerId];
      this.persist();
    }
  }

  get(providerId: string): Record<string, string> {
    const out: Record<string, string> = {};
    const entry = this.store[providerId] || {};
    for (const [k, v] of Object.entries(entry)) {
      try {
        out[k] = this.crypto.decrypt(Buffer.from(v, "base64"));
      } catch {
        /* unreadable (e.g. copied from another Windows user) */
      }
    }
    return out;
  }

  status(providerId: string, fieldIds: string[]): KeyStatus[] {
    const keys = this.get(providerId);
    return fieldIds.map((f) => ({ providerId, fieldId: f, saved: !!keys[f], last4: keys[f] ? keys[f].slice(-4) : undefined }));
  }

  rawFileContents(): string {
    return JSON.stringify(this.store);
  }
}
