// Offers the vaults of an earlier deployment their last code, the one that
// lets them move to their owner's current vault without the daily limit in the
// way (contracts/pq-account/src/moving.rs). Changes nothing by itself: a vault
// takes the code only when its owner signs for it.
//
//   npm run build:moving
//   npm run legacy:code                       the live earlier deployment
//   npm run legacy:code -- --factory C...     another factory (for tests; writes nothing)
//
// Earlier factories take their code from the relayer's key; the current one
// does not (see scripts/release.ts).
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { hash, nativeToScVal, Operation, xdr } from "@stellar/stellar-sdk";
import { Chain, invokeContract } from "../relayer/src/stellar.js";
import { DEPLOYMENT_FILE, loadRelayerKey, type Deployment } from "../relayer/src/config.js";
import { KEEP_ALIVE_LEDGERS } from "../relayer/src/relayer.js";

const WASM = fileURLToPath(
  new URL("../contracts/target/moving/wasm32v1-none/release/pq_account.wasm", import.meta.url),
);
/** The earlier factory whose vaults can have a daily limit. The one before it had none, and cannot change its code. */
const GUARDED_FACTORY = "CDACKFKYCDY22E534XP5ECW7ZR3QBX74RLZMKPZJKNMCZX5ZGGKDEL3T";

async function main() {
  const at = process.argv.indexOf("--factory");
  const factory = at > 0 ? process.argv[at + 1] : GUARDED_FACTORY;
  const d = JSON.parse(readFileSync(DEPLOYMENT_FILE, "utf8")) as Deployment;
  if (factory === d.factory) throw new Error("That is the current factory: use npm run release");
  const wasm = readFileSync(WASM);
  if (!wasm.includes(d.factory)) throw new Error("This code was built for another deployment: update CURRENT_FACTORY in moving.rs");
  const wasmHash = Buffer.from(hash(wasm));
  const kp = loadRelayerKey();
  // Uploading wasm costs more than a sponsored action: allow up to 100 XLM here.
  const chain = new Chain(d.rpcUrl, d.networkPassphrase, 1_000_000_000n);

  const offered = await chain.view<Uint8Array>(kp.publicKey(), invokeContract(factory, "account_wasm", []));
  if (Buffer.from(offered).equals(wasmHash)) {
    console.log("already offered");
  } else {
    console.log(`uploading the code (${wasm.length} bytes)`);
    await chain.submit(Operation.uploadContractWasm({ wasm }), kp);
    await chain.submit(
      Operation.invokeHostFunction({
        func: invokeContract(factory, "set_account_wasm", [nativeToScVal(wasmHash, { type: "bytes" })]),
        auth: [],
      }),
      kp,
    );
  }
  await chain.extendTtl(
    [xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: wasmHash }))],
    KEEP_ALIVE_LEDGERS,
    kp,
  );
  console.log(`${factory} offers ${wasmHash.toString("hex")}`);
  if (at > 0) return;
  writeFileSync(DEPLOYMENT_FILE, JSON.stringify({ ...d, legacyVaultCode: wasmHash.toString("hex") }, null, 2) + "\n");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
