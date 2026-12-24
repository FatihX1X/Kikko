// Vercel entry: serves the relayer API as a function. Locally, run
// `npm run relayer` (src/server.ts) instead. The build step (vercel-build in
// package.json) compiles the SDK to JavaScript for the function runtime.
import type { IncomingMessage, ServerResponse } from "node:http";
import deployment from "../../deployments/testnet.json" with { type: "json" };
import { createApp } from "../src/app.js";
import { loadRelayerKey, loadTokenSecret } from "../src/config.js";
import { Relayer } from "../src/relayer.js";
import { storesFromEnv } from "../src/stores.js";

const key = loadRelayerKey();
const relayer = new Relayer(deployment, key, {
  payers: Number(process.env.RELAYER_PAYERS ?? 4),
  // Several copies of this function run at once: with DATABASE_URL they share
  // history, proposals and limits. Without it each copy keeps its own in /tmp,
  // the only writable place in a function.
  stores: storesFromEnv(deployment.factory, {
    activity: process.env.ACTIVITY_FILE ?? "/tmp/activity.json",
    proposals: process.env.PROPOSAL_FILE ?? "/tmp/proposals.json",
  }),
  x402MaxFeeStroops: process.env.X402_MAX_FEE_STROOPS ? BigInt(process.env.X402_MAX_FEE_STROOPS) : undefined,
});

// Log and keep serving: a background job failing must not take the API down.
process.on("unhandledRejection", (e) => console.error("[relayer] unhandled rejection:", e));

// Kikko for Claude lives at /mcp: https://kikko-relayer.vercel.app/mcp
const tokenSecret = loadTokenSecret();
if (!tokenSecret) console.error("[relayer] CLAUDE_TOKEN_SECRET is not set: Kikko for Claude is off");
const app = createApp(relayer, {
  mcp: tokenSecret
    ? { secret: tokenSecret, appUrl: process.env.KIKKO_APP_URL, publicUrl: process.env.KIKKO_RELAYER_PUBLIC_URL }
    : undefined,
});
// Funds the payers once per instance; the background jobs then run while it stays warm.
// The keeper does not: this process sleeps between requests, so it runs only when one
// asks for it (every minute, see db/keeper-cron.sql) and answers once the round is over.
const ready = relayer.start({ keeper: false }).catch((e) => console.error("[relayer] start failed:", e));

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  await ready;
  app(req, res);
}
