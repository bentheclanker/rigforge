import type { Box, RGBAImage } from "../src/gen/sheet";

/** Deterministic PRNG. */
export function rng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

export function canvas(W: number, H: number, bg: [number, number, number, number]): RGBAImage {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) data.set(bg, i * 4);
  return { width: W, height: H, data };
}

export function fillRect(img: RGBAImage, x: number, y: number, w: number, h: number, c: [number, number, number]) {
  for (let yy = Math.max(0, y); yy < Math.min(img.height, y + h); yy++)
    for (let xx = Math.max(0, x); xx < Math.min(img.width, x + w); xx++) img.data.set([...c, 255], (yy * img.width + xx) * 4);
}

export function fillEllipse(img: RGBAImage, cx: number, cy: number, rx: number, ry: number, c: [number, number, number]) {
  for (let y = Math.floor(cy - ry); y <= cy + ry; y++)
    for (let x = Math.floor(cx - rx); x <= cx + rx; x++) {
      if (x < 0 || y < 0 || x >= img.width || y >= img.height) continue;
      if (((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1) img.data.set([...c, 255], (y * img.width + x) * 4);
    }
}

/** A simple standing figure (head, torso, arms, legs) filling box b. Returns its exact bounds. */
export function figure(img: RGBAImage, b: Box, c: [number, number, number], armsOut = true): Box {
  const { x, y, w, h } = b;
  const cx = x + w / 2;
  fillEllipse(img, cx, y + h * 0.08, w * 0.12, h * 0.08, c); // head
  fillRect(img, Math.round(cx - w * 0.17), Math.round(y + h * 0.16), Math.round(w * 0.34), Math.round(h * 0.38), c); // torso
  if (armsOut) fillRect(img, Math.round(x), Math.round(y + h * 0.18), Math.round(w), Math.round(h * 0.06), c); // arms (T-pose)
  fillRect(img, Math.round(cx - w * 0.15), Math.round(y + h * 0.54), Math.round(w * 0.12), Math.round(h * 0.46), c); // legs
  fillRect(img, Math.round(cx + w * 0.03), Math.round(y + h * 0.54), Math.round(w * 0.12), Math.round(h * 0.46), c);
  return { x: Math.round(x), y: Math.round(y + h * 0), w: Math.round(w), h: Math.round(h) };
}

export function addNoise(img: RGBAImage, amp: number, seed = 1) {
  const r = rng(seed);
  for (let i = 0; i < img.data.length; i += 4) for (let k = 0; k < 3; k++) img.data[i + k] = Math.max(0, Math.min(255, img.data[i + k] + Math.round((r() * 2 - 1) * amp)));
}

/** Fake text label: a row of small glyph blocks. */
export function label(img: RGBAImage, x: number, y: number, chars: number, size: number, c: [number, number, number]) {
  for (let i = 0; i < chars; i++) fillRect(img, x + i * Math.round(size * 0.8), y, Math.round(size * 0.6), size, c);
}

export function contains(outer: Box, inner: Box, slack = 1) {
  return outer.x <= inner.x + slack && outer.y <= inner.y + slack && outer.x + outer.w >= inner.x + inner.w - slack && outer.y + outer.h >= inner.y + inner.h - slack;
}
