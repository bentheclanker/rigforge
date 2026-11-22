// Saves UI screenshots to ./screenshots. Usage: npm run build && npm run screenshots
import * as fs from "node:fs";
import * as path from "node:path";
import { root, runAutomation } from "./automation-lib.mjs";

const outDir = path.join(root, "screenshots");
fs.mkdirSync(outDir, { recursive: true });
const shot = (n) => path.join(outDir, n);

const steps = [
  { wait: 1500 },
  { js: `(async () => {
      const { ed, vp, props } = window.__rf;
      ed.addPrimitive("mannequin");
      ed.startHumanoidFit();
      await ed.finishHumanoidFit(true);
      ed.addPresetClip("walk");
      ed.setMode("pose");
      ed.selBones = new Set(["mixamorig:LeftArm", "mixamorig:LeftForeArm"]);
      ed.activeBone = "mixamorig:LeftForeArm";
      ed.events.emit("selection");
      ed.setTime(0.1);
      vp.camera.position.set(1.9, 1.35, 2.6);
      vp.controls.target.set(0, 0.9, 0);
      vp.controls.update();
      props.show("anim");
      ed.status("Walk preset on the auto-rigged mannequin (Pose mode, frame 3)", "ok");
    })()` },
  { wait: 900, shot: shot("01-rigged-walk-pose-mode.png") },
  { js: `(async () => {
      const { ed, vp } = window.__rf;
      ed.setMode("object");
      const mesh = ed.objects.find(o => o.kind === "mesh");
      ed.selectOnly(mesh.id);
      ed.setTime(0.1);
      ed.setMode("weight");
      ed.activeGroup = "mixamorig:LeftUpLeg";
      ed.selBones = new Set(["mixamorig:LeftUpLeg"]);
      ed.events.emit("selection");
      vp.camera.position.set(1.7, 1.25, 2.5);
      vp.controls.target.set(0, 0.85, 0);
      vp.controls.update();
    })()` },
  { wait: 800, shot: shot("02-weight-paint.png") },
  { js: `(async () => {
      const { ed, vp, THREE } = window.__rf;
      ed.setMode("object");
      ed.objects.forEach(o => (o.object.visible = false));
      ed.addPrimitive("cube");
      const cube = ed.active;
      ed.setMode("edit");
      ed.setSelectMode("face");
      ed.selFaces = new Set([3]);
      ed.events.emit("selection");
      vp.extrude();
      vp.modal.target.apply(new THREE.Matrix4().makeTranslation(0, 0.9, 0));
      vp.confirmModal();
      vp.startModal("scale");
      const p = vp.modal.target.pivot;
      const T = (x, y, z) => new THREE.Matrix4().makeTranslation(x, y, z);
      vp.modal.target.apply(T(p.x, p.y, p.z).multiply(new THREE.Matrix4().makeScale(0.55, 1, 0.55)).multiply(T(-p.x, -p.y, -p.z)));
      vp.confirmModal();
      ed.setTool("move");
      vp.camera.position.set(4.6, 4.2, 5.4);
      vp.controls.target.set(0, 1.4, 0);
      vp.controls.update();
      window.__rf.props.show("mesh");
      ed.events.emit("selection");
    })()` },
  { wait: 700, shot: shot("03-edit-mode-extrude.png") },
  { js: `(async () => {
      const { ed, ai, props, app } = window.__rf;
      ed.setMode("object");
      ed.setTool("select");
      ed.removeObject(ed.active);
      ed.objects.forEach(o => (o.object.visible = true));
      ed.events.emit("scene");
      await window.rf.setKey("meshy", "apiKey", "msy_demo_not_a_real_key_7f3a");
      await ai.refreshKeys();
      ai.prompt = "a stylised knight in plate armour, full body, A-pose";
      props.show("ai");
      app.openSettings();
    })()` },
  { wait: 1200, shot: shot("04-settings-api-keys.png") },
  { js: `(async () => {
      document.querySelector(".dialog-title .icon-btn").click();
      const { ed } = window.__rf;
      ed.setMode("pose");
      ed.selBones.clear();
      ed.setTime(0.6);
      window.__rf.props.show("ai");
    })()` },
  { wait: 700, shot: shot("05-meshy-ai-panel.png") },
];

const r = await runAutomation(steps);
console.log(r.lines.join("\n"));
if (r.errors.length) {
  console.error(`\n${r.errors.length} error(s)`);
  process.exit(1);
}
console.log(`\nScreenshots in ${outDir}`);
