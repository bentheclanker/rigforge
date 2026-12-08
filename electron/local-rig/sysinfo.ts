// System detection for the local AI rigger: GPUs (vendor, model, VRAM, compute capability, driver),
// the driver's CUDA version, RAM, free disk and CPU. Parsers are pure functions so they can be unit-tested.
import * as os from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
import type { GpuInfo, GpuVendor, SystemInfo } from "../../shared/local-rig-types";

export type ExecFn = (cmd: string, args: string[], timeoutMs: number) => Promise<{ code: number; stdout: string; stderr: string }>;

export const NVIDIA_SMI_QUERY = ["--query-gpu=index,name,memory.total,memory.free,driver_version,compute_cap,pci.bus_id", "--format=csv,noheader,nounits"];

const num = (s: string | undefined) => {
  const n = Number(String(s ?? "").trim());
  return Number.isFinite(n) && String(s ?? "").trim() !== "" ? n : null;
};
const clean = (s: string | undefined) => {
  const t = String(s ?? "").trim();
  return !t || /^\[?(n\/a|not supported|unknown error)\]?$/i.test(t) ? null : t;
};

/** Parses `nvidia-smi --query-gpu=index,name,memory.total,memory.free,driver_version,compute_cap,pci.bus_id --format=csv,noheader,nounits`. */
export function parseNvidiaSmiCsv(text: string): GpuInfo[] {
  const out: GpuInfo[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const c = line.split(",").map((x) => x.trim());
    if (c.length < 6) continue;
    const index = num(c[0]);
    if (index === null) continue;
    const cc = clean(c[5]);
    out.push({
      index, vendor: "nvidia", name: c[1],
      vramMiB: num(c[2]), freeMiB: num(c[3]), driver: clean(c[4]),
      computeCap: cc && /^\d+\.\d+$/.test(cc) ? cc : null,
      pciBusId: clean(c[6]),
    });
  }
  return out;
}

/** "CUDA Version: 13.0" from plain `nvidia-smi` output. */
export function parseDriverCuda(text: string): string | null {
  const m = text.match(/CUDA Version:\s*([\d.]+)/i);
  return m ? m[1] : null;
}

/**
 * Highest CUDA version an NVIDIA driver supports, when nvidia-smi doesn't print it.
 * From NVIDIA's CUDA toolkit release notes (minimum driver per toolkit, Windows/Linux branch numbers).
 */
export function cudaForDriver(driver: string | null): string | null {
  const v = Number(String(driver || "").split(".")[0]);
  if (!Number.isFinite(v) || v <= 0) return null;
  const table: [number, string][] = [[580, "13.0"], [575, "12.9"], [570, "12.8"], [560, "12.6"], [555, "12.5"], [550, "12.4"], [545, "12.3"], [535, "12.2"], [530, "12.1"], [525, "12.0"], [520, "11.8"], [450, "11.0"]];
  for (const [min, cuda] of table) if (v >= min) return cuda;
  return null;
}

/** Known compute capabilities, for adapters seen only through WMI (no nvidia-smi). */
export function guessComputeCap(name: string): string | null {
  const n = name.toLowerCase();
  const rules: [RegExp, string][] = [
    [/rtx\s*pro\s*\d+\s*blackwell|rtx\s*50\d0/, "12.0"],
    [/rtx\s*40\d0|rtx\s*\d+\s*ada|l4\b|l40/, "8.9"],
    [/rtx\s*30\d0|rtx\s*a\d{4}|a10\b|a40\b/, "8.6"],
    [/a100|a30\b/, "8.0"],
    [/h100|h200|gh200/, "9.0"],
    [/rtx\s*20\d0|gtx\s*16\d0|titan\s*rtx|quadro\s*rtx|t4\b/, "7.5"],
    [/titan\s*v|v100/, "7.0"],
    [/gtx\s*10\d0|titan\s*x[p]?\b|p100|p40|p4\b|quadro\s*p/, "6.1"],
    [/gtx\s*9\d0|gtx\s*750|titan\s*x\b|quadro\s*m/, "5.2"],
  ];
  for (const [re, cc] of rules) if (re.test(n)) return cc;
  return null;
}

export function vendorFromPnp(pnp: string, name: string): GpuVendor {
  const s = `${pnp} ${name}`.toUpperCase();
  if (/VEN_10DE|NVIDIA|GEFORCE|QUADRO|RTX|TESLA/.test(s)) return "nvidia";
  if (/VEN_1002|VEN_1022|AMD|RADEON/.test(s)) return "amd";
  if (/VEN_8086|INTEL/.test(s)) return "intel";
  return "other";
}

/**
 * Parses PowerShell `Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM,DriverVersion,PNPDeviceID | ConvertTo-Json`.
 * AdapterRAM is a uint32 so anything ≥ 4 GiB reads as ~4095 MiB: treated as "at least 4 GiB" (null).
 */
export function parseWin32VideoControllers(json: string): GpuInfo[] {
  let data: any;
  try { data = JSON.parse(json); } catch { return []; }
  const list: any[] = Array.isArray(data) ? data : data ? [data] : [];
  return list
    .filter((g) => g && g.Name && !/microsoft basic|remote display|virtual/i.test(g.Name))
    .map((g, i) => {
      const ram = Number(g.AdapterRAM);
      const mib = Number.isFinite(ram) && ram > 0 ? Math.round(ram / 1048576) : null;
      const vendor = vendorFromPnp(String(g.PNPDeviceID || ""), String(g.Name));
      return {
        index: i, vendor, name: String(g.Name).trim(),
        vramMiB: mib !== null && mib < 4000 ? mib : null, freeMiB: null,
        driver: g.DriverVersion ? String(g.DriverVersion) : null,
        computeCap: vendor === "nvidia" ? guessComputeCap(String(g.Name)) : null,
      };
    });
}

/** Parses `lspci` lines (Linux, when nvidia-smi is missing) for VGA/3D controllers. */
export function parseLspci(text: string): GpuInfo[] {
  return text.split(/\r?\n/).filter((l) => /VGA compatible controller|3D controller|Display controller/i.test(l)).map((l, i) => {
    const name = l.replace(/^.*?controller(?: \[[0-9a-f]+\])?:\s*/i, "").trim();
    const vendor = vendorFromPnp("", name);
    return { index: i, vendor, name, vramMiB: null, freeMiB: null, driver: null, computeCap: vendor === "nvidia" ? guessComputeCap(name) : null };
  });
}

/** Merges nvidia-smi GPUs (authoritative) with WMI/lspci adapters of other vendors. */
export function mergeGpus(nvidia: GpuInfo[], others: GpuInfo[]): GpuInfo[] {
  const rest = nvidia.length ? others.filter((g) => g.vendor !== "nvidia") : others;
  const base = nvidia.length;
  return [...nvidia, ...rest.map((g, i) => ({ ...g, index: g.vendor === "nvidia" ? g.index : base + i }))];
}

export function defaultInstallDir(): string {
  if (process.env.RIGFORGE_LOCAL_AI_DIR) return process.env.RIGFORGE_LOCAL_AI_DIR;
  if (process.platform === "win32") return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "RigForge", "local-ai");
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "RigForge", "local-ai");
}

/** Free disk space (MiB) on the volume holding `dir` (walks up to an existing parent). */
export function diskFreeMiB(dir: string): number | null {
  let d = path.resolve(dir);
  for (let i = 0; i < 40 && !fs.existsSync(d); i++) d = path.dirname(d);
  try {
    const s = (fs as any).statfsSync(d);
    return Math.floor((Number(s.bavail) * Number(s.bsize)) / 1048576);
  } catch {
    return null;
  }
}

/** Runs the detection commands. `exec` is injected so tests (and the smoke run) can fake hardware. */
export async function detectSystem(exec: ExecFn, installDir = defaultInstallDir()): Promise<SystemInfo> {
  const notes: string[] = [];
  let nvidia: GpuInfo[] = [];
  let driverCuda: string | null = null;
  let nvidiaSmi = false;
  try {
    const q = await exec("nvidia-smi", NVIDIA_SMI_QUERY, 8000);
    if (q.code === 0) {
      nvidia = parseNvidiaSmiCsv(q.stdout);
      nvidiaSmi = true;
      const h = await exec("nvidia-smi", [], 8000);
      driverCuda = parseDriverCuda(h.stdout);
    } else notes.push(`nvidia-smi exited with ${q.code}: ${q.stderr.trim().slice(0, 200)}`);
  } catch {
    notes.push("nvidia-smi not found (no NVIDIA driver, or not on PATH).");
  }
  let others: GpuInfo[] = [];
  try {
    if (process.platform === "win32") {
      const r = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM,DriverVersion,PNPDeviceID | ConvertTo-Json -Compress"], 15000);
      others = parseWin32VideoControllers(r.stdout);
    } else if (process.platform === "linux") {
      const r = await exec("lspci", [], 5000);
      others = parseLspci(r.stdout);
    }
  } catch {
    notes.push("Could not list display adapters (WMI/lspci unavailable).");
  }
  const gpus = mergeGpus(nvidia, others);
  if (!driverCuda && nvidia.length) driverCuda = cudaForDriver(nvidia[0].driver);
  const cpus = os.cpus();
  return {
    platform: process.platform, arch: process.arch, os: `${os.type()} ${os.release()}`,
    cpu: { model: (cpus[0]?.model || "unknown").trim(), cores: Math.max(1, Math.round(cpus.length / 2)), threads: cpus.length },
    ramMiB: Math.round(os.totalmem() / 1048576), freeRamMiB: Math.round(os.freemem() / 1048576),
    diskFreeMiB: diskFreeMiB(installDir), installDir, gpus, driverCuda, nvidiaSmi, notes, detectedAt: Date.now(),
  };
}
