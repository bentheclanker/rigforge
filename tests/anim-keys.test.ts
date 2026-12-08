import { describe, it, expect } from "vitest";
import { ClipData, copyKeys, keyTimes, moveKeys, newClip, pasteKeys } from "../src/rig/anim";

const fps = 30;
const f = (n: number) => n / fps;
function clip(): ClipData {
  const c = newClip("Test", 2, fps);
  c.tracks = {
    hips: { rotation: { times: [0, f(10), f(20)], values: [0, 0, 0, 1, 0, 0.1, 0, 0.99, 0, 0.2, 0, 0.98] }, position: { times: [0, f(10)], values: [0, 1, 0, 0, 1.1, 0] } },
    spine: { rotation: { times: [0, f(20)], values: [0, 0, 0, 1, 0.3, 0, 0, 0.95] } },
  };
  return c;
}
const frames = (c: ClipData, bones?: string[]) => keyTimes(c, bones).map((t) => Math.round(t * fps));

describe("keyframe move / copy / paste", () => {
  it("moves all channels of all bones at a frame, keeping values and sort order", () => {
    const c = clip();
    expect(moveKeys(c, f(10), f(15))).toBe(2); // hips rotation + position
    expect(frames(c)).toEqual([0, 15, 20]);
    const r = c.tracks.hips.rotation!;
    expect(r.times.map((t) => Math.round(t * fps))).toEqual([0, 15, 20]);
    expect(r.values.slice(4, 8)).toEqual([0, 0.1, 0, 0.99]);
    expect(c.tracks.hips.position!.values.slice(3, 6)).toEqual([0, 1.1, 0]);
  });

  it("moving past later keys re-sorts the track", () => {
    const c = clip();
    moveKeys(c, f(10), f(25));
    const r = c.tracks.hips.rotation!;
    expect(r.times.map((t) => Math.round(t * fps))).toEqual([0, 20, 25]);
    expect(r.values.slice(8, 12)).toEqual([0, 0.1, 0, 0.99]);
  });

  it("only moves the given bones", () => {
    const c = clip();
    moveKeys(c, f(20), f(5), ["spine"]);
    expect(frames(c, ["spine"])).toEqual([0, 5]);
    expect(frames(c, ["hips"])).toEqual([0, 10, 20]);
  });

  it("replaces a key already at the target frame and extends the duration", () => {
    const c = clip();
    moveKeys(c, f(10), f(20), ["hips"]);
    const r = c.tracks.hips.rotation!;
    expect(r.times.length).toBe(2);
    expect(r.values.slice(4, 8)).toEqual([0, 0.1, 0, 0.99]);
    moveKeys(c, f(20), f(90));
    expect(c.duration).toBeCloseTo(3);
  });

  it("is a no-op for an empty frame or the same frame, and clamps at 0", () => {
    const c = clip();
    const before = JSON.stringify(c);
    expect(moveKeys(c, f(7), f(12))).toBe(0);
    expect(moveKeys(c, f(10), f(10))).toBe(0);
    expect(JSON.stringify(c)).toBe(before);
    moveKeys(c, f(10), -1);
    expect(c.tracks.hips.rotation!.times.length).toBe(2); // merged into the key at 0
  });

  it("tolerates times off by less than half a frame", () => {
    const c = clip();
    expect(moveKeys(c, f(10) + 0.4 / fps, f(12))).toBe(2);
  });

  it("copies and pastes keys to another frame", () => {
    const c = clip();
    const cb = copyKeys(c, f(20))!;
    expect(Object.keys(cb.bones).sort()).toEqual(["hips", "spine"]);
    expect(cb.bones.hips.position).toBeUndefined(); // hips has no position key at 20
    expect(pasteKeys(c, cb, f(40))).toBe(2);
    expect(frames(c)).toEqual([0, 10, 20, 40]);
    expect(c.tracks.spine.rotation!.values.slice(8, 12)).toEqual([0.3, 0, 0, 0.95]);
    expect(c.duration).toBeCloseTo(2);
    // paste over an existing key replaces it
    pasteKeys(c, cb, 0);
    expect(c.tracks.spine.rotation!.values.slice(0, 4)).toEqual([0.3, 0, 0, 0.95]);
    expect(c.tracks.spine.rotation!.times.length).toBe(3);
  });

  it("copy returns null on an empty frame; paste filters by selection and rig bones", () => {
    const c = clip();
    expect(copyKeys(c, f(7))).toBeNull();
    const cb = copyKeys(c, 0)!;
    const other = newClip("Other", 2, fps);
    expect(pasteKeys(other, cb, f(5), ["spine"])).toBe(1);
    expect(Object.keys(other.tracks)).toEqual(["spine"]);
    const third = newClip("Third", 2, fps);
    expect(pasteKeys(third, cb, 0, undefined, new Set(["hips"]))).toBe(2);
    expect(Object.keys(third.tracks)).toEqual(["hips"]);
    // pasted values are copies, not shared arrays
    cb.bones.hips.rotation![0] = 42;
    expect(third.tracks.hips.rotation!.values[0]).toBe(0);
  });
});
