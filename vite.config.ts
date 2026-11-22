import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  root: ".",
  build: { outDir: "dist", emptyOutDir: true, target: "es2022", chunkSizeWarningLimit: 2000 },
  worker: { format: "es" },
  server: { port: 5173, strictPort: true },
});
