// End-to-end UI smoke test for "My Meshy models" (real app under Xvfb): open the browser from the AI tab,
// mock Meshy's GET /openapi/v2/tasks list (3 pages), filter by type, search, Load more, refresh,
// import (task re-fetched for fresh signed URLs, GLB downloaded, post-steps), "Use as rig task",
// and the expired-file error. Screenshots go to screenshots/meshy/. No live API calls.
// Usage: npm run build && node scripts/meshy-smoke.mjs
import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { root, runAutomation } from "./automation-lib.mjs";
import { humanoidGlb } from "./smoke-models.mjs";

const GLB = humanoidGlb();

// ---- tiny PNG thumbnails (solid colour with a lighter "figure" block) ----
function crc32(buf) { let c, crc = 0xffffffff; for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; } return (crc ^ 0xffffffff) >>> 0; }
function png(rgb) {
  const w = 128, h = 128, raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const fig = (x > 44 && x < 84 && y > 20 && y < 110) || (x > 48 && x < 80 && y > 6 && y < 24);
    const o = y * (w * 3 + 1) + 1 + x * 3;
    for (let c = 0; c < 3; c++) raw[o + c] = fig ? Math.min(255, rgb[c] + 120) : rgb[c];
  }
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const THUMBS = { knight: png([70, 80, 110]), fox: png([170, 100, 50]), robot: png([80, 120, 100]), dragon: png([120, 70, 140]), wizard: png([70, 100, 150]), golem: png([120, 110, 90]) };

// ---- Mock Meshy API ----
const NOW = Date.now();
const seen = [];
let base = "";
const B = () => base;
const task = (id, type, name, opts = {}) => ({
  id, type, status: opts.status || "SUCCEEDED", progress: opts.status === "IN_PROGRESS" ? 45 : 100,
  created_at: NOW - (opts.ageH ?? 1) * 3600000, expires_at: opts.expired ? NOW - 3600000 : NOW + 60 * 3600000, consumed_credits: 30,
  input: { prompt: name },
  output: type === "rig" ? { rigged_character_glb_url: `${B()}/files/${id}.glb`, rigged_character_fbx_url: `${B()}/files/${id}.fbx`, thumbnail_url: `${B()}/thumb/${id}.png` }
    : { model_urls: opts.expired ? { glb: `${B()}/gone/${id}.glb` } : { glb: `${B()}/files/${id}.glb`, fbx: `${B()}/files/${id}.fbx`, obj: `${B()}/files/${id}.obj` }, thumbnail_url: `${B()}/thumb/${id}.png` },
});
let ALL = [];
const makeAll = () => [
  task("img-knight", "image-to-3d", "armoured knight with greatsword", { ageH: 1 }),
  task("txt-fox", "text-to-3d-refine", "low-poly fox", { ageH: 3 }),
  task("multi-robot", "multi-image-to-3d", "retro tin robot", { ageH: 5 }),
  task("rig-knight", "rig", "armoured knight (rigged)", { ageH: 6 }),
  task("txt-dragon", "text-to-3d-preview", "crystal dragon", { ageH: 8, status: "IN_PROGRESS" }),
  task("img-wizard", "image-to-3d", "old wizard", { ageH: 30 }),
  task("img-old", "image-to-3d", "deleted after retention", { ageH: 90, expired: true }),
];
const PAGE = 3;
const server = http.createServer((req, res) => {
  req.on("data", () => {});
  req.on("end", () => {
    const u = new URL(req.url, "http://h");
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    const isFile = /^\/(files|thumb|gone)\//.test(u.pathname);
    if (u.pathname.startsWith("/gone/")) { res.writeHead(403, { "content-type": "application/json" }); return res.end('{"message":"expired"}'); }
    if (!isFile && req.headers.authorization !== "Bearer msy_smoke_key_9999") { res.writeHead(401, { "content-type": "application/json" }); return res.end('{"message":"bad key"}'); }
    if (u.pathname === "/openapi/v2/tasks") {
      const type = u.searchParams.get("type");
      const page = Number(u.searchParams.get("page_num") || 1);
      let list = ALL;
      if (type === "text-to-3d") list = ALL.filter((t) => t.type.startsWith("text-to-3d"));
      else if (type === "image-to-3d") list = ALL.filter((t) => t.type === "image-to-3d");
      else if (type) list = ALL.filter((t) => t.type === type);
      const slice = list.slice((page - 1) * PAGE, page * PAGE);
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ data: slice, has_more: page * PAGE < list.length }));
    }
    const m = u.pathname.match(/^\/openapi\/v2\/tasks\/([\w-]+)$/);
    if (m) {
      const t = ALL.find((x) => x.id === m[1]);
      res.writeHead(t ? 200 : 404, { "content-type": "application/json" });
      return res.end(JSON.stringify(t || { message: "not found" }));
    }
    if (u.pathname.startsWith("/thumb/")) {
      const id = u.pathname.slice("/thumb/".length, -".png".length);
      const key = Object.keys(THUMBS).find((k) => id.includes(k)) || "golem";
      res.writeHead(200, { "content-type": "image/png" });
      return res.end(THUMBS[key]);
    }
    if (u.pathname.startsWith("/files/")) {
      res.writeHead(200, { "content-type": u.pathname.endsWith(".glb") ? "model/gltf-binary" : "application/octet-stream" });
      return res.end(GLB);
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end('{"message":"unmocked"}');
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
base = `http://127.0.0.1:${server.address().port}`;
ALL = makeAll();

const outDir = path.join(root, "screenshots", "meshy");
fs.mkdirSync(outDir, { recursive: true });
const shot = (n) => path.join(outDir, n);
const check = (name, expr) => ({ js: `(async () => { const { ed, meshy, ai, app } = window.__rf; const ok = await (async () => ${expr})(); if (!ok) throw new Error("CHECK FAILED: ${name}"); return "ok: ${name}"; })()` });
const js = (code) => ({ js: `(async () => { const { ed, meshy, ai, app, gen } = window.__rf; const sleep = (ms) => new Promise(r => setTimeout(r, ms)); ${code} })()` });

const helpers = js(`
  window.__h = {
    set(el, v) { el.value = v; el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true })); },
    centre(el) { const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; },
    clickAt(el) { const p = this.centre(el); return { __input: [{ type: "mouseMove", x: p.x, y: p.y }, { type: "mouseDown", x: p.x, y: p.y, button: "left", clickCount: 1 }, { type: "mouseUp", x: p.x, y: p.y, button: "left", clickCount: 1 }] }; },
    button(scope, text) { return [...(scope || document).querySelectorAll("button")].find(b => b.textContent.trim().startsWith(text)); },
    card(id) { return document.querySelector('.meshy-card[data-id="' + id + '"]'); },
  };
  return true;`);

const steps = [
  helpers,
  js(`await window.rf.setKey("meshy", "apiKey", "msy_smoke_key_9999"); await window.rf.setSettings({ baseUrls: { meshy: "${base}" } }); await ai.refreshKeys(); meshy.pageSize = 3;
      app.props.show("ai"); await sleep(300); return [...document.querySelectorAll("button.tab")].filter(b => b.classList.contains("active")).map(b => b.dataset.tab);`),
  { wait: 200, shot: shot("01-ai-tab-entry.png") },
  check("AI tab has the My Meshy models button", `!!document.querySelector(".meshy-open")`),
  js(`return window.__h.clickAt(document.querySelector(".meshy-open"));`),
  { wait: 1200 },
  check("browser opens and lists page 1 from the v2 tasks route (newest first)", `!!document.querySelector(".meshy-dialog") && meshy.api === "v2" && meshy.items[0]?.id === "img-knight" && meshy.items.length >= 3 && meshy.items.length % 3 === 0`),
  check("thumbnails loaded through the main process as data URIs", `[...document.querySelectorAll(".meshy-card img.meshy-thumb")].every(i => i.getAttribute("src")?.startsWith("data:image/png"))`),
  check("cards show name, type, date and status", `(() => { const c = window.__h.card("img-knight"); return /armoured knight/.test(c.textContent) && /Image → 3D/.test(c.textContent) && /✓ done/.test(c.textContent) && /GLB, FBX, OBJ/.test(c.textContent); })()`),
  check("hint says website-made models are not listed", `/website \\(Workspace\\) are not available through Meshy's API/.test(document.querySelector(".meshy-hint").textContent) && /Ctrl\\+I/.test(document.querySelector(".meshy-hint").textContent)`),
  { wait: 200, shot: shot("02-browser-first-page.png") },
  // Load more → page 2
  js(`return window.__h.clickAt(document.querySelector(".meshy-more"));`),
  { wait: 800 },
  check("infinite scroll already appended page 2 (unfinished task shown disabled)", `meshy.items.length === 6 && document.querySelectorAll(".meshy-card").length === 6 && window.__h.button(window.__h.card("txt-dragon"), "Import").disabled`),
  js(`const m = document.querySelector(".meshy-more"); if (m) { m.click(); } await sleep(300); return { clicked: !!m, n: meshy.items.length, page: meshy.page, err: meshy.error };`),
  { wait: 800 },
  check("Load more loads page 3; expired task is labelled (Import still tries a fresh link)", `meshy.items.length === 7 && !meshy.hasMore && !document.querySelector(".meshy-more") && /expired/.test(window.__h.card("img-old").textContent)`),
  js(`return { items: meshy.items.map(i => i.id), page: meshy.page, hasMore: meshy.hasMore, more: !!document.querySelector(".meshy-more"), gridH: document.querySelector(".meshy-grid").clientHeight, scrollH: document.querySelector(".meshy-grid").scrollHeight };`),
  { wait: 100, shot: shot("03-all-pages-expired.png") },
  // filter by type: text-to-3d
  js(`window.__h.set(document.querySelector(".meshy-toolbar select"), "text-to-3d"); await sleep(800); return meshy.items.map(i => i.type);`),
  check("type filter re-queries Meshy with type=text-to-3d", `meshy.items.length === 2 && meshy.items.every(i => i.type.startsWith("text-to-3d"))`),
  { wait: 100, shot: shot("04-filter-text-to-3d.png") },
  // back to all, search
  js(`window.__h.set(document.querySelector(".meshy-toolbar select"), "all"); await sleep(800);
      const s = document.querySelector('.meshy-toolbar input[type="search"]'); s.value = "knight"; window.__h.set(s, "knight"); await sleep(200); return document.querySelectorAll(".meshy-card").length;`),
  check("search narrows the loaded list to knight models (incl. rig)", `document.querySelectorAll(".meshy-card").length === 2 && !!window.__h.card("rig-knight")`),
  check("rig task offers Use as rig task", `!!window.__h.button(window.__h.card("rig-knight"), "Use as rig task")`),
  { wait: 100, shot: shot("05-search-knight.png") },
  js(`return window.__h.clickAt(window.__h.button(window.__h.card("rig-knight"), "Use as rig task"));`),
  check("Use as rig task sets the AI tab's rig task", `ai.rigTaskId === "rig-knight"`),
  // refresh resets paging
  js(`const s = document.querySelector('.meshy-toolbar input[type="search"]'); window.__h.set(s, ""); await sleep(100);
      return window.__h.clickAt(window.__h.button(document.querySelector(".meshy-toolbar"), "↻ Refresh"));`),
  { wait: 800 },
  check("Refresh restarts from page 1 (infinite scroll may add page 2)", `[1, 2].includes(meshy.page) && meshy.items.length === meshy.page * 3 && meshy.items[0]?.id === "img-knight"`),
  // import the knight (post-steps: clean up + humanoid rig from the character preset)
  js(`gen.steps = { cleanup: true, rig: "humanoid", virtualGeometry: false }; return window.__h.clickAt(window.__h.button(window.__h.card("img-knight"), "Import"));`),
  { wait: 4000 },
  check("Import downloads the GLB (fresh task fetch) and imports the mesh", `ed.objects.some(o => o.kind === "mesh" && /GeneratedKnight/.test(o.name)) && !document.querySelector(".meshy-dialog")`),
  check("post-step humanoid rig bound the imported mesh", `(() => { const a = ed.objects.find(o => o.kind === "armature"); const m = ed.objects.find(o => o.kind === "mesh" && /GeneratedKnight/.test(o.name)); return !!a && m.armature === a; })()`),
  check("dialog closed after import", `!document.querySelector(".meshy-dialog")`),
  check("import saved a library entry tagged meshy-import", `(await window.rf.libList("knight")).some(e => (e.tags || []).includes("meshy-import"))`),
  { wait: 300, shot: shot("06-imported-rigged.png") },
  js(`await meshy.open(); await sleep(1500);
      for (let i = 0; i < 4 && !window.__h.card("img-old"); i++) { await meshy.loadMore(); await sleep(300); }
      const c = window.__h.card("img-old"); if (!c) return { missing: true }; c.scrollIntoView({ block: "nearest" }); await sleep(150);
      const b = c.querySelector("button"); const lbl = /expired/.test(c.textContent); b.click(); await sleep(1200); return { expiredLabel: lbl };`),
  { wait: 1500 },
  check("expired file shows the retention message", `/retention/.test(document.querySelector(".statusbar")?.textContent || document.body.textContent)`),
  js(`return { ids: [...document.querySelectorAll(".meshy-card")].map(c => c.dataset.id), status: document.querySelector(".statusbar")?.textContent };`),
  { wait: 100, shot: shot("07-expired-error.png") },
];

const r = await runAutomation(steps, { timeoutMs: 230000 });
server.close();
const lists = seen.filter((x) => x.url.startsWith("/openapi/v2/tasks?"));
const gets = seen.filter((x) => /^\/openapi\/v2\/tasks\/[\w-]+$/.test(x.url));
console.log(`[mock] ${seen.length} requests; list: ${lists.map((x) => new URL(x.url, "http://h").search.replace(/&sort_by=-created_at/, "")).join(" | ")}`);
console.log(`[mock] single-task fetches: ${gets.map((x) => x.url).join(", ")}; downloads: ${seen.filter((x) => x.url.startsWith("/files/")).map((x) => x.url).join(", ")}`);
if (!lists.some((x) => /type=text-to-3d/.test(x.url))) r.errors.push("type filter did not reach the mock");
if (!lists.some((x) => /page_num=3/.test(x.url))) r.errors.push("page 3 was never requested");
if (!gets.some((x) => x.url.endsWith("/img-knight"))) r.errors.push("import did not re-fetch the task for fresh URLs");
if (seen.some((x) => x.method !== "GET")) r.errors.push("unexpected non-GET request (no paid calls allowed)");
console.log(r.lines.join("\n"));
if (r.errors.length) {
  console.log("ERRORS:\n" + r.errors.join("\n"));
  process.exit(1);
}
