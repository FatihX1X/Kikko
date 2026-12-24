// Deploys Kikko to testnet:
//   1. creates and funds the fee-paying relayer account if relayer/.env has none,
//   2. uploads the vault, treasury, factory and records wasm,
//   3. creates the factory, with its admin multisig, and the signed-records
//      registry, and extends their life,
//   4. makes sure the USDC and EURC asset contracts exist,
//   5. creates the XLM/USDC swap pool and fills it with liquidity (or, with
//      --keep-swap, keeps the current one),
//   6. writes the public ids to deployments/testnet.json.
// The factory's admin is 2 of 3 ML-DSA-65 keys, made in .keys/ if they are not
// there (see scripts/admin.ts). This relayer account only pays: it gets no
// rights over anything it deploys. RELEASE_DELAY_HOURS (default 24) is how
// long a change of the vault code waits; it is fixed for the factory's life.
// Build the contracts first: `npm run build:contracts`.
// Re-run it after a testnet reset.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Address, Asset, hash, Keypair, nativeToScVal, Operation, xdr } from "@stellar/stellar-sdk";
import { Chain, invokeContract } from "../relayer/src/stellar.js";
import { DEPLOYMENT_FILE, type Deployment } from "../relayer/src/config.js";
import { KEEP_ALIVE_LEDGERS } from "../relayer/src/relayer.js";
import { ADMIN_THRESHOLD, createAdminKeys, KEY_DIR } from "./admin.js";
import { setupSwapPools, TESTNET_PRICE_FEED } from "./swap-pool.js";

const RPC_URL = "https://soroban-testnet.stellar.org";
const PASSPHRASE = "Test SDF Network ; September 2015";
const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
/** The EURC stablecoin's issuer on testnet. */
export const EURC_ISSUER = "GB3Q6QDZYTHWT7E5PVS3W7FUT5GVAFC5KSZFFLPU25GO7VTC3NM2ZTVO";
const root = (p: string) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const ENV_FILE = root("relayer/.env");
const WASM_DIR = root("contracts/target/wasm32v1-none/release");

// Uploading wasm costs far more than a sponsored user action: allow up to 100 XLM here.
const chain = new Chain(RPC_URL, PASSPHRASE, 1_000_000_000n);

async function relayerKey(): Promise<Keypair> {
  if (process.env.RELAYER_SECRET) return Keypair.fromSecret(process.env.RELAYER_SECRET);
  const kp = Keypair.random();
  const existing = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : "";
  const rest = existing.split("\n").filter((l) => l && !l.startsWith("RELAYER_SECRET="));
  writeFileSync(ENV_FILE, [`RELAYER_SECRET=${kp.secret()}`, ...rest].join("\n") + "\n");
  console.log(`created relayer account ${kp.publicKey()} (secret saved to relayer/.env)`);
  return kp;
}

async function ensureFunded(kp: Keypair) {
  try {
    await chain.server.getAccount(kp.publicKey());
  } catch {
    const res = await fetch(`https://friendbot.stellar.org/?addr=${kp.publicKey()}`);
    if (!res.ok) throw new Error(`friendbot failed: ${res.status} ${await res.text()}`);
    console.log("funded relayer with friendbot");
  }
}

async function run(kp: Keypair, op: xdr.Operation) {
  return chain.submit(op, kp);
}

async function upload(kp: Keypair, file: string): Promise<Uint8Array> {
  const wasm = readFileSync(`${WASM_DIR}/${file}`);
  const wasmHash = Uint8Array.from(hash(wasm));
  console.log(`uploading ${file} (${wasm.length} bytes)`);
  await run(kp, Operation.uploadContractWasm({ wasm }));
  return wasmHash;
}

async function ensureAssetContract(kp: Keypair, asset: Asset): Promise<string> {
  const id = asset.contractId(PASSPHRASE);
  try {
    await chain.view(kp.publicKey(), invokeContract(id, "decimals", []));
  } catch {
    console.log(`deploying asset contract for ${asset.getCode()}`);
    await run(kp, Operation.createStellarAssetContract({ asset }));
  }
  return id;
}

/** Extends the instances and code of `contracts`, plus the wasm in `code`, to the relayer's keep-alive length. */
async function keepAlive(kp: Keypair, contracts: string[], code: Uint8Array[]) {
  const keys = (await Promise.all(contracts.map((c) => chain.contractKeys(c)))).flat();
  for (const h of code) {
    keys.push(xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(h) })));
  }
  await chain.extendTtl(keys, KEEP_ALIVE_LEDGERS, kp);
}

/** The deployment this one replaces, if there is one. */
function loadCurrentDeployment(): Deployment | null {
  return existsSync(DEPLOYMENT_FILE) ? (JSON.parse(readFileSync(DEPLOYMENT_FILE, "utf8")) as Deployment) : null;
}

async function main() {
  const kp = await relayerKey();
  await ensureFunded(kp);

  const accountWasmHash = await upload(kp, "pq_account.wasm");
  const treasuryWasmHash = await upload(kp, "pq_treasury.wasm");
  const factoryWasmHash = await upload(kp, "pq_factory.wasm");
  const recordsWasmHash = await upload(kp, "pq_records.wasm");

  const create = async (wasmHash: Uint8Array, constructorArgs: xdr.ScVal[]) => {
    const created = await run(
      kp,
      Operation.createCustomContract({
        address: Address.fromString(kp.publicKey()),
        wasmHash,
        salt: Buffer.from(Keypair.random().rawPublicKey()),
        constructorArgs,
      }),
    );
    return String(created.returnValue);
  };

  const adminKeys = createAdminKeys();
  const delaySeconds = Math.round(Number(process.env.RELEASE_DELAY_HOURS ?? 24) * 3600);
  if (!Number.isSafeInteger(delaySeconds) || delaySeconds <= 0) throw new Error("RELEASE_DELAY_HOURS must be a positive number");
  console.log(`creating factory (admin: ${ADMIN_THRESHOLD} of ${adminKeys.length} ML-DSA-65 keys in ${KEY_DIR})`);
  const factory = await create(factoryWasmHash, [
    nativeToScVal(accountWasmHash, { type: "bytes" }),
    nativeToScVal(treasuryWasmHash, { type: "bytes" }),
    xdr.ScVal.scvVec(adminKeys.map((k) => xdr.ScVal.scvBytes(Buffer.from(k.keypair.publicKey)))),
    xdr.ScVal.scvU32(ADMIN_THRESHOLD),
    nativeToScVal(BigInt(delaySeconds), { type: "u64" }),
  ]);
  const admin = await chain.view<string>(kp.publicKey(), invokeContract(factory, "admin", []));
  console.log("creating signed-records registry");
  const records = await create(recordsWasmHash, [nativeToScVal(factory, { type: "address" })]);

  // New entries start with a short life. The first extension costs more than
  // the relayer's fee cap allows, so it is paid here; the relayer's keep-alive
  // then only tops them up.
  console.log("extending the life of the new contracts and code");
  await keepAlive(kp, [factory, admin, records], [accountWasmHash, treasuryWasmHash]);

  const tokens = {
    XLM: await ensureAssetContract(kp, Asset.native()),
    USDC: await ensureAssetContract(kp, new Asset("USDC", USDC_ISSUER)),
    EURC: await ensureAssetContract(kp, new Asset("EURC", EURC_ISSUER)),
  };
  // --keep-swap keeps the current swap pools (they do not depend on the factory) and their liquidity.
  const previous = loadCurrentDeployment();
  const current = process.argv.includes("--keep-swap") ? previous : null;
  const priceFeed = current?.priceFeed ?? TESTNET_PRICE_FEED;
  const pools = await setupSwapPools({ chain, deployer: kp, tokens, usdcIssuer: USDC_ISSUER, feed: priceFeed, have: current?.pools });

  const deployment: Deployment = {
    network: "testnet",
    networkPassphrase: PASSPHRASE,
    rpcUrl: RPC_URL,
    explorer: "https://stellar.expert/explorer/testnet",
    relayer: kp.publicKey(),
    factory,
    admin,
    // Vaults of earlier factories keep their funds; the wallet offers to move them over.
    legacyFactories: [...new Set([...(previous?.legacyFactories ?? []), ...(previous?.factory ? [previous.factory] : [])])].filter(
      (f) => f !== factory,
    ),
    accountWasmHash: Buffer.from(accountWasmHash).toString("hex"),
    tokens,
    usdcIssuer: USDC_ISSUER,
    issuers: { USDC: USDC_ISSUER, EURC: EURC_ISSUER },
    treasuryWasmHash: Buffer.from(treasuryWasmHash).toString("hex"),
    records,
    pools,
    priceFeed,
    features: { agents: true, treasury: true, records: true, swap: true, plans: true },
    // Until `npm run house:vault` makes its vault in this factory.
    ...(previous?.x402 ? { x402: previous.x402 } : {}),
  };
  mkdirSync(dirname(DEPLOYMENT_FILE), { recursive: true });
  writeFileSync(DEPLOYMENT_FILE, JSON.stringify(deployment, null, 2) + "\n");
  console.log(JSON.stringify(deployment, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
