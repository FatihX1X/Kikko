// Adds the XLM/USDC swap pool to the current testnet deployment, or replaces
// the one it has (with --move-liquidity, also moving the seed provider's
// liquidity over), and turns the swap feature on in deployments/testnet.json.
// `npm run deploy:testnet` does this too; use this one to change the pool
// without redeploying everything.
// Build the contracts first: `cd contracts && stellar contract build`.
import { readFileSync, writeFileSync } from "node:fs";
import { DEPLOYMENT_FILE, loadRelayerKey, type Deployment } from "../relayer/src/config.js";
import { Chain } from "../relayer/src/stellar.js";
import { setupSwapPool, TESTNET_PRICE_FEED } from "./swap-pool.js";

async function main() {
  const deployment = JSON.parse(readFileSync(DEPLOYMENT_FILE, "utf8")) as Deployment;
  // Uploading wasm costs far more than a sponsored user action: allow up to 100 XLM here.
  const chain = new Chain(deployment.rpcUrl, deployment.networkPassphrase, 1_000_000_000n);
  const swap = await setupSwapPool({
    chain,
    deployer: loadRelayerKey(),
    tokens: deployment.tokens,
    usdcIssuer: deployment.usdcIssuer,
    feed: deployment.priceFeed ?? TESTNET_PRICE_FEED,
    // With --move-liquidity, empties the current pool into the new one (it stops working).
    oldPool: process.argv.includes("--move-liquidity") ? deployment.swap : undefined,
  });
  const next: Deployment = {
    ...deployment,
    swap,
    priceFeed: deployment.priceFeed ?? TESTNET_PRICE_FEED,
    features: { ...deployment.features, swap: true },
  };
  writeFileSync(DEPLOYMENT_FILE, JSON.stringify(next, null, 2) + "\n");
  console.log(`swap pool ${swap} added to ${DEPLOYMENT_FILE}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
