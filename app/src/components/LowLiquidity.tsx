import { isLowOnLiquidity, mostSwappable, pairTokens, type SwapPoolResponse, type TokenSymbol } from "@kikko/sdk";
import { displayAmount } from "../lib/format";

/** Says that a pool is small, and how much of `tokenIn` it can swap. Nothing for a pool with enough in it. */
export function LowLiquidity({ pool, tokenIn }: { pool: SwapPoolResponse | null; tokenIn?: TokenSymbol }) {
  if (!pool || !isLowOnLiquidity(pool)) return null;
  const tag = <span className="tag tag-warn">Low liquidity</span>;
  if (!tokenIn) return tag;
  const [a, b] = pairTokens(pool.pair);
  const tokenOut = tokenIn === a ? b : a;
  return (
    <p className="low-liquidity muted small">
      {tag} This pool holds {displayAmount(pool.reserves[tokenOut === a ? 0 : 1], 2)} {tokenOut}. Swap up to{" "}
      {displayAmount(mostSwappable(pool, tokenIn).toString(), 2)} {tokenIn} at a time.
    </p>
  );
}
