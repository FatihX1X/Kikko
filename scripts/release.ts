// Releases new vault code, and manages who may do that.
//
//   npm run release -- status           who decides, what is waiting
//   npm run release -- propose          upload contracts/target's vault code and announce it
//   npm run release -- finish           make the announced change once its wait is over
//   npm run release -- cancel           withdraw the announced change
//   npm run release -- replace-key 2    give the admin a new key 2, approved by the current ones
//   npm run release -- handover C…      announce another multisig as the admin
//
// Every change is approved by two of the three ML-DSA-65 admin keys (see
// scripts/admin.ts). The relayer key only pays the network fee. New vaults
// get announced code after the wait; existing vaults move to it only when
// their owner signs for that exact version. Build it first:
// `npm run build:contracts`.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { hash, nativeToScVal, Operation, xdr } from "@stellar/stellar-sdk";
import { DEPLOYMENT_FILE, loadRelayerKey, type Deployment } from "../relayer/src/config.js";
import { KEEP_ALIVE_LEDGERS } from "../relayer/src/relayer.js";
import { Chain, invokeContract } from "../relayer/src/stellar.js";
import { ADMIN_THRESHOLD, asAdmin, createNextKey, KEY_DIR, loadAdminKeys, useNextKey } from "./admin.js";

const WASM = fileURLToPath(new URL("../contracts/target/wasm32v1-none/release/pq_account.wasm", import.meta.url));

const bytes = (b: Uint8Array) => xdr.ScVal.scvBytes(Buffer.from(b));
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const change = (kind: "AccountWasm" | "Admin", value: xdr.ScVal) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(kind), value]);

async function main() {
  const [command = "status", arg] = process.argv.slice(2);
  const d = JSON.parse(readFileSync(DEPLOYMENT_FILE, "utf8")) as Deployment;
  // Uploading wasm costs more than a sponsored action: allow up to 100 XLM here.
  const chain = new Chain(d.rpcUrl, d.networkPassphrase, 1_000_000_000n);
  const payer = loadRelayerKey();
  const view = <T>(contract: string, fn: string) => chain.view<T>(payer.publicKey(), invokeContract(contract, fn, []));
  const save = (next: Partial<Deployment>) => {
    const { nextAccountWasmHash: _, ...rest } = d;
    writeFileSync(DEPLOYMENT_FILE, JSON.stringify({ ...rest, ...next }, null, 2) + "\n");
  };

  const admin = await view<string>(d.factory, "admin");
  const signerIds = (await view<Uint8Array[]>(admin, "signers")).map(hex);
  const approve = async (contract: string, fn: string, args: xdr.ScVal[]) => {
    const keys = loadAdminKeys().filter((k) => signerIds.includes(k.id)).slice(0, ADMIN_THRESHOLD);
    if (keys.length < ADMIN_THRESHOLD) throw new Error(`Needs ${ADMIN_THRESHOLD} admin keys in ${KEY_DIR}, found ${keys.length}`);
    console.log(`approving with keys ${keys.map((k) => k.n).join(" and ")}`);
    return asAdmin(chain, payer, admin, keys, contract, fn, args);
  };

  switch (command) {
    case "status":
      break;
    case "propose": {
      const wasm = readFileSync(WASM);
      const wasmHash = hash(wasm);
      if (hex(await view<Uint8Array>(d.factory, "account_wasm")) === hex(wasmHash)) {
        console.log("the factory already hands out this vault code");
        break;
      }
      console.log(`uploading pq_account.wasm (${wasm.length} bytes)`);
      await chain.submit(Operation.uploadContractWasm({ wasm }), payer);
      // New code starts with a short life; the relayer keeps it alive once it is in use.
      await chain.extendTtl(
        [xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHash) }))],
        KEEP_ALIVE_LEDGERS,
        payer,
      );
      await approve(d.factory, "propose_change", [change("AccountWasm", bytes(wasmHash))]);
      // Wallets built from now on know both versions.
      save({ nextAccountWasmHash: hex(wasmHash) });
      break;
    }
    case "handover":
      if (!arg) throw new Error("Name the multisig (C…) that takes over");
      await approve(d.factory, "propose_change", [change("Admin", nativeToScVal(arg, { type: "address" }))]);
      break;
    case "cancel":
      await approve(d.factory, "cancel_change", []);
      save({});
      break;
    case "finish":
      await chain.submit(chain.invokeOp(invokeContract(d.factory, "finish_change", [])), payer);
      save({
        accountWasmHash: hex(await view<Uint8Array>(d.factory, "account_wasm")),
        admin: await view<string>(d.factory, "admin"),
      });
      break;
    case "replace-key": {
      const old = loadAdminKeys().find((k) => k.n === Number(arg));
      if (!old || !signerIds.includes(old.id)) throw new Error("Name the number of an admin key in use (1, 2 or 3)");
      const next = createNextKey(old.n);
      await approve(admin, "replace_signer", [bytes(Buffer.from(old.id, "hex")), bytes(next.keypair.publicKey)]);
      useNextKey(old.n);
      console.log(`key ${old.n} is replaced; the old file is kept next to it`);
      break;
    }
    default:
      throw new Error(`Unknown command "${command}"`);
  }

  const now = await view<string>(d.factory, "admin");
  const [threshold, signers, delay, wasm, pending] = await Promise.all([
    view<number>(now, "threshold"),
    view<Uint8Array[]>(now, "signers"),
    view<bigint>(d.factory, "delay"),
    view<Uint8Array>(d.factory, "account_wasm"),
    view<{ change: [string, Uint8Array | string]; ready_at: bigint } | undefined>(d.factory, "pending_change"),
  ]);
  console.log(`factory     ${d.factory}`);
  console.log(`admin       ${now} (${threshold} of ${signers.length} ML-DSA-65 keys)`);
  console.log(`vault code  ${hex(wasm)}`);
  console.log(`a change waits ${Number(delay) / 3600} hours`);
  if (pending) {
    const [kind, value] = pending.change;
    const what = kind === "Admin" ? `admin ${String(value)}` : `vault code ${hex(value as Uint8Array)}`;
    console.log(`waiting     ${what}, from ${new Date(Number(pending.ready_at) * 1000).toISOString()}`);
  } else {
    console.log("waiting     nothing");
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
