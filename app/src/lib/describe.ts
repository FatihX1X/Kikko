import type { Action, InvocationSummary, RelayerInfo, TokenSymbol } from "@kikko/sdk";
import { displayAmount, shortAddress } from "./format";

export function tokenSymbolOf(info: RelayerInfo, contract: string): TokenSymbol | null {
  for (const symbol of Object.keys(info.tokens) as TokenSymbol[]) {
    if (info.tokens[symbol] === contract) return symbol;
  }
  return null;
}

const who = (addr: string, self: string) => (addr === self ? "you" : shortAddress(addr, 6, 6));

/** One readable sentence for what a signature would allow. */
export function sentence(s: InvocationSummary, info: RelayerInfo, self: string): string {
  const symbol = tokenSymbolOf(info, s.contract);
  if (s.fn === "transfer" && s.args.length === 3 && symbol) {
    const [from, to, amount] = s.args;
    try {
      return `Transfer ${displayAmount(BigInt(amount as bigint))} ${symbol} from ${who(String(from), self)} to ${who(String(to), self)}`;
    } catch {
      /* fall through to the generic text */
    }
  }
  if (s.fn === "create_contract") return "Create a new contract";
  const target = symbol ?? shortAddress(s.contract, 6, 6);
  return `Call ${s.fn} on ${target}`;
}

/** True only when the authorization is exactly the transfer the user asked for. */
export function matchesTransfer(
  s: InvocationSummary,
  action: Extract<Action, { type: "transfer" }>,
  info: RelayerInfo,
): boolean {
  if (s.contract !== info.tokens[action.token] || s.fn !== "transfer" || s.args.length !== 3) {
    return false;
  }
  // A transfer must not carry any nested calls.
  if (s.subInvocations.length !== 0) return false;
  try {
    return (
      String(s.args[0]) === action.from &&
      String(s.args[1]) === action.to &&
      BigInt(s.args[2] as bigint) === BigInt(action.amount)
    );
  } catch {
    return false;
  }
}

/** JSON for the "technical details" view (bigint-safe). */
export function prettySummary(s: InvocationSummary): string {
  return JSON.stringify(s, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
}

/** Seconds per ledger, roughly. */
export const LEDGER_SECONDS = 5;

/** A signer or agent id (hex sha256) as `ABCD-EF01-2345-6789`. */
export function formatId(hex: string): string {
  const h = hex.toLowerCase().replace(/[^0-9a-f]/g, "").slice(0, 16);
  return (h.match(/.{1,4}/g) ?? []).join("-").toUpperCase();
}

/** Estimated date of a ledger, from a ledger number known to be current. */
export function ledgerToDate(ledger: number, latestLedger: number, now = Date.now()): Date {
  return new Date(now + (ledger - latestLedger) * LEDGER_SECONDS * 1000);
}

export function formatDate(d: Date): string {
  return d.toLocaleDateString("en", { year: "numeric", month: "short", day: "numeric" });
}
