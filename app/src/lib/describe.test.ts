import { describe, expect, it } from "vitest";
import { formatId, ledgerToDate } from "./describe";

describe("formatId", () => {
  it("shows the first 16 hex characters in groups of four", () => {
    expect(formatId("0123456789abcdef0123456789abcdef")).toBe("0123-4567-89AB-CDEF");
  });
});

describe("ledgerToDate", () => {
  it("adds five seconds per ledger", () => {
    const now = Date.UTC(2026, 11, 20);
    expect(ledgerToDate(1200, 1000, now).getTime()).toBe(now + 1000 * 1000);
    expect(ledgerToDate(900, 1000, now).getTime()).toBe(now - 500 * 1000);
  });
});
