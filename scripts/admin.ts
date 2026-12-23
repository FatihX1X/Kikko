// The factory's admin keys and the calls they approve.
//
// The admin is a Kikko multisig: ADMIN_THRESHOLD of ADMIN_KEYS ML-DSA-65 keys
// must approve. Each key is a 24-word phrase in its own file in .keys/ (or
// the folder in KIKKO_ADMIN_KEYS), which git ignores. No server needs them:
// keep each file in a different place and bring two together for a release.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Account, type Keypair, type xdr } from "@stellar/stellar-sdk";
import {
  applyTreasuryApprovals,
  decodeAuthEntry,
  entrySigner,
  generateMnemonic,
  keyHash,
  keypairFromMnemonic,
  signTreasuryApproval,
  SIGNATURE_TTL_LEDGERS,
  toHex,
  type PqKeypair,
} from "@kikko/sdk";
import { invokeContract, type Chain } from "../relayer/src/stellar.js";

export const ADMIN_KEYS = 3;
export const ADMIN_THRESHOLD = 2;

export const KEY_DIR = process.env.KIKKO_ADMIN_KEYS ?? fileURLToPath(new URL("../.keys", import.meta.url));
const keyFile = (n: number, suffix = "") => join(KEY_DIR, `admin-${n}${suffix}.txt`);

export interface AdminKey {
  n: number;
  /** Hex sha256 of the public key: its signer id in the multisig. */
  id: string;
  keypair: PqKeypair;
}

function readKey(n: number, suffix = ""): AdminKey {
  const words = readFileSync(keyFile(n, suffix), "utf8")
    .split(/\r?\n/)
    .filter((l) => l && !l.startsWith("#"))
    .join(" ");
  const keypair = keypairFromMnemonic(words);
  return { n, id: toHex(keyHash(keypair.publicKey)), keypair };
}

function writeKey(n: number, suffix = ""): AdminKey {
  mkdirSync(KEY_DIR, { recursive: true });
  // wx: never overwrites a key that is already there.
  writeFileSync(keyFile(n, suffix), `# Kikko release admin, key ${n} of ${ADMIN_KEYS}. Keep it away from the others.\n${generateMnemonic()}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  return readKey(n, suffix);
}

/** The admin keys on this computer. */
export function loadAdminKeys(): AdminKey[] {
  return Array.from({ length: ADMIN_KEYS }, (_, i) => i + 1)
    .filter((n) => existsSync(keyFile(n)))
    .map((n) => readKey(n));
}

/** Every admin key, for a new factory; makes the ones that do not exist yet. */
export function createAdminKeys(): AdminKey[] {
  return Array.from({ length: ADMIN_KEYS }, (_, i) => i + 1).map((n) => (existsSync(keyFile(n)) ? readKey(n) : writeKey(n)));
}

/** Writes a key to take over from key `n`; `useNextKey` puts it in place once the multisig has it. */
export function createNextKey(n: number): AdminKey {
  return existsSync(keyFile(n, ".next")) ? readKey(n, ".next") : writeKey(n, ".next");
}

export function useNextKey(n: number) {
  renameSync(keyFile(n), keyFile(n, `.old-${Date.now()}`));
  renameSync(keyFile(n, ".next"), keyFile(n));
}

/**
 * Runs `fn` on `contract` with the approvals of `keys` for the admin
 * multisig. `payer` only pays the network fee.
 */
export async function asAdmin(
  chain: Chain,
  payer: Keypair,
  admin: string,
  keys: AdminKey[],
  contract: string,
  fn: string,
  args: xdr.ScVal[],
) {
  const func = invokeContract(contract, fn, args);
  const sim = await chain.simulateLive(chain.build(new Account(payer.publicKey(), "0"), chain.invokeOp(func)));
  const entries = (sim.result?.auth ?? []).map((e) => e.toXDR("base64") as string);
  if (entries.length !== 1 || entrySigner(decodeAuthEntry(entries[0])) !== admin) {
    throw new Error("The network asked for approvals this call should not need. Nothing was signed");
  }
  const validUntil = sim.latestLedger + SIGNATURE_TTL_LEDGERS;
  const approvals = keys.map((k) => signTreasuryApproval(entries, validUntil, chain.networkPassphrase, k.keypair));
  const signed = await applyTreasuryApprovals(entries, validUntil, chain.networkPassphrase, approvals);
  return chain.submit(chain.invokeOp(func, signed.map(decodeAuthEntry)), payer);
}
