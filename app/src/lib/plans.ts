import { toStroops } from "@kikko/sdk";
import { normalizeAmount } from "./format";

const ONE = 10_000_000n;

export const REPEAT_CHOICES: { seconds: number; label: string }[] = [
  { seconds: 3_600, label: "Every hour" },
  { seconds: 86_400, label: "Every day" },
  { seconds: 7 * 86_400, label: "Every week" },
  { seconds: 30 * 86_400, label: "Every 30 days" },
];

export const ORDER_LIFETIMES: { seconds: number; label: string }[] = [
  { seconds: 86_400, label: "1 day" },
  { seconds: 7 * 86_400, label: "7 days" },
  { seconds: 30 * 86_400, label: "30 days" },
  { seconds: 90 * 86_400, label: "90 days" },
];

/** Selling a pair's first token for the second, or buying the first with the second. */
export type OrderSide = "sell" | "buy";

/** Parses a price (the pair's first token in the second) into stroops (7 decimals); throws on bad input. */
export function parsePrice(text: string): bigint {
  const p = BigInt(toStroops(normalizeAmount(text)));
  if (p <= 0n) throw new Error("Price must be greater than zero");
  return p;
}

const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/**
 * The least the order must get back, from the price of the pair's first token
 * in the second. Selling the first gets amount × price, buying it amount ÷ price.
 * Rounded up, so the order never fills below the price asked.
 */
export function minOutFor(side: OrderSide, amountIn: bigint, price: bigint): bigint {
  if (amountIn <= 0n || price <= 0n) throw new Error("Amount and price must be greater than zero");
  return side === "sell" ? ceilDiv(amountIn * price, ONE) : ceilDiv(amountIn * ONE, price);
}

/** The price of the pair's first token in the second that a trade works out to. */
export function priceOf(side: OrderSide, amountIn: bigint, amountOut: bigint): number {
  if (amountIn <= 0n || amountOut <= 0n) return 0;
  return side === "sell" ? Number(amountOut) / Number(amountIn) : Number(amountIn) / Number(amountOut);
}

/** "in 3 h", "in 2 days", "now" for a moment in Unix seconds. */
export function untilText(at: number, now: number): string {
  const s = at - now;
  if (s <= 0) return "now";
  if (s < 3_600) return `in ${Math.max(1, Math.round(s / 60))} min`;
  if (s < 2 * 86_400) return `in ${Math.round(s / 3_600)} h`;
  return `in ${Math.round(s / 86_400)} days`;
}
