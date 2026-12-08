import type { AIProvider } from "./provider";
import { meshyProvider } from "./meshy";
import { makeCustomProvider, CustomConfig } from "./custom";
import { tripoProvider } from "./tripo";
import { rodinProvider } from "./rodin";
import { localProvider } from "./local";

// Register new providers here. Each one is a single module implementing AIProvider.
export function buildRegistry(getCustomConfig: () => CustomConfig): Map<string, AIProvider> {
  const list: AIProvider[] = [meshyProvider, tripoProvider, rodinProvider, localProvider, makeCustomProvider(getCustomConfig)];
  return new Map(list.map((p) => [p.info.id, p]));
}
