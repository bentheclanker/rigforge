// Picks the best local-rigger setup for a machine: which GPU, PyTorch build, precision, memory strategy
// and model, or a clear "not supported" with reasons (RigForge's built-in rigger always remains).
// All VRAM figures are RigForge's estimates (UniRig's authors only say "> 8 GB"; SkinTokens' say ≥ 14 GB).
import type { FitStrategy, GpuInfo, Precision, RequirementCheck, RigModelChoice, RigPlan, SystemInfo, TorchBuild } from "../../shared/local-rig-types";
import { MODELS, TORCH_VERSION, pygUrl, torchIndex, weightsMiB } from "./catalog";

/** Peak VRAM (MiB) for UniRig by strategy and precision (fp16 ≈ bf16). */
export const UNIRIG_PEAK: Record<Exclude<FitStrategy, "cpu">, Record<"half" | "fp32", number>> = {
  full: { half: 7000, fp32: 11500 }, // skeleton + skin models resident together, 50k-face proxy
  sequential: { half: 4500, fp32: 7500 }, // one model on the GPU at a time
  chunked: { half: 3500, fp32: 6000 }, // + 20k-face proxy, skinning in vertex chunks
  offload: { half: 2500, fp32: 4000 }, // + skin model weights kept in system RAM (slow)
};
export const SKINTOKENS_PEAK = 14336;
export const STRATEGIES: Exclude<FitStrategy, "cpu">[] = ["full", "sequential", "chunked", "offload"];
/** VRAM kept free for the desktop / other apps, and a safety factor on our estimates. */
export const VRAM_RESERVE_MIB = 1024;
export const SAFETY = 1.1;

const ENV_MIB = 2600; // Python 3.11 + UniRig deps (bpy, open3d, transformers, lightning…)
const TORCH_MIB: Record<TorchBuild, number> = { cu128: 4300, cu126: 4100, cpu: 900 };
const HEADROOM_MIB = 3072; // uv cache / temp during install

export const ccNum = (cc: string | null) => (cc ? Number(cc) : 0);
const verNum = (v: string | null) => {
  if (!v) return 0;
  const [a, b] = v.split(".").map(Number);
  return (a || 0) + (b || 0) / 100;
};
const gib = (mib: number | null) => (mib === null ? "unknown" : `${(mib / 1024).toFixed(mib >= 10240 ? 0 : 1)} GB`);

export function precisionFor(cc: number): Precision {
  if (cc >= 8) return "bf16";
  if (cc >= 7) return "fp16";
  return "fp32"; // Pascal: fp16 runs at 1/64 rate on consumer cards and has no bf16
}

/** PyTorch builds that contain kernels for this compute capability, best first (torch 2.7.1 wheels). */
export function torchBuildsFor(cc: number): ("cu128" | "cu126")[] {
  if (cc >= 10) return ["cu128"]; // Blackwell (sm_100 / sm_120) needs CUDA 12.8+ builds
  if (cc >= 7.5) return ["cu128", "cu126"];
  if (cc >= 6) return ["cu126"]; // Pascal / Volta: dropped from the cu128 builds
  return [];
}
export const BUILD_CUDA: Record<"cu128" | "cu126", number> = { cu128: 12.08, cu126: 12.06 };
export const BUILD_DRIVER: Record<"cu128" | "cu126", string> = { cu128: "570", cu126: "560" };

export interface GpuCandidate {
  gpu: GpuInfo;
  ok: boolean;
  reasons: string[];
  build: "cu128" | "cu126" | null;
  precision: Precision;
  strategy: Exclude<FitStrategy, "cpu"> | null;
  usableMiB: number;
  peakMiB: number;
  skintokens: boolean;
  score: number;
}

export function evaluateGpu(gpu: GpuInfo, sys: SystemInfo): GpuCandidate {
  const reasons: string[] = [];
  const cc = ccNum(gpu.computeCap);
  const base: GpuCandidate = { gpu, ok: false, reasons, build: null, precision: precisionFor(cc), strategy: null, usableMiB: 0, peakMiB: 0, skintokens: false, score: -1 };
  if (gpu.vendor !== "nvidia") {
    reasons.push(gpu.vendor === "amd"
      ? "AMD GPU: UniRig needs CUDA-only packages (spconv, torch-scatter/cluster) with no ROCm builds, and PyTorch ROCm isn't offered for this pipeline on Windows."
      : `${gpu.name}: not an NVIDIA CUDA GPU.`);
    return base;
  }
  if (!cc) {
    reasons.push(`${gpu.name}: compute capability unknown (nvidia-smi missing or too old).`);
    return base;
  }
  if (cc < 6) {
    reasons.push(`${gpu.name}: compute capability ${gpu.computeCap} (Maxwell or older) is below what the PyTorch/spconv wheels support (6.0+).`);
    return base;
  }
  const driverCuda = verNum(sys.driverCuda);
  const builds = torchBuildsFor(cc).filter((b) => !driverCuda || driverCuda >= BUILD_CUDA[b]);
  if (!builds.length) {
    const need = torchBuildsFor(cc)[torchBuildsFor(cc).length - 1];
    reasons.push(`${gpu.name}: the driver (${gpu.driver || "?"}, CUDA ${sys.driverCuda || "?"}) is too old. Update the NVIDIA driver to ${BUILD_DRIVER[need]} or newer (CUDA ${need === "cu128" ? "12.8" : "12.6"}).`);
    return base;
  }
  const build = builds[0];
  const vram = gpu.vramMiB ?? 0;
  const usable = Math.max(0, vram - VRAM_RESERVE_MIB);
  const tier = base.precision === "fp32" ? "fp32" : "half";
  let strategy: Exclude<FitStrategy, "cpu"> | null = null;
  for (const s of STRATEGIES) {
    if (s === "offload" && sys.ramMiB < 16000) continue;
    if (UNIRIG_PEAK[s][tier] * SAFETY <= usable) { strategy = s; break; }
  }
  if (!strategy) {
    reasons.push(`${gpu.name}: ${gib(vram)} of GPU memory is not enough (needs about ${gib(Math.round(UNIRIG_PEAK.offload[tier] * SAFETY + VRAM_RESERVE_MIB))} at ${base.precision}${sys.ramMiB < 16000 ? " and 16 GB of RAM for offloading" : ""}).`);
    return { ...base, build, usableMiB: usable };
  }
  const skintokens = cc >= 8 && build === "cu128" && SKINTOKENS_PEAK * SAFETY <= usable;
  const sRank = 4 - STRATEGIES.indexOf(strategy); // full 4 … offload 1
  const pRank = base.precision === "bf16" ? 3 : base.precision === "fp16" ? 2 : 1;
  // Fit first, then precision (speed), then newer architecture, then memory.
  const score = sRank * 1e6 + pRank * 1e5 + Math.min(99, Math.round(cc * 10)) * 1e3 + Math.min(999, Math.round(vram / 100));
  return { gpu, ok: true, reasons, build, precision: base.precision, strategy, usableMiB: usable, peakMiB: UNIRIG_PEAK[strategy][tier], skintokens, score };
}

export interface PlanOptions {
  /** Force a GPU (index) instead of the automatic pick. */
  gpuIndex?: number;
  /** Also install SkinTokens when the GPU can run it (default true). */
  allowSkinTokens?: boolean;
}

export function choosePlan(sys: SystemInfo, opts: PlanOptions = {}): RigPlan {
  const checks: RequirementCheck[] = [];
  const reasons: string[] = [];
  const warnings: string[] = [];
  const osOk = sys.platform === "win32" || sys.platform === "linux";
  checks.push({ id: "os", label: "Operating system", value: sys.os, status: osOk ? (sys.platform === "win32" ? "ok" : "info") : "fail", detail: osOk ? undefined : "The local rigger needs Windows or Linux (x64)." });
  if (!osOk) reasons.push("macOS isn't supported by the local rigger (no CUDA).");
  if (sys.arch !== "x64") reasons.push(`CPU architecture ${sys.arch} isn't supported (x64 only).`);
  checks.push({ id: "cpu", label: "CPU", value: `${sys.cpu.model} (${sys.cpu.cores} cores / ${sys.cpu.threads} threads)`, status: "info" });

  const ramStatus = sys.ramMiB < 7800 ? "fail" : sys.ramMiB < 15500 ? "warn" : "ok";
  checks.push({ id: "ram", label: "System RAM", value: gib(sys.ramMiB), status: ramStatus, detail: ramStatus === "fail" ? "At least 8 GB is needed." : ramStatus === "warn" ? "16 GB recommended; close other apps while rigging." : undefined });
  if (ramStatus === "fail") reasons.push(`Only ${gib(sys.ramMiB)} of RAM; the rigger needs at least 8 GB.`);
  if (ramStatus === "warn") warnings.push("Less than 16 GB of RAM: close other apps while rigging.");

  if (sys.nvidiaSmi) checks.push({ id: "driver", label: "NVIDIA driver", value: `${sys.gpus.find((g) => g.vendor === "nvidia")?.driver || "?"} (CUDA ${sys.driverCuda || "?"})`, status: "info" });
  else checks.push({ id: "driver", label: "NVIDIA driver", value: "not found", status: sys.gpus.some((g) => g.vendor === "nvidia") ? "warn" : "info", detail: sys.gpus.some((g) => g.vendor === "nvidia") ? "nvidia-smi isn't available: install or update the NVIDIA driver." : undefined });

  const cands = sys.gpus.map((g) => evaluateGpu(g, sys));
  for (const c of cands) {
    const g = c.gpu;
    const val = `${g.name} · ${gib(g.vramMiB)}${g.computeCap ? ` · sm_${g.computeCap.replace(".", "")}` : ""}`;
    checks.push({ id: `gpu${g.index}`, label: `GPU ${g.index}`, value: val, status: c.ok ? "ok" : "warn", detail: c.ok ? `${c.precision}, PyTorch ${c.build}, ${c.strategy}` : c.reasons.join(" ") });
  }
  if (!sys.gpus.length) checks.push({ id: "gpu", label: "GPU", value: "none detected", status: "warn" });

  let pick: GpuCandidate | undefined;
  const okC = cands.filter((c) => c.ok);
  if (opts.gpuIndex !== undefined) pick = okC.find((c) => c.gpu.index === opts.gpuIndex);
  if (!pick) pick = okC.sort((a, b) => b.score - a.score)[0];

  let device: RigPlan["device"] = null, build: TorchBuild = "cpu", precision: Precision = "fp32", strategy: FitStrategy = "cpu";
  const models: RigModelChoice[] = [];
  if (pick) {
    device = "cuda";
    build = pick.build!;
    precision = pick.precision;
    strategy = pick.strategy!;
    models.push({ id: "unirig", label: "UniRig (default, any shape)", peakMiB: pick.peakMiB, downloadMiB: weightsMiB(MODELS.unirig), weightsAi: true });
    if (pick.skintokens && opts.allowSkinTokens !== false) models.push({ id: "skintokens", label: "SkinTokens (best quality, ≥ 14 GB)", peakMiB: SKINTOKENS_PEAK, downloadMiB: weightsMiB(MODELS.skintokens), weightsAi: true });
    for (const c of okC) if (c !== pick) warnings.push(`Also usable: ${c.gpu.name} (${c.precision}, ${c.strategy}). Using ${pick.gpu.name} because it ${pick.strategy !== c.strategy ? "fits the model with less swapping" : pick.precision !== c.precision ? `runs ${pick.precision} (faster) instead of ${c.precision}` : "is newer / has more memory"}.`);
    if (ccNum(pick.gpu.computeCap) >= 10) warnings.push("Blackwell GPU: spconv (used by UniRig's skin-weight model) has no published sm_120 kernels yet. If AI weights fail, RigForge keeps the AI bones and computes heat weights instead.");
    if (strategy === "offload") warnings.push("Low GPU memory: the skin model is offloaded to system RAM, so rigging will be slow.");
    if (precision === "fp32") warnings.push(`${pick.gpu.name} has no fast half precision; running in fp32.`);
  } else if (osOk && sys.arch === "x64") {
    // CPU fallback: AI skeleton only (heat weights in RigForge), slow but feasible on a decent CPU.
    for (const c of cands) reasons.push(...c.reasons);
    if (sys.ramMiB >= 15500 && sys.cpu.threads >= 8) {
      device = "cpu";
      models.push({ id: "unirig", label: "UniRig skeleton on CPU (experimental)", peakMiB: 0, downloadMiB: weightsMiB(MODELS.unirig), weightsAi: false });
      warnings.push("No supported GPU: the AI skeleton runs on the CPU (several minutes per model) and weights use RigForge's heat solver.");
    } else {
      reasons.push(`No supported NVIDIA GPU, and CPU mode needs 16 GB of RAM and 8+ threads (found ${gib(sys.ramMiB)}, ${sys.cpu.threads} threads).`);
    }
  }

  const disk = ENV_MIB + TORCH_MIB[build] + models.reduce((a, m) => a + m.downloadMiB, 0) + HEADROOM_MIB;
  const diskOk = sys.diskFreeMiB === null || sys.diskFreeMiB >= disk;
  checks.push({ id: "disk", label: "Free disk", value: `${gib(sys.diskFreeMiB)} free · needs ${gib(disk)}`, status: sys.diskFreeMiB === null ? "warn" : diskOk ? "ok" : "fail", detail: `Install folder: ${sys.installDir}` });
  if (!diskOk && models.length) reasons.push(`Not enough disk space: ${gib(sys.diskFreeMiB)} free on the install drive, ${gib(disk)} needed.`);

  const supported = models.length > 0 && diskOk && ramStatus !== "fail" && osOk && sys.arch === "x64";
  if (supported && device === "cpu") reasons.unshift("Falling back to CPU.");
  const g = pick?.gpu ?? null;
  const summary = !supported
    ? "The local AI rigger isn't supported on this PC. RigForge's built-in rigger still works."
    : device === "cuda"
      ? `${g!.name} · ${precision} · PyTorch ${TORCH_VERSION}+${build} · ${strategy === "full" ? "both models in GPU memory" : strategy === "sequential" ? "one model at a time" : strategy === "chunked" ? "chunked (smaller proxy)" : "CPU offload"} · ${models.map((m) => m.id === "unirig" ? "UniRig" : "SkinTokens").join(" + ")}`
      : "CPU mode (experimental): AI skeleton on the CPU + RigForge heat weights";
  return {
    supported, summary, reasons: supported ? reasons.filter((r) => r === "Falling back to CPU." || device === "cpu") : reasons, warnings, checks,
    device: supported ? device : null, gpu: supported ? g : null,
    cudaVisibleDevices: supported && device === "cuda" ? String(g!.index) : device === "cpu" ? "" : null,
    torch: { build, version: TORCH_VERSION, indexUrl: torchIndex(build), pygUrl: pygUrl(build), spconv: build === "cpu" ? "spconv" : "spconv-cu126" },
    precision, strategy,
    proxyFaces: strategy === "chunked" || strategy === "offload" || strategy === "cpu" ? 20000 : 50000,
    skinChunk: strategy === "chunked" || strategy === "offload" ? 8192 : 0,
    models: supported ? models : [], defaultModel: supported ? "unirig" : null,
    diskNeededMiB: disk, builtinFallback: true,
  };
}

/** Launch re-check: compares the installed plan's GPU/driver with what's there now. */
export function recheck(installed: RigPlan, sys: SystemInfo): { changed: boolean; messages: string[] } {
  const messages: string[] = [];
  if (installed.device === "cuda" && installed.gpu) {
    const now = sys.gpus.find((g) => g.vendor === "nvidia" && g.name === installed.gpu!.name && (g.pciBusId ?? null) === (installed.gpu!.pciBusId ?? null))
      ?? sys.gpus.find((g) => g.vendor === "nvidia" && g.name === installed.gpu!.name);
    if (!now) messages.push(`The GPU the rigger was set up for (${installed.gpu.name}) wasn't found.`);
    else {
      if (now.index !== installed.gpu.index) messages.push(`${now.name} moved from GPU ${installed.gpu.index} to GPU ${now.index}; RigForge will use the new index.`);
      const need = BUILD_CUDA[installed.torch.build as "cu128" | "cu126"];
      if (need && sys.driverCuda && verNum(sys.driverCuda) < need) messages.push(`The NVIDIA driver now supports only CUDA ${sys.driverCuda}; the installed PyTorch (${installed.torch.build}) needs ${need === 12.08 ? "12.8" : "12.6"}. Update the driver or press Repair.`);
    }
  }
  const fresh = choosePlan(sys);
  if (fresh.supported && fresh.gpu && installed.gpu && fresh.gpu.name !== installed.gpu.name) messages.push(`A better setup is available: ${fresh.summary}. Press Repair to switch.`);
  if (fresh.supported && installed.device === "cpu" && fresh.device === "cuda") messages.push(`A supported GPU is now available (${fresh.gpu!.name}). Press Repair to switch from CPU mode.`);
  return { changed: messages.length > 0, messages };
}
