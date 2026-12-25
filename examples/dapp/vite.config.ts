import { defineConfig } from "vite";

// Served from the relayer's address, under /dapp/: a different site than the wallet.
export default defineConfig({
  base: "/dapp/",
  define: { global: "globalThis" },
  resolve: { alias: [{ find: /^buffer$/, replacement: "buffer/" }] },
  server: { port: 5180 },
  build: { target: "es2022", chunkSizeWarningLimit: 6000, outDir: "../../relayer/public/dapp", emptyOutDir: true },
});
