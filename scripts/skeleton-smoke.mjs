// Real-mouse/keyboard smoke test for manual skeleton editing (Xvfb): gizmo drag of the whole armature,
// X-mirror bone edits in armature edit mode, snapping joints into the mesh while dragging, Centre joints in
// mesh, mirrored pose rotation with the gizmo ring, Local orientation, Re-weight affected bones, undo.
// Usage: npm run build && node scripts/skeleton-smoke.mjs
import * as fs from "node:fs";
import * as path from "node:path";
import { root, runAutomation, key, move, click } from "./automation-lib.mjs";

const outDir = path.join(root, "screenshots", "skeleton");
fs.mkdirSync(outDir, { recursive: true });
const shot = (n) => path.join(outDir, n);
const C = { x: 650, y: 429 };
const check = (name, expr) => ({ js: `(async () => { const { ed, vp, THREE } = window.__rf; const ok = await (async () => ${expr})(); if (!ok) throw new Error("CHECK FAILED: ${name}"); return "ok: ${name}"; })()` });
const js = (code) => ({ js: `(async () => { const { ed, vp, THREE, app } = window.__rf; const sleep = (ms) => new Promise(r => setTimeout(r, ms)); ${code} })()` });

// In-page helpers: screen position of a world point, of a gizmo handle, skinned vertex snapshot.
const helpers = js(`
  window.__s = {
    screen(p) { const v = p.clone().project(vp.camera); const r = vp.renderer.domElement.getBoundingClientRect(); return { x: Math.round(r.left + (v.x * 0.5 + 0.5) * r.width), y: Math.round(r.top + (-v.y * 0.5 + 0.5) * r.height) }; },
    picker(mode, name) {
      vp.renderNow(); const helper = vp.gizmo.getHelper(); helper.updateMatrixWorld(true);
      let found = null; helper.traverse(o => { if (!found && o.name === name && o.parent && o.parent === helper.children[0]?.picker?.[mode]) found = o; });
      if (!found) { const g = helper.children.find(c => c.picker); g.picker[mode].traverse(o => { if (!found && o.name === name && o.isMesh) found = o; }); }
      return found;
    },
    handle(mode, name) { const o = this.picker(mode, name); const b = new THREE.Box3().setFromObject(o); return this.screen(b.getCenter(new THREE.Vector3())); },
    ringPoint(name) { const o = this.picker("rotate", name); const piv = vp.gizmoProxy.getWorldPosition(new THREE.Vector3()); const s = new THREE.Box3().setFromObject(o).getSize(new THREE.Vector3());
      const r = Math.max(s.x, s.y) / 2; const right = new THREE.Vector3(1, 0, 0).applyQuaternion(vp.camera.quaternion); return this.screen(piv.clone().addScaledVector(right, r)); },
    drag(a, b, steps = 6) { const ev = [{ type: "mouseMove", x: a.x, y: a.y }, { type: "mouseDown", x: a.x, y: a.y, button: "left", clickCount: 1 }];
      for (let i = 1; i <= steps; i++) ev.push({ type: "mouseMove", x: Math.round(a.x + (b.x - a.x) * i / steps), y: Math.round(a.y + (b.y - a.y) * i / steps), button: "left" });
      ev.push({ type: "mouseUp", x: b.x, y: b.y, button: "left", clickCount: 1 }); return { __input: ev }; },
    skin() { const m = ed.objects.find(o => o.kind === "mesh"); const sm = m.display; sm.updateMatrixWorld(true); const n = sm.geometry.getAttribute("position").count, out = [], v = new THREE.Vector3();
      for (let i = 0; i < n; i += 5) { sm.getVertexPosition(i, v).applyMatrix4(sm.matrixWorld); out.push(v.x, v.y, v.z); } return out; },
    diff(a, b) { let m = 0; for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; },
    arm() { return ed.objects.find(o => o.kind === "armature"); },
    head(n) { const a = this.arm(); a.object.updateMatrixWorld(true); return a.headTail(a.boneByName(n)).head; },
  };
  return true;`);

const steps = [
  { wait: 1500 },
  helpers,
  js(`ed.addPrimitive("mannequin"); ed.startHumanoidFit(); await ed.finishHumanoidFit(true); vp.frame(); vp.view("front"); await sleep(200);
      window.__s0 = window.__s.skin(); return true;`),
  // 1) whole skeleton in Object mode via the gizmo X arrow (real drag)
  js(`app.selectWholeSkeleton(); await sleep(300); window.__ax = window.__s.arm().object.position.x; const h = window.__s.handle("translate", "X"); return window.__s.drag(h, { x: h.x + 90, y: h.y });`),
  check("gizmo X arrow drags the whole armature along X only", `(() => { const o = window.__s.arm().object; return o.position.x - window.__ax > 0.05 && Math.abs(o.position.y) < 1e-6 && Math.abs(o.position.z) < 1e-6; })()`),
  check("bound mesh follows the armature", `(() => { const s = window.__s.skin(); return Math.abs((s[0] - window.__s0[0]) - (window.__s.arm().object.position.x - window.__ax)) < 1e-3; })()`),
  { wait: 200, shot: shot("01-object-gizmo-whole-skeleton.png") },
  { input: [...key("Z", ["control"])] },
  check("Ctrl+Z undoes the armature move", `Math.abs(window.__s.arm().object.position.x - window.__ax) < 1e-6`),
  // 2) Local orientation toggle (,) rotates the gizmo with the object
  js(`const a = window.__s.arm(); a.object.rotation.y = 0.6; a.object.updateMatrixWorld(true); ed.selectOnly(a.id); return true;`),
  { input: [move(C.x, C.y), ...key(",")] },
  check(", switches to Local and the gizmo follows the armature rotation", `ed.transformSpace === "local" && vp.gizmo.space === "local" && Math.abs(vp.gizmoProxy.quaternion.angleTo(window.__s.arm().object.quaternion)) < 1e-4`),
  { wait: 100, shot: shot("02-local-orientation.png") },
  { input: [move(C.x, C.y), ...key("G"), ...key("X"), move(C.x + 60, C.y), ...click(C.x + 60, C.y)] },
  check("G X in Local moves along the armature's own X", `(() => { const o = window.__s.arm().object; const dir = new THREE.Vector3(Math.cos(0.6), 0, -Math.sin(0.6)); const d = o.position.clone(); return d.length() > 0.02 && Math.abs(d.clone().normalize().dot(dir)) > 0.999; })()`),
  { input: [...key("Z", ["control"]), ...key(",")] },
  js(`const a = window.__s.arm(); a.object.rotation.y = 0; a.object.position.set(0, 0, 0); a.object.updateMatrixWorld(true); return ed.transformSpace;`),
  // 3) Armature edit with X-mirror: move the left wrist joint, the right one mirrors; skin stays put
  js(`const a = window.__s.arm(); ed.selectOnly(a.id); ed.setMode("edit"); ed.setTool("select"); ed.selJoints = new Set(["mixamorig:LeftHand:h"]); ed.activeBone = "mixamorig:LeftHand"; ed.events.emit("selection");
      window.__L0 = window.__s.head("mixamorig:LeftHand").clone(); window.__R0 = window.__s.head("mixamorig:RightHand").clone(); window.__skinEdit = window.__s.skin(); return true;`),
  { input: [move(C.x, C.y), ...key("X", ["shift"])] },
  check("Shift+X turns X-mirror on (header toggle lit)", `ed.xMirror && document.querySelector('.skel-opts [data-opt=mirror]').classList.contains("active")`),
  { input: [move(C.x, C.y), ...key("G"), move(C.x + 20, C.y - 10), move(C.x + 50, C.y - 30), ...click(C.x + 50, C.y - 30)] },
  check("mirror edit: right wrist moves by the mirrored delta", `(() => { const dl = window.__s.head("mixamorig:LeftHand").clone().sub(window.__L0), dr = window.__s.head("mixamorig:RightHand").clone().sub(window.__R0); return dl.length() > 0.02 && Math.abs(dr.x + dl.x) < 1e-4 && Math.abs(dr.y - dl.y) < 1e-4 && Math.abs(dr.z - dl.z) < 1e-4; })()`),
  check("rest edit keeps the bound skin in place", `window.__s.diff(window.__s.skin(), window.__skinEdit) < 1e-3`),
  { wait: 100, shot: shot("03-x-mirror-edit.png") },
  // 4) Snap into mesh while dragging: push the left knee forward out of the leg, then drag it with snapping on (toggled mid-drag)
  js(`const a = window.__s.arm(); const knee = a.boneByName("mixamorig:LeftLeg"); window.__K0 = window.__s.head("mixamorig:LeftLeg").clone();
      ed.setJointPositions(a, new Map([[knee, window.__K0.clone().add(new THREE.Vector3(0, 0, 0.12))]]), new Map()); a.storeRest(); ed.refreshBoundMeshes(a);
      ed.xMirror = false; ed.selJoints = new Set(["mixamorig:LeftLeg:h"]); ed.events.emit("selection"); return window.__s.head("mixamorig:LeftLeg").z;`),
  { input: [move(C.x, C.y), ...key("G"), move(C.x + 4, C.y), ...key("Tab", ["shift"]), move(C.x + 8, C.y + 2), ...click(C.x + 8, C.y + 2)] },
  check("Shift+Tab mid-drag snaps the knee back into the leg (depth centred)", `ed.snapToVolume && Math.abs(window.__s.head("mixamorig:LeftLeg").z - window.__K0.z) < 0.04`),
  { wait: 100, shot: shot("04-snap-into-mesh.png") },
  { input: [...key("Tab", ["shift"])] },
  // 5) Centre joints in mesh with Alt+C (all joints when none selected)
  js(`const a = window.__s.arm(); const el = a.boneByName("mixamorig:RightForeArm"); window.__E0 = window.__s.head("mixamorig:RightForeArm").clone();
      ed.setJointPositions(a, new Map([[el, window.__E0.clone().add(new THREE.Vector3(0, 0, -0.09))]]), new Map()); a.storeRest(); ed.refreshBoundMeshes(a); ed.selJoints = new Set(); ed.events.emit("selection"); return true;`),
  { input: [move(C.x, C.y), ...key("C", ["alt"])] },
  check("Alt+C centres displaced joints in the mesh", `Math.abs(window.__s.head("mixamorig:RightForeArm").z - window.__E0.z) < 0.04 && ed.lastEditedBones.has("mixamorig:RightForeArm")`),
  // 6) Re-weight affected bones from the Rig menu (real clicks)
  js(`const b = [...document.querySelectorAll(".menu-btn")].find(b => b.textContent === "Rig"); const r = b.getBoundingClientRect(); return { __input: [{ type: "mouseMove", x: r.left + 10, y: r.top + 8 }, { type: "mouseDown", x: r.left + 10, y: r.top + 8, button: "left", clickCount: 1 }, { type: "mouseUp", x: r.left + 10, y: r.top + 8, button: "left", clickCount: 1 }] };`),
  { wait: 200, shot: shot("05-rig-menu.png") },
  js(`const it = [...document.querySelectorAll(".popup-menu .menu-item")].find(i => i.textContent.startsWith("Re-weight affected bones")); if (it.classList.contains("disabled")) throw new Error("re-weight disabled"); const r = it.getBoundingClientRect();
      window.__undo0 = ed.history.canUndo; return { __input: [{ type: "mouseMove", x: r.left + 20, y: r.top + 8 }, { type: "mouseDown", x: r.left + 20, y: r.top + 8, button: "left", clickCount: 1 }, { type: "mouseUp", x: r.left + 20, y: r.top + 8, button: "left", clickCount: 1 }] };`),
  { wait: 4000 },
  check("Re-weight affected bones ran and cleared the list", `ed.lastEditedBones.size === 0 && (() => { const m = ed.objects.find(o => o.kind === "mesh"); const g = Object.values(m.poly.groups); for (let v = 0; v < m.poly.vertexCount; v += 9) { let s = 0; for (const w of g) s += w[v] || 0; if (Math.abs(s - 1) > 1e-3) return false; } return true; })()`),
  // 7) Pose mode: rotate the left upper arm with the gizmo Z ring (real drag), right arm mirrors
  js(`ed.setMode("object"); const a = window.__s.arm(); ed.selectOnly(a.id); ed.setMode("pose"); ed.selBones = new Set(["mixamorig:LeftArm"]); ed.activeBone = "mixamorig:LeftArm"; ed.xMirror = true; ed.setTool("rotate"); ed.events.emit("selection"); await sleep(300);
      window.__qL = a.boneByName("mixamorig:LeftArm").getWorldQuaternion(new THREE.Quaternion()); window.__qR = a.boneByName("mixamorig:RightArm").getWorldQuaternion(new THREE.Quaternion());
      const p = window.__s.ringPoint("Z"); return window.__s.drag(p, { x: p.x, y: p.y + 70 }, 8);`),
  check("gizmo ring rotates the posed bone; X-mirror rotates its counterpart the opposite way", `(() => { const a = window.__s.arm(); const qL = a.boneByName("mixamorig:LeftArm").getWorldQuaternion(new THREE.Quaternion()), qR = a.boneByName("mixamorig:RightArm").getWorldQuaternion(new THREE.Quaternion());
      const dL = qL.clone().multiply(window.__qL.clone().invert()), dR = qR.clone().multiply(window.__qR.clone().invert()); const angL = 2 * Math.acos(Math.min(1, Math.abs(dL.w)));
      return angL > 0.05 && Math.abs(dR.z + dL.z) < 1e-3 && Math.abs(dR.x - dL.x) < 1e-3 && Math.abs(dR.w - dL.w) < 1e-3; })()`),
  { wait: 100, shot: shot("06-pose-gizmo-mirror.png") },
  { input: [...key("Z", ["control"])] },
  check("Ctrl+Z undoes the mirrored pose", `(() => { const a = window.__s.arm(); return a.boneByName("mixamorig:LeftArm").getWorldQuaternion(new THREE.Quaternion()).angleTo(window.__qL) < 1e-4 && a.boneByName("mixamorig:RightArm").getWorldQuaternion(new THREE.Quaternion()).angleTo(window.__qR) < 1e-4; })()`),
  // 8) Edit mode: whole skeleton (A) scaled with the gizmo scale handle; skin stays put
  js(`ed.setMode("object"); const a = window.__s.arm(); ed.selectOnly(a.id); ed.setMode("edit"); ed.xMirror = false; app.selectWholeSkeleton(); ed.setTool("scale"); ed.events.emit("selection"); await sleep(300);
      window.__H0 = window.__s.head("mixamorig:Head").clone(); window.__skinW = window.__s.skin(); const h = window.__s.handle("scale", "Y"); return window.__s.drag(h, { x: h.x, y: h.y - 60 });`),
  check("edit-mode whole-skeleton scale (gizmo Y handle) moves all joints, skin stays put", `(() => { const h = window.__s.head("mixamorig:Head"); return Math.abs(h.y - window.__H0.y) > 0.02 && Math.abs(h.x - window.__H0.x) < 1e-3 && window.__s.diff(window.__s.skin(), window.__skinW) < 1e-3 && ed.selJoints.size === window.__s.arm().bones.length * 2; })()`),
  { wait: 100, shot: shot("07-edit-whole-skeleton-scale.png") },
];

const r = await runAutomation(steps, { timeoutMs: 200000 });
console.log(r.lines.join("\n"));
if (r.errors.length) {
  console.error(`\nSKELETON SMOKE FAILED: ${r.errors.length} error(s)`);
  process.exit(1);
}
console.log(`\nSKELETON SMOKE PASSED: ${r.lines.filter((l) => l.includes('"ok: ')).length} checks, no renderer errors`);
