// Post-generation steps, run after a Generate job's model has been imported:
// clean up → rig (RigForge humanoid fit or a Meshy auto-rig job) → build virtual geometry → save to the library.
import * as THREE from "three";
import type { App } from "./app";
import type { JobSnapshot } from "../../shared/ai-types";
import type { PostSteps } from "../../shared/gen-spec";
import type { MeshObject, SceneObject } from "../core/scene";
import { fromThreeObject } from "../vg/io/load";
import { canvasSampler } from "./vg";
import { thumbnailPng } from "../gen/images";

export interface PostStepLog { step: string; ok: boolean; message: string }

export function largestMesh(objs: SceneObject[]): MeshObject | null {
  let best: MeshObject | null = null;
  for (const o of objs) if (o.kind === "mesh" && (!best || (o as MeshObject).poly.triangleCount() > best.poly.triangleCount())) best = o as MeshObject;
  return best;
}

export async function runPostSteps(app: App, job: JobSnapshot, files: { name: string; data: Uint8Array }[], objs: SceneObject[], steps: PostSteps, libraryId?: string): Promise<PostStepLog[]> {
  const ed = app.ed;
  const log: PostStepLog[] = [];
  const step = async (name: string, fn: () => Promise<string | void> | string | void) => {
    try {
      ed.events.emit("busy", `${name}…`);
      const msg = (await fn()) || "done";
      log.push({ step: name, ok: true, message: msg });
    } catch (e: any) {
      log.push({ step: name, ok: false, message: e?.message || String(e) });
      ed.status(`${name} failed: ${e?.message || e}`, "error");
    } finally {
      ed.events.emit("busy", null);
    }
  };
  const mesh = largestMesh(objs);
  if (!mesh) {
    ed.status("Generated file had no mesh; skipped post-steps.", "warn");
    return log;
  }
  ed.selectOnly(mesh.id);

  if (steps.cleanup) await step("Clean up", () => {
    ed.selectOnly(mesh.id);
    ed.cleanupAll();
    return `${mesh.poly.triangleCount()} triangles`;
  });

  if (steps.rig === "humanoid") await step("Humanoid rig", async () => {
    ed.selectOnly(mesh.id);
    ed.startHumanoidFit();
    if (!ed.fitting) throw new Error("Couldn't start the humanoid fit.");
    await ed.finishHumanoidFit(true);
    return mesh.armature ? `bound to ${mesh.armature.name}` : "fitted";
  });
  else if (steps.rig === "meshy") await step("Meshy auto-rig", async () => {
    const keys = await window.rf.keyStatus("meshy");
    if (!keys.some((k) => k.saved)) throw new Error("Add a Meshy API key in Settings to auto-rig (or choose the RigForge humanoid fit).");
    const glb = await app.cmds.meshGlbForRigging(mesh);
    const box = new THREE.Box3().setFromObject(mesh.object);
    const height = +(box.max.y - box.min.y).toFixed(2) || 1.7;
    const opts = Object.fromEntries((app.ai.providers.find((p) => p.id === "meshy")?.options || []).map((o) => [o.id, o.default]));
    const rig = await window.rf.startJob("meshy", { kind: "autoRig", options: opts, modelGlb: glb, heightMeters: height } as any, `Auto-rig ${mesh.name}`);
    app.ai.jobs.set(rig.id, rig);
    app.ai.onChange();
    return `started job ${rig.id} (the rigged model is imported when it finishes)`;
  });

  let rfvg: string | undefined;
  if (steps.virtualGeometry) await step("Build virtual geometry", async () => {
    const name = `vg-${Date.now()}.rfvg`;
    const target = libraryId ? await window.rf.libFilePath(libraryId, name) : await window.rf.vgPickOutput(`${mesh.name}.rfvg`);
    if (!target) return "skipped (no output chosen)";
    const src = fromThreeObject(mesh.display, canvasSampler());
    const r = await window.rf.vgBuildMesh(`g${Date.now()}`, mesh.name, src, target);
    rfvg = libraryId ? name : target;
    return `${r.stats.clusters} clusters, ${r.stats.levels} levels → ${target}`;
  });

  if (libraryId) await step("Save to library", async () => {
    app.vp.frame();
    app.vp.renderNow();
    const thumb = await thumbnailPng(app.vp.renderer.domElement, 256).catch(() => null);
    const model = files.find((f) => /\.(glb|gltf)$/i.test(f.name)) || files[0];
    const cost = job.meta?.cost;
    await window.rf.libAddResult(libraryId, {
      at: Date.now(), providerId: job.providerId, jobId: job.id, taskId: job.providerTaskId, cost: cost || undefined,
      steps: log.map((l) => `${l.step}: ${l.ok ? "ok" : "failed"}`),
    }, { model: model ? { name: model.name, data: model.data } : undefined, thumbnail: thumb ? { name: "thumb.png", data: thumb } : undefined });
    if (rfvg) await window.rf.libAttach(libraryId, { rfvg });
    return "saved result";
  });
  const failed = log.filter((l) => !l.ok);
  ed.status(log.length ? `Post-steps: ${log.map((l) => `${l.step} ${l.ok ? "✓" : "✗"}`).join(", ")}${failed.length ? " (see messages)" : ""}` : "Imported as is.", failed.length ? "warn" : "ok");
  ed.selectOnly(mesh.id);
  return log;
}
