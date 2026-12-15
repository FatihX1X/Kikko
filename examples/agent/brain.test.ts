import { describe, expect, it } from "vitest";
import type { AgentInfo } from "@kikko/sdk";
import {
  allowances,
  bar,
  DAY_LEDGERS,
  DEFAULT_TASKS,
  decide,
  duration,
  ONE,
  overspendAmount,
  parseArgs,
  parseTasks,
  periodText,
  plan,
} from "./brain.js";

const MERCHANT = "GDGGCTPK6WWFSMDGMXK3HVGOIWLSLWMJA3YXJ27K3AF6QFEPPFHMN7YH";
const OTHER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

function agent(spent = "0", recipients: string[] = []): AgentInfo {
  return {
    id: "ab".repeat(32),
    limits: [{ token: "XLM", tokenContract: "C", amount: (20n * ONE).toString(), spent }],
    recipients,
    periodLedgers: DAY_LEDGERS,
    expiresLedger: 1000,
    periodStart: 0,
    expired: false,
  };
}

describe("allowances", () => {
  it("reports what is left and never goes below zero", () => {
    expect(allowances(agent((5n * ONE).toString()))).toEqual([
      { token: "XLM", limit: 20n * ONE, spent: 5n * ONE, remaining: 15n * ONE },
    ]);
    expect(allowances(agent((25n * ONE).toString()))[0].remaining).toBe(0n);
  });

  it("ignores limits for tokens the deployment does not name", () => {
    const a = agent();
    a.limits.push({ token: null, tokenContract: "C2", amount: "1", spent: "0" });
    expect(allowances(a)).toHaveLength(1);
  });
});

describe("decide and plan", () => {
  it("pays within the limit and skips what does not fit", () => {
    const decisions = plan(DEFAULT_TASKS, allowances(agent()), [], MERCHANT);
    expect(decisions.map((d) => d.kind)).toEqual(["pay", "pay", "pay", "skip", "pay"]);
    const skipped = decisions[3];
    expect(skipped.kind === "skip" && skipped.reason).toBe("costs 12 XLM, only 7 XLM left in this period");
    const paid = decisions.filter((d) => d.kind === "pay").reduce((s, d) => s + (d.kind === "pay" ? d.amount : 0n), 0n);
    expect(paid).toBe(15n * ONE);
  });

  it("pays the task's own recipient or the merchant", () => {
    const left = allowances(agent());
    expect(decide({ service: "a", price: "1", token: "XLM" }, left, [], MERCHANT)).toMatchObject({ to: MERCHANT, amount: ONE });
    expect(decide({ service: "a", price: "1", token: "XLM", to: OTHER }, left, [], MERCHANT)).toMatchObject({ to: OTHER });
  });

  it("follows the vault's recipient list and token limits", () => {
    const left = allowances(agent("0", [MERCHANT]));
    expect(decide({ service: "a", price: "1", token: "XLM", to: OTHER }, left, [MERCHANT], MERCHANT)).toMatchObject({
      kind: "skip",
      reason: "the vault does not allow this recipient",
    });
    expect(decide({ service: "a", price: "1", token: "USDC" }, left, [], MERCHANT)).toMatchObject({
      kind: "skip",
      reason: "this key may not spend USDC",
    });
  });
});

describe("overspendAmount", () => {
  it("asks for one unit more than is left when the vault holds it", () => {
    expect(overspendAmount(5n * ONE, 100n * ONE)).toBe(6n * ONE);
  });
  it("falls back to the whole balance, or gives up when the balance is the real limit", () => {
    expect(overspendAmount(5n * ONE, 5n * ONE + 3n)).toBe(5n * ONE + 3n);
    expect(overspendAmount(5n * ONE, 5n * ONE)).toBeNull();
    expect(overspendAmount(5n * ONE, ONE)).toBeNull();
  });
});

describe("parseTasks", () => {
  it("reads a task list and defaults the token to XLM", () => {
    expect(parseTasks([{ service: " Data ", price: 2.5 }])).toEqual([{ service: "Data", price: "2.5", token: "XLM" }]);
  });
  it("rejects bad input with a readable message", () => {
    expect(() => parseTasks([])).toThrow("non-empty");
    expect(() => parseTasks([{ price: "1" }])).toThrow('Task 1: "service" is missing');
    expect(() => parseTasks([{ service: "x", price: "1", token: "BTC" }])).toThrow("XLM or USDC");
    expect(() => parseTasks([{ service: "x", price: "0" }])).toThrow("above zero");
    expect(() => parseTasks([{ service: "x", price: "abc" }])).toThrow("Invalid amount");
  });
});

describe("text helpers", () => {
  it("formats periods and durations", () => {
    expect(periodText(DAY_LEDGERS)).toBe("per day");
    expect(periodText(720)).toBe("every 1 h");
    expect(duration(45 * 60)).toBe("45 min");
    expect(duration(86_400)).toBe("1 day");
    expect(duration(7 * 86_400)).toBe("7 days");
    expect(duration(-5)).toBe("1 min");
  });
  it("draws a bar of the spent share", () => {
    expect(bar(5n, 20n, 4)).toBe("█░░░");
    expect(bar(30n, 20n, 4)).toBe("████");
    expect(bar(0n, 0n, 3)).toBe("░░░");
  });
});

describe("parseArgs", () => {
  it("reads the options", () => {
    expect(parseArgs(["--dry-run", "--delay", "0", "--to", OTHER, "--no-guardrails"])).toMatchObject({
      dryRun: true,
      delaySeconds: 0,
      to: OTHER,
      guardrails: false,
    });
    expect(parseArgs([])).toMatchObject({ dryRun: false, guardrails: true, delaySeconds: 1.5 });
  });
  it("rejects unknown or incomplete options", () => {
    expect(() => parseArgs(["--fast"])).toThrow("Unknown option --fast");
    expect(() => parseArgs(["--tasks"])).toThrow("--tasks needs a value");
    expect(() => parseArgs(["--delay", "-1"])).toThrow();
  });
});
