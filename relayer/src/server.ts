import { fileURLToPath } from "node:url";
import { createApp } from "./app.js";
import { loadDeployment, loadRelayerKey } from "./config.js";
import { Relayer } from "./relayer.js";

const port = Number(process.env.PORT ?? 8787);
const key = loadRelayerKey();
const relayer = new Relayer(loadDeployment(), key, {
  payers: Number(process.env.RELAYER_PAYERS ?? 4),
  activityFile:
    process.env.ACTIVITY_FILE ?? fileURLToPath(new URL("../data/activity.json", import.meta.url)),
  proposalFile:
    process.env.PROPOSAL_FILE ?? fileURLToPath(new URL("../data/proposals.json", import.meta.url)),
});

// Log and keep serving: a background job failing must not take the API down.
process.on("unhandledRejection", (e) => console.error("[relayer] unhandled rejection:", e));

await relayer.start();
const server = createApp(relayer, {
  mcp: { secret: key.rawSecretKey(), appUrl: process.env.KIKKO_APP_URL, publicUrl: process.env.KIKKO_RELAYER_PUBLIC_URL },
}).listen(port, () => {
  console.log(`Kikko relayer listening on http://localhost:${port}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    relayer.stop();
    server.close(() => process.exit(0));
  });
}
