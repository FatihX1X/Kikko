import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  define: { global: "globalThis" },
  resolve: {
    // Always use the npm `buffer` package, never a Node built-in stub.
    alias: [{ find: /^buffer$/, replacement: "buffer/" }],
  },
  server: { port: 5173 },
  build: { target: "es2022", chunkSizeWarningLimit: 6000 },
});
