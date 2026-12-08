// End-to-end UI smoke test with real keyboard/mouse input under Xvfb.
// Usage: npm run build && npm run smoke
import * as http from "node:http";
import { runAutomation, key, move, click } from "./automation-lib.mjs";

// ---- Mock Meshy API on localhost (the app's Meshy base URL is editable in Settings) ----
function tetraGlb() {
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1.5, 0, 0, 0, 1]);
  const idx = new Uint16Array([0, 2, 1, 0, 1, 3, 1, 2, 3, 0, 3, 2]);
  const bin = Buffer.concat([Buffer.from(pos.buffer), Buffer.from(idx.buffer)]);
  const json = {
    asset: { version: "2.0" }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, name: "MeshyModel" }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 4, type: "VEC3", min: [0, 0, 0], max: [1, 1.5, 1] },
      { bufferView: 1, componentType: 5123, count: 12, type: "SCALAR" },
    ],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 48 }, { buffer: 0, byteOffset: 48, byteLength: 24 }],
    buffers: [{ byteLength: bin.length }],
  };
  let js = Buffer.from(JSON.stringify(json));
  if (js.length % 4) js = Buffer.concat([js, Buffer.alloc(4 - (js.length % 4), 0x20)]);
  const header = Buffer.alloc(12);
  header.writeUInt32LE(0x46546c67, 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + js.length + 8 + bin.length, 8);
  const chunk = (type, data) => {
    const h = Buffer.alloc(8);
    h.writeUInt32LE(data.length, 0);
    h.writeUInt32LE(type, 4);
    return Buffer.concat([h, data]);
  };
  return Buffer.concat([header, chunk(0x4e4f534a, js), chunk(0x004e4942, bin)]);
}
const GLB = tetraGlb();
const seen = [];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body.slice(0, 300) });
    const json = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    const base = `http://127.0.0.1:${server.address().port}`;
    if (req.headers.authorization !== "Bearer msy_smoke_key_9999" && req.url !== "/model.glb") { res.writeHead(401); return res.end('{"message":"bad key"}'); }
    if (req.url === "/model.glb") { res.writeHead(200, { "content-type": "model/gltf-binary" }); return res.end(GLB); }
    if (req.method === "GET" && req.url.startsWith("/openapi/v2/text-to-3d?")) return json([]);
    if (req.method === "POST" && req.url === "/openapi/v2/text-to-3d") return json({ result: "txt-1" });
    if (req.url === "/openapi/v2/text-to-3d/txt-1") return json({ id: "txt-1", status: "SUCCEEDED", progress: 100, model_urls: { glb: `${base}/model.glb` } });
    if (req.method === "POST" && req.url === "/openapi/v1/rigging") return json({ result: "rig-1" });
    if (req.url === "/openapi/v1/rigging/rig-1") return json({ id: "rig-1", status: "SUCCEEDED", progress: 100, result: { rigged_character_glb_url: `${base}/model.glb` } });
    if (req.url.startsWith("/openapi/v1/animations/library")) return json([{ action_id: 1, name: "Walking", category: "Walk" }, { action_id: 7, name: "Zombie walk", category: "Walk" }]);
    if (req.method === "POST" && req.url === "/openapi/v1/animations") return json({ result: "anim-1" });
    if (req.url === "/openapi/v1/animations/anim-1") return json({ id: "anim-1", status: "SUCCEEDED", progress: 100, result: { animation_glb_url: `${base}/model.glb` } });
    res.writeHead(404);
    res.end("{}");
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const MOCK = `http://127.0.0.1:${server.address().port}`;
const sectionBtn = (title, label) => `[...document.querySelectorAll(".section")].find(s => s.querySelector(".section-title").textContent === ${JSON.stringify(title)}).querySelectorAll("button").forEach(b => b.textContent.startsWith(${JSON.stringify(label)}) && b.click())`;

// Window 1600x950: viewport spans x 40..1260, y 58..800 → centre (650, 429).
const C = { x: 650, y: 429 };
const check = (name, expr) => ({ js: `(async () => { const { ed, vp, THREE } = window.__rf; const ok = await (async () => ${expr})(); if (!ok) throw new Error("CHECK FAILED: ${name}"); return "ok: ${name}"; })()` });

const steps = [
  { wait: 1500 },
  { js: `(async () => { const { ed, vp } = window.__rf; ed.addPrimitive("cube"); vp.frame(); vp.view("front"); })()` },
  { wait: 300 },
  // G, move mouse right, click: cube moves along +X in front view
  { input: [move(C.x, C.y), ...key("G"), move(C.x + 40, C.y), move(C.x + 120, C.y), ...click(C.x + 120, C.y)] },
  check("G moves the cube", `ed.active.object.position.x > 0.2`),
  { input: [...key("Z", ["control"])] },
  check("Ctrl+Z undoes the move", `Math.abs(ed.active.object.position.x) < 1e-6`),
  // Shift+D duplicates then moves; Esc cancels the move but keeps the copy
  { input: [move(C.x, C.y), ...key("D", ["shift"]), move(C.x + 80, C.y), ...key("Escape")] },
  check("Shift+D duplicates", `ed.objects.length === 2`),
  { input: [...key("X"), ...key("Return")] },
  { wait: 200 },
  check("X deletes after confirm", `ed.objects.length === 1`),
  { js: `(async () => { const { ed } = window.__rf; ed.selectOnly(ed.objects[0].id); })()` },
  // Edit mode, face select, click front face, extrude along its normal
  { input: [...key("Tab"), ...key("3"), ...click(C.x, C.y)] },
  check("Tab + 3 + click selects a face", `ed.mode === "edit" && ed.selectMode === "face" && ed.selFaces.size === 1`),
  { input: [...key("E"), move(C.x + 5, C.y + 5), move(C.x + 30, C.y + 60), ...click(C.x + 30, C.y + 60)] },
  check("E extrudes (6 → 10 faces)", `ed.activeMesh.poly.faces.length === 10`),
  { input: [...key("A"), ...key("Delete")] },
  check("A + Delete removes everything in edit mode", `ed.activeMesh.poly.faces.length === 0`),
  { input: [...key("Z", ["control"]), ...key("Tab")] },
  check("undo restores faces and Tab exits", `ed.mode === "object" && ed.activeMesh.poly.faces.length === 10`),
  // Rig a mannequin and paint weights with a real mouse drag
  { js: `(async () => { const { ed, vp } = window.__rf; ed.newProject(); ed.addPrimitive("mannequin"); ed.startHumanoidFit(); await ed.finishHumanoidFit(true);
      const m = ed.objects.find(o => o.kind === "mesh"); ed.selectOnly(m.id); ed.setMode("weight"); ed.activeGroup = "mixamorig:Spine"; vp.frame(); vp.view("front");
      window.__before = m.poly.groups["mixamorig:Spine"].reduce((a, b) => a + b, 0); })()` },
  { wait: 300 },
  { input: [move(C.x, C.y - 60), { type: "mouseDown", x: C.x, y: C.y - 60, button: "left", clickCount: 1 }, move(C.x + 10, C.y - 50), move(C.x + 20, C.y - 30), move(C.x + 30, C.y - 10), { type: "mouseUp", x: C.x + 30, y: C.y - 10, button: "left", clickCount: 1 }] },
  check("weight brush stroke raises Spine weights", `(() => { const m = ed.activeMesh; const s = m.poly.groups["mixamorig:Spine"].reduce((a, b) => a + b, 0); return s > window.__before + 0.5; })()`),
  check("weights stay normalized", `(() => { const m = ed.activeMesh; const g = Object.values(m.poly.groups); for (let v = 0; v < m.poly.vertexCount; v++) { let s = 0; for (const w of g) s += w[v] || 0; if (s > 1.0001) return false; } return true; })()`),
  // Pose mode: select all bones, rotate with R, key with I, play with Space
  { js: `(async () => { const { ed } = window.__rf; ed.setMode("object"); ed.selectOnly(ed.objects.find(o => o.kind === "armature").id); })()` },
  { input: [...key("Tab", ["control"]), ...key("A"), move(C.x + 50, C.y), ...key("R"), move(C.x + 50, C.y + 50), ...click(C.x + 50, C.y + 50), ...key("I")] },
  check("Ctrl+Tab, R, I keys a pose", `ed.mode === "pose" && ed.activeClip() && Object.keys(ed.activeClip().tracks).length === 25`),
  // Timeline: drag the keyframe diamond at frame 0 to frame 10 with the real mouse, undo, then Ctrl+C / Ctrl+V keys
  { js: `(async () => { const c = document.querySelector(".timeline-canvas"); const r = c.getBoundingClientRect(); const ed = window.__rf.ed;
      const end = Math.max(30, Math.ceil(ed.activeClip().duration * ed.fps) + 5); const ppf = (c.clientWidth - 16) / end;
      const X = (f) => Math.round(r.left + 8 + f * ppf), Y = Math.round(r.top + 18 + (r.height - 18) / 2);
      return { __input: [{ type: "mouseMove", x: X(0), y: Y }, { type: "mouseDown", x: X(0), y: Y, button: "left", clickCount: 1 },
        { type: "mouseMove", x: X(4), y: Y }, { type: "mouseMove", x: X(10), y: Y }, { type: "mouseUp", x: X(10), y: Y, button: "left", clickCount: 1 }] }; })()` },
  check("dragging a key diamond moves the keys", `(() => { const c = ed.activeClip(); const fr = Object.values(c.tracks).flatMap(t => t.rotation.times.map(x => Math.round(x * 30))); return fr.length === 25 && fr.every(f => f === 10) && Math.round(ed.time * 30) === 10; })()`),
  { input: [...key("Z", ["control"])] },
  check("Ctrl+Z undoes the key drag", `Object.values(ed.activeClip().tracks).every(t => t.rotation.times.length === 1 && t.rotation.times[0] === 0)`),
  { js: `(async () => { const { ed } = window.__rf; ed.setTime(0); })()` },
  { input: [...key("C", ["control"])] },
  { js: `(async () => { const { ed } = window.__rf; ed.setTime(20 / ed.fps); })()` },
  { input: [...key("V", ["control"])] },
  check("Ctrl+C / Ctrl+V copies keys to another frame", `(() => { const ts = Object.values(ed.activeClip().tracks).map(t => t.rotation.times.map(x => Math.round(x * 30)).join(",")); return ts.length === 25 && ts.every(s => s === "0,20"); })()`),
  { js: `(async () => { window.__rf.ed.addPresetClip("run"); })()` },
  // Armature edit: move the left hand tail joint with G along X, then leave edit mode; mesh stays bound
  { js: `(async () => { const { ed } = window.__rf; ed.playing = false; ed.setMode("object"); const a = ed.objects.find(o => o.kind === "armature"); ed.selectOnly(a.id);
      ed.setMode("edit"); ed.selJoints = new Set(["mixamorig:LeftForeArm:t"]); ed.events.emit("selection");
      window.__hand0 = a.boneByName("mixamorig:LeftHand").getWorldPosition(new window.__rf.THREE.Vector3()).x; })()` },
  { input: [move(C.x, C.y), ...key("G"), ...key("X"), move(C.x + 60, C.y), ...click(C.x + 60, C.y), ...key("Tab")] },
  check("armature edit moves the wrist joint and rebinds", `(() => { const a = ed.objects.find(o => o.kind === "armature"); const x = a.boneByName("mixamorig:LeftHand").getWorldPosition(new THREE.Vector3()).x; const m = ed.objects.find(o => o.kind === "mesh"); return ed.mode === "object" && Math.abs(x - window.__hand0) > 0.02 && m.armature === a; })()`),
  { input: [...key("Z", ["control"])] },
  { js: `(async () => { const { ed } = window.__rf; ed.selectOnly(ed.objects.find(o => o.kind === "armature").id); })()` },
  { input: [...key("Space")] },
  { wait: 400 },
  check("Space plays the run preset", `ed.playing && ed.time > 0.1`),
  { input: [...key("Space")] },
  // Export → re-import round trip inside the app
  { js: `(async () => { const { ed } = window.__rf; ed.setMode("object"); const buf = await ed.exportGLB(false); window.__glb = new Uint8Array(buf); ed.newProject();
      const objs = await ed.importBytes("roundtrip.glb", window.__glb, { offerDecimate: false });
      const arm = objs.find(o => o.kind === "armature"); const mesh = objs.find(o => o.kind === "mesh");
      return { bytes: buf.byteLength, bones: arm && arm.bones.length, clips: arm && arm.clips.map(c => c.name), skinned: !!(mesh && mesh.armature) }; })()` },
  check("GLB round trip keeps skin + clips", `(() => { const a = ed.objects.find(o => o.kind === "armature"); const m = ed.objects.find(o => o.kind === "mesh"); return a && a.bones.length === 25 && a.clips.length === 2 && m && m.armature === a; })()`),
  // Project save format round trip
  check("project save/open round trip", `(() => { const t = ed.serializeForSave(); ed.openProject(t, null); const a = ed.objects.find(o => o.kind === "armature"); return a && a.clips.length === 2 && ed.objects.length === 2; })()`),
  // Settings opens with Ctrl+, and Esc closes
  { input: [...key(",", ["control"])] },
  { wait: 500 },
  check("Ctrl+, opens Settings", `!!document.querySelector(".dialog .provider-card[data-provider=meshy]")`),
  { input: [...key("Escape")] },
  check("Esc closes Settings", `!document.querySelector(".dialog")`),
  // ---- Meshy flow through the AI panel against the mock API ----
  { js: `(async () => { const { ed, ai, props } = window.__rf; ed.newProject();
      await window.rf.setKey("meshy", "apiKey", "msy_smoke_key_9999"); await window.rf.setSettings({ baseUrls: { meshy: "${MOCK}" } });
      const t = await window.rf.testKey("meshy"); if (!t.ok) throw new Error("test key failed: " + t.message);
      await ai.refreshKeys(); ai.options.texture = false; ai.prompt = "smoke test robot"; props.show("ai"); await new Promise(r => setTimeout(r, 100));
      ${sectionBtn("Text → 3D", "Generate")}; })()` },
  { wait: 6000 },
  check("Meshy text-to-3D result imported", `ed.objects.some(o => o.kind === "mesh" && /MeshyModel/.test(o.name))`),
  { js: `(async () => { const { ed, props } = window.__rf; ed.selectOnly(ed.objects.find(o => o.kind === "mesh").id); props.show("ai"); await new Promise(r => setTimeout(r, 100));
      ${sectionBtn("Auto-rig (cloud)", "Auto-rig")}; })()` },
  { wait: 6000 },
  check("Meshy auto-rig job finished and rig task id captured", `window.__rf.ai.rigTaskId === "rig-1"`),
  { js: `(async () => { const { ai, props } = window.__rf; ai.animSearch = "walk"; props.show("ai"); await new Promise(r => setTimeout(r, 100));
      ${sectionBtn("Animate (cloud)", "Search")}; await new Promise(r => setTimeout(r, 800)); ai.animPicked.add(1); ai.onChange(); await new Promise(r => setTimeout(r, 100));
      ${sectionBtn("Animate (cloud)", "Animate")}; })()` },
  { wait: 6000 },
  check("Meshy animate job succeeded", `[...window.__rf.ai.jobs.values()].filter(j => j.state === "succeeded").length === 3`),
];

const r = await runAutomation(steps);
server.close();
const authOk = seen.filter((x) => x.url !== "/model.glb").every((x) => x.auth === "Bearer msy_smoke_key_9999");
const posted = seen.filter((x) => x.method === "POST").map((x) => x.url);
console.log(`[mock] ${seen.length} requests; POSTs: ${posted.join(", ")}; bearer auth on every API call: ${authOk}`);
if (!authOk || posted.length !== 3) r.errors.push("mock Meshy API did not see the expected authenticated requests");
console.log(r.lines.join("\n"));
if (r.errors.length) {
  console.error(`\nSMOKE FAILED: ${r.errors.length} error(s)`);
  process.exit(1);
}
const passed = r.lines.filter((l) => l.includes('"ok: ')).length;
console.log(`\nSMOKE PASSED: ${passed} checks, no renderer errors`);
