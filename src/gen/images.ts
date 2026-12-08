// Renderer-side image helpers for the Generate dialog (DOM canvas).
import type { Box, RGBAImage } from "./sheet";

export interface LoadedImage { canvas: HTMLCanvasElement; rgba: RGBAImage; width: number; height: number }

export function mimeFor(name: string) {
  const ext = name.split(".").pop()!.toLowerCase();
  return ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : ext === "jpg" || ext === "jpeg" ? "image/jpeg" : "application/octet-stream";
}

export async function decodeImage(bytes: Uint8Array, mime: string): Promise<LoadedImage> {
  const bmp = await createImageBitmap(new Blob([bytes as BlobPart], { type: mime }));
  const canvas = document.createElement("canvas");
  canvas.width = bmp.width;
  canvas.height = bmp.height;
  const g = canvas.getContext("2d", { willReadFrequently: true })!;
  g.drawImage(bmp, 0, 0);
  bmp.close();
  const id = g.getImageData(0, 0, canvas.width, canvas.height);
  return { canvas, rgba: { width: id.width, height: id.height, data: id.data }, width: id.width, height: id.height };
}

/** Crops (and downscales to maxSide) into a canvas. */
export function cropCanvas(src: HTMLCanvasElement, b: Box, maxSide = 2048): HTMLCanvasElement {
  const s = Math.min(1, maxSide / Math.max(b.w, b.h));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(b.w * s));
  c.height = Math.max(1, Math.round(b.h * s));
  const g = c.getContext("2d")!;
  g.imageSmoothingQuality = "high";
  g.drawImage(src, b.x, b.y, b.w, b.h, 0, 0, c.width, c.height);
  return c;
}

export function canvasToPng(c: HTMLCanvasElement): Promise<Uint8Array> {
  return new Promise((resolve, reject) => c.toBlob(async (b) => (b ? resolve(new Uint8Array(await b.arrayBuffer())) : reject(new Error("PNG encode failed"))), "image/png"));
}

export function bytesToDataUri(bytes: Uint8Array, mime: string) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:${mime};base64,${btoa(s)}`;
}

/** Downscaled snapshot of a canvas (e.g. the 3D viewport) as PNG bytes. */
export async function thumbnailPng(src: HTMLCanvasElement | HTMLImageElement, size = 256): Promise<Uint8Array> {
  const w = "naturalWidth" in src ? src.naturalWidth : src.width;
  const h = "naturalHeight" in src ? src.naturalHeight : src.height;
  const s = size / Math.max(w, h);
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(w * s));
  c.height = Math.max(1, Math.round(h * s));
  c.getContext("2d")!.drawImage(src, 0, 0, c.width, c.height);
  return canvasToPng(c);
}
