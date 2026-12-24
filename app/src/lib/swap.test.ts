import { describe, expect, it } from "vitest";
import {
  formatPrice,
  formatUsd,
  minimumOut,
  pairsOf,
  percentOf,
  poolMove,
  poolName,
  poolsOf,
  rateText,
  sharePercent,
  SLIPPAGE_BPS,
  usdValue,
} from "./swap";
import { describeAction } from "./describe";

describe("swap helpers", () => {
  it("accepts at most 1% less than the quote", () => {
    expect(SLIPPAGE_BPS).toBe(100);
    expect(minimumOut("1000000")).toBe("990000");
    expect(minimumOut("99")).toBe("98");
    // A quote this small would round to nothing: refuse instead of accepting zero.
    expect(minimumOut("1")).toBeNull();
  });

  it("shows the price for one unit", () => {
    expect(rateText({ tokenIn: "XLM", tokenOut: "USDC", amountIn: "100000000", amountOut: "231000000" })).toBe(
      "1 XLM ≈ 2.3100 USDC",
    );
    expect(rateText({ tokenIn: "USDC", tokenOut: "XLM", amountIn: "10000000", amountOut: "43000000" })).toBe(
      "1 USDC ≈ 4.3000 XLM",
    );
  });

  it("describes a swap in one line", () => {
    const vault = "C".padEnd(56, "A");
    expect(describeAction({ type: "swap", account: vault, tokenIn: "XLM", tokenOut: "EURC", amountIn: "50000000", minOut: "1" })).toBe(
      "Swap 5 XLM for EURC",
    );
  });
});

describe("pool helpers", () => {
  const XLM_USD = "118269975607455400"; // $0.1182..., as the feed gives it

  it("values tokens in dollars", () => {
    // 1,000 XLM at $0.11827 = $118.26
    expect(formatUsd(usdValue("10000000000", XLM_USD))).toBe("$118.26");
    expect(formatUsd(12_345_678_900_000n)).toBe("$1,234,567.89");
    expect(formatPrice(XLM_USD)).toBe("$0.1182");
    expect(formatPrice("999803390000000000")).toBe("$0.9998");
  });

  it("shows a share of the pool and parts of an amount", () => {
    expect(sharePercent("1", "4")).toBe("25.00%");
    expect(sharePercent("1", "3")).toBe("33.33%");
    expect(sharePercent("5", "0")).toBe("0%");
    expect(percentOf("1001", 50)).toBe(500n);
    expect(percentOf("1001", 100)).toBe(1001n);
  });

  it("tells swaps from liquidity moves by the other legs of the transaction", () => {
    const pool = "CPOOL";
    const pools = ["COTHER", pool];
    const legs = [
      { hash: "a", kind: "out", counterparty: pool },
      { hash: "a", kind: "in", counterparty: pool },
      { hash: "b", kind: "out", counterparty: pool },
      { hash: "b", kind: "out", counterparty: pool },
      { hash: "c", kind: "in", counterparty: pool },
      { hash: "d", kind: "out", counterparty: "GSOMEONE" },
    ];
    expect(poolMove(legs[0], legs, pools)).toBe("swap");
    expect(poolMove(legs[1], legs, pools)).toBe("swap");
    expect(poolMove(legs[2], legs, pools)).toBe("add");
    expect(poolMove(legs[4], legs, pools)).toBe("remove");
    expect(poolMove(legs[5], legs, pools)).toBeNull();
    expect(poolMove(legs[0], legs, [])).toBeNull();
    // Moves with two different pools in one transaction do not make a swap at either.
    const two = [
      { hash: "e", kind: "out", counterparty: pool },
      { hash: "e", kind: "in", counterparty: "COTHER" },
    ];
    expect(poolMove(two[0], two, pools)).toBe("add");
    expect(poolMove(two[1], two, pools)).toBe("remove");
  });

  it("offers only the pairs that have a pool", () => {
    const info = { features: { swap: true }, pools: { "EURC/XLM": "C2", "XLM/USDC": "C1" } } as never;
    expect(pairsOf(info)).toEqual(["XLM/USDC", "EURC/XLM"]);
    expect(poolsOf(info)).toEqual(["C1", "C2"]);
    expect(poolName(info, "C2")).toBe("EURC/XLM pool");
    expect(poolName(info, "C9")).toBeNull();
    expect(pairsOf({ features: { swap: false }, pools: { "XLM/USDC": "C1" } } as never)).toEqual([]);
    expect(pairsOf(null)).toEqual([]);
  });
});
