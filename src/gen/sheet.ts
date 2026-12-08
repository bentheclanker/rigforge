// Reference-sheet splitting: finds the character panels on a multi-view turnaround sheet
// (front / side / back on one image) by background colour and empty gutters. Pure TS, no DOM,
// so it runs in the renderer and in unit tests.

export interface RGBAImage { width: number; height: number; data: Uint8Array | Uint8ClampedArray }
export interface Box { x: number; y: number; w: number; h: number }
export interface SplitOptions {
  /** Colour distance (sum of |dr|+|dg|+|db|) above which a pixel is foreground. Default 48. */
  threshold?: number;
  /** Minimum gutter width as a fraction of the image side. Default 0.012 (at least 3 px). */
  minGap?: number;
  /** Fraction of a row/column that may be foreground and still count as gutter (noise, grid lines). Default 0.004. */
  gutterTolerance?: number;
  /** Panels smaller than this fraction of the largest panel's area are dropped (labels, logos). Default 0.12. */
  minRelArea?: number;
  /** Padding around each detected subject, as a fraction of its larger side. Default 0.04. */
  padding?: number;
}

export interface SplitResult {
  boxes: Box[];
  background: [number, number, number] | "transparent";
  /** Foreground mask (1 byte per pixel), for debugging/overlays. */
  mask: Uint8Array;
}

/** Background colour: the most common quantised colour along the image border (or transparent if most border pixels are). */
export function estimateBackground(img: RGBAImage): [number, number, number] | "transparent" {
  const { width: W, height: H, data } = img;
  const counts = new Map<number, { n: number; r: number; g: number; b: number }>();
  let transparent = 0, total = 0;
  const visit = (x: number, y: number) => {
    const i = (y * W + x) * 4;
    total++;
    if (data[i + 3] < 16) return void transparent++;
    const key = ((data[i] >> 4) << 8) | ((data[i + 1] >> 4) << 4) | (data[i + 2] >> 4);
    const c = counts.get(key) || { n: 0, r: 0, g: 0, b: 0 };
    c.n++; c.r += data[i]; c.g += data[i + 1]; c.b += data[i + 2];
    counts.set(key, c);
  };
  const step = Math.max(1, Math.floor(Math.max(W, H) / 1000));
  for (let x = 0; x < W; x += step) { visit(x, 0); visit(x, H - 1); }
  for (let y = 0; y < H; y += step) { visit(0, y); visit(W - 1, y); }
  if (transparent > total * 0.5) return "transparent";
  let best = { n: 0, r: 255, g: 255, b: 255 };
  for (const c of counts.values()) if (c.n > best.n) best = c;
  return [Math.round(best.r / best.n), Math.round(best.g / best.n), Math.round(best.b / best.n)];
}

export function foregroundMask(img: RGBAImage, bg: [number, number, number] | "transparent", threshold = 48): Uint8Array {
  const { width: W, height: H, data } = img;
  const mask = new Uint8Array(W * H);
  for (let p = 0, i = 0; p < W * H; p++, i += 4) {
    if (data[i + 3] < 16) continue;
    if (bg === "transparent") { mask[p] = 1; continue; }
    const d = Math.abs(data[i] - bg[0]) + Math.abs(data[i + 1] - bg[1]) + Math.abs(data[i + 2] - bg[2]);
    if (d > threshold) mask[p] = 1;
  }
  return mask;
}

/** Splits [a, b) into runs separated by gutters (profile[i] <= tol for at least minGap consecutive entries). */
function splitRuns(profile: Int32Array, a: number, b: number, tol: number, minGap: number): [number, number][] {
  const runs: [number, number][] = [];
  let start = -1, gap = 0, lastFg = -1;
  for (let i = a; i < b; i++) {
    if (profile[i] > tol) {
      if (start < 0) start = i;
      else if (gap >= minGap) { runs.push([start, lastFg + 1]); start = i; }
      gap = 0;
      lastFg = i;
    } else gap++;
  }
  if (start >= 0) runs.push([start, lastFg + 1]);
  return runs;
}

function tightBox(mask: Uint8Array, W: number, b: Box): Box | null {
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1, n = 0;
  for (let y = b.y; y < b.y + b.h; y++) for (let x = b.x; x < b.x + b.w; x++) if (mask[y * W + x]) {
    n++;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return n ? { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 } : null;
}

/**
 * Recursive XY-cut: split by empty columns, then each column strip by empty rows, then again by columns
 * (handles 1×N strips, N×1 stacks and 2×2 grids). Small pieces (text labels under each view) are merged into
 * the panel above/below them when they share its column strip, else dropped by minRelArea.
 */
export function splitSheet(img: RGBAImage, opts: SplitOptions = {}): SplitResult {
  const { width: W, height: H } = img;
  const bg = estimateBackground(img);
  const mask = foregroundMask(img, bg, opts.threshold ?? 48);
  const minGapX = Math.max(3, Math.round(W * (opts.minGap ?? 0.012)));
  const minGapY = Math.max(3, Math.round(H * (opts.minGap ?? 0.012)));
  const tolF = opts.gutterTolerance ?? 0.004;

  const colProfile = (b: Box) => {
    const p = new Int32Array(W);
    for (let y = b.y; y < b.y + b.h; y++) for (let x = b.x; x < b.x + b.w; x++) p[x] += mask[y * W + x];
    return p;
  };
  const rowProfile = (b: Box) => {
    const p = new Int32Array(H);
    for (let y = b.y; y < b.y + b.h; y++) { let s = 0; for (let x = b.x; x < b.x + b.w; x++) s += mask[y * W + x]; p[y] = s; }
    return p;
  };
  const cut = (b: Box, depth: number, vertical: boolean): Box[] => {
    const prof = vertical ? colProfile(b) : rowProfile(b);
    const span = vertical ? b.h : b.w;
    const tol = Math.max(0, Math.floor(span * tolF));
    const runs = vertical ? splitRuns(prof, b.x, b.x + b.w, tol, minGapX) : splitRuns(prof, b.y, b.y + b.h, tol, minGapY);
    const parts = runs.map(([s, e]) => (vertical ? { x: s, y: b.y, w: e - s, h: b.h } : { x: b.x, y: s, w: b.w, h: e - s }));
    if (depth >= 3 || parts.length === 0) return parts;
    if (parts.length === 1 && depth > 0) return parts;
    return parts.flatMap((p) => cut(p, depth + 1, !vertical));
  };
  let pieces = cut({ x: 0, y: 0, w: W, h: H }, 0, true).map((p) => tightBox(mask, W, p)).filter((b): b is Box => !!b);

  // Merge small pieces (labels, stray marks) into the nearest big piece that overlaps them horizontally.
  const area = (b: Box) => b.w * b.h;
  const maxA = Math.max(0, ...pieces.map(area));
  const minRel = opts.minRelArea ?? 0.12;
  const big = pieces.filter((b) => area(b) >= maxA * minRel);
  const small = pieces.filter((b) => area(b) < maxA * minRel);
  for (const s of small) {
    // Small pieces right above/below a panel (a hat, a floating weapon split off by an empty row) are merged
    // into it. Text labels (wide, short) are merged only when almost touching. Anything else is dropped.
    const textLike = s.w >= 1.8 * s.h;
    const host = big.find((b) => {
      const overlap = Math.min(s.x + s.w, b.x + b.w) - Math.max(s.x, b.x) > Math.min(s.w, b.w) * 0.5;
      const gap = Math.min(Math.abs(s.y - (b.y + b.h)), Math.abs(b.y - (s.y + s.h)));
      return overlap && gap < b.h * (textLike ? 0.06 : 0.15);
    });
    if (!host) continue;
    const x1 = Math.max(host.x + host.w, s.x + s.w), y1 = Math.max(host.y + host.h, s.y + s.h);
    host.x = Math.min(host.x, s.x); host.y = Math.min(host.y, s.y);
    host.w = x1 - host.x; host.h = y1 - host.y;
  }
  big.sort((a, b) => (Math.abs(a.y - b.y) < Math.min(a.h, b.h) * 0.5 ? a.x - b.x : a.y - b.y));

  const pad = opts.padding ?? 0.04;
  const boxes = big.map((b) => {
    const p = Math.round(Math.max(b.w, b.h) * pad);
    const x = Math.max(0, b.x - p), y = Math.max(0, b.y - p);
    return { x, y, w: Math.min(W, b.x + b.w + p) - x, h: Math.min(H, b.y + b.h + p) - y };
  });
  return { boxes, background: bg, mask };
}

/** Copies a crop (clamped to the image) into a new RGBA image. */
export function cropImage(img: RGBAImage, b: Box): RGBAImage {
  const x0 = Math.max(0, Math.floor(b.x)), y0 = Math.max(0, Math.floor(b.y));
  const x1 = Math.min(img.width, Math.ceil(b.x + b.w)), y1 = Math.min(img.height, Math.ceil(b.y + b.h));
  const w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0);
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) out.set(img.data.subarray(((y0 + y) * img.width + x0) * 4, ((y0 + y) * img.width + x0 + w) * 4), y * w * 4);
  return { width: w, height: h, data: out };
}

/** Clamps and normalises a user-edited box (negative sizes from dragging, out-of-bounds). */
export function normalizeBox(b: Box, W: number, H: number, minSize = 8): Box {
  let { x, y, w, h } = b;
  if (w < 0) { x += w; w = -w; }
  if (h < 0) { y += h; h = -h; }
  x = Math.max(0, Math.min(W - minSize, Math.round(x)));
  y = Math.max(0, Math.min(H - minSize, Math.round(y)));
  w = Math.max(minSize, Math.min(W - x, Math.round(w)));
  h = Math.max(minSize, Math.min(H - y, Math.round(h)));
  return { x, y, w, h };
}

export function iou(a: Box, b: Box): number {
  const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  const i = ix * iy;
  return i / (a.w * a.h + b.w * b.h - i);
}
