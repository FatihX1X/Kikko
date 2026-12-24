import { Account, Operation, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { actionCall, callHostFunction, entryMatchesAction, type ActionContext } from "./actions.js";
import type { Action, PrepareResponse, TokenSymbol } from "./api.js";
import { TOKEN_SYMBOLS } from "./api.js";
import { decodeAuthEntry, entrySigner, signAuthEntry, signAuthEntryAsAgent } from "./auth.js";
import { fromBase64, toBase64, type PqKeypair } from "./keys.js";

/**
 * Paying for HTTP resources with x402 (version 2, `exact` scheme on Stellar).
 *
 * A server answers 402 with what it accepts; the vault signs a token
 * transfer to the server's address, and the server has a facilitator check
 * and settle it. The vault signs only the transfer's authorization, with its
 * ML-DSA-65 owner key or an agent key; whoever settles pays the network fee
 * and cannot change where the money goes or how much.
 */

export const X402_VERSION = 2;

/** HTTP headers x402 uses. */
export const X402_HEADERS = {
  /** Server → client: what the server accepts (base64 JSON `PaymentRequired`). */
  required: "PAYMENT-REQUIRED",
  /** Client → server: the signed payment (base64 JSON `PaymentPayload`). */
  payment: "PAYMENT-SIGNATURE",
  /** Server → client: how settlement went (base64 JSON `SettleResponse`). */
  response: "PAYMENT-RESPONSE",
} as const;

/** Seconds per ledger when turning a timeout into ledgers. */
export const X402_LEDGER_SECONDS = 5;

/** Source account of a payment transaction; the facilitator replaces it with its own. */
export const X402_NULL_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export type X402Network = "stellar:testnet" | "stellar:pubnet";

export interface X402Resource {
  url: string;
  description?: string;
  mimeType?: string;
}

/** One way a server accepts payment. */
export interface PaymentRequirements {
  scheme: string;
  network: string;
  /** Amount in the token's smallest unit (stroops for Stellar tokens). */
  amount: string;
  /** Token contract id (C…). */
  asset: string;
  /** Who gets paid (G… or C…). */
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: Record<string, unknown>;
}

/** What a server sends with a 402. */
export interface PaymentRequired {
  x402Version: number;
  error?: string;
  resource?: X402Resource;
  accepts: PaymentRequirements[];
  extensions?: Record<string, unknown>;
}

/** The signed payment a client sends. */
export interface PaymentPayload {
  x402Version: number;
  resource?: X402Resource;
  accepted: PaymentRequirements;
  payload: { transaction: string };
  extensions?: Record<string, unknown>;
}

export interface VerifyResponse {
  isValid: boolean;
  invalidReason?: string;
  invalidMessage?: string;
  payer?: string;
}

export interface SettleResponse {
  success: boolean;
  errorReason?: string;
  errorMessage?: string;
  payer?: string;
  /** Transaction hash; empty when nothing was sent. */
  transaction: string;
  network: string;
}

export interface SupportedResponse {
  kinds: { x402Version: number; scheme: string; network: string; extra?: Record<string, unknown> }[];
  extensions: string[];
  signers: Record<string, string[]>;
}

/** The x402 network id for a Stellar network passphrase, or null for other networks. */
export function x402Network(networkPassphrase: string): X402Network | null {
  if (networkPassphrase === "Test SDF Network ; September 2015") return "stellar:testnet";
  if (networkPassphrase === "Public Global Stellar Network ; September 2015") return "stellar:pubnet";
  return null;
}

/** Encodes an x402 header value: base64 of the JSON. */
export function encodeX402(value: unknown): string {
  return toBase64(new TextEncoder().encode(JSON.stringify(value)));
}

/** Decodes an x402 header value. */
export function decodeX402<T>(header: string): T {
  return JSON.parse(new TextDecoder().decode(fromBase64(header.trim()))) as T;
}

/** How many ledgers a payment signature may stay valid for. */
export function x402LedgerTimeout(maxTimeoutSeconds: number, ledgerSeconds = X402_LEDGER_SECONDS): number {
  return Math.max(1, Math.ceil(maxTimeoutSeconds / ledgerSeconds));
}

const isAmount = (a: unknown): a is string => typeof a === "string" && /^[1-9][0-9]{0,37}$/.test(a);
const isPayee = (a: unknown): a is string =>
  typeof a === "string" && (StrKey.isValidEd25519PublicKey(a) || StrKey.isValidContract(a));

/** The token a requirement asks for, when it is one of `tokens`. */
export function x402Token(req: PaymentRequirements, tokens: Partial<Record<TokenSymbol, string>>): TokenSymbol | null {
  return TOKEN_SYMBOLS.find((t) => tokens[t] && tokens[t] === req.asset) ?? null;
}

/**
 * Why a Kikko vault cannot pay `req`, or null when it can: the `exact`
 * scheme, this network, sponsored fees, a token the vault knows, a whole
 * positive amount and a valid recipient.
 */
export function x402Problem(
  req: PaymentRequirements,
  networkPassphrase: string,
  tokens: Partial<Record<TokenSymbol, string>>,
): string | null {
  if (!req || typeof req !== "object") return "Malformed payment option";
  if (req.scheme !== "exact") return `Unsupported scheme "${String(req.scheme)}"`;
  if (req.network !== x402Network(networkPassphrase)) return `Unsupported network "${String(req.network)}"`;
  if (req.extra?.areFeesSponsored !== true) return "The server does not sponsor the network fee";
  if (!x402Token(req, tokens)) return "Unsupported token";
  if (!isAmount(req.amount)) return "Invalid amount";
  if (!isPayee(req.payTo)) return "Invalid recipient";
  if (typeof req.maxTimeoutSeconds !== "number" || !(req.maxTimeoutSeconds > 0)) return "Invalid timeout";
  return null;
}

export interface X402Choice {
  requirement: PaymentRequirements;
  token: TokenSymbol;
}

/**
 * The first option of a 402 the vault can pay. `allow` can refuse options,
 * for example ones above a price the user agreed to.
 */
export function chooseX402(
  required: PaymentRequired,
  networkPassphrase: string,
  tokens: Partial<Record<TokenSymbol, string>>,
  allow: (choice: X402Choice) => boolean = () => true,
): X402Choice | null {
  for (const requirement of Array.isArray(required?.accepts) ? required.accepts : []) {
    if (x402Problem(requirement, networkPassphrase, tokens)) continue;
    const choice = { requirement, token: x402Token(requirement, tokens)! };
    if (allow(choice)) return choice;
  }
  return null;
}

/** Who signs for the vault: its owner key, or an agent key within the agent's limits. */
export type X402Signer = { owner: PqKeypair } | { agent: PqKeypair };

export interface X402PayOptions {
  /** The paying Kikko vault. */
  vault: string;
  signer: X402Signer;
  networkPassphrase: string;
  /** Token contract ids, as the relayer reports them. */
  tokens: Partial<Record<TokenSymbol, string>>;
  /** Simulates an action and returns the entries to sign (the relayer's `prepare`). */
  prepare: (action: Action) => Promise<PrepareResponse>;
  /** Seconds per ledger for the signature's lifetime; defaults to 5. */
  ledgerSeconds?: number;
}

/**
 * Signs a payment for one option of a 402. The vault signs exactly one
 * authorization: `transfer(vault, payTo, amount)` on the asked token, with
 * nothing nested under it, valid for the option's timeout. Anything else the
 * network asks for is refused before signing.
 */
export async function createX402Payment(
  required: PaymentRequired,
  choice: X402Choice,
  opts: X402PayOptions,
): Promise<PaymentPayload> {
  const { requirement: req } = choice;
  const problem = x402Problem(req, opts.networkPassphrase, opts.tokens);
  if (problem) throw new Error(problem);
  const token = x402Token(req, opts.tokens)!;
  if (req.payTo === opts.vault) throw new Error("The vault cannot pay itself");

  const action: Action = { type: "transfer", token, from: opts.vault, to: req.payTo, amount: req.amount };
  const ctx: ActionContext = { tokens: opts.tokens };
  const prep = await opts.prepare(action);
  if (prep.authEntries.length !== 1) throw new Error("The payment asked for an unexpected number of signatures. Nothing was signed");
  const entry = decodeAuthEntry(prep.authEntries[0]);
  const kind = entry.credentials.type;
  if (
    (kind !== "sorobanCredentialsAddress" && kind !== "sorobanCredentialsAddressV2") ||
    entrySigner(entry) !== opts.vault ||
    !entryMatchesAction(entry, action, ctx)
  ) {
    throw new Error("The network asked for an approval this payment does not need. Nothing was signed");
  }

  const validUntil = prep.latestLedger + x402LedgerTimeout(req.maxTimeoutSeconds, opts.ledgerSeconds);
  const signed =
    "owner" in opts.signer
      ? await signAuthEntry(entry, opts.signer.owner.secretKey, validUntil, opts.networkPassphrase)
      : await signAuthEntryAsAgent(entry, opts.signer.agent, validUntil, opts.networkPassphrase);

  const tx = new TransactionBuilder(new Account(X402_NULL_ACCOUNT, "0"), {
    fee: "100",
    networkPassphrase: opts.networkPassphrase,
  })
    .addOperation(Operation.invokeHostFunction({ func: callHostFunction(actionCall(action, ctx)), auth: [signed] }))
    .setTimeout(Math.max(30, Math.ceil(req.maxTimeoutSeconds)))
    .build();

  return {
    x402Version: X402_VERSION,
    ...(required.resource ? { resource: required.resource } : {}),
    accepted: req,
    payload: { transaction: tx.toXDR() },
  };
}

/** The signed authorization inside a payment, for checks and as its id. */
export function x402AuthEntry(payload: PaymentPayload, networkPassphrase: string): xdr.SorobanAuthorizationEntry {
  const tx = TransactionBuilder.fromXDR(payload.payload.transaction, networkPassphrase);
  if ("innerTransaction" in tx) throw new Error("Fee-bump transactions are not payments");
  const op = tx.operations[0];
  if (tx.operations.length !== 1 || op.type !== "invokeHostFunction" || op.auth?.length !== 1) {
    throw new Error("Not a single-transfer payment");
  }
  return op.auth[0];
}

export interface X402FetchOptions extends X402PayOptions {
  /** Most the caller agrees to pay, per token, in stroops. Options above it are skipped. */
  maxAmount?: Partial<Record<TokenSymbol, string>>;
  /** The fetch to use; defaults to the global one. */
  fetch?: typeof fetch;
  /** Called with the option chosen, before signing; throw to stop. */
  onPay?: (choice: X402Choice) => void | Promise<void>;
}

export interface X402FetchResult {
  response: Response;
  /** Set when the resource asked for payment and it was paid. */
  paid?: X402Choice & { settlement: SettleResponse | null };
  /** Set when the resource asked for payment but no option could be paid. */
  required?: PaymentRequired;
}

/** Most of a 402 body that is read: a price list is a few hundred bytes. */
const MAX_REQUIRED_BYTES = 64_000;

/** Reads at most `max` bytes of a copy of the body; null when there is more. */
async function smallBody(res: Response, max: number): Promise<string | null> {
  const reader = res.clone().body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.length;
    if (size > max) {
      void reader.cancel().catch(() => undefined);
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** Reads the 402 body or header into a `PaymentRequired`. */
export async function readPaymentRequired(res: Response): Promise<PaymentRequired | null> {
  const header = res.headers.get(X402_HEADERS.required);
  if (header) {
    try {
      return decodeX402<PaymentRequired>(header);
    } catch {
      // fall through to the body
    }
  }
  try {
    const text = await smallBody(res, MAX_REQUIRED_BYTES);
    if (!text) return null;
    const body = JSON.parse(text) as PaymentRequired;
    return Array.isArray(body?.accepts) ? body : null;
  } catch {
    return null;
  }
}

/** Reads a `PAYMENT-RESPONSE` header. */
export function readSettlement(res: Response): SettleResponse | null {
  const header = res.headers.get(X402_HEADERS.response);
  if (!header) return null;
  try {
    return decodeX402<SettleResponse>(header);
  } catch {
    return null;
  }
}

/**
 * Fetches `url`; when it answers 402 with an option the vault can pay
 * within `maxAmount`, signs the payment and fetches again with it.
 */
export async function fetchWithX402(url: string, init: RequestInit, opts: X402FetchOptions): Promise<X402FetchResult> {
  const doFetch = opts.fetch ?? fetch;
  const first = await doFetch(url, init);
  if (first.status !== 402) return { response: first };
  const required = await readPaymentRequired(first);
  if (!required || required.x402Version !== X402_VERSION) return { response: first };

  const choice = chooseX402(required, opts.networkPassphrase, opts.tokens, ({ token, requirement }) => {
    const cap = opts.maxAmount?.[token];
    return cap === undefined || BigInt(requirement.amount) <= BigInt(cap);
  });
  if (!choice) return { response: first, required };
  await opts.onPay?.(choice);
  const payment = await createX402Payment(required, choice, opts);
  const headers = new Headers(init.headers);
  headers.set(X402_HEADERS.payment, encodeX402(payment));
  const response = await doFetch(url, { ...init, headers });
  return { response, paid: { ...choice, settlement: readSettlement(response) } };
}
