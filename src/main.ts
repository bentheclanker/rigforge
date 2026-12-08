import * as THREE from "three";
import { openLibrary } from "./ui/generate";
import "./style.css";
import { App } from "./ui/app";

// Textures in saved projects are embedded as PNG data URLs.
function encodeTexture(t: THREE.Texture): string | null {
  const img = t.image as any;
  if (!img || !img.width || !img.height) return null;
  try {
    const c = document.createElement("canvas");
    c.width = img.width;
    c.height = img.height;
    const g = c.getContext("2d")!;
    if (img.data && !(img instanceof HTMLImageElement) && !(typeof ImageBitmap !== "undefined" && img instanceof ImageBitmap) && !(img instanceof HTMLCanvasElement)) {
      const id = new ImageData(new Uint8ClampedArray(img.data.buffer.slice(0)), img.width, img.height);
      g.putImageData(id, 0, 0);
    } else g.drawImage(img, 0, 0);
    return c.toDataURL("image/png");
  } catch {
    return null;
  }
}

const loader = new THREE.TextureLoader();
function decodeTexture(url: string): THREE.Texture {
  return loader.load(url);
}

const app = new App(document.getElementById("root")!);
app.ed.textures.encode = encodeTexture;
app.ed.textures.decode = decodeTexture;
app.init().catch((e) => app.ed.status(`Startup problem: ${e?.message || e}`, "error"));

// Hooks for automated screenshots and smoke tests.
window.__rf = { app, ed: app.ed, vp: app.vp, cmds: app.cmds, props: app.props, ai: app.ai, vg: app.vg, gen: app.generate, meshy: app.meshyBrowser, localRig: app.localRig, openLibrary: () => openLibrary(app), THREE };
