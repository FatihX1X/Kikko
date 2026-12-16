import type { SwapQuoteResponse } from "@kikko/sdk";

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
