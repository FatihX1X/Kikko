// End-to-end check of who can change the vault code, against testnet. It
// deploys a throwaway factory of its own with a short wait, so it needs no
// relayer and touches nothing else: the fee payer cannot change anything, one
// admin key is not enough, two are, the wait cannot be skipped, an announced
// change can be cancelled, and a vault only moves to the exact version its
// owner signed for.
// Build the contracts first (`npm run build:contracts`), then:
//        npm run e2e:release
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Account, Address, hash, Keypair, nativeToScVal, Operation, xdr } from "@stellar/stellar-sdk";
import {
  decodeAuthEntry,
  generateMnemonic,
  keyHash,
  keypairFromMnemonic,
  signAuthEntry,
  SIGNATURE_TTL_LEDGERS,
  toHex,
} from "@kikko/sdk";
import { Chain, invokeContract } from "../relayer/src/stellar.js";
import { ADMIN_KEYS, ADMIN_THRESHOLD, asAdmin, type AdminKey } from "./admin.js";

const chain = new Chain("https://soroban-testnet.stellar.org", "Test SDF Network ; September 2015", 1_000_000_000n);
const DELAY = 40;
const payer = Keypair.random();
const bytes = (b: Uint8Array) => xdr.ScVal.scvBytes(Buffer.from(b));
const view = <T>(contract: string, fn: string, args: xdr.ScVal[] = []) => chain.view<T>(payer.publicKey(), invokeContract(contract, fn, args));
const codeChange = (wasmHash: Uint8Array) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("AccountWasm"), bytes(wasmHash)]);

function step(msg: string) {
  console.log(`\n▶ ${msg}`);
}

function check(ok: boolean, msg: string) {
  if (!ok) throw new Error(`FAILED: ${msg}`);
  console.log(`  ✓ ${msg}`);
}

/** Passes when `run` fails with `reason` in its error, so an unrelated failure does not count. */
async function refused(run: () => Promise<unknown>, reason: RegExp, msg: string) {
  let error: unknown;
  try {
    await run();
  } catch (e) {
    error = e;
  }
  const text = error instanceof Error ? `${error.message} ${JSON.stringify(error)}` : String(error);
  if (error && !reason.test(text)) throw new Error(`FAILED: ${msg}, but for another reason: ${text.slice(0, 600)}`);
  check(!!error, msg);
}

async function upload(file: string): Promise<Uint8Array> {
  // The build made here, or the compiled contracts that come with the repository.
  const [built, shipped] = ["target/wasm32v1-none/release", "wasm"].map((dir) => fileURLToPath(new URL(`../contracts/${dir}/${file}`, import.meta.url)));
  const wasm = readFileSync(existsSync(built) ? built : shipped);
  await chain.submit(Operation.uploadContractWasm({ wasm }), payer);
  return Uint8Array.from(hash(wasm));
}

const codeOf = (contract: string) => chain.contractWasmHash(contract);

async function main() {
  step("Deploy a throwaway factory");
  const funded = await fetch(`https://friendbot.stellar.org/?addr=${payer.publicKey()}`);
  if (!funded.ok) throw new Error(`friendbot: ${funded.status}`);
  const [account, treasury, factoryWasm] = [
    await upload("pq_account.wasm"),
    await upload("pq_treasury.wasm"),
    await upload("pq_factory.wasm"),
  ];
  const keys: AdminKey[] = Array.from({ length: ADMIN_KEYS }, (_, i) => {
    const keypair = keypairFromMnemonic(generateMnemonic());
    return { n: i + 1, id: toHex(keyHash(keypair.publicKey)), keypair };
  });
  const created = await chain.submit(
    Operation.createCustomContract({
      address: Address.fromString(payer.publicKey()),
      wasmHash: factoryWasm,
      salt: Buffer.from(Keypair.random().rawPublicKey()),
      constructorArgs: [
        bytes(account),
        bytes(treasury),
        xdr.ScVal.scvVec(keys.map((k) => bytes(k.keypair.publicKey))),
        xdr.ScVal.scvU32(ADMIN_THRESHOLD),
        nativeToScVal(BigInt(DELAY), { type: "u64" }),
      ],
    }),
    payer,
  );
  const factory = String(created.returnValue);
  const admin = await view<string>(factory, "admin");
  console.log(`  factory ${factory}`);
  check(admin.startsWith("C") && (await view<number>(admin, "threshold")) === 2, "its admin is a 2-of-3 ML-DSA-65 multisig, not the account that deployed it");

  step("Make a vault");
  const owner = keypairFromMnemonic(generateMnemonic());
  const vault = String((await chain.submit(chain.invokeOp(invokeContract(factory, "deploy", [bytes(owner.publicKey)])), payer)).returnValue);
  const before = await codeOf(vault);
  check(before === toHex(account), "it runs the first version");

  // Any other uploaded code stands in for a new version; this vault is thrown away.
  const next = treasury;
  const propose = (signers: AdminKey[]) => asAdmin(chain, payer, admin, signers, factory, "propose_change", [codeChange(next)]);
  const finish = () => chain.submit(chain.invokeOp(invokeContract(factory, "finish_change", [])), payer);
  const upgrade = async (wasmHash: Uint8Array) => {
    const func = invokeContract(vault, "upgrade", [bytes(wasmHash)]);
    const sim = await chain.simulateLive(chain.build(new Account(payer.publicKey(), "0"), chain.invokeOp(func)));
    const validUntil = sim.latestLedger + SIGNATURE_TTL_LEDGERS;
    const signed = await Promise.all((sim.result?.auth ?? []).map((e) => signAuthEntry(e, owner.secretKey, validUntil, chain.networkPassphrase)));
    return chain.submit(chain.invokeOp(func, signed), payer);
  };

  step("Announce new code");
  await refused(
    () => chain.submit(chain.invokeOp(invokeContract(factory, "propose_change", [codeChange(next)])), payer),
    // Stellar runs it without the admin's approval, and it fails there.
    /auth|failed on-chain/i,
    "the account that pays the fees cannot",
  );
  check((await view(factory, "pending_change")) == null, "and nothing was announced");
  await refused(() => propose(keys.slice(0, 1)), /auth|approv|signature/i, "one admin key cannot");
  await refused(() => upgrade(next), /#136|does not offer that version/, "a vault does not take code that is not offered, even when its owner signs");
  await propose(keys.slice(0, 2));
  check((await view(factory, "pending_change")) != null, "two of the three keys can");
  await refused(finish, /#12\b/, "it cannot be finished before its wait is over");
  check(toHex(await view<Uint8Array>(factory, "account_wasm")) === toHex(account), "new vaults still get the first version");

  step("Cancel it, and announce it again with another pair of keys");
  await asAdmin(chain, payer, admin, [keys[0], keys[2]], factory, "cancel_change", []);
  check((await view(factory, "pending_change")) == null, "cancelled");
  await propose([keys[1], keys[2]]);
  const { ready_at } = await view<{ ready_at: bigint }>(factory, "pending_change");
  console.log(`  waiting until ${new Date(Number(ready_at) * 1000).toISOString()}`);
  while (Date.now() / 1000 < Number(ready_at) + 8) await new Promise((r) => setTimeout(r, 1000));
  await finish();
  check(toHex(await view<Uint8Array>(factory, "account_wasm")) === toHex(next), "after the wait anyone can finish it");

  step("Update the vault");
  check((await codeOf(vault)) === before, "nothing changed in the vault by itself");
  await refused(() => upgrade(account), /#136|does not offer that version/, "a signature for another version is refused");
  await upgrade(next);
  check((await codeOf(vault)) === toHex(next), "with the owner's signature for this exact version it moves");

  console.log("\nAll release checks passed.");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
