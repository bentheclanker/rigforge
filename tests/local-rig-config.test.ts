// Local AI rigger: system-detection parsing and automatic configuration (table-driven).
import { describe, expect, it } from "vitest";
import { cudaForDriver, detectSystem, guessComputeCap, mergeGpus, parseDriverCuda, parseLspci, parseNvidiaSmiCsv, parseWin32VideoControllers } from "../electron/local-rig/sysinfo";
import { choosePlan, recheck } from "../electron/local-rig/config";
import type { GpuInfo, SystemInfo } from "../shared/local-rig-types";

// The owner's PC: RTX 5060 8 GB + GTX 1080 Ti 11 GB, driver 621.40, 16 GB RAM, Windows.
export const OWNER_SMI = `0, NVIDIA GeForce RTX 5060, 8151, 7420, 621.40, 12.0, 00000000:01:00.0
1, NVIDIA GeForce GTX 1080 Ti, 11264, 11080, 621.40, 6.1, 00000000:02:00.0
`;
const SMI_HEADER = `+-----------------------------------------------------------------------------------------+
| NVIDIA-SMI 621.40                 Driver Version: 621.40         CUDA Version: 13.1     |
|-----------------------------------------+------------------------+----------------------+`;

const gpu = (p: Partial<GpuInfo> & Pick<GpuInfo, "name">): GpuInfo => ({ index: 0, vendor: "nvidia", vramMiB: 8192, freeMiB: null, driver: "621.40", computeCap: null, ...p });
const sys = (p: Partial<SystemInfo>): SystemInfo => ({
  platform: "win32", arch: "x64", os: "Windows_NT 10.0.26100", cpu: { model: "AMD Ryzen 7 7700", cores: 8, threads: 16 },
  ramMiB: 16_000, freeRamMiB: 9000, diskFreeMiB: 200_000, installDir: "C:\\Users\\u\\AppData\\Local\\RigForge\\local-ai",
  gpus: [], driverCuda: "13.1", nvidiaSmi: true, notes: [], detectedAt: 0, ...p,
});

describe("parsers", () => {
  it("parses nvidia-smi CSV (dual GPU)", () => {
    const g = parseNvidiaSmiCsv(OWNER_SMI);
    expect(g).toEqual([
      { index: 0, vendor: "nvidia", name: "NVIDIA GeForce RTX 5060", vramMiB: 8151, freeMiB: 7420, driver: "621.40", computeCap: "12.0", pciBusId: "00000000:01:00.0" },
      { index: 1, vendor: "nvidia", name: "NVIDIA GeForce GTX 1080 Ti", vramMiB: 11264, freeMiB: 11080, driver: "621.40", computeCap: "6.1", pciBusId: "00000000:02:00.0" },
    ]);
  });
  it("tolerates [N/A] fields, CRLF and blank lines", () => {
    const g = parseNvidiaSmiCsv("0, Tesla K80, 11441, [N/A], 470.82, [N/A], [N/A]\r\n\r\ngarbage\n");
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ computeCap: null, freeMiB: null, pciBusId: null });
  });
  it("reads the driver's CUDA version, or derives it from the driver branch", () => {
    expect(parseDriverCuda(SMI_HEADER)).toBe("13.1");
    expect(parseDriverCuda("no header")).toBeNull();
    expect([cudaForDriver("621.40"), cudaForDriver("572.16"), cudaForDriver("566.36"), cudaForDriver("531.0"), cudaForDriver(null)]).toEqual(["13.0", "12.8", "12.6", "12.1", null]);
  });
  it("parses Win32_VideoController JSON (single object or array; 4 GiB AdapterRAM cap)", () => {
    const one = parseWin32VideoControllers(JSON.stringify({ Name: "AMD Radeon RX 7800 XT", AdapterRAM: 4293918720, DriverVersion: "32.0.12011.1036", PNPDeviceID: "PCI\\VEN_1002&DEV_747E" }));
    expect(one).toEqual([{ index: 0, vendor: "amd", name: "AMD Radeon RX 7800 XT", vramMiB: null, freeMiB: null, driver: "32.0.12011.1036", computeCap: null }]);
    const many = parseWin32VideoControllers(JSON.stringify([
      { Name: "Intel(R) UHD Graphics 770", AdapterRAM: 2147479552, PNPDeviceID: "PCI\\VEN_8086&DEV_4680" },
      { Name: "NVIDIA GeForce RTX 3060", AdapterRAM: 4293918720, PNPDeviceID: "PCI\\VEN_10DE&DEV_2504" },
      { Name: "Microsoft Basic Display Adapter", AdapterRAM: 0 },
    ]));
    expect(many.map((g) => [g.vendor, g.vramMiB, g.computeCap])).toEqual([["intel", 2048, null], ["nvidia", null, "8.6"]]);
    expect(parseWin32VideoControllers("not json")).toEqual([]);
  });
  it("parses lspci and merges adapters (nvidia-smi wins for NVIDIA)", () => {
    const l = parseLspci("00:02.0 VGA compatible controller: Intel Corporation AlderLake-S GT1 (rev 0c)\n01:00.0 VGA compatible controller [0300]: NVIDIA Corporation GA106 [GeForce RTX 3060]\n");
    expect(l.map((g) => g.vendor)).toEqual(["intel", "nvidia"]);
    const merged = mergeGpus(parseNvidiaSmiCsv(OWNER_SMI), l);
    expect(merged.map((g) => [g.index, g.vendor])).toEqual([[0, "nvidia"], [1, "nvidia"], [2, "intel"]]);
  });
  it("guesses compute capability from names", () => {
    expect(["GeForce RTX 5060", "RTX 4090", "GTX 1080 Ti", "GTX 1660 SUPER", "Tesla V100", "GTX 970"].map(guessComputeCap)).toEqual(["12.0", "8.9", "6.1", "7.5", "7.0", "5.2"]);
  });
  it("detectSystem runs the injected commands", async () => {
    const calls: string[] = [];
    const s = await detectSystem(async (cmd, args) => {
      calls.push(`${cmd} ${args[0] || ""}`);
      if (cmd === "nvidia-smi") return { code: 0, stdout: args.length ? OWNER_SMI : SMI_HEADER, stderr: "" };
      if (cmd === "lspci") return { code: 0, stdout: "", stderr: "" };
      throw new Error("ENOENT");
    }, "/tmp");
    expect(s.gpus.map((g) => g.name)).toEqual(["NVIDIA GeForce RTX 5060", "NVIDIA GeForce GTX 1080 Ti"]);
    expect(s.driverCuda).toBe("13.1");
    expect(s.nvidiaSmi).toBe(true);
    expect(s.ramMiB).toBeGreaterThan(0);
    expect(calls[0]).toMatch(/^nvidia-smi --query-gpu=/);
  });
  it("detectSystem copes with no NVIDIA driver", async () => {
    const s = await detectSystem(async () => { throw new Error("ENOENT"); }, "/tmp");
    expect(s.nvidiaSmi).toBe(false);
    expect(s.notes.join(" ")).toMatch(/nvidia-smi not found/);
  });
});

const owner = sys({ gpus: parseNvidiaSmiCsv(OWNER_SMI) });

describe("choosePlan (table)", () => {
  const cases: { name: string; s: SystemInfo; expect: Partial<Record<string, unknown>>; reason?: RegExp; warn?: RegExp }[] = [
    { name: "owner PC: dual GPU picks the RTX 5060 (Blackwell, bf16, cu128)", s: owner,
      expect: { supported: true, device: "cuda", gpuName: "NVIDIA GeForce RTX 5060", build: "cu128", precision: "bf16", strategy: "sequential", cuda: "0", models: "unirig", proxyFaces: 50000 }, warn: /Also usable: NVIDIA GeForce GTX 1080 Ti \(fp32, sequential\).*runs bf16/ },
    { name: "Blackwell 8 GB alone", s: sys({ gpus: [gpu({ name: "RTX 5060", vramMiB: 8151, computeCap: "12.0" })] }),
      expect: { supported: true, build: "cu128", precision: "bf16", strategy: "sequential", models: "unirig" }, warn: /spconv/ },
    { name: "Pascal 11 GB alone: cu126 + fp32", s: sys({ gpus: [gpu({ name: "GTX 1080 Ti", vramMiB: 11264, computeCap: "6.1" })] }),
      expect: { supported: true, build: "cu126", precision: "fp32", strategy: "sequential", models: "unirig" }, warn: /fp32/ },
    { name: "Pascal 8 GB: chunked", s: sys({ gpus: [gpu({ name: "GTX 1080", vramMiB: 8192, computeCap: "6.1" })] }),
      expect: { supported: true, build: "cu126", precision: "fp32", strategy: "chunked", proxyFaces: 20000 } },
    { name: "Turing 6 GB: fp16, one model at a time", s: sys({ gpus: [gpu({ name: "GTX 1660", vramMiB: 6144, computeCap: "7.5" })] }),
      expect: { supported: true, precision: "fp16", strategy: "sequential", build: "cu128" } },
    { name: "4 GB Ampere: offload fp16 (bf16)", s: sys({ gpus: [gpu({ name: "RTX 3050 Laptop", vramMiB: 4096, computeCap: "8.6" })] }),
      expect: { supported: true, precision: "bf16", strategy: "offload" }, warn: /slow/ },
    { name: "4 GB Ampere with 8 GB RAM: CPU fallback refused too", s: sys({ ramMiB: 8192, cpu: { model: "i5", cores: 4, threads: 8 }, gpus: [gpu({ name: "RTX 3050 Laptop", vramMiB: 4096, computeCap: "8.6" })] }),
      expect: { supported: false }, reason: /not enough|CPU mode needs 16 GB/ },
    { name: "RTX 4090 24 GB: full + SkinTokens", s: sys({ ramMiB: 65536, gpus: [gpu({ name: "RTX 4090", vramMiB: 24564, computeCap: "8.9" })] }),
      expect: { supported: true, strategy: "full", models: "unirig,skintokens", precision: "bf16" } },
    { name: "dual GPU prefers the one that fits fully (3090 over 4060)", s: sys({ gpus: [gpu({ index: 0, name: "RTX 4060", vramMiB: 8188, computeCap: "8.9" }), gpu({ index: 1, name: "RTX 3090", vramMiB: 24576, computeCap: "8.6" })] }),
      expect: { gpuName: "RTX 3090", cuda: "1", strategy: "full" } },
    { name: "AMD only: CPU fallback (16 GB, 16 threads)", s: sys({ nvidiaSmi: false, driverCuda: null, gpus: [{ index: 0, vendor: "amd", name: "AMD Radeon RX 7800 XT", vramMiB: null, freeMiB: null, driver: null, computeCap: null }] }),
      expect: { supported: true, device: "cpu", build: "cpu", strategy: "cpu", models: "unirig", cuda: "" }, reason: /AMD GPU/ },
    { name: "no GPU, weak CPU: not supported", s: sys({ nvidiaSmi: false, driverCuda: null, ramMiB: 16000, cpu: { model: "Celeron", cores: 2, threads: 4 }, gpus: [] }),
      expect: { supported: false, device: null, models: "" }, reason: /CPU mode needs/ },
    { name: "low disk", s: { ...owner, diskFreeMiB: 6000 },
      expect: { supported: false }, reason: /Not enough disk space/ },
    { name: "old driver for Blackwell", s: sys({ driverCuda: "12.4", gpus: [gpu({ name: "RTX 5070", vramMiB: 12227, computeCap: "12.0", driver: "551.86" })] }),
      expect: { supported: true, device: "cpu" }, reason: /driver .* too old.*570/ },
    { name: "Maxwell: too old", s: sys({ cpu: { model: "i3", cores: 2, threads: 4 }, gpus: [gpu({ name: "GTX 970", vramMiB: 4096, computeCap: "5.2" })] }),
      expect: { supported: false }, reason: /Maxwell/ },
    { name: "macOS", s: sys({ platform: "darwin", os: "Darwin", gpus: [] }), expect: { supported: false }, reason: /macOS/ },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const p = choosePlan(c.s);
      const got: Record<string, unknown> = {
        supported: p.supported, device: p.device, gpuName: p.gpu?.name, build: p.torch.build, precision: p.precision, strategy: p.strategy,
        cuda: p.cudaVisibleDevices, models: p.models.map((m) => m.id).join(","), proxyFaces: p.proxyFaces,
      };
      for (const [k, v] of Object.entries(c.expect)) expect(got[k], `${k} (${p.summary} | ${p.reasons.join(" / ")})`).toEqual(v);
      if (c.reason) expect(p.reasons.join("\n")).toMatch(c.reason);
      if (c.warn) expect(p.warnings.join("\n")).toMatch(c.warn);
      expect(p.builtinFallback).toBe(true);
    });
  }
  it("owner PC report lists both GPUs, RAM and disk", () => {
    const p = choosePlan(owner);
    expect(p.checks.map((c) => c.id)).toEqual(expect.arrayContaining(["os", "cpu", "ram", "driver", "gpu0", "gpu1", "disk"]));
    expect(p.checks.find((c) => c.id === "ram")!.status).toBe("ok");
    expect(p.summary).toMatch(/RTX 5060 · bf16 · PyTorch 2\.7\.1\+cu128 · one model at a time · UniRig/);
    expect(p.torch.indexUrl).toBe("https://download.pytorch.org/whl/cu128");
  });
  it("a forced GPU index is honoured when that GPU is usable", () => {
    const p = choosePlan(owner, { gpuIndex: 1 });
    expect([p.gpu?.name, p.torch.build, p.precision]).toEqual(["NVIDIA GeForce GTX 1080 Ti", "cu126", "fp32"]);
  });
});

describe("launch re-check", () => {
  it("no change → nothing to report", () => {
    expect(recheck(choosePlan(owner), owner)).toEqual({ changed: false, messages: [] });
  });
  it("GPU removed / driver downgraded / better GPU added", () => {
    const plan = choosePlan(owner);
    const without = sys({ gpus: [gpu({ name: "NVIDIA GeForce GTX 1080 Ti", vramMiB: 11264, computeCap: "6.1" })] });
    expect(recheck(plan, without).messages.join(" ")).toMatch(/wasn't found/);
    expect(recheck(plan, { ...owner, driverCuda: "12.6" }).messages.join(" ")).toMatch(/needs 12\.8/);
    const better = sys({ gpus: [...owner.gpus, gpu({ index: 2, name: "RTX 5090", vramMiB: 32607, computeCap: "12.0" })] });
    expect(recheck(plan, better).messages.join(" ")).toMatch(/better setup.*RTX 5090/);
  });
});
