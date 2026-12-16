import {
  BASE_FEE,
  Contract,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import type { RelayerInfo } from "@kikko/sdk";
import { toStroops } from "@kikko/sdk";
import { displayAmount, errorMessage, normalizeAmount, sleep } from "./format";
import { signWithWallet } from "./wallet";

export interface MoveItem {
  /** Token contract id (C...). */
  token: string;
  /** Amount in stroops, must be > 0. */
  amount: bigint;
}

export type ParsedMoveAmount = { value: bigint; error: string | null };

/** Empty means "move none of it". Never more than what can leave the account. */
export function parseMoveAmount(input: string, max: bigint, symbol: string): ParsedMoveAmount {
  if (!input.trim()) return { value: 0n, error: null };
  try {
    const v = BigInt(toStroops(normalizeAmount(input)));
    if (v < 0n) return { value: 0n, error: "Amount cannot be negative" };
    if (v > max) return { value: 0n, error: `More than you can move (${displayAmount(max)} ${symbol})` };
    return { value: v, error: null };
  } catch (e) {
    return { value: 0n, error: errorMessage(e) };
  }
}

/** Signs a transaction envelope (base64 XDR) and returns the signed envelope XDR. */
export type SignFn = (txXdr: string) => Promise<string>;

export type MoveStage = "prepare" | "sign" | "submit" | "confirm";

export const stageLabel: Record<MoveStage, string> = {
  prepare: "Preparing the transaction…",
  sign: "Waiting for your wallet to sign…",
  submit: "Sending to Stellar…",
  confirm: "Confirming on Stellar…",
};

/**
 * Moves tokens from a classic account into a Kikko vault with the factory's
 * `migrate` function, in ONE transaction signed by the classic wallet.
 * The classic account is the transaction source, so it pays the (tiny) fee.
 */
export async function moveFunds(opts: {
  info: RelayerInfo;
  from: string;
  to: string;
  items: MoveItem[];
  onStage?: (s: MoveStage) => void;
  /** Signs a transaction envelope (base64 XDR) and returns the signed envelope. Defaults to the wallets kit. */
  sign?: SignFn;
}): Promise<{ hash: string }> {
  const { info, from, to, onStage } = opts;
  const sign: SignFn = opts.sign ?? ((x) => signWithWallet(x, from, info.networkPassphrase));
  const items = opts.items.filter((i) => i.amount > 0n);
  if (items.length === 0) throw new Error("Nothing to move");

  onStage?.("prepare");
  const server = new rpc.Server(info.rpcUrl);
  const source = await server.getAccount(from);

  const call = new Contract(info.factory).call(
    "migrate",
    nativeToScVal(from, { type: "address" }),
    nativeToScVal(to, { type: "address" }),
    xdr.ScVal.scvVec(items.map((i) => nativeToScVal(i.token, { type: "address" }))),
    xdr.ScVal.scvVec(items.map((i) => nativeToScVal(i.amount, { type: "i128" }))),
  );

  const tx = new TransactionBuilder(source, {
    fee: BASE_FEE,
    networkPassphrase: info.networkPassphrase,
  })
    .addOperation(call)
    .setTimeout(300)
    .build();

  let prepared;
  try {
    prepared = await server.prepareTransaction(tx);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`The network rejected this transfer while preparing it: ${msg}`);
  }

  onStage?.("sign");
  const signedXdr = await sign(prepared.toXDR());
  const signed = TransactionBuilder.fromXDR(signedXdr, info.networkPassphrase);

  onStage?.("submit");
  const sent = await server.sendTransaction(signed);
  if (sent.status === "ERROR") {
    throw new Error("The network refused the transaction. Check that your account can pay the fee.");
  }
  if (sent.status === "TRY_AGAIN_LATER") {
    throw new Error("The network is busy. Please try again in a moment.");
  }

  onStage?.("confirm");
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    await sleep(1500);
    let res: rpc.Api.GetTransactionResponse;
    try {
      res = await server.getTransaction(sent.hash);
    } catch {
      continue; // transient parse/network error, keep polling
    }
    if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) return { hash: sent.hash };
    if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
      throw new Error("The transaction failed on-chain. Nothing was moved.");
    }
  }
  throw new Error(
    `Still waiting for confirmation. Check the transaction on the explorer: ${sent.hash}`,
  );
}
