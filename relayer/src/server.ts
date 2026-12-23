import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.js";
import { loadDeployment, loadRelayerKey, loadTokenSecret } from "./config.js";
import { Relayer } from "./relayer.js";
import { storesFromEnv } from "./stores.js";

const port = Number(process.env.PORT ?? 8787);
const key = loadRelayerKey();
const deployment = loadDeployment();
const stores = storesFromEnv(deployment.factory, {
  activity: process.env.ACTIVITY_FILE ?? fileURLToPath(new URL("../data/activity.json", import.meta.url)),
  proposals: process.env.PROPOSAL_FILE ?? fileURLToPath(new URL("../data/proposals.json", import.meta.url)),
});
const relayer = new Relayer(deployment, key, {
  payers: Number(process.env.RELAYER_PAYERS ?? 4),
  stores,
  x402MaxFeeStroops: process.env.X402_MAX_FEE_STROOPS ? BigInt(process.env.X402_MAX_FEE_STROOPS) : undefined,
});

// Log and keep serving: a background job failing must not take the API down.
process.on("unhandledRejection", (e) => console.error("[relayer] unhandled rejection:", e));

let tokenSecret = loadTokenSecret();
if (!tokenSecret) {
  tokenSecret = randomBytes(32);
  console.log("[relayer] CLAUDE_TOKEN_SECRET is not set: Claude connections last until this process stops");
}

await relayer.start();
const server = createApp(relayer, {
  mcp: { secret: tokenSecret, appUrl: process.env.KIKKO_APP_URL, publicUrl: process.env.KIKKO_RELAYER_PUBLIC_URL },
}).listen(port, () => {
  console.log(`Kikko relayer listening on http://localhost:${port}`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    relayer.stop();
    server.close(() => void (stores.close?.() ?? Promise.resolve()).finally(() => process.exit(0)));
  });
}
