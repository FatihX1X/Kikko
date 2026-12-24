// Adds the swap pools the current testnet deployment lacks, one per pair, and
// writes them to deployments/testnet.json. Pools that are there already stay as
// they are. `npm run deploy:testnet` does this too; use this one to add a pair
// without redeploying everything, then `npm run house:vault` to fill it.
// Build the contracts first: `cd contracts && stellar contract build`.
import { readFileSync, writeFileSync } from "node:fs";
import { DEPLOYMENT_FILE, loadRelayerKey, type Deployment } from "../relayer/src/config.js";
import { Chain } from "../relayer/src/stellar.js";
import { setupSwapPools, TESTNET_PRICE_FEED } from "./swap-pool.js";

async function main() {
  const deployment = JSON.parse(readFileSync(DEPLOYMENT_FILE, "utf8")) as Deployment;
  // Uploading wasm costs far more than a sponsored user action: allow up to 100 XLM here.
  const chain = new Chain(deployment.rpcUrl, deployment.networkPassphrase, 1_000_000_000n);
  const priceFeed = deployment.priceFeed ?? TESTNET_PRICE_FEED;
  const pools = await setupSwapPools({
    chain,
    deployer: loadRelayerKey(),
    tokens: deployment.tokens,
    usdcIssuer: deployment.usdcIssuer,
    feed: priceFeed,
    have: deployment.pools,
  });
  const next: Deployment = { ...deployment, pools, priceFeed, features: { ...deployment.features, swap: true } };
  writeFileSync(DEPLOYMENT_FILE, JSON.stringify(next, null, 2) + "\n");
  console.log(`swap pools in ${DEPLOYMENT_FILE}:`, pools);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
