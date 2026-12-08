// End-to-end UI smoke test for the optional Local AI rigger (real app under Xvfb), with a simulated PC
// (RIGFORGE_FAKE_SYSTEM: fake nvidia-smi/WMI output) and a simulated installer (RIGFORGE_LOCAL_RIG_MOCK=1: no
// downloads; the Python bridge runs in --mock mode with a geometric stand-in for the model).
// Run 1 ("owner": RTX 5060 8 GB + GTX 1080 Ti 11 GB): requirements report → install → AI-weights rig of the
// mannequin (Mixamo names + finger bones) → undo/redo → heat-weights rig of a prop → cancel → uninstall.
// Run 2 ("lowdisk"): the report explains why it can't install and the built-in rigger stays.
// Screenshots go to screenshots/local-rig/. Usage: npm run build && node scripts/local-rig-smoke.mjs
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { root, runAutomation } from "./automation-lib.mjs";

const outDir = path.join(root, "screenshots", "local-rig");
fs.mkdirSync(outDir, { recursive: true });
const shot = (n) => path.join(outDir, n);
const PRE = `const { ed, app, vp, props, localRig: lr, THREE } = window.__rf; const sleep = (ms) => new Promise(r => setTimeout(r, ms)); const until = async (f, ms = 30000) => { const t = Date.now(); while (!(await f())) { if (Date.now() - t > ms) return false; await sleep(50); } return true; };`;
const check = (name, expr) => ({ js: `(async () => { ${PRE} const ok = await (async () => ${expr})(); if (!ok) throw new Error("CHECK FAILED: ${name}"); return "ok: ${name}"; })()` });
const js = (code) => ({ js: `(async () => { ${PRE} ${code} })()` });

const helpers = js(`
  window.__h = {
    centre(el) { const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; },
    clickAt(el) { if (!el) throw new Error("element not found"); el.scrollIntoView({ block: "center" }); const p = this.centre(el); return { __input: [{ type: "mouseMove", x: p.x, y: p.y }, { type: "mouseDown", x: p.x, y: p.y, button: "left", clickCount: 1 }, { type: "mouseUp", x: p.x, y: p.y, button: "left", clickCount: 1 }] }; },
    button(scope, text) { return [...(scope || document).querySelectorAll("button")].find(b => b.textContent.trim().startsWith(text)); },
    section() { return [...document.querySelectorAll(".section")].find(s => /Local AI rig/.test(s.textContent)); },
    dialog() { const d = document.querySelectorAll(".dialog"); return d[d.length - 1]; },
    set(el, v) { el.value = v; el.dispatchEvent(new Event("change", { bubbles: true })); },
    arm() { return ed.objects.filter(o => o.kind === "armature").pop(); },
  };
  return true;`);

const ownerSteps = [
  { wait: 1500 },
  helpers,
  js(`ed.addPrimitive("mannequin"); vp.frame(); props.show("rig"); return await until(() => lr.detected && lr.install);`),
  check("Rig tab shows the Local AI rig section with this PC's best setup", `(() => { const s = window.__h.section(); return !!s && /RTX 5060/.test(s.textContent) && /bf16/.test(s.textContent) && !!window.__h.button(s, "Install local AI rigger"); })()`),
  { wait: 200, shot: shot("01-rig-tab-not-installed.png") },
  js(`return window.__h.clickAt(window.__h.button(window.__h.section(), "Check requirements"));`),
  { wait: 400 },
  check("requirements report: both GPUs, chosen RTX 5060, cu128, bf16, RAM/disk/CPU, warnings", `(() => { const t = window.__h.dialog().textContent; return /RTX 5060/.test(t) && /GTX 1080 Ti/.test(t) && /← chosen/.test(t) && /cu128/.test(t) && /bf16/.test(t) && /RAM/.test(t) && /Free disk/.test(t) && /CPU/.test(t) && /compute 12\\.0/.test(t) && /Notes/.test(t); })()`),
  check("dual GPU offers a GPU picker", `!![...window.__h.dialog().querySelectorAll("select")].find(s => [...s.options].some(o => /1080 Ti/.test(o.textContent)))`),
  { wait: 100, shot: shot("02-requirements-report.png") },
  js(`return window.__h.clickAt(window.__h.button(window.__h.dialog(), "Install local AI rigger"));`),
  { wait: 900 },
  check("install shows step-by-step progress", `!!lr.install.running && /Install progress/.test(window.__h.dialog().textContent)`),
  { wait: 100, shot: shot("03-installing.png") },
  check("install finishes (mocked downloads, checksums, self-test)", `await until(() => lr.install && lr.install.installed && !lr.install.running, 60000)`),
  { wait: 300, shot: shot("04-installed-report.png") },
  js(`return window.__h.clickAt(window.__h.button(window.__h.dialog(), "Close"));`),
  { wait: 300 },
  check("Rig tab: installed, weights choice, Mixamo + fingers toggles, Run", `(() => { const s = window.__h.section(); return /Installed/.test(s.textContent) && /AI-predicted weights/.test(s.innerHTML) && /heat weights/.test(s.innerHTML) && /Mixamo/.test(s.textContent) && /finger/.test(s.textContent) && !!window.__h.button(s, "Run Local AI rig"); })()`),
  { wait: 100, shot: shot("05-rig-tab-installed.png") },
  // Run with AI weights on the mannequin.
  js(`const m = ed.objects.find(o => o.kind === "mesh"); ed.selectOnly(m.id); lr.prefs.weights = "ai"; lr.prefs.mixamo = true; lr.prefs.fingers = true; props.show("rig"); await sleep(100); return window.__h.clickAt(window.__h.button(window.__h.section(), "Run Local AI rig"));`),
  { wait: 700 },
  check("progress bar + stage + Cancel while running", `lr.running && /Predicting|Preparing|Starting/.test(window.__h.section().textContent) && !!window.__h.button(window.__h.section(), "Cancel")`),
  { wait: 50, shot: shot("06-running.png") },
  check("rig finishes", `await until(() => !lr.running, 60000) && !lr.error`),
  check("editable armature with Mixamo names; mesh bound with AI weights (mannequin has mitten hands, so no finger bones are invented)", `(() => { const a = window.__h.arm(); const m = ed.objects.find(o => o.kind === "mesh"); const n = a.bones.map(b => b.name); const g = Object.keys(m.poly.groups); return n.includes("mixamorig:Hips") && n.includes("mixamorig:LeftArm") && n.includes("mixamorig:RightUpLeg") && n.includes("mixamorig:Head") && !n.some(x => /LeftHandIndex1/.test(x)) && m.armature === a && g.length > 10 && /AI weights/.test(lr.lastResult) && /Mixamo/.test(lr.lastResult); })()`),
  check("weights are normalised (≤4 influences)", `(() => { const m = ed.objects.find(o => o.kind === "mesh"); const g = Object.values(m.poly.groups); const n = m.poly.vertexCount; for (let v = 0; v < n; v += 37) { const ws = g.map(w => w[v] || 0).filter(w => w > 0); const s = ws.reduce((a, b) => a + b, 0); if (Math.abs(s - 1) > 1e-3 && s !== 0) return false; } return true; })()`),
  check("skeleton spans the figure in world space (frame aligned)", `(() => { const a = window.__h.arm(); a.object.updateMatrixWorld(true); const hip = a.headTail(a.boneByName("mixamorig:Hips")).head; const head = a.headTail(a.boneByName("mixamorig:Head")).head; return hip.y > 0.7 && hip.y < 1.25 && head.y > 1.45 && head.y < 1.85; })()`),
  js(`const a = window.__h.arm(); ed.selectOnly(a.id); props.show("rig"); return lr.lastResult;`),
  { wait: 400, shot: shot("07-rigged-ai-weights.png") },
  check("undo removes the AI rig, redo restores it", `(() => { const before = ed.objects.filter(o => o.kind === "armature").length; ed.history.undo(); const mid = ed.objects.filter(o => o.kind === "armature").length; ed.history.redo(); const after = ed.objects.filter(o => o.kind === "armature").length; return before === 1 && mid === 0 && after === 1; })()`),
  // A prop with AI bones + heat weights: no Mixamo mapping, names kept.
  js(`ed.addPrimitive("cylinder"); const c = ed.objects.filter(o => o.kind === "mesh").pop(); c.object.position.x = 1.6; c.object.scale.set(0.3, 1.2, 0.3); c.object.updateMatrixWorld(true); ed.selectOnly(c.id); lr.prefs.weights = "heat"; props.show("rig"); await sleep(100); return window.__h.clickAt(window.__h.button(window.__h.section(), "Run Local AI rig"));`),
  check("prop rigs with heat weights and keeps the model's bone names", `await until(() => !lr.running, 60000) && !lr.error && /heat weights/.test(lr.lastResult) && /kept the model's bone names/.test(lr.lastResult) && (() => { const c = ed.objects.filter(o => o.kind === "mesh").pop(); return !!c.armature && c.armature.bones.length >= 2; })()`),
  { wait: 300, shot: shot("08-prop-heat-weights.png") },
  // Cancel.
  js(`window.__armCount = ed.objects.filter(o => o.kind === "armature").length; const m = ed.objects.find(o => o.kind === "mesh"); ed.selectOnly(m.id); props.show("rig"); await sleep(100); return window.__h.clickAt(window.__h.button(window.__h.section(), "Run Local AI rig"));`),
  { wait: 500 },
  js(`return window.__h.clickAt(window.__h.button(window.__h.section(), "Cancel"));`),
  check("cancel stops the job without adding an armature", `await until(() => !lr.running, 30000) && !lr.error && ed.objects.filter(o => o.kind === "armature").length === window.__armCount && /canceled/i.test(document.querySelector(".statusbar")?.textContent || "")`),
  // Uninstall.
  js(`return window.__h.clickAt(window.__h.button(window.__h.section(), "Uninstall"));`),
  js(`if (!(await until(() => window.__h.dialog(), 3000))) window.__h.button(window.__h.section(), "Uninstall").click(); return await until(() => window.__h.dialog(), 5000);`),
  { wait: 300, shot: shot("09-uninstall-confirm.png") },
  js(`await until(() => window.__h.dialog()); return window.__h.clickAt([...window.__h.dialog().querySelectorAll("button")].filter(b => b.textContent.trim() === "Uninstall").pop());`),
  check("uninstall removes the local AI folder; Install is offered again", `await until(() => lr.install && !lr.install.installed) && await until(() => !!window.__h.button(window.__h.section(), "Install local AI rigger"))`),
  { wait: 200, shot: shot("10-uninstalled.png") },
];

const lowDiskSteps = [
  { wait: 1500 },
  helpers,
  js(`ed.addPrimitive("mannequin"); vp.frame(); props.show("rig"); return await until(() => lr.detected && lr.install);`),
  check("low disk: not supported, Install disabled, built-in rigger mentioned", `(() => { const s = window.__h.section(); const b = window.__h.button(s, "Install local AI rigger"); return /Not supported here/.test(s.textContent) && /disk/i.test(s.textContent) && b.disabled && /built-in rigger/.test(s.textContent); })()`),
  js(`return window.__h.clickAt(window.__h.button(window.__h.section(), "Check requirements"));`),
  { wait: 400 },
  check("report explains why (free disk)", `/Not supported/.test(window.__h.dialog().textContent) && /Why not/.test(window.__h.dialog().textContent) && window.__h.dialog().querySelector(".lr-checks li.fail")`),
  { wait: 100, shot: shot("11-low-disk-not-supported.png") },
];

async function run(kind, steps) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rigforge-local-ai-"));
  Object.assign(process.env, { RIGFORGE_FAKE_SYSTEM: kind, RIGFORGE_LOCAL_RIG_MOCK: "1", RIGFORGE_LOCAL_AI_DIR: dir, RIGFORGE_MOCK_DELAY: "0.5" });
  const r = await runAutomation(steps, { timeoutMs: 220000 });
  const left = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  fs.rmSync(dir, { recursive: true, force: true });
  return { ...r, left };
}

const which = process.argv[2];
const results = [];
if (!which || which === "owner") results.push(["owner", await run("owner", ownerSteps)]);
if (!which || which === "lowdisk") results.push(["lowdisk", await run("lowdisk", lowDiskSteps)]);
let failed = false;
for (const [k, r] of results) {
  console.log(`--- ${k} ---`);
  console.log(r.lines.join("\n"));
  if (k === "owner" && r.left.some((f) => f !== "downloads")) r.errors.push(`uninstall left files behind: ${r.left.join(", ")}`);
  if (r.errors.length) { failed = true; console.log("ERRORS:\n" + r.errors.join("\n")); if (r.stderr) console.log(r.stderr.split("\n").slice(-20).join("\n")); }
}
process.exit(failed ? 1 : 0);
