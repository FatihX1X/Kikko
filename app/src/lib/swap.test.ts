import { describe, expect, it } from "vitest";
import { minimumOut, rateText, SLIPPAGE_BPS } from "./swap";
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
    expect(describeAction({ type: "swap", account: vault, tokenIn: "XLM", amountIn: "50000000", minOut: "1" })).toBe(
      "Swap 5 XLM for USDC",
    );
  });
});
