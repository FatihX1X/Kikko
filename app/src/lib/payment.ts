import { StrKey } from "@stellar/stellar-sdk";
import { TOKEN_SYMBOLS, toStroops, type TokenSymbol } from "@kikko/sdk";

/**
 * A payment request: "send me 10 USDC". It lives only in a link, nothing is
 * stored anywhere: `<app>#/pay/<address>?token=USDC&amount=10&note=Lunch`.
 */
export interface PayRequest {
  /** Who gets paid: a Stellar account (G…) or contract (C…). */
  to: string;
  token: TokenSymbol;
  /** Stroops as an integer string, or null when the payer picks the amount. */
  amount: string | null;
  /** Shown to the payer only; never sent on-chain. */
  note: string;
}

export const PAY_PREFIX = "#/pay/";
export const MAX_NOTE = 80;
const TOKENS: readonly TokenSymbol[] = TOKEN_SYMBOLS;

/** Trims a note to one plain line the payer can read safely. */
export function cleanNote(note: string): string {
  return note
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NOTE);
}

function isAddress(v: string): boolean {
  return StrKey.isValidEd25519PublicKey(v) || StrKey.isValidContract(v);
}

/** The decimal form used in links: "10.5", never "10.5000000". */
function decimal(stroops: string): string {
  const v = BigInt(stroops);
  const whole = v / 10_000_000n;
  const frac = (v % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

/** The `#/pay/...` part of a link for `req`. */
export function payHashFor(req: PayRequest): string {
  const q = new URLSearchParams({ token: req.token });
  if (req.amount !== null) q.set("amount", decimal(req.amount));
  const note = cleanNote(req.note);
  if (note) q.set("note", note);
  return `${PAY_PREFIX}${req.to}?${q.toString()}`;
}

/** A full link to this app for `req`. */
export function payLinkFor(req: PayRequest, base: string): string {
  return `${base.replace(/#.*$/, "")}${payHashFor(req)}`;
}

export type PayRoute = { request: PayRequest; invalid: false } | { request: null; invalid: true };

/**
 * Reads `#/pay/<address>?token=…&amount=…&note=…`. Returns null for any other
 * hash, so the rest of the app can ignore it, and `invalid` for a broken link.
 */
export function parsePayHash(hash: string): PayRoute | null {
  const h = hash.startsWith("#") ? hash : `#${hash}`;
  if (!h.startsWith(PAY_PREFIX)) return null;
  const rest = h.slice(PAY_PREFIX.length);
  const [path, query = ""] = rest.split("?", 2);
  const q = new URLSearchParams(query);
  const token = (q.get("token") ?? "XLM").toUpperCase() as TokenSymbol;
  const bad: PayRoute = { request: null, invalid: true };
  let to: string;
  try {
    to = decodeURIComponent(path).trim().replace(/\/$/, "");
  } catch {
    return bad; // a stray "%"
  }
  if (!isAddress(to) || !TOKENS.includes(token)) return bad;
  let amount: string | null = null;
  const rawAmount = q.get("amount");
  if (rawAmount !== null && rawAmount.trim() !== "") {
    if (!/^\d+(\.\d{1,7})?$/.test(rawAmount.trim())) return bad;
    try {
      amount = toStroops(rawAmount.trim());
    } catch {
      return bad;
    }
    if (BigInt(amount) <= 0n) return bad;
  }
  return { request: { to, token, amount, note: cleanNote(q.get("note") ?? "") }, invalid: false };
}
