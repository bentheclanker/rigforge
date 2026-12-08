import { describe, it, expect } from "vitest";
import { splitSheet, cropImage, normalizeBox, iou, estimateBackground } from "../src/gen/sheet";
import { addNoise, canvas, contains, figure, label, fillRect, fillEllipse } from "./gen-helpers";

const near = (got: { x: number; y: number; w: number; h: number }, want: { x: number; y: number; w: number; h: number }) =>
  contains(got, want, 1) && iou(got, want) > 0.75;

describe("reference sheet splitting", () => {
  it("finds 3 views on a white turnaround strip, left to right", () => {
    const img = canvas(1200, 600, [255, 255, 255, 255]);
    const want = [0, 1, 2].map((i) => figure(img, { x: 60 + i * 400, y: 60, w: 280, h: 480 }, [70, 90, 160]));
    const r = splitSheet(img);
    expect(r.background).toEqual([255, 255, 255]);
    expect(r.boxes.length).toBe(3);
    r.boxes.forEach((b, i) => expect(near(b, want[i])).toBe(true));
  });

  it("handles a coloured background, JPEG-like noise and narrow gutters", () => {
    const img = canvas(1000, 500, [200, 205, 190, 255]);
    const want = [0, 1, 2, 3].map((i) => figure(img, { x: 20 + i * 245, y: 30, w: 225, h: 440 }, [40, 30, 30]));
    addNoise(img, 8, 7);
    const r = splitSheet(img);
    expect(r.boxes.length).toBe(4);
    r.boxes.forEach((b, i) => expect(near(b, want[i])).toBe(true));
  });

  it("drops text labels under each view (FRONT / SIDE / BACK)", () => {
    const img = canvas(1200, 700, [250, 250, 250, 255]);
    const want = [0, 1, 2].map((i) => figure(img, { x: 60 + i * 400, y: 40, w: 280, h: 500 }, [120, 60, 60]));
    for (let i = 0; i < 3; i++) label(img, 140 + i * 400, 600, 5, 24, [0, 0, 0]);
    const r = splitSheet(img);
    expect(r.boxes.length).toBe(3);
    r.boxes.forEach((b, i) => {
      expect(near(b, want[i])).toBe(true);
      expect(b.y + b.h).toBeLessThan(600); // label not included
    });
  });

  it("splits a 2×2 grid in reading order", () => {
    const img = canvas(800, 800, [255, 255, 255, 255]);
    const want = [
      figure(img, { x: 50, y: 40, w: 300, h: 320 }, [10, 120, 10]),
      figure(img, { x: 450, y: 40, w: 300, h: 320 }, [10, 120, 10]),
      figure(img, { x: 50, y: 440, w: 300, h: 320 }, [10, 120, 10]),
      figure(img, { x: 450, y: 440, w: 300, h: 320 }, [10, 120, 10]),
    ];
    const r = splitSheet(img);
    expect(r.boxes.length).toBe(4);
    r.boxes.forEach((b, i) => expect(near(b, want[i])).toBe(true));
  });

  it("works with a transparent background (PNG with alpha)", () => {
    const img = canvas(900, 400, [0, 0, 0, 0]);
    const want = [0, 1].map((i) => figure(img, { x: 50 + i * 450, y: 20, w: 350, h: 360 }, [255, 255, 255]));
    const r = splitSheet(img);
    expect(r.background).toBe("transparent");
    expect(r.boxes.length).toBe(2);
    r.boxes.forEach((b, i) => expect(near(b, want[i])).toBe(true));
  });

  it("keeps a detached hat with its figure, and ignores specks", () => {
    const img = canvas(900, 600, [255, 255, 255, 255]);
    const a = figure(img, { x: 50, y: 120, w: 300, h: 460 }, [50, 50, 50]);
    fillEllipse(img, 200, 80, 60, 25, [50, 50, 50]); // hat floating 15 px above the head
    const b = figure(img, { x: 500, y: 100, w: 300, h: 480 }, [50, 50, 50]);
    fillRect(img, 450, 20, 2, 2, [0, 0, 0]); // speck
    const r = splitSheet(img);
    expect(r.boxes.length).toBe(2);
    expect(contains(r.boxes[0], { x: 140, y: 55, w: 120, h: 50 })).toBe(true);
    expect(contains(r.boxes[0], a)).toBe(true);
    expect(contains(r.boxes[1], b)).toBe(true);
  });

  it("returns one box when views touch (no gutter), leaving manual adjustment to the user", () => {
    const img = canvas(600, 400, [255, 255, 255, 255]);
    fillRect(img, 50, 50, 500, 300, [0, 0, 0]);
    expect(splitSheet(img).boxes.length).toBe(1);
  });

  it("handles thin panel frames drawn around each view", () => {
    const img = canvas(1000, 500, [255, 255, 255, 255]);
    const frames = [0, 1, 2].map((i) => ({ x: 20 + i * 330, y: 20, w: 300, h: 460 }));
    for (const f of frames) {
      fillRect(img, f.x, f.y, f.w, 2, [0, 0, 0]); fillRect(img, f.x, f.y + f.h - 2, f.w, 2, [0, 0, 0]);
      fillRect(img, f.x, f.y, 2, f.h, [0, 0, 0]); fillRect(img, f.x + f.w - 2, f.y, 2, f.h, [0, 0, 0]);
      figure(img, { x: f.x + 40, y: f.y + 40, w: 220, h: 380 }, [90, 0, 0]);
    }
    const r = splitSheet(img);
    expect(r.boxes.length).toBe(3);
    r.boxes.forEach((b, i) => expect(contains(b, frames[i])).toBe(true));
  });

  it("crops, normalises dragged boxes and estimates the background", () => {
    const img = canvas(100, 50, [10, 20, 30, 255]);
    fillRect(img, 10, 10, 5, 5, [255, 0, 0]);
    const c = cropImage(img, { x: 10, y: 10, w: 5, h: 5 });
    expect(c.width).toBe(5);
    expect(Array.from(c.data.slice(0, 4))).toEqual([255, 0, 0, 255]);
    expect(cropImage(img, { x: 95, y: 45, w: 50, h: 50 }).width).toBe(5);
    expect(normalizeBox({ x: 50, y: 40, w: -30, h: -20 }, 100, 50)).toEqual({ x: 20, y: 20, w: 30, h: 20 });
    expect(normalizeBox({ x: -5, y: 0, w: 500, h: 2 }, 100, 50)).toEqual({ x: 0, y: 0, w: 100, h: 8 });
    expect(estimateBackground(img)).toEqual([10, 20, 30]);
  });
});
