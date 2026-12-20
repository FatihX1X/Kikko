// Ships new vault code to the testnet deployment in place, keeping the
// factory, every vault and the swap pool:
//   1. uploads the vault wasm and makes the factory hand it to new vaults
//      (existing vaults move to it when their owner signs "Update vault"),
//   2. makes sure every token's asset contract exists (EURC included),
//   3. updates deployments/testnet.json.
// Build the contracts first: `npm run build:contracts`.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Asset, hash, Keypair, nativeToScVal, Operation, xdr } from "@stellar/stellar-sdk";
import { Chain, invokeContract } from "../relayer/src/stellar.js";
import { DEPLOYMENT_FILE, loadRelayerKey, type Deployment } from "../relayer/src/config.js";
import { KEEP_ALIVE_LEDGERS } from "../relayer/src/relayer.js";

/** The EURC stablecoin's issuer on testnet. */
const EURC_ISSUER = "GB3Q6QDZYTHWT7E5PVS3W7FUT5GVAFC5KSZFFLPU25GO7VTC3NM2ZTVO";
const WASM = fileURLToPath(new URL("../contracts/target/wasm32v1-none/release/pq_account.wasm", import.meta.url));

async function main() {
  const d = JSON.parse(readFileSync(DEPLOYMENT_FILE, "utf8")) as Deployment;
  // Uploading wasm costs more than a sponsored action: allow up to 100 XLM here.
  const chain = new Chain(d.rpcUrl, d.networkPassphrase, 1_000_000_000n);
  const kp: Keypair = loadRelayerKey();

  const wasm = readFileSync(WASM);
  const wasmHash = Buffer.from(hash(wasm));
  const current = await chain.view<Uint8Array>(kp.publicKey(), invokeContract(d.factory, "account_wasm", []));
  if (Buffer.from(current).equals(wasmHash)) {
    console.log("the factory already hands out this vault code");
  } else {
    console.log(`uploading pq_account.wasm (${wasm.length} bytes)`);
    await chain.submit(Operation.uploadContractWasm({ wasm }), kp);
    console.log("pointing the factory at the new vault code");
    await chain.submit(
      Operation.invokeHostFunction({
        func: invokeContract(d.factory, "set_account_wasm", [nativeToScVal(wasmHash, { type: "bytes" })]),
        auth: [],
      }),
      kp,
    );
  }
  // New code starts with a short life; the relayer's keep-alive tops it up from here.
  await chain.extendTtl(
    [xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: wasmHash }))],
    KEEP_ALIVE_LEDGERS,
    kp,
  );

  const eurc = new Asset("EURC", EURC_ISSUER);
  const eurcId = eurc.contractId(d.networkPassphrase);
  try {
    await chain.view(kp.publicKey(), invokeContract(eurcId, "decimals", []));
  } catch {
    console.log("deploying the EURC asset contract");
    await chain.submit(Operation.createStellarAssetContract({ asset: eurc }), kp);
  }

  const next: Deployment = {
    ...d,
    accountWasmHash: wasmHash.toString("hex"),
    tokens: { ...d.tokens, EURC: eurcId },
    issuers: { ...(d.issuers ?? {}), USDC: d.usdcIssuer, EURC: EURC_ISSUER },
    features: { ...(d.features ?? {}), plans: true },
  };
  writeFileSync(DEPLOYMENT_FILE, JSON.stringify(next, null, 2) + "\n");
  console.log(JSON.stringify(next, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
