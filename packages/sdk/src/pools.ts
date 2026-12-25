import { pairTokens, type SwapPoolResponse, type TokenSymbol } from "./api.js";

type Pool = Pick<SwapPoolResponse, "pair" | "reserves" | "prices" | "feePerMille">;

const PRICE_SCALE = 10n ** 18n;

/** Below this much on either side, in 10^-7 USD, a pool is called low on liquidity: $500. */
export const LOW_LIQUIDITY = 500n * 10_000_000n;

/** Does a pool hold so little of one of its tokens that everyday swaps can empty it? */
export function isLowOnLiquidity(pool: Pool): boolean {
  return pool.reserves.some((r, i) => (BigInt(r) * BigInt(pool.prices[i])) / PRICE_SCALE < LOW_LIQUIDITY);
}

/**
 * The most of `tokenIn` (stroops) a pool can swap right now: it cannot pay out
 * more than it holds. 1% is left aside, so that a small move of the price
 * between asking and swapping does not go over it.
 */
export function mostSwappable(pool: Pool, tokenIn: TokenSymbol): bigint {
  const i = pairTokens(pool.pair).indexOf(tokenIn);
  if (i < 0) return 0n;
  const priceIn = BigInt(pool.prices[i]) * BigInt(1000 - pool.feePerMille);
  if (priceIn <= 0n) return 0n;
  return (BigInt(pool.reserves[1 - i]) * BigInt(pool.prices[1 - i]) * 990n) / priceIn;
}
