import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const backend = process.env.HM_BACKEND ?? "http://127.0.0.1:8787";
// keep the Host header: the service checks Origin against the host it is addressed to
const http = { target: backend, changeOrigin: false };

export default defineConfig({
  plugins: [react()],
  // relative asset URLs: the same build works at / and behind nginx at /herdr-mobile/
  base: "./",
  build: { outDir: "dist", emptyOutDir: true, chunkSizeWarningLimit: 2000 },
  server: { port: 5173, proxy: { "/api": http } },
});
