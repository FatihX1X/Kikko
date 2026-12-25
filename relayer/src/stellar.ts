import { createHash } from "node:crypto";
import {
  Account,
  Address,
  Contract,
  Keypair,
  Operation,
  rpc,
  scValToNative,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";

// Upper bound on what the relayer pays for one transaction: 3 XLM. A Kikko
// send costs about 0.002 XLM; creating a treasury, the most expensive action,
// costs about 1.1 XLM on testnet. The cap only stops abuse.
export const MAX_FEE_STROOPS = 30_000_000n;
const RPC_TIMEOUT_MS = 30_000;
const DROP_GRACE_SECONDS = 4;
// Inclusion fee per attempt; raised when the network is congested.
const INCLUSION_FEES = ["1000", "10000", "100000", "100000"];
const MAX_RESTORES = 2;
const NETWORK_BUSY = "Stellar network is busy, try again in a moment";

/** An error worth retrying with a fresh sequence number or after a pause. */
export class RetryableError extends Error {}

/** The network refused the action itself (bad balance, wrong signature...). */
export class RejectedError extends Error {}

export type Restorer = (sim: rpc.Api.SimulateTransactionRestoreResponse) => Promise<void>;

export function invokeContract(contract: string, fn: string, args: xdr.ScVal[]): xdr.HostFunction {
  return xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: new Address(contract).toScAddress(),
      functionName: fn,
      args,
    }),
  );
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface SendResult {
  hash: string;
  ledger: number;
  returnValue?: unknown;
  /** Sent but not confirmed in time; it may still land. */
  pending?: boolean;
}

export class Chain {
  readonly server: rpc.Server;

  constructor(
    readonly rpcUrl: string,
    readonly networkPassphrase: string,
    /** Most this client pays for one transaction. Deploy tooling raises it to upload wasm. */
    readonly maxFee: bigint = MAX_FEE_STROOPS,
  ) {
    this.server = new rpc.Server(rpcUrl, {
      allowHttp: rpcUrl.startsWith("http://"),
      timeout: RPC_TIMEOUT_MS,
    });
  }

  build(source: Account, op: xdr.Operation, fee = INCLUSION_FEES[0]): Transaction {
    return new TransactionBuilder(source, { fee, networkPassphrase: this.networkPassphrase })
      .addOperation(op)
      .setTimeout(120)
      .build();
  }

  invokeOp(func: xdr.HostFunction, auth: xdr.SorobanAuthorizationEntry[] = []) {
    return Operation.invokeHostFunction({ func, auth });
  }

  async simulate(tx: Transaction) {
    for (let attempt = 0; ; attempt++) {
      let sim: rpc.Api.SimulateTransactionResponse;
      try {
        sim = await this.server.simulateTransaction(tx);
      } catch (e) {
        throw rpcError(e);
      }
      if (!rpc.Api.isSimulationError(sim)) return sim as rpc.Api.SimulateTransactionSuccessResponse;
      // A crowded RPC answers like this too: it says nothing about the transaction.
      if (!/queue full/i.test(sim.error)) throw new RejectedError(simulationMessage(sim.error, sim.events));
      if (attempt >= 3) throw new RetryableError(NETWORK_BUSY);
      await sleep(400 * 2 ** attempt);
    }
  }

  /**
   * Simulates; if ledger entries the call needs were archived, has `restore`
   * bring them back and simulates again.
   */
  async simulateLive(tx: Transaction, restore?: Restorer) {
    for (let i = 0; ; i++) {
      const sim = await this.simulate(tx);
      if (!rpc.Api.isSimulationRestore(sim)) return sim;
      if (!restore || i >= MAX_RESTORES) throw new RetryableError("Contract data is being restored, try again shortly");
      await restore(sim);
    }
  }

  /** Read-only call: simulates and returns the decoded return value. */
  async view<T = unknown>(sourcePublicKey: string, func: xdr.HostFunction, restore?: Restorer): Promise<T> {
    const tx = this.build(new Account(sourcePublicKey, "0"), this.invokeOp(func));
    const sim = await this.simulateLive(tx, restore);
    if (!sim.result) throw new Error("Simulation returned no result");
    return scValToNative(sim.result.retval) as T;
  }

  async getAccount(publicKey: string): Promise<Account> {
    try {
      return await this.server.getAccount(publicKey);
    } catch (e) {
      throw rpcError(e);
    }
  }

  /** True if the classic account exists, false if not, throws if the RPC is unreachable. */
  async accountExists(publicKey: string): Promise<boolean> {
    try {
      await this.server.getAccount(publicKey);
      return true;
    } catch (e) {
      if (/not found|404/i.test(String((e as Error)?.message ?? e))) return false;
      throw rpcError(e);
    }
  }

  /**
   * Builds `op` from `signer`'s account, simulates it (restoring archived
   * entries if needed), checks the fee cap, signs, submits and waits.
   * Sequence-number clashes and busy-network answers are retried. A retry
   * reuses the same signed authorization, whose nonce can only be spent once,
   * so a retry can never execute the action twice.
   */
  async submit(op: xdr.Operation, signer: Keypair, maxFee = this.maxFee): Promise<SendResult> {
    const restore: Restorer = (sim) => this.restore(sim, signer);
    for (let attempt = 0; ; attempt++) {
      try {
        const fee = INCLUSION_FEES[Math.min(attempt, INCLUSION_FEES.length - 1)];
        const tx = this.build(await this.getAccount(signer.publicKey()), op, fee);
        const sim = withFeeMargin(await this.simulateLive(tx, restore));
        if (BigInt(sim.minResourceFee) > maxFee) {
          throw new RejectedError("Transaction is too expensive to sponsor");
        }
        const prepared = rpc.assembleTransaction(tx, sim).build();
        prepared.sign(signer);
        return await this.send(prepared);
      } catch (e) {
        if (!(e instanceof RetryableError) || attempt >= 3) throw e;
        await sleep(1000 * (attempt + 1));
      }
    }
  }

  /** Brings archived entries back so the transaction that needed them can run. */
  async restore(sim: rpc.Api.SimulateTransactionRestoreResponse, signer: Keypair) {
    const resourceFee = BigInt(sim.restorePreamble.minResourceFee);
    if (resourceFee > this.maxFee) throw new RejectedError("Restoring this data is too expensive");
    const source = await this.getAccount(signer.publicKey());
    const tx = new TransactionBuilder(source, {
      fee: (resourceFee + 1000n).toString(),
      networkPassphrase: this.networkPassphrase,
    })
      .setSorobanData(sim.restorePreamble.transactionData.build())
      .addOperation(Operation.restoreFootprint({}))
      .setTimeout(120)
      .build();
    tx.sign(signer);
    console.log(`[chain] restoring archived entries (payer ${signer.publicKey()})`);
    const res = await this.send(tx);
    if (res.pending) throw new RetryableError("Restoring contract data, try again shortly");
  }

  /**
   * Keeps ledger entries alive for at least `ledgers` more ledgers. `maxFee`
   * overrides this client's cap: the operator's own upkeep may cost more
   * than one sponsored user action.
   */
  async extendTtl(keys: xdr.LedgerKey[], ledgers: number, signer: Keypair, maxFee = this.maxFee) {
    const source = await this.getAccount(signer.publicKey());
    const tx = new TransactionBuilder(source, { fee: INCLUSION_FEES[0], networkPassphrase: this.networkPassphrase })
      .setSorobanData(new SorobanDataBuilder().setReadOnly(keys).build())
      .addOperation(Operation.extendFootprintTtl({ extendTo: ledgers }))
      .setTimeout(120)
      .build();
    const sim = await this.simulate(tx);
    if (BigInt(sim.minResourceFee) > maxFee) throw new RejectedError("TTL extension too expensive");
    const prepared = rpc.assembleTransaction(tx, sim).build();
    prepared.sign(signer);
    return this.send(prepared);
  }

  /** Hex hash of the wasm a contract runs now. */
  async contractWasmHash(contractId: string): Promise<string> {
    const res = await this.server.getLedgerEntries(new Contract(contractId).getFootprint());
    const entry = res.entries[0];
    if (!entry) throw new Error("Contract not found");
    // The instance entry's value is the contract instance, whose executable
    // names the wasm. Newer XDR objects expose fields, older ones getters.
    const get = (o: unknown, name: string): unknown => {
      const v = (o as Record<string, unknown>)[name];
      return typeof v === "function" ? (v as () => unknown).call(o) : v;
    };
    let data: unknown = entry.val;
    if (typeof (data as { contractData?: unknown }).contractData === "function") data = get(data, "contractData");
    else data = get(data, "value");
    const instance = get(get(data, "val"), typeof get(get(data, "val"), "instance") === "object" ? "instance" : "value");
    let hash = get(get(instance, "executable"), "wasmHash");
    if (hash && !(hash instanceof Uint8Array) && typeof hash === "object" && "value" in hash) hash = get(hash, "value");
    if (!(hash instanceof Uint8Array)) throw new Error("Not a wasm contract");
    return Buffer.from(hash).toString("hex");
  }

  /** Ledger keys of a contract's instance and its wasm code. */
  async contractKeys(contractId: string): Promise<xdr.LedgerKey[]> {
    const wasm = await this.server.getContractWasmByContractId(contractId);
    const hash = createHash("sha256").update(wasm).digest();
    return [
      new Contract(contractId).getFootprint(),
      xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash })),
    ];
  }

  async send(tx: Transaction): Promise<SendResult> {
    const hash = Buffer.from(tx.hash()).toString("hex");
    let sent: rpc.Api.SendTransactionResponse | null = null;
    try {
      sent = await this.server.sendTransaction(tx);
    } catch (e) {
      // The request may or may not have reached the network. Look for the
      // transaction before deciding.
      const found = await this.waitFor(hash, 15);
      if (found) return found;
      throw rpcError(e);
    }
    if (sent.status === "TRY_AGAIN_LATER") throw new RetryableError("Network is busy, try again");
    if (sent.status === "ERROR") {
      const code = sent.errorResult?.result.type ?? "";
      // A stale sequence number means another transaction from the same
      // account got in first; rebuilding with a fresh one is safe. A low fee
      // is retried with a higher one.
      if (code === "txBadSeq" || code === "txInsufficientFee") throw new RetryableError(`Retrying (${code})`);
      if (code === "txNoAccount" || code === "txInsufficientBalance") throw new PayerError(code);
      throw new Error(`Submit failed: ${code || sent.status}`);
    }
    return (await this.waitFor(hash, 90, tx)) ?? { hash, ledger: 0, pending: true };
  }

  /**
   * Polls for a transaction; null if it is not known after `seconds`. Given
   * the transaction, it also notices when the network dropped it: another
   * transaction with the same sequence number got in first (for example from
   * a second relayer instance using the same payer), so this one can never
   * land and is retried with a fresh sequence number.
   */
  private async waitFor(hash: string, seconds: number, tx?: Transaction): Promise<SendResult | null> {
    let passedAt: number | null = null;
    for (let i = 0; i < seconds; i++) {
      let res: rpc.Api.GetTransactionResponse | null = null;
      try {
        res = await this.server.getTransaction(hash);
      } catch {
        // RPC hiccup; keep polling.
      }
      if (res?.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return {
          hash,
          ledger: res.ledger,
          returnValue: res.returnValue ? scValToNative(res.returnValue) : undefined,
        };
      }
      if (res?.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new RejectedError(`Transaction ${hash} failed on-chain`);
      }
      if (tx && passedAt === null && i % 2 === 1 && (await this.sequencePassed(tx))) passedAt = i;
      // A few seconds' grace, so a transaction that did land is seen first.
      if (passedAt !== null && i - passedAt >= DROP_GRACE_SECONDS) {
        throw new RetryableError("Retrying (transaction dropped)");
      }
      await sleep(1000);
    }
    return null;
  }

  /** True once the source account has used up the transaction's sequence number. */
  private async sequencePassed(tx: Transaction): Promise<boolean> {
    try {
      const account = await this.server.getAccount(tx.source);
      return BigInt(account.sequenceNumber()) >= BigInt(tx.sequence);
    } catch {
      return false;
    }
  }
}

/** The fee account itself is missing or empty; another payer can take over. */
export class PayerError extends Error {}

function rpcError(e: unknown): Error {
  const message = e instanceof Error ? e.message : String((e as { message?: string })?.message ?? e);
  if (/processing limit|429|50[234]|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|network error/i.test(message)) {
    return new RetryableError(NETWORK_BUSY);
  }
  return e instanceof Error ? e : new Error(message);
}

/**
 * Raises the resource fee a simulation asks for by a fifth. Rent and event
 * costs can come out a little higher when the transaction runs than when it
 * was simulated (an entry's lifetime crossing its extension threshold in
 * between, say), and a fee short by a single stroop fails the transaction.
 * The unused part of this fee is refunded, so the margin costs nothing.
 */
export function withFeeMargin<T extends rpc.Api.SimulateTransactionSuccessResponse>(sim: T): T {
  const fee = BigInt(sim.minResourceFee);
  const raised = fee + fee / 5n;
  sim.transactionData.setResourceFee(raised);
  return { ...sim, minResourceFee: raised.toString() };
}

// Stellar Asset Contract errors a wallet user can act on.
const TOKEN_ERRORS: Record<string, string> = {
  "10": "Insufficient balance",
  "13": "The recipient has no trustline for this asset",
};

// Kikko contract errors (vault 101+, treasury 201+, records 301+, swap 401+). Their
// ranges do not overlap the token errors above.
const KIKKO_ERRORS: Record<string, string> = {
  "101": "The vault rejected the signature",
  "102": "This agent key is not known to the vault (it may have been removed)",
  "103": "This agent key has expired",
  "104": "This would go over the agent key's spending limit for the current period",
  "105": "Agent keys cannot do this. They can send, swap, add or take out liquidity, and set up or stop their own repeating payments and price orders. If they should be able to, the owner may need to update the vault in Kikko",
  "106": "This agent key may not send this token",
  "107": "This agent key may not send to this recipient (for a swap or liquidity, the owner must allow the pool as a recipient)",
  "108": "Invalid agent limits: check the tokens, amounts, period and end date",
  "109": "This agent key is already added",
  "110": "This vault already has the maximum number of agent keys",
  "111": "The owner key cannot be used as an agent key",
  "112": "This would go over the vault's daily limit. Larger sends wait out the waiting period: send it as a scheduled send instead",
  "113": "Invalid waiting-period settings: check the limits and the waiting time",
  "114": "This vault has no waiting period set",
  "115": "Its waiting time is not over yet",
  "116": "There is no such scheduled send (it may have been paid out or cancelled)",
  "117": "Invalid scheduled send: check the amount and the recipient",
  "118": "This vault already has the maximum number of scheduled sends waiting",
  "119": "The key cannot be changed while a waiting period is on. Turn the waiting period off first; that waits too. If someone else has your key, ask your trusted people to hand the vault to a new one instead",
  "120": "There is no waiting-period change to finish or cancel",
  "121": "Invalid trusted people: name 1 to 5 other Kikko vaults, approvals between 1 and their number, and a waiting time",
  "122": "This vault is not one of the trusted people of that vault",
  "123": "There is no recovery waiting for this vault",
  "124": "This key is not the one the trusted people approved",
  "125": "Not enough trusted people approve this key any more",
  "126": "The backup is too large",
  "127": "Invalid repeating payment: check the amount, the recipient and the time between payments",
  "128": "This vault already has the maximum number of repeating payments",
  "129": "There is no such repeating payment (it may have finished or been cancelled)",
  "130": "Invalid limit order: check the amounts and the end date",
  "131": "This vault already has the maximum number of open orders",
  "132": "There is no such order (it may have filled, run out of time or been cancelled)",
  "133": "This vault is locked: its trusted people agreed to hand it to a new key. Only they can call that off",
  "134": "There is no change of trusted people to finish or cancel",
  "135": "Your trusted people must agree together, so only they can take back an approval",
  "136": "Kikko does not offer that version of the vault code (any more). Reload and try again",
  "201": "Invalid treasury setup: check the signers and the number of approvals",
  "202": "Not enough approvals yet",
  "203": "An approval came from someone who is not a signer of this treasury",
  "204": "Each signer can approve only once",
  "205": "This key is already a signer",
  "206": "A treasury can have at most 10 signers",
  "207": "Removing this signer would leave fewer signers than approvals needed",
  "301": "Only Kikko vaults and treasuries can sign documents",
  "302": "This document is already signed by this account",
  "303": "There is no signature to withdraw",
  "304": "This document already has the maximum number of signatures",
  "401": "Enter an amount greater than zero",
  "402": "The swap pool does not trade this token",
  "403": "The price moved before this went through. Nothing was moved; get a new quote and try again",
  "404": "The swap pool cannot fill this amount. Try a smaller amount",
  "405": "Choose two different tokens",
  "406": "This amount is too large to swap",
  "407": "The Chainlink price feed has no price right now, so the pool is not trading. Try again later",
  "408": "The Chainlink price feed has not updated for too long, so the pool is not trading. Try again later",
  "409": "You do not have that many pool shares",
};

/**
 * Contract error codes in a failed simulation's diagnostic events. A refused
 * account check only says `Error(Auth, InvalidAction)`; the account's own
 * reason (e.g. an agent over its limit) is only in these events, where an
 * error value reads `{ error: { contract: 104 } }`.
 */
export function eventErrorCodes(events: unknown): string[] {
  let text: string;
  try {
    text = JSON.stringify(Array.isArray(events) ? events : [], (_, v) => (typeof v === "bigint" ? v.toString() : v));
  } catch {
    return [];
  }
  return Array.from(text.matchAll(/"error":\{"contract":"?(\d+)"?\}/g), (m) => m[1]);
}

export function simulationMessage(error: string, events?: unknown): string {
  // Simulation errors carry a long diagnostic dump; the first line is the useful part.
  const first = error.split("\n")[0];
  // A failed account check is reported as an auth error, with the account's
  // own error code in the diagnostics.
  const codes = [...eventErrorCodes(events), ...Array.from(error.matchAll(/Error\(Contract, #(\d+)\)/g), (m) => m[1])];
  for (const code of codes) {
    if (KIKKO_ERRORS[code]) return KIKKO_ERRORS[code];
  }
  if (/Error\(Auth, InvalidAction\)/.test(error)) {
    return "The vault rejected the signature: it was not made with this vault's current key";
  }
  const contractError = /Error\(Contract, #(\d+)\)/.exec(error);
  if (!contractError) return first;
  return TOKEN_ERRORS[contractError[1]] ?? `${first} (contract error ${contractError[1]})`;
}
