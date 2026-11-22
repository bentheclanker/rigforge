// GLTFExporter uses FileReader in binary mode; Node has Blob but no FileReader.
class FileReaderPolyfill {
  result: ArrayBuffer | string | null = null;
  onloadend: (() => void) | null = null;
  onload: (() => void) | null = null;
  readAsArrayBuffer(blob: Blob) {
    blob.arrayBuffer().then((b) => {
      this.result = b;
      this.onload?.();
      this.onloadend?.();
    });
  }
  readAsDataURL(blob: Blob) {
    blob.arrayBuffer().then((b) => {
      this.result = `data:${blob.type || "application/octet-stream"};base64,` + Buffer.from(b).toString("base64");
      this.onload?.();
      this.onloadend?.();
    });
  }
}
(globalThis as any).FileReader = (globalThis as any).FileReader || FileReaderPolyfill;
