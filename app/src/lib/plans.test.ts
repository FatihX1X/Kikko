import { describe, expect, it } from "vitest";
import { minOutFor, parsePrice, priceOf, untilText } from "./plans";

const X = (n: number) => BigInt(Math.round(n * 1e7));

describe("price orders", () => {
  it("turns a price into the least to get back", () => {
    const p = parsePrice("0.4");
    expect(minOutFor("sell", X(100), p)).toBe(X(40)); // sell 100 XLM at 0.40 → 40 USDC
    expect(minOutFor("buy", X(40), p)).toBe(X(100)); // spend 40 USDC at 0.40 → 100 XLM
    // rounds up, never below the asked price
    expect(minOutFor("buy", 1n, parsePrice("3"))).toBe(1n);
  });

  it("refuses bad prices", () => {
    expect(() => parsePrice("0")).toThrow();
    expect(() => parsePrice("abc")).toThrow();
    expect(() => minOutFor("sell", 0n, 1n)).toThrow();
  });

  it("reads a price back from a quote", () => {
    expect(priceOf("sell", X(100), X(40))).toBeCloseTo(0.4);
    expect(priceOf("buy", X(40), X(100))).toBeCloseTo(0.4);
    expect(priceOf("sell", 0n, 1n)).toBe(0);
  });

  it("says when something happens", () => {
    expect(untilText(100, 200)).toBe("now");
    expect(untilText(700, 100)).toBe("in 10 min");
    expect(untilText(100 + 5 * 3600, 100)).toBe("in 5 h");
    expect(untilText(100 + 9 * 86400, 100)).toBe("in 9 days");
  });
});
