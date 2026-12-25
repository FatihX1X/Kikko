import {
  Account,
  Operation,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import type { Action } from "./api.js";
import { actionCall, actionSigner, callHostFunction, entryMatchesAction, type ActionContext } from "./actions.js";
import { entrySigner, signAuthEntry, SIGNATURE_TTL_LEDGERS } from "./auth.js";
import type { PqKeypair } from "./keys.js";
import { simulateTransaction } from "./rpc.js";
import { Buffer } from "buffer";

/**
 * Sending without the Kikko service.
 *
 * A vault only needs its owner's ML-DSA signature; who submits the
 * transaction and pays its fee does not matter to it. So when the relayer is
 * gone, any funded Stellar account (a regular wallet, or on testnet one
 * filled by friendbot) can submit the owner's signed action straight to the
 * network and pay the fee itself. This talks only to a Stellar RPC server.
 */

/** Signs a transaction for the account that pays the fee. Takes and returns base64 XDR. */
export type FeePayerSigner = (txXdr: string) => Promise<string>;

export interface DirectOptions {
  rpcUrl: string;
  networkPassphrase: string;
  /** Token, pool and registry ids, as the app pins them. */
  ctx: ActionContext;
  /** The vault owner's key. */
  keypair: PqKeypair;
  /** The classic account (G...) that submits and pays the fee. */
  feePayer: string;
  signTransaction: FeePayerSigner;
  /** Called as it goes, for a progress line. */
  onStage?: (stage: DirectStage) => void;
}

export type DirectStage = "simulate" | "restore" | "sign" | "fee" | "send" | "confirm";

export interface DirectResult {
  hash: string;
  ledger: number;
  /** The call's return value, decoded. */
  returnValue?: unknown;
}

/** Upper bound on the fee this pays for one action, in stroops: 10 XLM. */
export const DIRECT_MAX_FEE = 100_000_000n;
const INCLUSION_FEE = "10000";

function server(rpcUrl: string) {
  return new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith("http://") });
}

function build(source: Account, passphrase: string, op: xdr.Operation): Transaction {
  return new TransactionBuilder(source, { fee: INCLUSION_FEE, networkPassphrase: passphrase })
    .addOperation(op)
    .setTimeout(180)
    .build();
}

async function signed(tx: Transaction, passphrase: string, sign: FeePayerSigner): Promise<Transaction> {
  const out = TransactionBuilder.fromXDR(await sign(tx.toXDR()), passphrase);
  if ("innerTransaction" in out) throw new Error("The wallet returned a different transaction");
  if (Buffer.from(out.hash()).toString("hex") !== Buffer.from(tx.hash()).toString("hex")) {
    throw new Error("The wallet changed the transaction before signing it");
  }
  return out;
}

async function sendAndWait(s: rpc.Server, tx: Transaction): Promise<DirectResult> {
  const sent = await s.sendTransaction(tx);
  if (sent.status === "ERROR") {
    const code = String(sent.errorResult?.result.type ?? "error");
    if (code === "txInsufficientBalance") throw new Error("The fee account does not have enough XLM to pay the fee");
    if (code === "txNoAccount") throw new Error("The fee account does not exist on this network yet. Fund it first");
    throw new Error(`The network refused the transaction (${code})`);
  }
  if (sent.status === "TRY_AGAIN_LATER") throw new Error("The network is busy. Try again in a moment");
  for (let i = 0; i < 90; i++) {
    const r = await s.getTransaction(sent.hash).catch(() => null);
    if (r?.status === rpc.Api.GetTransactionStatus.SUCCESS) {
      return {
        hash: sent.hash,
        ledger: r.ledger,
        returnValue: r.returnValue ? scValToNative(r.returnValue) : undefined,
      };
    }
    if (r?.status === rpc.Api.GetTransactionStatus.FAILED) throw new Error(`Transaction ${sent.hash} failed on the network`);
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error(`Sent, but not confirmed yet. Look up ${sent.hash} in an explorer before trying again`);
}

export const NOT_ENOUGH = "Not enough balance";

/** Why a simulated call failed, in words where the reason is a known one. */
export function simulationError(sim: rpc.Api.SimulateTransactionErrorResponse): Error {
  const first = sim.error.split("\n")[0];
  const code = /Error\(Contract, #(\d+)\)/.exec(sim.error)?.[1];
  if (code === "10") return new Error(NOT_ENOUGH);
  if (code === "13") return new Error("The recipient has no trustline for this asset");
  if (code === "112") return new Error("This goes over the vault's daily limit. Send less, or wait for the limit to reset");
  return new Error(code ? `${first} (contract error ${code})` : first);
}

/**
 * Simulates `op` from the fee payer. Archived vault data (likely after a
 * long time with no relayer keeping it alive) is restored first, paid by the
 * fee payer.
 */
async function simulate(
  s: rpc.Server,
  opts: DirectOptions,
  op: xdr.Operation,
): Promise<{ tx: Transaction; sim: rpc.Api.SimulateTransactionSuccessResponse }> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const tx = build(await s.getAccount(opts.feePayer), opts.networkPassphrase, op);
    const sim = await simulateTransaction(s, tx);
    if (rpc.Api.isSimulationError(sim)) throw simulationError(sim);
    if (!rpc.Api.isSimulationRestore(sim)) return { tx, sim };
    opts.onStage?.("restore");
    const restore = new TransactionBuilder(await s.getAccount(opts.feePayer), {
      fee: (BigInt(sim.restorePreamble.minResourceFee) + 10_000n).toString(),
      networkPassphrase: opts.networkPassphrase,
    })
      .setSorobanData(sim.restorePreamble.transactionData.build())
      .addOperation(Operation.restoreFootprint({}))
      .setTimeout(180)
      .build();
    await sendAndWait(s, await signed(restore, opts.networkPassphrase, opts.signTransaction));
  }
  throw new Error("The vault's data could not be restored. Try again later");
}

/**
 * Runs a vault action without the relayer: simulates it from the fee payer,
 * checks every authorization the network asks for is exactly this action
 * from this vault, signs those with the owner's ML-DSA key, has the fee
 * payer sign and pay, and submits it.
 */
export async function submitDirect(action: Action, opts: DirectOptions): Promise<DirectResult> {
  const s = server(opts.rpcUrl);
  const vault = actionSigner(action);
  const func = callHostFunction(actionCall(action, opts.ctx));

  opts.onStage?.("simulate");
  const first = await simulate(s, opts, Operation.invokeHostFunction({ func, auth: [] }));
  const entries = first.sim.result?.auth ?? [];
  if (entries.length === 0) throw new Error("This action needs no signature from the vault");
  // Never sign anything but this action, once, and never a source-account entry.
  if (entries.length > 1 || entrySigner(entries[0]) !== vault || !entryMatchesAction(entries[0], action, opts.ctx)) {
    throw new Error("The network asked for an approval this action does not need. Nothing was signed");
  }

  opts.onStage?.("sign");
  const validUntil = first.sim.latestLedger + SIGNATURE_TTL_LEDGERS;
  const auth = await Promise.all(
    entries.map((e) => signAuthEntry(e, opts.keypair.secretKey, validUntil, opts.networkPassphrase)),
  );

  // Simulated again with the signatures, so the fee covers checking them.
  const { tx, sim } = await simulate(s, opts, Operation.invokeHostFunction({ func, auth }));
  const fee = BigInt(sim.minResourceFee);
  const withMargin = fee + fee / 5n;
  if (withMargin > DIRECT_MAX_FEE) throw new Error("This would cost more than 10 XLM in fees. Nothing was sent");
  sim.transactionData.setResourceFee(withMargin);
  const prepared = rpc.assembleTransaction(tx, { ...sim, minResourceFee: withMargin.toString() }).build();

  opts.onStage?.("fee");
  const ready = await signed(prepared, opts.networkPassphrase, opts.signTransaction);
  opts.onStage?.("send");
  const res = await sendAndWait(s, ready);
  opts.onStage?.("confirm");
  return res;
}

/** The fee, in stroops, the fee payer would pay for `action` right now (a quote; nothing is signed or sent). */
export async function estimateDirectFee(action: Action, opts: Omit<DirectOptions, "keypair" | "signTransaction">): Promise<bigint> {
  const s = server(opts.rpcUrl);
  const func = callHostFunction(actionCall(action, opts.ctx));
  const tx = build(await s.getAccount(opts.feePayer), opts.networkPassphrase, Operation.invokeHostFunction({ func, auth: [] }));
  const sim = await simulateTransaction(s, tx);
  if (rpc.Api.isSimulationError(sim)) throw simulationError(sim);
  // Checking the ML-DSA signature is not in this first simulation: allow for it.
  return BigInt(rpc.Api.isSimulationRestore(sim) ? sim.restorePreamble.minResourceFee : sim.minResourceFee) * 3n + 10_000n;
}
