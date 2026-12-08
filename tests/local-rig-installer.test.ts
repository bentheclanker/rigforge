// Local AI rigger installer: every step against a local HTTP mock (downloads) and a fake process runner.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { InstallerDeps, LocalRigInstaller, MARKER, download, envPython, planSteps, readManifest } from "../electron/local-rig/installer";
import { choosePlan } from "../electron/local-rig/config";
import { parseNvidiaSmiCsv } from "../electron/local-rig/sysinfo";
import { MockServer, nodeFetch, startMock } from "./gen-mock-servers";
import type { SystemInfo } from "../shared/local-rig-types";

const OWNER = `0, NVIDIA GeForce RTX 5060, 8151, 7420, 621.40, 12.0, 00000000:01:00.0
1, NVIDIA GeForce GTX 1080 Ti, 11264, 11080, 621.40, 6.1, 00000000:02:00.0`;
const sys = (gpus: string, p: Partial<SystemInfo> = {}): SystemInfo => ({
  platform: "win32", arch: "x64", os: "Windows", cpu: { model: "x", cores: 8, threads: 16 }, ramMiB: 16000, freeRamMiB: 8000,
  diskFreeMiB: 300000, installDir: "x", gpus: parseNvidiaSmiCsv(gpus), driverCuda: "13.1", nvidiaSmi: true, notes: [], detectedAt: 0, ...p,
});
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const blob = (name: string, n = 3000) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 31 + name.length * 7) % 256));

let server: MockServer;
let dir: string;
let hits: Record<string, number>;
let corrupt = new Set<string>();
const files: Record<string, Buffer> = {};
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "rf-localai-"));
  hits = {};
  corrupt = new Set();
  server = await startMock([["GET", /^\/f\/(.+)$/, (rec, m) => {
    const key = decodeURIComponent(m[1]);
    hits[key] = (hits[key] || 0) + 1;
    let data = files[key] ?? blob(key);
    if (corrupt.has(key)) data = Buffer.concat([data.subarray(0, -1), Buffer.from([0])]);
    const range = String(rec.headers.range || "").match(/bytes=(\d+)-/);
    if (range) return { status: 206, bytes: data.subarray(Number(range[1])) };
    return { bytes: data };
  }]]);
});
afterEach(async () => {
  await server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

interface Call { cmd: string; args: string[]; env?: Record<string, string> }
function makeDeps(calls: Call[], opts: { selftest?: object; failOn?: RegExp; platform?: NodeJS.Platform } = {}): InstallerDeps {
  const platform = opts.platform ?? "win32";
  const u = (k: string) => `${server.url}/f/${encodeURIComponent(k)}`;
  return {
    fetch: nodeFetch as any,
    platform,
    bridgeDir: "/app/resources/local-rig",
    rigforgeVersion: "0.4.0",
    urls: { uv: (f) => u(`uv/${f}`), hf: (m, f) => u(`hf/${m.id}/${f.path}`), code: (m) => u(`code/${m.id}.zip`) },
    sha256: (url) => sha(files[decodeURIComponent(url.split("/f/")[1])] ?? blob(decodeURIComponent(url.split("/f/")[1]))),
    run: async (cmd, args, o) => {
      calls.push({ cmd: path.basename(cmd), args, env: o.env });
      const line = `${path.basename(cmd)} ${args.join(" ")}`;
      if (opts.failOn?.test(line)) { o.onLine?.("ERROR: boom"); return { code: 1, output: "ERROR: boom" }; }
      if (cmd === "tar") {
        const dest = args[3];
        if (/uv-/.test(args[1])) { fs.writeFileSync(path.join(dest, "uv.exe"), "uv"); fs.mkdirSync(path.join(dest, "uv-x86_64-unknown-linux-gnu"), { recursive: true }); fs.writeFileSync(path.join(dest, "uv-x86_64-unknown-linux-gnu", "uv"), "uv"); }
        else { const top = path.join(dest, "Repo-abc"); fs.mkdirSync(path.join(top, "configs"), { recursive: true }); fs.writeFileSync(path.join(top, "run.py"), "#"); }
      }
      if (args[0] === "venv") { const p = envPython(dir, platform); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, ""); }
      if (args.includes("--selftest")) {
        const out = JSON.stringify(opts.selftest ?? { ok: true, torch: "2.7.1+cu128", gpu: "NVIDIA GeForce RTX 5060", capability: "12.0", bpy: "ok" });
        o.onLine?.(out);
        return { code: 0, output: out };
      }
      o.onLine?.("ok");
      return { code: 0, output: "ok" };
    },
  };
}

describe("installer", () => {
  it("installs everything for the owner's PC (RTX 5060, cu128, bf16)", async () => {
    const plan = choosePlan(sys(OWNER));
    const calls: Call[] = [];
    const seen: string[] = [];
    const inst = new LocalRigInstaller(makeDeps(calls), dir);
    const man = await inst.install(plan, { onSteps: (s) => seen.push(s.map((x) => `${x.id}:${x.status}`).join(",")) });
    const lines = calls.map((c) => `${c.cmd} ${c.args.join(" ")}`);
    expect(lines).toEqual(expect.arrayContaining([
      expect.stringMatching(/^uv(\.exe)? python install 3\.11$/),
      expect.stringMatching(/^uv(\.exe)? venv --python 3\.11 /),
      expect.stringMatching(/^uv(\.exe)? pip install --python .*python\.exe torch==2\.7\.1 torchvision==0\.22\.1 --index-url https:\/\/download\.pytorch\.org\/whl\/cu128$/),
      expect.stringMatching(/transformers==4\.51\.3 .*bpy==4\.2\.0/),
      expect.stringMatching(/pip install --python .* spconv-cu126$/),
      expect.stringMatching(/torch_scatter==2\.1\.2\+pt27cu128 torch_cluster==1\.6\.3\+pt27cu128 --find-links https:\/\/data\.pyg\.org\/whl\/torch-2\.7\.1\+cu128\.html$/),
      expect.stringMatching(/rigforge_rig_server\.py --selftest --device cuda --precision bf16$/),
    ]));
    expect(lines.some((l) => /flash.?attn/.test(l))).toBe(false);
    const st = calls.find((c) => c.args.includes("--selftest"))!;
    expect(st.env).toMatchObject({ CUDA_VISIBLE_DEVICES: "0", CUDA_DEVICE_ORDER: "PCI_BUS_ID" });
    expect(calls.find((c) => c.args[0] === "pip")!.env!.UV_CACHE_DIR).toBe(path.join(dir, "cache"));
    for (const f of ["skeleton/articulation-xl_quantization_256/model.ckpt", "skin/articulation-xl/model.ckpt"])
      expect(fs.readFileSync(path.join(dir, "models", "unirig", "experiments", f))).toEqual(blob(`hf/unirig/${f}`));
    expect(fs.existsSync(path.join(dir, "models", "unirig", "run.py"))).toBe(true);
    expect(fs.existsSync(path.join(dir, MARKER))).toBe(true);
    expect(fs.existsSync(path.join(dir, "downloads"))).toBe(false);
    expect(readManifest(dir)).toMatchObject({ version: 1, rigforgeVersion: "0.4.0", plan: { torch: { build: "cu128" } } });
    expect(man.sources.map((s) => `${s.name}:${s.licence}`)).toEqual(["uv:MIT OR Apache-2.0", "PyTorch:BSD-3-Clause", "unirig code:MIT", "unirig weights:MIT"]);
    expect(seen[seen.length - 1]).toBe(planSteps(plan).map((s) => `${s.id}:done`).join(","));
    expect(inst.steps.find((s) => s.id === "selftest")!.detail).toMatch(/RTX 5060 · torch 2\.7\.1\+cu128/);
  });

  it("uses cu126 wheels for a Pascal-only PC", async () => {
    const plan = choosePlan(sys("0, NVIDIA GeForce GTX 1080 Ti, 11264, 11080, 621.40, 6.1, 00000000:02:00.0"));
    const calls: Call[] = [];
    await new LocalRigInstaller(makeDeps(calls, { selftest: { ok: true, torch: "2.7.1+cu126" } }), dir).install(plan);
    const lines = calls.map((c) => c.args.join(" "));
    expect(lines.some((l) => l.endsWith("--index-url https://download.pytorch.org/whl/cu126"))).toBe(true);
    expect(lines.some((l) => l.includes("torch_scatter==2.1.2+pt27cu126"))).toBe(true);
    expect(lines.some((l) => l.endsWith("--precision fp32"))).toBe(true);
  });

  it("repair re-verifies but doesn't re-download what's intact", async () => {
    const plan = choosePlan(sys(OWNER));
    await new LocalRigInstaller(makeDeps([]), dir).install(plan);
    const first = { ...hits };
    const calls: Call[] = [];
    await new LocalRigInstaller(makeDeps(calls), dir).install(plan);
    expect(hits).toEqual(first); // no new downloads: uv present, code stamp matches, weights hash OK
    expect(calls.some((c) => c.args.includes("--selftest"))).toBe(true);
    // A damaged weight file is detected by its hash and fetched again.
    fs.writeFileSync(path.join(dir, "models", "unirig", "experiments", "skin/articulation-xl/model.ckpt"), "broken");
    await new LocalRigInstaller(makeDeps([]), dir).install(plan);
    expect(hits["hf/unirig/skin/articulation-xl/model.ckpt"]).toBe(2);
  });

  it("checksum mismatch fails the step and leaves no partial file", async () => {
    const plan = choosePlan(sys(OWNER));
    const deps = makeDeps([]);
    corrupt.add("hf/unirig/skin/articulation-xl/model.ckpt");
    const inst = new LocalRigInstaller(deps, dir);
    await expect(inst.install(plan)).rejects.toThrow(/Checksum mismatch for model\.ckpt/);
    expect(inst.steps.find((s) => s.id === "weights-unirig")!.status).toBe("failed");
    const ck = path.join(dir, "models", "unirig", "experiments", "skin/articulation-xl/model.ckpt");
    expect(fs.existsSync(ck) || fs.existsSync(`${ck}.part`)).toBe(false);
  });

  it("a failing pip step reports which step and the tail of the log", async () => {
    const inst = new LocalRigInstaller(makeDeps([], { failOn: /spconv/ }), dir);
    await expect(inst.install(choosePlan(sys(OWNER)))).rejects.toThrow(/failed \(exit 1\):\nERROR: boom/);
    expect(inst.steps.find((s) => s.id === "deps")!.status).toBe("failed");
    expect(inst.steps.find((s) => s.id === "torch")!.status).toBe("done");
  });

  it("a failing self-test is reported", async () => {
    const inst = new LocalRigInstaller(makeDeps([], { selftest: { ok: false, error: "torch.cuda.is_available() is False" } }), dir);
    await expect(inst.install(choosePlan(sys(OWNER)))).rejects.toThrow(/Self-test failed: torch\.cuda\.is_available\(\) is False/);
  });

  it("refuses an unsupported plan", async () => {
    const plan = choosePlan(sys("", { platform: "darwin" }));
    await expect(new LocalRigInstaller(makeDeps([]), dir).install(plan)).rejects.toThrow(/Not supported/);
  });

  it("resumes a partial download with a Range request", async () => {
    const key = "big.bin";
    files[key] = blob(key, 50000);
    const dest = path.join(dir, "big.bin");
    fs.writeFileSync(`${dest}.part`, files[key].subarray(0, 20000));
    const got = await download(makeDeps([]), `${server.url}/f/${key}`, dest, sha(files[key]), files[key].length, () => {});
    expect(got).toBe(sha(files[key]));
    expect(fs.readFileSync(dest)).toEqual(files[key]);
    expect(server.calls.at(-1)!.headers.range).toBe("bytes=20000-");
  });

  it("cancel stops the install", async () => {
    const ac = new AbortController();
    const deps = makeDeps([]);
    const run = deps.run;
    deps.run = async (c, a, o) => { if (a[0] === "pip") ac.abort(); return run(c, a, o); };
    const inst = new LocalRigInstaller(deps, dir);
    await expect(inst.install(choosePlan(sys(OWNER)), { signal: ac.signal })).rejects.toThrow(/Canceled/);
  });

  it("uninstall only deletes a folder with RigForge's marker", async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "rf-not-ours-"));
    fs.writeFileSync(path.join(other, "precious.txt"), "x");
    expect(() => new LocalRigInstaller(makeDeps([]), other).uninstall()).toThrow(/Refusing/);
    expect(fs.existsSync(path.join(other, "precious.txt"))).toBe(true);
    fs.rmSync(other, { recursive: true });
    await new LocalRigInstaller(makeDeps([]), dir).install(choosePlan(sys(OWNER)));
    new LocalRigInstaller(makeDeps([]), dir).uninstall();
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("Linux layout uses env/bin/python and the tar.gz uv build", async () => {
    const calls: Call[] = [];
    await new LocalRigInstaller(makeDeps(calls, { platform: "linux" }), dir).install(choosePlan(sys(OWNER, { platform: "linux", os: "Linux" })));
    expect(calls.some((c) => c.cmd === "tar" && /uv-x86_64-unknown-linux-gnu\.tar\.gz/.test(c.args[1]))).toBe(true);
    expect(calls.find((c) => c.args[0] === "pip")!.args[3]).toMatch(/env\/bin\/python$/);
  });
});
