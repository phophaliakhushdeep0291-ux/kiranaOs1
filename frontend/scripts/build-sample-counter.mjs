// Compile the web-only trial separately so none of its dependency chunks
// change the live app's startup graph or service-worker offline payload.
import { build } from "vite";
import { resolve } from "node:path";

const base = process.env.BASE_PATH || "/";
await build({
  configFile: false,
  publicDir: false,
  base: base.startsWith("/") ? base : "/" + base,
  resolve: { alias: { "@": resolve("src") } },
  esbuild: { jsx: "automatic" },
  build: {
    outDir: process.env.KIRANA_OUT_DIR || "dist/public",
    emptyOutDir: false,
    rollupOptions: { input: resolve("try-artha.html") },
  },
});
