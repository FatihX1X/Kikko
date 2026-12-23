import {
  chooseX402,
  createX402Payment,
  encodeX402,
  readPaymentRequired,
  readSettlement,
  X402_HEADERS,
  X402_VERSION,
  type Action,
  type PaymentRequired,
  type PqKeypair,
  type PrepareResponse,
  type RelayerInfo,
  type SettleResponse,
  type TokenSymbol,
  type X402Choice,
} from "@kikko/sdk";
import { RELAYER_URL } from "./config";

/**
 * Opening web pages that ask for payment with x402 (HTTP 402): ask the page
 * for its price, have the vault sign that exact payment, open the page.
 */

/** The page Kikko's own relayer sells, to try it with. */
export const DEMO_PAGE = `${RELAYER_URL.replace(/\/+$/, "")}/x402/demo`;

/** What a page hands over, as something safe to show: parsed JSON, or plain text. */
export type PageContent = { json: unknown } | { text: string };

export interface PagePrice {
  url: string;
  required: PaymentRequired;
  /** What the vault can pay, one per token. */
  choices: X402Choice[];
}

export type AskResult = { kind: "open"; content: PageContent } | ({ kind: "price" } & PagePrice);

export interface PaidPage {
  content: PageContent;
  choice: X402Choice;
  settlement: SettleResponse | null;
}

/** The payment went out, but the page's answer never came back. */
export class PaymentUnsure extends Error {
  constructor() {
    super("The payment was sent, but the page did not answer. Check your activity before paying again.");
  }
}

const MAX_TEXT = 4_000;

/** A link the app may open: https, or http on this computer. */
export function parsePageUrl(input: string): string {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error("Enter the full link, starting with https://");
  }
  const local = /^(localhost|127\.0\.0\.1)$/.test(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new Error("Only https:// links can be paid");
  if (url.username || url.password) throw new Error("Links with a user name or password cannot be paid");
  return url.toString();
}

async function readContent(res: Response): Promise<PageContent> {
  const text = await res.text();
  try {
    return { json: JSON.parse(text) };
  } catch {
    return { text: text.slice(0, MAX_TEXT) };
  }
}

const unreachable = () =>
  new Error("This page could not be opened from here. It may be down, or not let other sites open it. Claude can still pay it for you.");

/** Asks a page for its price. Nothing is signed or paid. */
export async function askPrice(url: string, info: RelayerInfo, doFetch: typeof fetch = fetch): Promise<AskResult> {
  let res: Response;
  try {
    res = await doFetch(url);
  } catch {
    throw unreachable();
  }
  if (res.ok) return { kind: "open", content: await readContent(res) };
  if (res.status !== 402) throw new Error(`The page answered with an error (${res.status})`);
  const required = await readPaymentRequired(res);
  if (!required || required.x402Version !== X402_VERSION) {
    throw new Error("This page asks for payment, but not in a way Kikko can pay (x402 version 2 on Stellar)");
  }
  const choices: X402Choice[] = [];
  for (const requirement of required.accepts) {
    const choice = chooseX402({ ...required, accepts: [requirement] }, info.networkPassphrase, info.tokens);
    if (choice && !choices.some((c) => c.token === choice.token)) choices.push(choice);
  }
  if (choices.length === 0) throw new Error("This page does not accept any coin a Kikko vault can pay with on this network");
  return { kind: "price", url, required, choices };
}

export interface PayPageOptions {
  page: PagePrice;
  token: TokenSymbol;
  vault: string;
  keypair: PqKeypair;
  info: RelayerInfo;
  prepare: (action: Action) => Promise<PrepareResponse>;
  /** Called once the payment is signed and about to go out. */
  onSigned?: () => void;
  fetch?: typeof fetch;
}

/** Signs exactly the price that was shown and opens the page with it. */
export async function payPage(o: PayPageOptions): Promise<PaidPage> {
  const choice = o.page.choices.find((c) => c.token === o.token);
  if (!choice) throw new Error(`This page does not accept ${o.token}`);
  const payment = await createX402Payment(o.page.required, choice, {
    vault: o.vault,
    signer: { owner: o.keypair },
    networkPassphrase: o.info.networkPassphrase,
    tokens: o.info.tokens,
    prepare: o.prepare,
  });
  o.onSigned?.();
  let res: Response;
  try {
    res = await (o.fetch ?? fetch)(o.page.url, { headers: { [X402_HEADERS.payment]: encodeX402(payment) } });
  } catch {
    throw new PaymentUnsure();
  }
  const settlement = readSettlement(res);
  if (!res.ok) {
    if (settlement?.errorReason === "settlement_pending" || (settlement?.success && res.status >= 500)) throw new PaymentUnsure();
    if (settlement?.errorReason === "insufficient_funds") throw new Error(`Your vault does not have enough ${o.token}. Nothing was paid.`);
    if (res.status === 402) throw new Error(`The page did not take the payment${settlement?.errorMessage ? `: ${settlement.errorMessage}` : ""}. Nothing was paid.`);
    throw new PaymentUnsure();
  }
  return { content: await readContent(res), choice, settlement };
}
