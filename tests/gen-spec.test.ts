import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { validateSpec, parsePromptFile, serializeSpec, resolvePostSteps, guessViewLabels, BUILTIN_PRESETS } from "../shared/gen-spec";

describe("prompt file schema v1", () => {
  it("accepts a full valid spec without issues", () => {
    const r = validateSpec({
      rigforgePrompt: 1, name: "Knight", prompt: "stylised knight", negativePrompt: "blurry", provider: "tripo", model: "v3.1-20260211",
      pose: "A", polycount: 30000, texture: true, sheet: "knight-sheet.png", views: [{ image: "front.png", label: "front", crop: { x: 0, y: 0, w: 10, h: 10 } }],
      preset: "character", postSteps: { virtualGeometry: true }, providerOptions: { pbr: false }, seed: 42, tags: ["armour"],
    });
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.spec.pose).toBe("A");
    expect(r.spec.views?.[0].label).toBe("front");
  });

  it("reports type errors with their paths", () => {
    const r = validateSpec({ rigforgePrompt: 1, prompt: 5, provider: "nope", polycount: -3, texture: "yes", views: [{ label: "front" }] });
    const paths = r.errors.map((e) => e.path);
    expect(paths).toEqual(expect.arrayContaining(["prompt", "provider", "polycount", "texture"]));
    expect(paths.some((p) => p.startsWith("views[0]"))).toBe(true);
  });

  it("rejects other schema versions, bad crops, too many views and huge polycounts", () => {
    expect(validateSpec({ rigforgePrompt: 2 }).errors.length).toBeGreaterThan(0);
    expect(validateSpec({ rigforgePrompt: 1, polycount: 5_000_000 }).errors.length).toBeGreaterThan(0);
    expect(validateSpec({ rigforgePrompt: 1, views: [{ image: "a.png", crop: { x: 0, y: 0, w: -1, h: 4 } }] }).errors.length).toBeGreaterThan(0);
    expect(validateSpec({ rigforgePrompt: 1, views: Array.from({ length: 9 }, (_, i) => ({ image: `${i}.png` })) }).errors.length).toBeGreaterThan(0);
    expect(validateSpec([1, 2]).errors.length).toBeGreaterThan(0);
  });

  it("warns (not errors) on unknown keys and a missing version; normalises pose and rig", () => {
    const r = validateSpec({ prompt: "x", colour: "red", pose: "t-pose", postSteps: { rig: true } });
    expect(r.errors).toEqual([]);
    expect(r.warnings.map((w) => w.path)).toEqual(expect.arrayContaining(["colour", "rigforgePrompt"]));
    expect(r.spec.pose).toBe("T");
    expect(r.spec.postSteps?.rig).toBe("humanoid");
  });

  it("parses plain-text prompt files with header lines", () => {
    const r = parsePromptFile("name: Goblin\nprovider: meshy\npose: a\npolycount: 20000\ntexture: off\nnegative: extra limbs\n\nA small green goblin\nwith a lantern");
    expect(r.errors).toEqual([]);
    expect(r.spec).toMatchObject({ name: "Goblin", provider: "meshy", pose: "A", polycount: 20000, texture: false, negativePrompt: "extra limbs", prompt: "A small green goblin\nwith a lantern" });
  });

  it("reports invalid JSON instead of throwing", () => {
    const r = parsePromptFile("{ \"prompt\": ");
    expect(r.errors[0].message).toMatch(/JSON/);
  });

  it("round-trips through serializeSpec", () => {
    const spec = parsePromptFile(JSON.stringify({ rigforgePrompt: 1, prompt: "a chair", provider: "rodin", seed: 7, postSteps: { cleanup: false } })).spec;
    const text = serializeSpec(spec);
    expect(JSON.parse(text).$schema).toMatch(/rigforge-prompt\.schema\.json$/);
    const again = parsePromptFile(text);
    expect(again.errors).toEqual([]);
    expect(again.warnings).toEqual([]);
    expect(again.spec).toMatchObject({ prompt: "a chair", provider: "rodin", seed: 7, postSteps: { cleanup: false } });
  });

  it("resolves presets with explicit steps winning, and guesses view labels", () => {
    expect(resolvePostSteps({ preset: "character" })).toEqual({ cleanup: true, rig: "humanoid", virtualGeometry: false });
    expect(resolvePostSteps({ preset: "character", postSteps: { rig: "none", virtualGeometry: true } })).toEqual({ cleanup: true, rig: "none", virtualGeometry: true });
    expect(resolvePostSteps({ preset: "missing" }).cleanup).toBe(true);
    expect(BUILTIN_PRESETS.find((p) => p.id === "raw")!.steps).toEqual({ cleanup: false, rig: "none", virtualGeometry: false });
    expect(guessViewLabels(3)).toEqual(["front", "right", "back"]);
    expect(guessViewLabels(4)).toEqual(["front", "left", "back", "right"]);
    expect(guessViewLabels(7)).toHaveLength(7);
  });

  it("the shipped example file and JSON Schema agree with the validator", () => {
    const root = path.join(__dirname, "..");
    const example = fs.readFileSync(path.join(root, "docs/examples/knight.rfprompt.json"), "utf8");
    const r = parsePromptFile(example);
    expect(r.errors).toEqual([]);
    expect(r.warnings).toEqual([]);
    const schema = JSON.parse(fs.readFileSync(path.join(root, "docs/rigforge-prompt.schema.json"), "utf8"));
    // Every top-level property the validator knows is documented in the schema, and vice versa.
    const known = ["$schema", "rigforgePrompt", "name", "prompt", "negativePrompt", "provider", "model", "pose", "polycount", "texture", "sheet", "views", "preset", "postSteps", "providerOptions", "seed", "tags"];
    expect(Object.keys(schema.properties).sort()).toEqual([...known].sort());
    expect(schema.properties.provider.enum).toEqual(["meshy", "tripo", "rodin", "local"]);
    for (const k of Object.keys(JSON.parse(example))) expect(known).toContain(k);
  });
});
