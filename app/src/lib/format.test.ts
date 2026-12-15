import { describe, expect, it } from "vitest";
import { isAmbiguousSubmitError, normalizeAmount } from "./format";

describe("normalizeAmount", () => {
  it("accepts plain and decimal numbers", () => {
    expect(normalizeAmount("12.5")).toBe("12.5");
    expect(normalizeAmount(" 3 ")).toBe("3");
    expect(normalizeAmount("5.")).toBe("5");
    expect(normalizeAmount("1000")).toBe("1000");
  });

  it("reads a single comma as a decimal when it is not a thousands pattern", () => {
    expect(normalizeAmount("12,5")).toBe("12.5");
    expect(normalizeAmount("0,25")).toBe("0.25");
    expect(normalizeAmount("0,250")).toBe("0.250");
    expect(normalizeAmount("1,2345678")).toBe("1.2345678");
    expect(normalizeAmount("1234,567")).toBe("1234.567");
  });

  it("rejects thousands separators", () => {
    for (const bad of ["1,000", "12,345", "123,456", "12,345,678", "1,000.50", "1,000,000"]) {
      expect(() => normalizeAmount(bad)).toThrow(/dot or a single comma/);
    }
  });
});

describe("isAmbiguousSubmitError", () => {
  it("flags lost connections and gateway errors", () => {
    expect(isAmbiguousSubmitError(new TypeError("Failed to fetch"))).toBe(true);
    expect(isAmbiguousSubmitError(new Error("Request failed (502)"))).toBe(true);
    expect(isAmbiguousSubmitError(new Error("Bad Gateway"))).toBe(true);
    expect(isAmbiguousSubmitError(new Error("The request timed out"))).toBe(true);
  });
  it("does not flag explicit refusals", () => {
    expect(isAmbiguousSubmitError(new Error("Signature expired"))).toBe(false);
    expect(isAmbiguousSubmitError(new Error("Invalid amount"))).toBe(false);
  });
});
