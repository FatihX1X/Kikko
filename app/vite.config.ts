import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// `npm run preview -w @kikko/app` serves the build with the same security
// headers as the live site, plus a local relayer to talk to.
const site = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as {
  headers: { headers: { key: string; value: string }[] }[];
};
const previewHeaders = Object.fromEntries(
  site.headers[0].headers
    .filter((h) => h.key !== "Strict-Transport-Security")
    .map((h) => [h.key, h.value.replace("connect-src 'self'", "connect-src 'self' http://localhost:*")]),
);

export default defineConfig({
  plugins: [react()],
  define: { global: "globalThis" },
  resolve: {
    // Always use the npm `buffer` package, never a Node built-in stub.
    alias: [{ find: /^buffer$/, replacement: "buffer/" }],
  },
  server: { port: 5173 },
  preview: { headers: previewHeaders },
  build: { target: "es2022", chunkSizeWarningLimit: 6000 },
});
