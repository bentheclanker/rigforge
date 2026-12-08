// What the local AI rigger installs, and from where. Every download is from the project's official
// source (GitHub release / codeload, PyPI, download.pytorch.org, data.pyg.org, huggingface.co) and pinned
// to a revision; large files carry the SHA-256 published by the host (Hugging Face LFS oid / uv's .sha256).
// Checked 8 Dec 2026.

export const TORCH_VERSION = "2.7.1";
export const TORCHVISION_VERSION = "0.22.1";
export const PYTHON_VERSION = "3.11";

export const UV = {
  version: "0.13.13",
  licence: "MIT OR Apache-2.0",
  assets: {
    win32: { file: "uv-x86_64-pc-windows-msvc.zip", sha256: "b656d0fee47bfac6d2656743c74131b248aaadcfa7359fa0b0c05b07d8ed576a", exe: "uv.exe" },
    linux: { file: "uv-x86_64-unknown-linux-gnu.tar.gz", sha256: "f5721ccf97321af0b405ca7d615a830a332848e3dfb293bcd93e95c829ab37a9", exe: "uv-x86_64-unknown-linux-gnu/uv" },
  } as Record<string, { file: string; sha256: string; exe: string }>,
  url(file: string) {
    return `https://github.com/astral-sh/uv/releases/download/${this.version}/${file}`;
  },
};

export interface WeightFile { path: string; size: number; sha256: string }
export interface ModelSource {
  id: "unirig" | "skintokens";
  name: string;
  codeRepo: string;
  codeCommit: string;
  codeLicence: string;
  hfRepo: string;
  hfRevision: string;
  weightsLicence: string;
  files: WeightFile[];
  /** Where each weight file goes, relative to the code folder. */
  dest: (f: WeightFile) => string;
  pip: string[];
  notes: string;
}

export const UNIRIG: ModelSource = {
  id: "unirig",
  name: "UniRig (VAST-AI Research / Tsinghua, SIGGRAPH 2025)",
  codeRepo: "VAST-AI-Research/UniRig",
  codeCommit: "6793c6640ff01c8fb389f3993434124bb43d2933",
  codeLicence: "MIT",
  hfRepo: "VAST-AI/UniRig",
  hfRevision: "36842e2b5947e9e60f89275b83208c8e74071c63",
  weightsLicence: "MIT",
  files: [
    { path: "skeleton/articulation-xl_quantization_256/model.ckpt", size: 1439617174, sha256: "d8cf9b42d56e7bc316d293597ecf8c4c39a8631cdd44a261ecf388242fabd0f4" },
    { path: "skin/articulation-xl/model.ckpt", size: 4375464854, sha256: "9d40cf42fb9d4c10d8b373d9f4f557c6fbbc5ebacae7ae6b3dce5a0d8a18bc33" },
  ],
  dest: (f) => `experiments/${f.path}`,
  // UniRig's requirements.txt minus training-only (wandb) and flash_attn (RigForge ships an SDPA shim, see tools/local-rig/shims).
  pip: ["transformers==4.51.3", "python-box", "einops", "omegaconf", "pytorch_lightning", "lightning", "addict", "timm", "fast-simplification", "bpy==4.2.0", "trimesh", "open3d", "huggingface_hub", "numpy==1.26.4"],
  notes: "Free-form skeletons for humans, animals, creatures and objects, plus a skinning-weight model. Checkpoints trained on Articulation-XL 2.0.",
};

export const SKINTOKENS: ModelSource = {
  id: "skintokens",
  name: "SkinTokens / TokenRig (VAST-AI Research, UniRig's successor)",
  codeRepo: "VAST-AI-Research/SkinTokens",
  codeCommit: "273b691d35989d71cd17ff2895fdc735097b92d1",
  codeLicence: "MIT",
  hfRepo: "VAST-AI/SkinTokens",
  hfRevision: "79736cad0fd84de384d5eede659b4ebd24effe33",
  weightsLicence: "MIT",
  files: [
    { path: "experiments/articulation_xl_quantization_256_token_4/grpo_1400.ckpt", size: 1131603979, sha256: "f4e4706a11cfb520cdde65156a0358545e4fbf8f36237aca01ea5e79d5cb5692" },
    { path: "experiments/skin_vae_2_10_32768/last.ckpt", size: 487311745, sha256: "4843f49e58afff88345806b94ca82e6cc9d8def6e7432e2853c677b154de0ed4" },
  ],
  dest: (f) => f.path,
  pip: ["transformers>=4.57.0", "diffusers>=0.35.0", "python-box", "einops", "omegaconf", "lightning", "addict", "fast-simplification", "bpy==4.2.0", "trimesh", "open3d", "huggingface_hub", "numpy==1.26.4"],
  notes: "Skeleton + skin weights in one autoregressive pass (Qwen3-0.6B backbone). Better skinning, but its authors require ≥ 14 GB of GPU memory and flash-attention (Ampere or newer).",
};

export const MODELS = { unirig: UNIRIG, skintokens: SKINTOKENS };

export const hfUrl = (m: ModelSource, f: WeightFile) => `https://huggingface.co/${m.hfRepo}/resolve/${m.hfRevision}/${f.path}`;
export const codeUrl = (m: ModelSource) => `https://codeload.github.com/${m.codeRepo}/zip/${m.codeCommit}`;
export const torchIndex = (build: string) => `https://download.pytorch.org/whl/${build}`;
export const pygUrl = (build: string) => (build === "cpu" ? `https://data.pyg.org/whl/torch-${TORCH_VERSION}+cpu.html` : `https://data.pyg.org/whl/torch-${TORCH_VERSION}+${build}.html`);

export const MiB = 1048576;
export const weightsMiB = (m: ModelSource) => Math.ceil(m.files.reduce((a, f) => a + f.size, 0) / MiB);
