import type { AIProvider } from "./provider";
import { meshyProvider } from "./meshy";
import { makeCustomProvider, CustomConfig } from "./custom";

// Register new providers here. Each one is a single module implementing AIProvider.
export function buildRegistry(getCustomConfig: () => CustomConfig): Map<string, AIProvider> {
  const list: AIProvider[] = [meshyProvider, makeCustomProvider(getCustomConfig)];
  return new Map(list.map((p) => [p.info.id, p]));
}
