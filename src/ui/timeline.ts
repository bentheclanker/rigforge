import type { Editor } from "../editor/editor";
import type { Commands } from "./commands";
import { keyTimes } from "../rig/anim";
import { h, button } from "./dom";

/**
 * Dope-sheet style timeline: frame ruler, keyframe diamonds for the active clip, draggable playhead.
 * Drag a diamond to move those keys (selected bones, or all bones when none are selected; Esc or
 * right-click cancels). Ctrl+C / Ctrl+V copy and paste the keys at the playhead (handled in app.ts).
 */
export class Timeline {
  el: HTMLElement;
  private canvas: HTMLCanvasElement;
  private frameLabel: HTMLElement;
  private clipLabel: HTMLElement;
  private playBtn: HTMLElement;
  private dragging = false;
  private keyDragging = false;
  private dirty = true;

  constructor(private ed: Editor, private cmds: Commands) {
    this.canvas = h("canvas.timeline-canvas") as HTMLCanvasElement;
    this.frameLabel = h("span.frame-label", null, "0");
    this.clipLabel = h("span.clip-label", null, "");
    this.playBtn = button("▶", () => cmds.togglePlay(), { title: "Play / pause (Space)", cls: "icon-btn" });
    this.el = h("div.timeline", null,
      h("div.timeline-controls", null,
        button("⏮", () => { ed.playing = false; ed.setTime(0); }, { title: "Start (Shift+Left)", cls: "icon-btn" }),
        button("◆◀", () => this.jumpKey(-1), { title: "Previous keyframe (Down)", cls: "icon-btn" }),
        button("◀", () => cmds.stepFrame(-1), { title: "Previous frame (Left)", cls: "icon-btn" }),
        this.playBtn,
        button("▶|", () => cmds.stepFrame(1), { title: "Next frame (Right)", cls: "icon-btn" }),
        button("▶◆", () => this.jumpKey(1), { title: "Next keyframe (Up)", cls: "icon-btn" }),
        h("span.sep-v"),
        h("span.hint", null, "Frame"), this.frameLabel,
        h("span.sep-v"),
        this.clipLabel,
        h("span.flex"),
        button("◆ Key", () => ed.insertKeyframe(), { title: "Insert keyframe for selected bones (I)", cls: "small" })),
      h("div.timeline-track", null, this.canvas));
    const frameAt = (e: PointerEvent) => {
      const { f0, pxPerFrame } = this.range();
      const r = this.canvas.getBoundingClientRect();
      return Math.max(0, Math.round(f0 + (e.clientX - r.left - 8) / pxPerFrame));
    };
    const setFromEvent = (e: PointerEvent) => {
      ed.playing = false;
      ed.setTime(frameAt(e) / ed.fps);
    };
    this.canvas.tabIndex = 0; // focusable, so Ctrl+C / Ctrl+V / Delete work after clicking a key
    this.canvas.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) {
        if (ed.draggingKeys) ed.endKeyDrag(true);
        return;
      }
      this.canvas.setPointerCapture(e.pointerId);
      this.canvas.focus();
      const key = this.keyAt(e);
      if (key !== null && ed.beginKeyDrag(key)) {
        ed.playing = false;
        ed.setTime(key / ed.fps);
        this.keyDragging = true;
        this.canvas.style.cursor = "ew-resize";
        return;
      }
      this.dragging = true;
      setFromEvent(e);
    });
    this.canvas.addEventListener("pointermove", (e) => {
      if (this.keyDragging) return ed.dragKeysTo(frameAt(e));
      if (this.dragging) return setFromEvent(e);
      this.canvas.style.cursor = this.keyAt(e) !== null ? "ew-resize" : "";
    });
    const end = () => {
      this.dragging = false;
      if (this.keyDragging) {
        this.keyDragging = false;
        ed.endKeyDrag();
      }
    };
    this.canvas.addEventListener("pointerup", end);
    this.canvas.addEventListener("lostpointercapture", end);
    this.canvas.addEventListener("keydown", (e) => {
      const k = e.key.toLowerCase();
      if (k === "escape" && this.keyDragging) {
        this.keyDragging = false;
        ed.endKeyDrag(true);
        e.preventDefault();
        e.stopPropagation();
      }
    });
    for (const ev of ["time", "clips", "selection", "scene", "mode"] as const) ed.events.on(ev, () => (this.dirty = true));
    new ResizeObserver(() => (this.dirty = true)).observe(this.canvas);
    const tick = () => {
      requestAnimationFrame(tick);
      if (this.dirty) {
        this.dirty = false;
        this.draw();
      }
    };
    tick();
  }

  private range() {
    const clip = this.ed.activeClip();
    const fps = this.ed.fps;
    const end = Math.max(30, Math.ceil((clip?.duration || 2) * fps) + 5);
    const w = this.canvas.clientWidth - 16;
    return { f0: 0, f1: end, pxPerFrame: w / end };
  }

  /** Frame of the key diamond under the pointer (keys of the selected bones when any are selected), or null. */
  private keyAt(e: PointerEvent): number | null {
    const clip = this.ed.activeClip();
    if (!clip) return null;
    const r = this.canvas.getBoundingClientRect();
    const px = e.clientX - r.left, py = e.clientY - r.top;
    if (py < 18) return null; // ruler: always scrubs
    const { pxPerFrame } = this.range();
    const fps = this.ed.fps;
    const sel = this.ed.selBones.size ? [...this.ed.selBones] : undefined;
    let best: number | null = null, bestD = 7;
    for (const t of keyTimes(clip, sel)) {
      const f = Math.round(t * fps);
      const d = Math.abs(8 + f * pxPerFrame - px);
      if (d < bestD) { bestD = d; best = f; }
    }
    return best;
  }

  private jumpKey(dir: number) {
    const clip = this.ed.activeClip();
    if (!clip) return;
    const sel = this.ed.selBones.size ? [...this.ed.selBones] : undefined;
    const times = keyTimes(clip, sel);
    const t = this.ed.time;
    const next = dir > 0 ? times.find((x) => x > t + 1e-4) : [...times].reverse().find((x) => x < t - 1e-4);
    if (next !== undefined) {
      this.ed.playing = false;
      this.ed.setTime(next);
    }
  }

  draw() {
    const ed = this.ed;
    const c = this.canvas;
    const dpr = window.devicePixelRatio || 1;
    const W = c.clientWidth, H = c.clientHeight;
    if (!W || !H) return;
    if (c.width !== W * dpr || c.height !== H * dpr) {
      c.width = W * dpr;
      c.height = H * dpr;
    }
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = "#262626";
    g.fillRect(0, 0, W, H);
    const clip = ed.activeClip();
    const { f1, pxPerFrame } = this.range();
    const x = (f: number) => 8 + f * pxPerFrame;
    const fps = ed.fps;
    if (clip) {
      g.fillStyle = "#2f2f2f";
      g.fillRect(x(0), 18, clip.duration * fps * pxPerFrame, H - 18);
    }
    // Ruler
    g.fillStyle = "#1f1f1f";
    g.fillRect(0, 0, W, 18);
    const step = pxPerFrame > 14 ? 1 : pxPerFrame > 6 ? 2 : pxPerFrame > 2.5 ? 5 : 10;
    g.font = "10px system-ui, sans-serif";
    g.textAlign = "center";
    for (let f = 0; f <= f1; f += step) {
      const big = f % (step * 5) === 0;
      g.strokeStyle = big ? "#3c3c3c" : "#303030";
      g.beginPath();
      g.moveTo(x(f) + 0.5, big ? 18 : 22);
      g.lineTo(x(f) + 0.5, H);
      g.stroke();
      if (big) {
        g.fillStyle = "#9a9a9a";
        g.fillText(String(f), x(f), 12);
      }
    }
    // Keys
    if (clip) {
      const all = keyTimes(clip);
      const sel = ed.selBones.size ? new Set(keyTimes(clip, [...ed.selBones]).map((t) => Math.round(t * fps))) : null;
      const y = 18 + (H - 18) / 2;
      for (const t of all) {
        const f = Math.round(t * fps);
        const hot = sel ? sel.has(f) : true;
        g.fillStyle = hot ? "#e8b84a" : "#8a7a55";
        g.strokeStyle = "#111";
        g.beginPath();
        g.moveTo(x(f), y - 5);
        g.lineTo(x(f) + 5, y);
        g.lineTo(x(f), y + 5);
        g.lineTo(x(f) - 5, y);
        g.closePath();
        g.fill();
        g.stroke();
      }
    }
    // Playhead
    const frame = ed.time * fps;
    const shown = clip && clip.loop && clip.duration > 0 && ed.playing ? frame % (clip.duration * fps) : frame;
    g.strokeStyle = "#4b8cf7";
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(x(shown), 0);
    g.lineTo(x(shown), H);
    g.stroke();
    g.lineWidth = 1;
    g.fillStyle = "#4b8cf7";
    const label = String(Math.round(shown));
    const tw = g.measureText(label).width + 8;
    g.fillRect(x(shown) - tw / 2, 0, tw, 15);
    g.fillStyle = "#fff";
    g.fillText(label, x(shown), 11);
    this.frameLabel.textContent = `${Math.round(shown)} / ${clip ? Math.round(clip.duration * fps) : 0}`;
    const arm = ed.activeArmature;
    this.clipLabel.textContent = clip && arm ? `${arm.name} · ${clip.name} (${clip.duration.toFixed(2)} s${clip.loop ? ", loop" : ""})` : arm ? `${arm.name} · no clip (Animation tab → presets)` : "Select a rig to animate";
    this.playBtn.textContent = ed.playing ? "❚❚" : "▶";
  }
}
