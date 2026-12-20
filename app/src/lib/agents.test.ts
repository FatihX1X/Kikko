import { describe, expect, it } from "vitest";
import {
  buildAddAgentAction,
  expiryText,
  LEDGERS_PER_DAY,
  parseLimits,
  parseRecipients,
  periodName,
  PERIODS,
} from "./agents";
import { VAULT } from "./entries.testutil";

const G = "GDATKIQPAOAAJ5JXLVQWLT7VNGZHCAH2A2PYVZ3FPU6N3JV5RF7KGC5B";

describe("parseLimits", () => {
  it("needs at least one limit", () => {
    expect(parseLimits({ XLM: "", USDC: " ", EURC: "" }).error).toMatch(/Set a limit/);
  });
  it("converts amounts to stroops", () => {
    expect(parseLimits({ XLM: "10", USDC: "2,5", EURC: "" }).limits).toEqual([
      { token: "XLM", amount: "100000000" },
      { token: "USDC", amount: "25000000" },
    ]);
    expect(parseLimits({ XLM: "", USDC: "1", EURC: "" }).limits).toEqual([{ token: "USDC", amount: "10000000" }]);
  });
  it("rejects bad and zero amounts", () => {
    expect(parseLimits({ XLM: "abc", USDC: "", EURC: "" }).error).toMatch(/XLM/);
    expect(parseLimits({ XLM: "0", USDC: "", EURC: "" }).error).toMatch(/greater than zero/);
    expect(parseLimits({ XLM: "1,000", USDC: "" }).error).toMatch(/XLM/);
  });
});

describe("parseRecipients", () => {
  it("allows empty (anyone), G and C addresses, and removes duplicates", () => {
    expect(parseRecipients("").recipients).toEqual([]);
    expect(parseRecipients(`${G}\n${VAULT}, ${G}`).recipients).toEqual([G, VAULT]);
  });
  it("rejects invalid addresses and more than 10", () => {
    expect(parseRecipients("hello").error).toMatch(/valid Stellar/);
    const many = Array.from({ length: 11 }, (_, i) => `C${"A".repeat(54)}${i}`);
    expect(parseRecipients(many.join("\n")).error).toBeTruthy();
  });
});

describe("buildAddAgentAction", () => {
  const base = {
    account: VAULT,
    publicKey: "AAAA",
    limits: [{ token: "XLM" as const, amount: "1" }],
    recipients: [],
    periodLedgers: PERIODS[0].ledgers,
    validityDays: 30,
    latestLedger: 1000,
  };
  it("sets the expiry from the latest ledger", () => {
    expect(buildAddAgentAction(base).expiresLedger).toBe(1000 + 30 * LEDGERS_PER_DAY);
  });
  it("keeps validity within 180 days and needs a limit", () => {
    expect(() => buildAddAgentAction({ ...base, validityDays: 181 })).toThrow(/180/);
    expect(() => buildAddAgentAction({ ...base, validityDays: 0 })).toThrow();
    expect(buildAddAgentAction({ ...base, validityDays: 180 }).expiresLedger - 1000).toBe(3_110_400);
    expect(() => buildAddAgentAction({ ...base, limits: [] })).toThrow();
    expect(() => buildAddAgentAction({ ...base, periodLedgers: 5 })).toThrow();
  });
});

describe("labels", () => {
  it("names periods", () => {
    expect(periodName(17280)).toBe("day");
    expect(periodName(120960)).toBe("week");
    expect(periodName(518400)).toBe("month");
  });
  it("shows expiry", () => {
    expect(expiryText({ expired: true, expiresLedger: 5000 }, 100)).toBe("Expired");
    expect(expiryText({ expired: false, expiresLedger: 50 }, 100)).toBe("Expired");
    expect(expiryText({ expired: false, expiresLedger: 100 + 17280 }, 100, Date.UTC(2026, 11, 20, 12))).toMatch(/Dec 21, 2026/);
  });
});
