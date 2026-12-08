// End-to-end UI smoke test for "Generate from prompt / reference sheet" (real app under Xvfb):
// drag-drop a prompt file + synthetic reference sheet → auto-split → adjust a crop with the real mouse →
// cost confirm → mock Meshy multi-image API → post-steps (clean up, humanoid rig, .rfvg) → library
// (search, duplicate, delete). Also takes the screenshots in screenshots/gen/. No live API calls.
// Usage: npm run build && node scripts/gen-smoke.mjs
import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import { root, runAutomation } from "./automation-lib.mjs";

// ---- A box-built humanoid in A-pose, plus a tiny loose speck for clean-up to remove ----
function humanoidGlb() {
  const pos = [], idx = [];
  const box = (cx, cy, cz, sx, sy, sz, rotZ = 0) => {
    const b = pos.length / 3, c = Math.cos(rotZ), s = Math.sin(rotZ);
    for (const [x, y, z] of [[-1, -1, -1], [1, -1, -1], [1, 1, -1], [-1, 1, -1], [-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]]) {
      const lx = (x * sx) / 2, ly = (y * sy) / 2;
      pos.push(cx + lx * c - ly * s, cy + lx * s + ly * c, cz + (z * sz) / 2);
    }
    for (const f of [[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4], [2, 3, 7], [2, 7, 6], [1, 2, 6], [1, 6, 5], [0, 4, 7], [0, 7, 3]]) idx.push(...f.map((i) => b + i));
  };
  box(0, 1.2, 0, 0.42, 0.62, 0.24); // torso
  box(0, 0.85, 0, 0.38, 0.2, 0.22); // hips
  box(0, 1.65, 0, 0.22, 0.26, 0.24); // head
  box(0, 1.5, 0, 0.1, 0.08, 0.1); // neck
  box(-0.1, 0.42, 0, 0.14, 0.82, 0.16); // legs
  box(0.1, 0.42, 0, 0.14, 0.82, 0.16);
  box(-0.43, 1.2, 0, 0.62, 0.1, 0.1, 0.75); // A-pose arms
  box(0.43, 1.2, 0, 0.62, 0.1, 0.1, -0.75);
  box(0.9, 0.05, 0.6, 0.01, 0.01, 0.01); // speck
  const p = new Float32Array(pos), ix = new Uint32Array(idx);
  const bin = Buffer.concat([Buffer.from(p.buffer), Buffer.from(ix.buffer)]);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i++) { min[i % 3] = Math.min(min[i % 3], p[i]); max[i % 3] = Math.max(max[i % 3], p[i]); }
  const json = {
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, name: "GeneratedKnight" }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: p.length / 3, type: "VEC3", min, max }, { bufferView: 1, componentType: 5125, count: ix.length, type: "SCALAR" }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: p.byteLength }, { buffer: 0, byteOffset: p.byteLength, byteLength: ix.byteLength }],
    buffers: [{ byteLength: bin.length }],
  };
  let js = Buffer.from(JSON.stringify(json));
  if (js.length % 4) js = Buffer.concat([js, Buffer.alloc(4 - (js.length % 4), 0x20)]);
  const chunk = (type, data) => { const h = Buffer.alloc(8); h.writeUInt32LE(data.length, 0); h.writeUInt32LE(type, 4); return Buffer.concat([h, data]); };
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0); header.writeUInt32LE(2, 4); header.writeUInt32LE(12 + 8 + js.length + 8 + bin.length, 8);
  return Buffer.concat([header, chunk(0x4e4f534a, js), chunk(0x004e4942, bin)]);
}
const GLB = humanoidGlb();

// ---- Mock Meshy API ----
const seen = [];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    let parsed = null;
    try { parsed = body ? JSON.parse(body) : null; } catch { /* not json */ }
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: parsed });
    const json = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    const base = `http://127.0.0.1:${server.address().port}`;
    if (req.url === "/model.glb") { res.writeHead(200, { "content-type": "model/gltf-binary" }); return res.end(GLB); }
    if (req.headers.authorization !== "Bearer msy_smoke_key_9999") { res.writeHead(401); return res.end('{"message":"bad key"}'); }
    if (req.method === "GET" && req.url.startsWith("/openapi/v2/text-to-3d?")) return json([]);
    if (req.method === "POST" && req.url === "/openapi/v1/multi-image-to-3d") return json({ result: "mi-1" });
    if (req.url === "/openapi/v1/multi-image-to-3d/mi-1") return json({ id: "mi-1", status: "SUCCEEDED", progress: 100, model_urls: { glb: `${base}/model.glb` } });
    res.writeHead(404);
    res.end("{}");
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const MOCK = `http://127.0.0.1:${server.address().port}`;

const outDir = path.join(root, "screenshots", "gen");
fs.mkdirSync(outDir, { recursive: true });
const shot = (n) => path.join(outDir, n);
const check = (name, expr) => ({ js: `(async () => { const { ed, gen, ai } = window.__rf; const ok = await (async () => ${expr})(); if (!ok) throw new Error("CHECK FAILED: ${name}"); return "ok: ${name}"; })()` });
const js = (code) => ({ js: `(async () => { const { ed, gen, ai, app } = window.__rf; const sleep = (ms) => new Promise(r => setTimeout(r, ms)); ${code} })()` });

// In-page helpers (defined once): synthetic turnaround sheet, drop, field setters, element centres.
const helpers = js(`
  window.__h = {
    sheet() {
      const c = document.createElement("canvas"); c.width = 900; c.height = 420; const g = c.getContext("2d");
      g.fillStyle = "#f4f1ea"; g.fillRect(0, 0, 900, 420);
      const fig = (cx, col, side) => { g.fillStyle = col; g.fillRect(cx - 40, 110, 80, 140); g.beginPath(); g.ellipse(cx, 80, side ? 22 : 30, 30, 0, 0, 7); g.fill();
        g.fillRect(cx - 32, 250, 26, 130); g.fillRect(cx + 6, 250, 26, 130); if (!side) { g.save(); g.translate(cx - 40, 120); g.rotate(0.6); g.fillRect(-12, 0, 16, 120); g.restore(); g.save(); g.translate(cx + 40, 120); g.rotate(-0.6); g.fillRect(-4, 0, 16, 120); g.restore(); } else g.fillRect(cx - 10, 120, 20, 120); };
      fig(150, "#5a6f8f", false); fig(450, "#5a6f8f", true); fig(750, "#4c5f7c", false);
      g.fillStyle = "#333"; g.font = "16px sans-serif"; g.fillText("FRONT", 125, 408); g.fillText("SIDE", 432, 408); g.fillText("BACK", 728, 408);
      return new Promise(r => c.toBlob(b => r(new File([b], "knight-sheet.png", { type: "image/png" }))));
    },
    drop(files, type = "drop") {
      const dt = new DataTransfer(); for (const f of files) dt.items.add(f);
      const t = document.querySelector(".viewport-wrap");
      t.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true, clientX: 600, clientY: 400 }));
    },
    field(name) { return [...document.querySelectorAll(".gen-right label.field")].find(l => l.querySelector("span")?.textContent === name)?.querySelector("select, input"); },
    set(el, v) { el.value = v; el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true })); },
    centre(el) { const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; },
    clickAt(el) { const p = this.centre(el); return { __input: [{ type: "mouseMove", x: p.x, y: p.y }, { type: "mouseDown", x: p.x, y: p.y, button: "left", clickCount: 1 }, { type: "mouseUp", x: p.x, y: p.y, button: "left", clickCount: 1 }] }; },
    button(scope, text) { return [...(scope || document).querySelectorAll("button")].find(b => b.textContent.trim().startsWith(text)); },
  };
  return true;`);

const promptFile = JSON.stringify({ rigforgePrompt: 1, name: "Smoke knight", prompt: "stylised knight in plate armour, full body", negativePrompt: "pedestal", provider: "meshy", model: "meshy-7.5", pose: "A", polycount: 30000, texture: true, preset: "character" });

const steps = [
  { wait: 1500 },
  helpers,
  js(`await window.rf.setKey("meshy", "apiKey", "msy_smoke_key_9999"); await window.rf.setSettings({ baseUrls: { meshy: "${MOCK}" } }); await ai.refreshKeys();
      ed.addPrimitive("mannequin"); window.__rf.vp.frame(); app.props.show("ai"); await sleep(200); return true;`),
  { wait: 200, shot: shot("01-ai-panel-entry.png") },
  // drag-over overlay
  js(`const f = await window.__h.sheet(); window.__h.drop([f], "dragenter"); return true;`),
  { wait: 200, shot: shot("02-drop-overlay.png") },
  js(`window.__h.drop([], "dragleave"); ed.newProject(); return true;`),
  check("drop overlay hides on dragleave", `!document.querySelector(".drop-overlay.show")`),
  // drop the prompt file + the sheet together
  js(`const sheet = await window.__h.sheet(); const p = new File([${JSON.stringify(promptFile)}], "knight.rfprompt.json", { type: "application/json" });
      window.__h.drop([p, sheet]); await sleep(1500); return { views: gen.views.map(v => [v.label, v.crop]) };`),
  check("drop opens the Generate dialog", `!!document.querySelector(".gen-dialog")`),
  check("prompt file fills the form", `gen.spec.prompt.startsWith("stylised knight") && gen.provider === "meshy" && gen.spec.model === "meshy-7.5" && gen.spec.polycount === 30000 && gen.presetId === "character" && document.querySelector('[data-field=prompt]').value.startsWith("stylised")`),
  check("sheet auto-splits into 3 views (labels dropped)", `gen.views.length === 3 && gen.views.map(v => v.label).join() === "front,right,back" && gen.views.every(v => v.crop.h < 400 && v.crop.w < 300)`),
  check("view boxes are left-to-right around each figure", `(() => { const [a, b, c] = gen.views.map(v => v.crop); return a.x < 110 && a.x + a.w > 190 && b.x < 420 && b.x + b.w > 480 && c.x + c.w > 790 && a.x + a.w < b.x && b.x + b.w < c.x; })()`),
  check("cost estimate shows Meshy credits", `/30 credits/.test(document.querySelector(".gen-cost").textContent)`),
  { wait: 200, shot: shot("03-sheet-split.png") },
  // real mouse: drag the bottom-right corner of view 1 outwards
  js(`window.__w0 = gen.views[0].crop.w; const c = document.querySelector(".gen-editor"); const r = c.getBoundingClientRect(); const v = gen.views[0].crop, s = gen.scale;
      const x = Math.round(r.left + (v.x + v.w) * s), y = Math.round(r.top + (v.y + v.h) * s);
      return { __input: [{ type: "mouseMove", x, y }, { type: "mouseDown", x, y, button: "left", clickCount: 1 }, { type: "mouseMove", x: x + 10, y: y + 4 }, { type: "mouseMove", x: x + 24, y: y + 8 }, { type: "mouseUp", x: x + 24, y: y + 8, button: "left", clickCount: 1 }] };`),
  check("corner drag resizes the crop", `gen.views[0].crop.w > window.__w0 + 10 && gen.views[0].crop.w < window.__w0 + 60`),
  // real mouse: draw a new box in empty space, then delete it
  js(`const c = document.querySelector(".gen-editor"); const r = c.getBoundingClientRect(); const s = gen.scale; const x0 = Math.round(r.left + 300 * s), y0 = Math.round(r.top + 30 * s), x1 = Math.round(r.left + 360 * s), y1 = Math.round(r.top + 140 * s);
      return { __input: [{ type: "mouseMove", x: x0, y: y0 }, { type: "mouseDown", x: x0, y: y0, button: "left", clickCount: 1 }, { type: "mouseMove", x: x0 + 20, y: y0 + 30 }, { type: "mouseMove", x: x1, y: y1 }, { type: "mouseUp", x: x1, y: y1, button: "left", clickCount: 1 }] };`),
  check("dragging empty space adds a view", `gen.views.length === 4 && gen.views[3].label === "left"`),
  js(`return window.__h.clickAt(document.querySelector('.gen-view[data-view="3"] .icon-btn'));`),
  check("view delete button removes it", `gen.views.length === 3`),
  // relabel view 2 with the select
  js(`window.__h.set(document.querySelector('.gen-view[data-view="1"] select'), "left"); await sleep(150); return gen.views.map(v => v.label);`),
  check("relabelling a view", `gen.views[1].label === "left"`),
  // post-step toggles: turn VG on (remembered for the "character" preset)
  js(`const cb = [...document.querySelectorAll(".gen-steps label.check")].find(l => l.textContent.includes("virtual geometry")).querySelector("input"); return window.__h.clickAt(cb);`),
  check("VG toggle on and remembered per preset", `gen.steps.virtualGeometry === true && gen.steps.rig === "humanoid" && (await window.rf.getSettings()).genPresets.character.virtualGeometry === true`),
  { wait: 300, shot: shot("04-crop-adjusted-steps.png") },
  // other providers' estimates
  js(`window.__h.set(window.__h.field("Generator"), "tripo"); await sleep(300); return document.querySelector(".gen-cost").textContent;`),
  check("Tripo estimate in USD", `/\\$0\\.30/.test(document.querySelector(".gen-cost").textContent) && /no A\\/T-pose/.test(document.querySelector(".gen-cost").textContent)`),
  { wait: 100, shot: shot("05-tripo-estimate.png") },
  js(`window.__h.set(window.__h.field("Generator"), "rodin"); await sleep(300); return document.querySelector(".gen-cost").textContent;`),
  check("Rodin estimate in credits", `/0\\.5 credits/.test(document.querySelector(".gen-cost").textContent)`),
  js(`window.__h.set(window.__h.field("Generator"), "local"); await sleep(300); return document.querySelector(".gen-cost").textContent;`),
  check("Local estimate is free with Test connection", `/Free/.test(document.querySelector(".gen-cost").textContent) && !!window.__h.button(document.querySelector(".gen-right"), "Test connection")`),
  { wait: 100, shot: shot("06-local-gpu.png") },
  js(`window.__h.set(window.__h.field("Generator"), "meshy"); await sleep(200); const m = window.__h.field("Model"); if (m) window.__h.set(m, "meshy-7.5"); await sleep(200); return true;`),
  // Save to library from the dialog
  js(`return window.__h.clickAt(window.__h.button(document.querySelector(".gen-actions"), "Save to library"));`),
  { wait: 600 },
  check("Save to library writes an entry", `(await window.rf.libList("knight")).length === 1 && !!gen.libraryId`),
  // Generate → paid confirm → real click
  js(`gen.generate(); await sleep(800); return true;`),
  check("paid provider asks to confirm the cost", `[...document.querySelectorAll(".dialog .message")].some(m => /Meshy will charge ≈ 30 credits/.test(m.textContent))`),
  { wait: 100, shot: shot("07-cost-confirm.png") },
  js(`return window.__h.clickAt([...document.querySelectorAll(".dialog button.primary")].find(b => b.textContent.startsWith("Generate (")));`),
  { wait: 12000 },
  check("generated model imported", `ed.objects.some(o => o.kind === "mesh" && /GeneratedKnight/.test(o.name))`),
  check("post-step clean up removed the speck", `(() => { const m = ed.objects.find(o => o.kind === "mesh"); return m.poly.faces.length === 8 * 12 || m.poly.triangleCount() <= 96; })()`),
  check("post-step humanoid rig bound the mesh", `(() => { const m = ed.objects.find(o => o.kind === "mesh"); const a = ed.objects.find(o => o.kind === "armature"); return a && a.bones.length === 25 && m.armature === a; })()`),
  check("library entry got the result (model, thumbnail, .rfvg)", `(async () => { const e = await window.rf.libGet(gen.libraryId); const r = e.results[e.results.length - 1]; if (!r || !r.model || !r.thumbnail || !r.rfvg) return false;
      const vg = await window.rf.libRead(e.id, r.rfvg); const glb = await window.rf.libRead(e.id, r.model); return vg.length > 100 && glb[0] === 0x67 && r.steps.every(s => s.endsWith("ok")); })()`),
  { wait: 300, shot: shot("08-post-steps-result.png") },
  // Library browser: search, duplicate, delete (real clicks)
  js(`window.__rf.openLibrary(); await sleep(600); return document.querySelectorAll(".lib-card").length;`),
  check("library lists the entry with a thumbnail", `document.querySelectorAll(".lib-card").length === 1 && /^data:image\\/png/.test(document.querySelector(".lib-card img.lib-thumb").src) && /1 result/.test(document.querySelector(".lib-card").textContent)`),
  js(`return window.__h.clickAt(window.__h.button(document.querySelector(".lib-card"), "Duplicate"));`),
  { wait: 600 },
  check("Duplicate adds a copy", `document.querySelectorAll(".lib-card").length === 2 && [...document.querySelectorAll(".lib-card b")].some(b => b.textContent.endsWith("(copy)"))`),
  js(`window.__h.set(document.querySelector(".lib input[type=search]"), "copy"); await sleep(400); return document.querySelectorAll(".lib-card").length;`),
  check("search filters", `document.querySelectorAll(".lib-card").length === 1`),
  js(`window.__h.set(document.querySelector(".lib input[type=search]"), ""); await sleep(400); return true;`),
  { wait: 100, shot: shot("09-library.png") },
  js(`const card = [...document.querySelectorAll(".lib-card")].find(c => c.querySelector("b").textContent.endsWith("(copy)")); return window.__h.clickAt(window.__h.button(card, "Delete"));`),
  { wait: 300 },
  js(`return window.__h.clickAt([...document.querySelectorAll(".dialog button.primary")].find(b => b.textContent === "Delete"));`),
  { wait: 600 },
  check("Delete removes the copy", `document.querySelectorAll(".lib-card").length === 1 && (await window.rf.libList("")).length === 1`),
  // Re-open from the library into the dialog (crops restored)
  js(`return window.__h.clickAt(window.__h.button(document.querySelector(".lib-card"), "Open"));`),
  { wait: 1200 },
  check("Open restores views and crops from the library", `gen.views.length === 3 && gen.views[1].label === "left" && gen.views[0].crop.w > window.__w0 + 10 && !!document.querySelector(".gen-dialog")`),
];

const r = await runAutomation(steps, { timeoutMs: 230000 });
server.close();
const multi = seen.find((x) => x.method === "POST" && x.url === "/openapi/v1/multi-image-to-3d");
const multiOk = !!multi && multi.body.image_urls.length === 3 && multi.body.image_urls.every((u) => u.startsWith("data:image/png;base64,")) && multi.body.ai_model === "meshy-7.5" && multi.body.pose_mode === "a-pose" && multi.body.target_polycount === 30000;
console.log(`[mock] ${seen.length} requests; multi-image POST: ${multi ? `${multi.body.image_urls.length} images, ${JSON.stringify({ ai_model: multi.body.ai_model, pose_mode: multi.body.pose_mode, target_polycount: multi.body.target_polycount, should_texture: multi.body.should_texture })}` : "none"}`);
if (!multiOk) r.errors.push("mock Meshy did not get the expected multi-image request");
if (seen.filter((x) => x.method === "POST").length !== 1) r.errors.push(`expected exactly 1 paid POST, saw ${seen.filter((x) => x.method === "POST").length}`);
console.log(r.lines.join("\n"));
if (r.errors.length) {
  console.error(`\nGEN SMOKE FAILED: ${r.errors.length} error(s)\n${r.errors.join("\n")}`);
  process.exit(1);
}
console.log(`\nGEN SMOKE PASSED: ${r.lines.filter((l) => l.includes('"ok: ')).length} checks, no renderer errors`);
