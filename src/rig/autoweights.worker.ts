import { computeAutoWeights, AutoWeightInput } from "./autoweights";

self.onmessage = (e: MessageEvent<AutoWeightInput>) => {
  try {
    const result = computeAutoWeights(e.data, (p) => (self as any).postMessage({ progress: p }));
    (self as any).postMessage({ result });
  } catch (err: any) {
    (self as any).postMessage({ error: err?.message || String(err) });
  }
};
