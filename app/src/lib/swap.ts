import { SWAP_PAIRS, type RelayerInfo, type SwapPair, type SwapQuoteResponse } from "@kikko/sdk";

type Pools = Pick<RelayerInfo, "features" | "pools"> | null | undefined;

/** The pairs this Kikko service has a swap pool for. */
export function pairsOf(info: Pools): SwapPair[] {
  return info?.features?.swap === true ? SWAP_PAIRS.filter((p) => Boolean(info.pools?.[p])) : [];
}

/** The addresses of those pools. */
export function poolsOf(info: Pools): string[] {
  return pairsOf(info).map((p) => info!.pools![p]!);
}

/** "EURC/XLM pool" for the address of one of our pools, null for any other. */
export function poolName(info: Pools, address: string): string | null {
  const pair = pairsOf(info).find((p) => info!.pools![p] === address);
  return pair ? `${pair} pool` : null;
}

/** How far the price may move against the user before a swap is refused: 1%. */
export const SLIPPAGE_BPS = 100;

/** The least the user accepts for a quoted `amountOut` (stroops), or null if that rounds to nothing. */
export function minimumOut(amountOut: string, slippageBps = SLIPPAGE_BPS): string | null {
  const min = (BigInt(amountOut) * BigInt(10_000 - slippageBps)) / 10_000n;
  return min > 0n ? min.toString() : null;
}

/** "1 XLM ≈ 2.3104 USDC", from what the quote pays out. */
export function rateText(q: Pick<SwapQuoteResponse, "tokenIn" | "tokenOut" | "amountIn" | "amountOut">): string {
  const scaled = (BigInt(q.amountOut) * 10_000n) / BigInt(q.amountIn);
  const whole = scaled / 10_000n;
  const frac = (scaled % 10_000n).toString().padStart(4, "0");
  return `1 ${q.tokenIn} ≈ ${whole.toLocaleString("en")}.${frac} ${q.tokenOut}`;
}

const PRICE_SCALE = 10n ** 18n;

/** USD value of `stroops` of a token priced `price18` (USD per token times 10^18), in 10^-7 USD. */
export function usdValue(stroops: string | bigint, price18: string | bigint): bigint {
  return (BigInt(stroops) * BigInt(price18)) / PRICE_SCALE;
}

/** "$1,234.56" from 10^-7 USD. */
export function formatUsd(value: bigint): string {
  const cents = value / 100_000n;
  const whole = (cents / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `$${whole}.${(cents % 100n).toString().padStart(2, "0")}`;
}

/** "$0.1183" from a feed price (USD per token times 10^18), to 4 decimals. */
export function formatPrice(price18: string | bigint): string {
  const tenThousandths = (BigInt(price18) * 10_000n) / PRICE_SCALE;
  return `$${(tenThousandths / 10_000n).toString()}.${(tenThousandths % 10_000n).toString().padStart(4, "0")}`;
}

/** Part of the pool, "12.34%", from shares out of a total. */
export function sharePercent(shares: string | bigint, total: string | bigint): string {
  const t = BigInt(total);
  if (t <= 0n) return "0%";
  const bp = (BigInt(shares) * 10_000n) / t;
  return `${bp / 100n}.${(bp % 100n).toString().padStart(2, "0")}%`;
}

/** `amount` scaled by `percent` (0 to 100), rounded down. */
export function percentOf(amount: string | bigint, percent: number): bigint {
  return (BigInt(amount) * BigInt(Math.round(percent))) / 100n;
}

interface ActivityLeg {
  hash: string;
  kind: string;
  counterparty: string | null;
}

/**
 * What a transfer to or from one of the swap pools was, from the other legs of the
 * same transaction: one in and one out is a swap; only outs add liquidity and
 * only ins take it out. Null for anything that is not a pool transfer.
 */
export function poolMove(item: ActivityLeg, all: ActivityLeg[], pools: readonly string[]): "swap" | "add" | "remove" | null {
  const pool = item.counterparty;
  if (!pool || !pools.includes(pool) || (item.kind !== "in" && item.kind !== "out")) return null;
  const legs = all.filter((a) => a.hash === item.hash && a.counterparty === pool);
  const ins = legs.some((a) => a.kind === "in");
  const outs = legs.some((a) => a.kind === "out");
  if (ins && outs) return "swap";
  return item.kind === "out" ? "add" : "remove";
}
