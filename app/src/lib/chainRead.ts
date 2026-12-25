import {
  Account,
  BASE_FEE,
  Contract,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  type xdr,
} from "@stellar/stellar-sdk";
import { keyHash, simulateTransaction, toHex } from "@kikko/sdk";
import type { VaultLimit } from "./legacy";
import { PINNED } from "./config";
import { sleep } from "./format";
import { TOKEN_SYMBOLS, type AccountResponse, type RelayerInfo, type TokenSymbol } from "@kikko/sdk";

/**
 * Reads a token balance straight from the Stellar RPC by simulating the token
 * contract's `balance`. No relayer needed. Any existing G address works as the
 * simulation source; the relayer's own address is always known from `info`.
 * Returns stroops.
 */
export async function readTokenBalance(
  info: RelayerInfo,
  tokenContract: string,
  holder: string,
): Promise<bigint> {
  const server = new rpc.Server(info.rpcUrl);
  const tx = new TransactionBuilder(new Account(info.relayer, "0"), {
    fee: BASE_FEE,
    networkPassphrase: info.networkPassphrase,
  })
    .addOperation(new Contract(tokenContract).call("balance", nativeToScVal(holder, { type: "address" })))
    .setTimeout(30)
    .build();
  const sim = await simulateTransaction(server, tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`Could not read the balance: ${sim.error}`);
  const retval = sim.result?.retval;
  if (!retval) throw new Error("Could not read the balance");
  return BigInt(scValToNative(retval) as bigint | number | string);
}

/** Same shape as the relayer's /account reply, but read directly from the network. */
export async function readBalancesDirect(info: RelayerInfo, address: string): Promise<AccountResponse> {
  const symbols = TOKEN_SYMBOLS.filter((s) => !!info.tokens[s]);
  const values = await Promise.all(symbols.map((s) => readTokenBalance(info, info.tokens[s], address)));
  const balances = Object.fromEntries(TOKEN_SYMBOLS.map((s) => [s, "0"])) as Record<TokenSymbol, string>;
  symbols.forEach((s, i) => (balances[s] = values[i].toString()));
  // Whether the address is really a Kikko vault cannot be checked without the relayer.
  return { address, isKikko: true, balances };
}

/** The chain settings a read-only simulation needs. `relayer` is only used as the simulation's source account. */
export type ChainTarget = Pick<RelayerInfo, "rpcUrl" | "networkPassphrase" | "relayer">;

/** Simulates a read-only contract call and returns the decoded value. */
export async function readContract(
  info: ChainTarget,
  contract: string,
  fn: string,
  ...args: xdr.ScVal[]
): Promise<unknown> {
  const server = new rpc.Server(info.rpcUrl);
  const tx = new TransactionBuilder(new Account(info.relayer, "0"), {
    fee: BASE_FEE,
    networkPassphrase: info.networkPassphrase,
  })
    .addOperation(new Contract(contract).call(fn, ...args))
    .setTimeout(30)
    .build();
  const sim = await simulateTransaction(server, tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`Could not read ${fn}: ${sim.error}`);
  const retval = sim.result?.retval;
  if (!retval) throw new Error(`Could not read ${fn}`);
  return scValToNative(retval);
}

/**
 * The hash of the vault code the factory offers, read from the network.
 * Throws unless this app was built knowing that code, so neither a new vault
 * nor an update is ever signed for code Kikko did not ship with the app.
 */
export async function offeredVaultCode(info: RelayerInfo): Promise<string> {
  const code = await readContract(info, info.factory, "account_wasm");
  const hash = code instanceof Uint8Array ? toHex(code) : "";
  if (!PINNED.vaultCode.includes(hash)) {
    throw new Error("Kikko's vault code on Stellar is not the version this page knows. Reload the page and try again. Nothing was signed.");
  }
  return hash;
}

/**
 * Throws unless signing `upgradeLegacyVault` for `vault` installs exactly the
 * code this app was built with: the old signature does not name the version.
 */
export async function checkLegacyCode(info: RelayerInfo, vault: string): Promise<void> {
  const factory = String(await readContract(info, vault, "factory"));
  if (PINNED.legacyVaultCode && PINNED.legacyFactories.includes(factory)) {
    const code = await readContract(info, factory, "account_wasm");
    if (code instanceof Uint8Array && toHex(code) === PINNED.legacyVaultCode) return;
  }
  throw new Error("Your earlier vault cannot get past its daily limit yet. Reload the page and try again. Nothing was signed.");
}

/** Whether transfers from an earlier vault to `to` are free of its daily limit's count. */
export async function movesFreely(info: RelayerInfo, vault: string, to: string): Promise<boolean> {
  try {
    return (await readContract(info, vault, "successor")) === to;
  } catch (e) {
    // Older code does not have the function; anything else is a failed read.
    if (e instanceof Error && e.message.startsWith("Could not read")) return false;
    throw e;
  }
}

/** A vault's daily limit (none: no limits), read straight from the network. */
export async function readLimit(info: RelayerInfo, vault: string): Promise<VaultLimit> {
  let g: { limits: { token: string; amount: bigint }[]; delay: bigint };
  try {
    g = (await readContract(info, vault, "guard")) as typeof g;
  } catch (e) {
    // The first vaults had no such thing.
    if (e instanceof Error && e.message.startsWith("Could not read")) return { limits: [], delay: 0, changing: false };
    throw e;
  }
  const limits = g.limits.map((l) => {
    const token = TOKEN_SYMBOLS.find((t) => info.tokens[t] === String(l.token));
    if (!token) throw new Error("Your earlier vault limits a token this app does not know");
    return { token, amount: BigInt(l.amount).toString() };
  });
  const changing = limits.length > 0 && !!(await readContract(info, vault, "guard_change"));
  return { limits, delay: Number(g.delay), changing };
}

/** Whether `address` is a vault of the factory this app uses. */
export async function isCurrentVault(info: RelayerInfo, address: string): Promise<boolean> {
  return (await readContract(info, info.factory, "is_account", nativeToScVal(address, { type: "address" }))) === true;
}

/**
 * Checks straight on the network (not through the relayer) that `address` is a
 * Kikko vault from our factory and that its owner key is `publicKey`.
 * Throws a readable error when it is not.
 */
export async function verifyVaultOnChain(
  info: RelayerInfo,
  address: string,
  publicKey: Uint8Array,
): Promise<void> {
  // A vault deployed a moment ago can take a ledger to show up: retry failed reads a few times.
  const read = async (contract: string, fn: string, ...args: xdr.ScVal[]) => {
    let last: unknown;
    for (let i = 0; i < 4; i++) {
      try {
        return await readContract(info, contract, fn, ...args);
      } catch (e) {
        last = e;
        await sleep(1500);
      }
    }
    throw last instanceof Error ? last : new Error("Could not check the vault on Stellar");
  };
  const isAccount = await read(info.factory, "is_account", nativeToScVal(address, { type: "address" }));
  if (isAccount !== true) throw new Error("This address is not a Kikko vault. Nothing was saved.");
  const onChain = await read(address, "public_key");
  if (!(onChain instanceof Uint8Array) || onChain.length !== publicKey.length) {
    throw new Error("The vault returned an unexpected key. Nothing was saved.");
  }
  if (toHex(keyHash(onChain)) !== toHex(keyHash(publicKey))) {
    throw new Error("This vault is not controlled by your recovery phrase. Nothing was saved.");
  }
}

/** A treasury's rule and signers (hex ids), as its contract has them. */
export interface TreasuryRule {
  threshold: number;
  signers: string[];
}

/**
 * Reads a treasury's rule straight from the network and throws unless it is a
 * Kikko treasury from our factory. With `expected`, its signers and rule must
 * be exactly those: money sent to any other treasury would be someone else's.
 */
export async function verifyTreasuryOnChain(info: ChainTarget & Pick<RelayerInfo, "factory">, address: string, expected?: TreasuryRule): Promise<TreasuryRule> {
  // A treasury made a moment ago can take a ledger to show up.
  const read = async <T,>(fn: () => Promise<T>): Promise<T> => {
    for (let i = 0; ; i++) {
      try {
        return await fn();
      } catch (e) {
        if (i >= 3) throw e;
        await sleep(1500);
      }
    }
  };
  let known = false;
  for (let i = 0; i < 4 && !known; i++) {
    if (i > 0) await sleep(1500);
    known = (await read(() => readContract(info, info.factory, "is_treasury", nativeToScVal(address, { type: "address" })))) === true;
  }
  if (!known) throw new Error("This address is not a Kikko treasury. Do not send anything to it.");
  const [threshold, ids] = await Promise.all([
    read(() => readContract(info, address, "threshold")),
    read(() => readContract(info, address, "signers")),
  ]);
  if (!Array.isArray(ids)) throw new Error("The treasury sent an unexpected reply");
  const rule = { threshold: Number(threshold), signers: ids.map((s) => toHex(new Uint8Array(s as Uint8Array))) };
  if (expected && !sameRule(rule, expected)) {
    throw new Error("The treasury that was made does not have the signers you asked for. Do not send anything to it.");
  }
  return rule;
}

/** The same threshold and the same signers, in any order. */
export function sameRule(a: TreasuryRule, b: TreasuryRule): boolean {
  const set = new Set(b.signers.map((s) => s.toLowerCase()));
  return a.threshold === b.threshold && a.signers.length === b.signers.length && a.signers.every((s) => set.has(s.toLowerCase()));
}

/** Hex sha256 of the vault's current owner key, read directly from the network. */
export async function readOnChainKeyHash(info: RelayerInfo, address: string): Promise<string> {
  const onChain = await readContract(info, address, "public_key");
  if (!(onChain instanceof Uint8Array)) throw new Error("Could not read the vault key");
  return toHex(keyHash(onChain));
}
