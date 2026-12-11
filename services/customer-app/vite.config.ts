import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  root: "web",
  plugins: [react()],
  server: {
    strictPort: true,
    proxy: {
      "/api": { target: "http://127.0.0.1:8081" },
      "/plugins": { target: "http://127.0.0.1:8081" }
    }
  },
  build: {
    outDir: "../web-dist",
    emptyOutDir: true
  }
});
