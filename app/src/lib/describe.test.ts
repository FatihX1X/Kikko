import { describe, expect, it } from "vitest";
import { keypairFromSeed, toBase64, type RelayerInfo } from "@kikko/sdk";
import { describeAction, formatId, ledgerToDate } from "./describe";
import { TREASURY, VAULT } from "./entries.testutil";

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

describe("describeAction", () => {
  const key = toBase64(keypairFromSeed(new Uint8Array(32).fill(3)).publicKey);
  it("describes every treasury action", () => {
    expect(describeAction({ type: "transfer", token: "XLM", from: TREASURY, to: VAULT, amount: "125000000" })).toMatch(/^Send 12\.5 XLM to /);
    expect(describeAction({ type: "addSigner", treasury: TREASURY, publicKey: key })).toMatch(/^Add signer [0-9A-F]{4}-/);
    expect(describeAction({ type: "removeSigner", treasury: TREASURY, signer: "ab".repeat(32) })).toBe("Remove signer ABAB-ABAB-ABAB-ABAB");
    expect(describeAction({ type: "setThreshold", treasury: TREASURY, threshold: 2 })).toBe("Require 2 approvals");
    expect(describeAction({ type: "setThreshold", treasury: TREASURY, threshold: 1 })).toBe("Require 1 approval");
  });
  it("does not crash on unknown actions", () => {
    expect(describeAction({ type: "nope" } as never)).toBe("Unknown action");
    void ({} as RelayerInfo);
  });
});
