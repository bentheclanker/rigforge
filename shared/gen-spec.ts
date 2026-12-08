// "Generate from prompt / reference sheet": the prompt-file schema (v1), shared by the main process,
// the renderer and the tests. JSON Schema copy: docs/rigforge-prompt.schema.json (keep in sync).

export const VIEW_LABELS = ["front", "back", "left", "right", "three-quarter", "top", "other"] as const;
export type ViewLabel = (typeof VIEW_LABELS)[number];
export const GEN_PROVIDERS = ["meshy", "tripo", "rodin", "local"] as const;
export type GenProviderId = (typeof GEN_PROVIDERS)[number];
export type Pose = "A" | "T" | "none";
export type RigMode = "none" | "humanoid" | "meshy";

export interface PostSteps {
  /** One-click AI-mesh cleanup (merge, remove loose parts, fix normals, centre and ground). */
  cleanup: boolean;
  /** "humanoid" = RigForge's offline humanoid fit + auto weights; "meshy" = Meshy cloud auto-rig (5 credits). */
  rig: RigMode;
  /** Build a virtual-geometry .rfvg next to the library entry (or in userData/vg). */
  virtualGeometry: boolean;
}

export interface ViewRef {
  /** Image path relative to the prompt file (or absolute). */
  image: string;
  label?: ViewLabel;
  /** Crop box in source-image pixels. Omitted = whole image (or auto-split for a sheet). */
  crop?: { x: number; y: number; w: number; h: number };
}

export interface GenSpec {
  rigforgePrompt: 1;
  name?: string;
  prompt?: string;
  negativePrompt?: string;
  provider?: GenProviderId;
  model?: string;
  pose?: Pose;
  /** Target face count; 0 or omitted = provider default. */
  polycount?: number;
  texture?: boolean;
  /** A multi-view reference sheet to auto-split (path), and/or separate view images. */
  sheet?: string;
  views?: ViewRef[];
  /** Name of a post-step preset, or explicit steps (explicit wins). */
  preset?: string;
  postSteps?: Partial<PostSteps>;
  /** Raw provider options merged into the request (e.g. {"tier": "Gen-2.5-Medium"} for Rodin). */
  providerOptions?: Record<string, string | number | boolean>;
  seed?: number;
  tags?: string[];
}

export const DEFAULT_POST_STEPS: PostSteps = { cleanup: true, rig: "none", virtualGeometry: false };

export interface PostPreset { id: string; name: string; steps: PostSteps; builtin?: boolean }
export const BUILTIN_PRESETS: PostPreset[] = [
  { id: "character", name: "Character: clean up + humanoid rig", steps: { cleanup: true, rig: "humanoid", virtualGeometry: false }, builtin: true },
  { id: "character-meshy", name: "Character: clean up + Meshy auto-rig", steps: { cleanup: true, rig: "meshy", virtualGeometry: false }, builtin: true },
  { id: "prop", name: "Prop: clean up only", steps: { cleanup: true, rig: "none", virtualGeometry: false }, builtin: true },
  { id: "scan-vg", name: "Dense scan: virtual geometry", steps: { cleanup: false, rig: "none", virtualGeometry: true }, builtin: true },
  { id: "raw", name: "Import as is", steps: { cleanup: false, rig: "none", virtualGeometry: false }, builtin: true },
];

export interface SpecIssue { path: string; message: string }
export interface ParsedSpec { spec: GenSpec; errors: SpecIssue[]; warnings: SpecIssue[] }

const LIMITS = { prompt: 2000, negativePrompt: 1000, name: 120, views: 8 };
const KNOWN = new Set(["$schema", "rigforgePrompt", "name", "prompt", "negativePrompt", "provider", "model", "pose", "polycount", "texture", "sheet", "views", "preset", "postSteps", "providerOptions", "seed", "tags"]);

/** Validates an already-parsed JSON value against schema v1. Unknown keys are warnings, not errors. */
export function validateSpec(v: unknown): ParsedSpec {
  const errors: SpecIssue[] = [];
  const warnings: SpecIssue[] = [];
  const err = (path: string, message: string) => errors.push({ path, message });
  const spec: GenSpec = { rigforgePrompt: 1 };
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    err("", "The prompt file must be a JSON object.");
    return { spec, errors, warnings };
  }
  const o = v as Record<string, any>;
  if (o.rigforgePrompt === undefined) warnings.push({ path: "rigforgePrompt", message: "Missing \"rigforgePrompt\": 1, assuming version 1." });
  else if (o.rigforgePrompt !== 1) err("rigforgePrompt", `Unsupported version ${JSON.stringify(o.rigforgePrompt)} (this RigForge reads version 1).`);
  for (const k of Object.keys(o)) if (!KNOWN.has(k)) warnings.push({ path: k, message: `Unknown field "${k}" ignored.` });
  const str = (k: "name" | "prompt" | "negativePrompt" | "model" | "sheet" | "preset", max?: number) => {
    if (o[k] === undefined) return;
    if (typeof o[k] !== "string") return err(k, `"${k}" must be a string.`);
    if (max && o[k].length > max) return err(k, `"${k}" is longer than ${max} characters.`);
    (spec as any)[k] = o[k];
  };
  str("name", LIMITS.name);
  str("prompt", LIMITS.prompt);
  str("negativePrompt", LIMITS.negativePrompt);
  str("model");
  str("sheet");
  str("preset");
  if (o.provider !== undefined) {
    if (!GEN_PROVIDERS.includes(o.provider)) err("provider", `"provider" must be one of ${GEN_PROVIDERS.join(", ")}.`);
    else spec.provider = o.provider;
  }
  if (o.pose !== undefined) {
    const p = typeof o.pose === "string" ? o.pose.trim() : o.pose;
    const norm = p === "a" || p === "A" || p === "a-pose" ? "A" : p === "t" || p === "T" || p === "t-pose" ? "T" : p === "none" || p === "" ? "none" : null;
    if (!norm) err("pose", "\"pose\" must be \"A\", \"T\" or \"none\".");
    else spec.pose = norm;
  }
  if (o.polycount !== undefined) {
    if (typeof o.polycount !== "number" || !Number.isInteger(o.polycount) || o.polycount < 0 || o.polycount > 2_000_000) err("polycount", "\"polycount\" must be an integer from 0 to 2,000,000.");
    else spec.polycount = o.polycount;
  }
  if (o.seed !== undefined) {
    if (typeof o.seed !== "number" || !Number.isInteger(o.seed) || o.seed < 0) err("seed", "\"seed\" must be a non-negative integer.");
    else spec.seed = o.seed;
  }
  if (o.texture !== undefined) {
    if (typeof o.texture !== "boolean") err("texture", "\"texture\" must be true or false.");
    else spec.texture = o.texture;
  }
  if (o.tags !== undefined) {
    if (!Array.isArray(o.tags) || o.tags.some((t: unknown) => typeof t !== "string")) err("tags", "\"tags\" must be a list of strings.");
    else spec.tags = o.tags;
  }
  if (o.views !== undefined) {
    if (!Array.isArray(o.views)) err("views", "\"views\" must be a list.");
    else {
      if (o.views.length > LIMITS.views) err("views", `At most ${LIMITS.views} views.`);
      spec.views = [];
      o.views.forEach((vw: any, i: number) => {
        const p = `views[${i}]`;
        const view = typeof vw === "string" ? { image: vw } : vw;
        if (!view || typeof view !== "object" || typeof view.image !== "string" || !view.image) return err(`${p}.image`, "Each view needs an \"image\" path.");
        const out: ViewRef = { image: view.image };
        if (view.label !== undefined) {
          if (!VIEW_LABELS.includes(view.label)) err(`${p}.label`, `"label" must be one of ${VIEW_LABELS.join(", ")}.`);
          else out.label = view.label;
        }
        if (view.crop !== undefined) {
          const c = view.crop;
          const ok = c && ["x", "y", "w", "h"].every((k) => typeof c[k] === "number" && Number.isFinite(c[k])) && c.w > 0 && c.h > 0 && c.x >= 0 && c.y >= 0;
          if (!ok) err(`${p}.crop`, "\"crop\" must be {x, y, w, h} in pixels with w and h > 0.");
          else out.crop = { x: c.x, y: c.y, w: c.w, h: c.h };
        }
        spec.views!.push(out);
      });
    }
  }
  if (o.postSteps !== undefined) {
    const ps = o.postSteps;
    if (!ps || typeof ps !== "object" || Array.isArray(ps)) err("postSteps", "\"postSteps\" must be an object.");
    else {
      spec.postSteps = {};
      if (ps.cleanup !== undefined) typeof ps.cleanup === "boolean" ? (spec.postSteps.cleanup = ps.cleanup) : err("postSteps.cleanup", "must be true or false.");
      if (ps.virtualGeometry !== undefined) typeof ps.virtualGeometry === "boolean" ? (spec.postSteps.virtualGeometry = ps.virtualGeometry) : err("postSteps.virtualGeometry", "must be true or false.");
      if (ps.rig !== undefined) {
        const r = ps.rig === true ? "humanoid" : ps.rig === false ? "none" : ps.rig;
        ["none", "humanoid", "meshy"].includes(r) ? (spec.postSteps.rig = r) : err("postSteps.rig", "must be \"none\", \"humanoid\" or \"meshy\".");
      }
      for (const k of Object.keys(ps)) if (!["cleanup", "rig", "virtualGeometry"].includes(k)) warnings.push({ path: `postSteps.${k}`, message: `Unknown post-step "${k}" ignored.` });
    }
  }
  if (o.providerOptions !== undefined) {
    const po = o.providerOptions;
    if (!po || typeof po !== "object" || Array.isArray(po) || Object.values(po).some((x) => !["string", "number", "boolean"].includes(typeof x))) err("providerOptions", "\"providerOptions\" must be an object of strings, numbers and booleans.");
    else spec.providerOptions = po;
  }
  if (!spec.prompt && !spec.sheet && !spec.views?.length) warnings.push({ path: "", message: "No prompt, sheet or views: add at least one before generating." });
  return { spec, errors, warnings };
}

/**
 * Parses a prompt file. JSON (any extension) is validated against schema v1. Plain text is the prompt;
 * optional header lines "negative: …", "provider: …", "model: …", "pose: …", "polycount: …", "texture: on|off"
 * set the matching fields.
 */
export function parsePromptFile(text: string): ParsedSpec {
  const t = text.replace(/^\uFEFF/, "").trim();
  if (t.startsWith("{")) {
    let v: unknown;
    try {
      v = JSON.parse(t);
    } catch (e: any) {
      return { spec: { rigforgePrompt: 1 }, errors: [{ path: "", message: `Not valid JSON: ${e?.message || e}` }], warnings: [] };
    }
    return validateSpec(v);
  }
  const obj: Record<string, unknown> = { rigforgePrompt: 1 };
  const prompt: string[] = [];
  const map: Record<string, string> = { negative: "negativePrompt", "negative prompt": "negativePrompt", provider: "provider", model: "model", pose: "pose", polycount: "polycount", texture: "texture", name: "name", seed: "seed" };
  for (const line of t.split(/\r?\n/)) {
    const m = line.match(/^\s*([a-z ]+)\s*:\s*(.*)$/i);
    const key = m && map[m[1].trim().toLowerCase()];
    if (key) {
      const val = m![2].trim();
      if (key === "polycount" || key === "seed") obj[key] = Number(val);
      else if (key === "texture") obj[key] = /^(on|true|yes|1)$/i.test(val);
      else obj[key] = val;
    } else prompt.push(line);
  }
  const p = prompt.join("\n").trim();
  if (p) obj.prompt = p;
  return validateSpec(obj);
}

/** Serialises a spec for saving (stable key order, no undefined). */
export function serializeSpec(spec: GenSpec): string {
  const order = ["rigforgePrompt", "name", "prompt", "negativePrompt", "provider", "model", "pose", "polycount", "texture", "seed", "sheet", "views", "preset", "postSteps", "providerOptions", "tags"];
  const out: Record<string, unknown> = { $schema: "https://raw.githubusercontent.com/bentheclanker/rigforge/main/docs/rigforge-prompt.schema.json" };
  for (const k of order) if ((spec as any)[k] !== undefined) out[k] = (spec as any)[k];
  return JSON.stringify(out, null, 2) + "\n";
}

/** Resolves preset + explicit postSteps into concrete steps. */
export function resolvePostSteps(spec: Pick<GenSpec, "preset" | "postSteps">, presets: PostPreset[] = BUILTIN_PRESETS): PostSteps {
  const base = presets.find((p) => p.id === spec.preset)?.steps || DEFAULT_POST_STEPS;
  return { ...base, ...(spec.postSteps || {}) };
}

/** Default label guesses for N panels of a turnaround sheet, left to right. */
export function guessViewLabels(n: number): ViewLabel[] {
  if (n <= 0) return [];
  if (n === 1) return ["front"];
  if (n === 2) return ["front", "back"];
  if (n === 3) return ["front", "right", "back"];
  if (n === 4) return ["front", "left", "back", "right"];
  return ["front", "three-quarter", "right", "back", "left", ...Array(Math.max(0, n - 5)).fill("other")].slice(0, n) as ViewLabel[];
}
