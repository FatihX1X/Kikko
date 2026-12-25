import { createHash } from "node:crypto";
import {
  Account,
  Address,
  rpc,
  scValToNative,
  StrKey,
  TransactionBuilder,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import {
  authorizedInvocation,
  decodeX402,
  encodeX402,
  entrySigner,
  TOKEN_SYMBOLS,
  x402LedgerTimeout,
  x402Network,
  X402_HEADERS,
  X402_VERSION,
  type PaymentPayload,
  type PaymentRequired,
  type PaymentRequirements,
  type SettleResponse,
  type SupportedResponse,
  type TokenSymbol,
  type VerifyResponse,
  type X402Resource,
} from "@kikko/sdk";
import type { PaymentRepo } from "./store.js";
import { RejectedError, RetryableError, type Chain, type SendResult } from "./stellar.js";
import type { PayerPool } from "./payers.js";

/**
 * An x402 facilitator for the `exact` scheme on Stellar, run by the relayer.
 *
 * It checks a signed payment against what the resource server asked for and
 * settles it, paying the network fee. It only settles payments from Kikko
 * vaults: their authorization is an ML-DSA-65 signature checked by the vault
 * contract on-chain, so every payment it settles is post-quantum authorized.
 * Its own accounts only ever pay fees; it refuses any payment that would
 * move their funds or ask them to approve anything.
 */

/**
 * Most a settlement may cost in fees, in stroops, unless X402_MAX_FEE_STROOPS
 * says otherwise: 0.25 XLM. A payment from a vault costs about 0.003 XLM, but
 * the first one to an address that never held the token creates its balance
 * entry, and an agent key's first payment its spending record; those cost
 * 0.1 to 0.22 XLM once.
 */
export const X402_MAX_FEE_STROOPS = 2_500_000n;
/** Ledgers of slack on a signature's expiry, for clocks and RPC servers a little apart. */
const EXPIRY_TOLERANCE = 2;
/** The inclusion fee of a first attempt; the resource fee is raised by a fifth (see withFeeMargin). */
const INCLUSION_FEE = 1_000n;

/** What the facilitator needs from the relayer. */
export interface FacilitatorHost {
  readonly chain: Chain;
  readonly pool: PayerPool;
  readonly payments: PaymentRepo;
  readonly deployment: { networkPassphrase: string; tokens: Partial<Record<TokenSymbol, string>> };
  isKikkoAccount(address: string): Promise<boolean>;
  /** Adds a settled payment to both sides' history. */
  noteTransfer(token: TokenSymbol, from: string, to: string, amount: string, hash: string, ledger: number): Promise<void>;
}

export interface FacilitatorRequest {
  x402Version?: number;
  paymentPayload?: PaymentPayload;
  paymentRequirements?: PaymentRequirements;
}

/** A payment whose shape checks out, before anything is asked of the network. */
export interface CheckedPayment {
  func: xdr.HostFunction;
  entry: xdr.SorobanAuthorizationEntry;
  from: string;
  to: string;
  amount: bigint;
  token: TokenSymbol;
  asset: string;
  /** Unique per signed authorization: its hash. */
  id: string;
  /** What settling it should cost, in stroops, once simulated. */
  fee?: bigint;
}

type Invalid = VerifyResponse & { isValid: false };

const invalid = (reason: string, payer?: string, message?: string): Invalid => ({
  isValid: false,
  invalidReason: reason,
  ...(payer ? { payer } : {}),
  ...(message ? { invalidMessage: message } : {}),
});

const isAmount = (a: unknown): a is string => typeof a === "string" && /^[1-9][0-9]{0,37}$/.test(a);
const isPayee = (a: unknown): a is string =>
  typeof a === "string" && (StrKey.isValidEd25519PublicKey(a) || StrKey.isValidContract(a));

/** The C… id of an event's contract. */
function eventContract(id: unknown): string | null {
  if (!id) return null;
  const bytes = id instanceof Uint8Array ? id : (id as { value?: unknown }).value;
  return bytes instanceof Uint8Array && bytes.length === 32 ? StrKey.encodeContract(Buffer.from(bytes)) : null;
}

/** A token transfer event's amount: plain i128, or a map with `amount` (muxed transfers). */
function eventAmount(data: xdr.ScVal): bigint | null {
  const v = scValToNative(data) as unknown;
  if (typeof v === "bigint") return v;
  if (v && typeof v === "object" && typeof (v as { amount?: unknown }).amount === "bigint") return (v as { amount: bigint }).amount;
  return null;
}

const addressOf = (v: xdr.ScVal): string | null => {
  try {
    return Address.fromScVal(v).toString();
  } catch {
    return null;
  }
};

/** The token transfer an event reports, or null for any other event. */
export function readTransfer(event: xdr.ContractEvent): { asset: string; from: string; to: string; amount: bigint } | null {
  if (event.type.name !== "contract") return null;
  const { topics, data } = event.body.v0;
  if (topics.length < 3 || topics[0].type !== "scvSymbol" || String(topics[0].sym) !== "transfer") return null;
  const [asset, from, to, amount] = [eventContract(event.contractId), addressOf(topics[1]), addressOf(topics[2]), eventAmount(data)];
  return asset && from && to && amount !== null ? { asset, from, to, amount } : null;
}

/**
 * Checks the events a simulated payment emits: exactly one contract event,
 * the asset's transfer from the payer to the payee of exactly the amount.
 * Kikko vaults emit nothing while checking a signature, so anything more is
 * something the payment does besides paying.
 */
export function checkTransferEvents(
  events: readonly xdr.DiagnosticEvent[],
  expected: { asset: string; from: string; to: string; amount: bigint },
): string | null {
  const contractEvents = events.map((e) => e.event).filter((e) => e.type.name === "contract");
  if (contractEvents.length === 0) return "invalid_exact_stellar_payload_no_transfer_events";
  if (contractEvents.length > 1) return "invalid_exact_stellar_payload_multiple_transfers";
  const [event] = contractEvents;
  const body = event.body.v0;
  const topics = body.topics;
  if (topics.length < 3 || topics[0].type !== "scvSymbol" || String(topics[0].sym) !== "transfer") {
    return "invalid_exact_stellar_payload_event_not_transfer";
  }
  const contract = eventContract(event.contractId);
  if (!contract) return "invalid_exact_stellar_payload_event_missing_contract_id";
  if (contract !== expected.asset) return "invalid_exact_stellar_payload_event_wrong_asset";
  if (addressOf(topics[1]) !== expected.from) return "invalid_exact_stellar_payload_event_wrong_from";
  if (addressOf(topics[2]) !== expected.to) return "invalid_exact_stellar_payload_event_wrong_to";
  if (eventAmount(body.data) !== expected.amount) return "invalid_exact_stellar_payload_event_wrong_amount";
  return null;
}

/** The address credentials an entry is signed with: signature and expiry ledger. Null for any other kind. */
export function credentialsOf(entry: xdr.SorobanAuthorizationEntry) {
  const c = entry.credentials;
  if (c.type === "sorobanCredentialsAddress") return c.address;
  if (c.type === "sorobanCredentialsAddressV2") return c.addressV2;
  return null;
}

export class Facilitator {
  readonly network: string;
  readonly maxFee: bigint;

  constructor(
    private readonly host: FacilitatorHost,
    opts: { maxFeeStroops?: bigint } = {},
  ) {
    const network = x402Network(host.deployment.networkPassphrase);
    if (!network) throw new Error("x402 needs the Stellar testnet or public network");
    this.network = network;
    this.maxFee = opts.maxFeeStroops ?? X402_MAX_FEE_STROOPS;
  }

  /** Every address that pays fees for the relayer. */
  private get feeAccounts(): Set<string> {
    return new Set(this.host.pool.payers.map((p) => p.key.publicKey()));
  }

  supported(): SupportedResponse {
    return {
      kinds: [{ x402Version: X402_VERSION, scheme: "exact", network: this.network, extra: { areFeesSponsored: true } }],
      extensions: [],
      signers: { "stellar:*": [...this.feeAccounts] },
    };
  }

  private token(asset: string): TokenSymbol | null {
    return TOKEN_SYMBOLS.find((t) => this.host.deployment.tokens[t] === asset) ?? null;
  }

  /**
   * Everything that can be checked without the network: protocol fields,
   * the transaction's single transfer call and its one signed authorization.
   */
  check(payload: PaymentPayload | undefined, req: PaymentRequirements | undefined): CheckedPayment | Invalid {
    if (!payload || typeof payload !== "object" || payload.x402Version !== X402_VERSION) return invalid("invalid_x402_version");
    if (!req || typeof req !== "object") return invalid("invalid_payment_requirements");
    if (req.scheme !== "exact" || payload.accepted?.scheme !== "exact") return invalid("unsupported_scheme");
    if (req.network !== this.network || payload.accepted?.network !== req.network) return invalid("invalid_network");
    const token = typeof req.asset === "string" ? this.token(req.asset) : null;
    if (!token) {
      return invalid("invalid_payment_requirements", undefined, `This facilitator settles ${TOKEN_SYMBOLS.filter((t) => this.host.deployment.tokens[t]).join(", ")} only`);
    }
    if (!isAmount(req.amount) || !isPayee(req.payTo)) return invalid("invalid_payment_requirements");

    let tx: Transaction;
    try {
      const parsed = TransactionBuilder.fromXDR(String(payload.payload?.transaction ?? ""), this.host.deployment.networkPassphrase);
      if ("innerTransaction" in parsed) return invalid("invalid_exact_stellar_payload_malformed");
      tx = parsed;
    } catch {
      return invalid("invalid_exact_stellar_payload_malformed");
    }
    const op = tx.operations[0];
    if (tx.operations.length !== 1 || op.type !== "invokeHostFunction") return invalid("invalid_exact_stellar_payload_wrong_operation");
    const fees = this.feeAccounts;
    if (fees.has(tx.source) || (op.source && fees.has(op.source))) return invalid("invalid_exact_stellar_payload_unsafe_tx_or_op_source");
    if (op.func.type !== "hostFunctionTypeInvokeContract") return invalid("invalid_exact_stellar_payload_wrong_operation");
    const call = op.func.invokeContract;
    if (Address.fromScAddress(call.contractAddress).toString() !== req.asset) return invalid("invalid_exact_stellar_payload_wrong_asset");
    if (String(call.functionName) !== "transfer") return invalid("invalid_exact_stellar_payload_wrong_function_name");
    if (call.args.length !== 3 || call.args[2].type !== "scvI128") return invalid("invalid_exact_stellar_payload_wrong_operation");
    const from = addressOf(call.args[0]);
    const to = addressOf(call.args[1]);
    const amount = scValToNative(call.args[2]) as bigint;
    if (!from || !StrKey.isValidContract(from)) return invalid("invalid_exact_stellar_payer_not_kikko_vault", from ?? undefined, "Only Kikko vaults can pay through this facilitator");
    if (fees.has(from)) return invalid("invalid_exact_stellar_payload_facilitator_is_payer", from);
    if (to !== req.payTo) return invalid("invalid_exact_stellar_payload_wrong_recipient", from);
    if (amount !== BigInt(req.amount)) return invalid("invalid_exact_stellar_payload_wrong_amount", from);

    const auth = op.auth ?? [];
    if (auth.length === 0) return invalid("invalid_exact_stellar_payload_no_auth_entries", from);
    if (auth.length !== 1) return invalid("invalid_exact_stellar_payload_unexpected_pending_signatures", from);
    const [entry] = auth;
    const creds = credentialsOf(entry);
    if (!creds) return invalid("invalid_exact_stellar_payload_unsupported_credential_type", from);
    const signer = entrySigner(entry);
    if (signer && fees.has(signer)) return invalid("invalid_exact_stellar_payload_facilitator_in_auth", from);
    if (signer !== from || creds.signature.type === "scvVoid") return invalid("invalid_exact_stellar_payload_missing_payer_signature", from);
    if (entry.rootInvocation.subInvocations.length > 0) return invalid("invalid_exact_stellar_payload_has_subinvocations", from);
    const expected = authorizedInvocation({ contract: req.asset, fn: "transfer", args: call.args });
    if (!entry.rootInvocation.equals(expected)) return invalid("invalid_exact_stellar_payload_wrong_operation", from);

    const id = createHash("sha256").update(entry.toXDR()).digest("hex");
    return { func: op.func, entry, from, to, amount, token, asset: req.asset, id };
  }

  /** Checks with the network: a Kikko vault, a fresh signature, a clean simulation and a fee within bounds. */
  private async checkLive(p: CheckedPayment, req: PaymentRequirements): Promise<Invalid | null> {
    if (!(await this.host.isKikkoAccount(p.from))) {
      return invalid("invalid_exact_stellar_payer_not_kikko_vault", p.from, "Only Kikko vaults, which sign with ML-DSA-65, can pay through this facilitator");
    }
    const tx = this.host.chain.build(new Account(this.host.pool.main.publicKey(), "0"), this.host.chain.invokeOp(p.func, [p.entry]));
    let sim: rpc.Api.SimulateTransactionSuccessResponse;
    try {
      sim = await this.host.chain.simulate(tx);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (e instanceof RejectedError) {
        const reason = /balance/i.test(message) ? "insufficient_funds" : "invalid_exact_stellar_payload_simulation_failed";
        return invalid(reason, p.from, message);
      }
      return invalid("unexpected_verify_error", p.from, e instanceof RetryableError ? message : "Could not reach the Stellar network");
    }

    const expiry = credentialsOf(p.entry)!.signatureExpirationLedger;
    if (expiry <= sim.latestLedger) return invalid("invalid_exact_stellar_signature_expired", p.from, "The payment signature has expired");
    if (expiry > sim.latestLedger + x402LedgerTimeout(Number(req.maxTimeoutSeconds) || 60) + EXPIRY_TOLERANCE) {
      return invalid("invalid_exact_stellar_signature_expiration_too_far", p.from);
    }

    const eventProblem = checkTransferEvents(sim.events ?? [], { asset: p.asset, from: p.from, to: p.to, amount: p.amount });
    if (eventProblem) return invalid(eventProblem, p.from);

    const resourceFee = BigInt(rpc.Api.isSimulationRestore(sim) ? sim.restorePreamble.minResourceFee : 0) + BigInt(sim.minResourceFee);
    const fee = resourceFee + resourceFee / 5n + INCLUSION_FEE;
    if (fee > this.maxFee) {
      return invalid("invalid_exact_stellar_payload_fee_exceeds_maximum", p.from, `Settling would cost ${fee} stroops in fees, over the ${this.maxFee} limit`);
    }
    p.fee = fee;
    return null;
  }

  async verify(body: FacilitatorRequest): Promise<VerifyResponse> {
    const checked = this.check(body?.paymentPayload, body?.paymentRequirements);
    if ("isValid" in checked) return checked;
    try {
      return (await this.checkLive(checked, body.paymentRequirements!)) ?? { isValid: true, payer: checked.from };
    } catch (e) {
      console.error("[x402] verify:", (e as Error).message);
      return invalid("unexpected_verify_error", checked.from);
    }
  }

  async settle(body: FacilitatorRequest): Promise<SettleResponse> {
    const fail = (errorReason: string, payer?: string, errorMessage?: string, transaction = ""): SettleResponse => ({
      success: false,
      errorReason,
      ...(errorMessage ? { errorMessage } : {}),
      ...(payer ? { payer } : {}),
      transaction,
      network: this.network,
    });
    const checked = this.check(body?.paymentPayload, body?.paymentRequirements);
    if ("isValid" in checked) return fail(checked.invalidReason!, checked.payer, checked.invalidMessage);
    const p = checked;
    const req = body.paymentRequirements!;
    const done = (transaction: string): SettleResponse => ({ success: true, payer: p.from, transaction, network: this.network });

    // One signed authorization pays for one thing: sent again, it is refused,
    // so a resource server never hands out two answers for one payment.
    const earlier = await this.host.payments.begin({ id: p.id, payer: p.from, payTo: p.to, asset: p.asset, amount: p.amount.toString() });
    if (earlier) {
      if (earlier.status === "settled") {
        return fail("invalid_exact_stellar_payload_already_settled", p.from, "This payment was already settled", earlier.txHash ?? "");
      }
      if (earlier.txHash) {
        const landed = await this.landed(earlier.txHash);
        if (landed) {
          await this.host.payments.finish(p.id, { status: "settled", txHash: earlier.txHash });
          return done(earlier.txHash);
        }
        return fail("settlement_pending", p.from, "The payment was sent and is not confirmed yet", earlier.txHash);
      }
      return fail("settlement_pending", p.from, "This payment is being settled right now");
    }

    let sent: SendResult;
    try {
      const problem = await this.checkLive(p, req);
      if (problem) {
        await this.host.payments.finish(p.id, { status: "failed", error: problem.invalidReason });
        return fail(problem.invalidReason!, p.from, problem.invalidMessage);
      }
      sent = await this.host.pool.run((payer) => this.host.chain.submit(this.host.chain.invokeOp(p.func, [p.entry]), payer));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      await this.host.payments.finish(p.id, { status: "failed", error: message }).catch(() => undefined);
      console.error("[x402] settle:", message);
      return fail(e instanceof RejectedError ? "invalid_transaction_state" : "unexpected_settle_error", p.from, message);
    }
    if (sent.pending) {
      await this.host.payments.finish(p.id, { status: "settling", txHash: sent.hash }).catch(() => undefined);
      return fail("settlement_pending", p.from, "The payment was sent and is not confirmed yet", sent.hash);
    }
    console.log(`[x402] settled ${p.amount} ${p.token} from ${p.from} to ${p.to} (${sent.hash}, fee up to ${p.fee} stroops)`);
    await this.host.payments.finish(p.id, { status: "settled", txHash: sent.hash }).catch((e) => console.error("[x402] record:", (e as Error).message));
    await this.host
      .noteTransfer(p.token, p.from, p.to, p.amount.toString(), sent.hash, sent.ledger)
      .catch((e) => console.error("[x402] history:", (e as Error).message));
    return done(sent.hash);
  }

  /** True once a sent transaction is in a ledger. */
  private async landed(hash: string): Promise<boolean> {
    try {
      const res = await this.host.chain.server.getTransaction(hash);
      return res.status === rpc.Api.GetTransactionStatus.SUCCESS;
    } catch {
      return false;
    }
  }
}

/** A price for a paid resource: an amount of one token, in stroops. */
export interface Price {
  token: TokenSymbol;
  amount: string;
}

export interface PaidReply {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

/**
 * Serves a resource behind x402, as a resource server using this
 * facilitator: answers 402 with the accepted prices until a request carries
 * a payment for one of them, settles that payment, then hands out `produce()`.
 */
export async function servePaid(
  facilitator: Facilitator,
  opts: {
    paymentHeader: string | undefined;
    resource: X402Resource;
    payTo: string;
    prices: Price[];
    tokens: Partial<Record<TokenSymbol, string>>;
    maxTimeoutSeconds?: number;
  },
  produce: () => Promise<unknown>,
): Promise<PaidReply> {
  const accepts: PaymentRequirements[] = opts.prices
    .filter((p) => opts.tokens[p.token])
    .map((p) => ({
      scheme: "exact",
      network: facilitator.network,
      amount: p.amount,
      asset: opts.tokens[p.token]!,
      payTo: opts.payTo,
      maxTimeoutSeconds: opts.maxTimeoutSeconds ?? 60,
      extra: { areFeesSponsored: true },
    }));
  const ask = (error: string, more: Record<string, string> = {}): PaidReply => {
    const required: PaymentRequired = { x402Version: X402_VERSION, error, resource: opts.resource, accepts };
    return { status: 402, headers: { [X402_HEADERS.required]: encodeX402(required), ...more }, body: required };
  };
  if (!opts.paymentHeader) return ask(`${X402_HEADERS.payment} header is required`);

  let payment: PaymentPayload;
  try {
    payment = decodeX402<PaymentPayload>(opts.paymentHeader);
  } catch {
    return ask("The payment header could not be read");
  }
  const a = payment?.accepted;
  const requirements = accepts.find(
    (r) => a && r.scheme === a.scheme && r.network === a.network && r.asset === a.asset && r.amount === a.amount && r.payTo === a.payTo,
  );
  if (!requirements) return ask("The payment is not for one of the accepted prices");

  const settlement = await facilitator.settle({ x402Version: X402_VERSION, paymentPayload: payment, paymentRequirements: requirements });
  const responseHeader = { [X402_HEADERS.response]: encodeX402(settlement) };
  if (!settlement.success) return ask(settlement.errorMessage ?? settlement.errorReason ?? "Payment failed", responseHeader);
  return { status: 200, headers: responseHeader, body: await produce() };
}
