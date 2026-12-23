import { describe, expect, it } from "vitest";
import type { SecurityResponse } from "@kikko/sdk";
import {
  allowanceLeft,
  approvalsFor,
  durationText,
  guardiansChangeWait,
  parseRecoverHash,
  recoverHashFor,
  recoverLinkFor,
  recoveryWait,
  timeLeft,
} from "./security";

const VAULT = "CDJ5ICDIJQNSTJVQQVQXAKBEFOGUDVUCR2PWDZWRAJKHL47S46EHBM5L";
const HASH = "ab".repeat(32);

function security(over: Partial<SecurityResponse> = {}): SecurityResponse {
  return {
    vault: VAULT,
    now: 1_000,
    guard: null,
    guardChange: null,
    scheduled: [],
    guardians: null,
    guardiansChange: null,
    votes: [],
    recovery: null,
    locked: false,
    changesWait: true,
    hasBackup: false,
    upToDate: true,
    offeredCode: null,
    ...over,
  };
}

describe("recovery links", () => {
  it("round-trip a vault and key", () => {
    const hash = recoverHashFor({ vault: VAULT, keyHash: HASH });
    expect(hash).toBe(`#/recover/${VAULT}/${HASH}`);
    expect(parseRecoverHash(hash)).toEqual({ vault: VAULT, keyHash: HASH });
    expect(parseRecoverHash(hash.toUpperCase().replace("#/RECOVER/", "#/recover/").replace(VAULT.toUpperCase(), VAULT))).toEqual({
      vault: VAULT,
      keyHash: HASH,
    });
    expect(recoverLinkFor({ vault: VAULT, keyHash: HASH }, "https://kikko.app/#/pay/x")).toBe(`https://kikko.app/${hash}`);
  });

  it("ignore other links and refuse broken ones", () => {
    expect(parseRecoverHash("#/pay/" + VAULT)).toBeNull();
    expect(parseRecoverHash(`#/recover/${VAULT}`)).toBeNull();
    expect(parseRecoverHash(`#/recover/GABC/${HASH}`)).toBeNull();
    expect(parseRecoverHash(`#/recover/${VAULT}/${HASH.slice(2)}`)).toBeNull();
  });
});

describe("waiting times", () => {
  it("read the way people say them", () => {
    expect(durationText(3600)).toBe("1 hour");
    expect(durationText(24 * 3600)).toBe("24 hours");
    expect(durationText(3 * 24 * 3600)).toBe("3 days");
    expect(durationText(5400)).toBe("1 hour 30 minutes");
    expect(durationText(120)).toBe("2 minutes");
    expect(durationText(1)).toBe("1 second");
    expect(durationText(3599)).toBe("1 hour");
    expect(durationText(59)).toBe("59 seconds");
    expect(timeLeft(1_060, 1_000)).toBe("1 minute");
    expect(timeLeft(1_000, 1_000)).toBeNull();
  });
});

describe("the daily allowance", () => {
  const limits = [{ token: "XLM" as const, tokenContract: "C1", amount: "1000", spent: "300" }];
  it("is what is left today for guarded tokens only", () => {
    const s = security({ guard: { limits, delay: 86_400, periodStart: 0 } });
    expect(allowanceLeft(s, "XLM")).toBe(700n);
    expect(allowanceLeft(s, "USDC")).toBeNull();
    expect(allowanceLeft(null, "XLM")).toBeNull();
    const over = security({ guard: { limits: [{ ...limits[0], spent: "1200" }], delay: 60, periodStart: 0 } });
    expect(allowanceLeft(over, "XLM")).toBe(0n);
  });
});

describe("recovery approvals", () => {
  it("count only current guardians backing the key", () => {
    const s = security({
      guardians: { guardians: ["CA", "CB", "CC"], threshold: 2, delay: 3600 },
      votes: [
        { guardian: "CA", keyHash: HASH },
        { guardian: "CB", keyHash: "cd".repeat(32) },
        { guardian: "CX", keyHash: HASH },
      ],
    });
    expect(approvalsFor(s, HASH)).toEqual({ have: 1, need: 2 });
    expect(approvalsFor(security(), HASH)).toEqual({ have: 0, need: 0 });
  });
});

describe("recovery and guardian waits", () => {
  const guard = { limits: [], delay: 86_400, periodStart: 0 };
  const people = (threshold: number) => ({ guardians: ["CA", "CB"], threshold, delay: 3_600 });
  it("one person waits at least the waiting period; two or more only their own delay", () => {
    expect(recoveryWait(security({ guard, guardians: people(1) }))).toBe(86_400);
    expect(recoveryWait(security({ guard, guardians: people(2) }))).toBe(3_600);
    // Vault code from before that rule.
    expect(recoveryWait(security({ guard, guardians: people(2), changesWait: false }))).toBe(86_400);
    expect(recoveryWait(security())).toBe(0);
  });
  it("changing trusted people waits the longer delay, and not at all the first time without a guard", () => {
    expect(guardiansChangeWait(security())).toBe(0);
    expect(guardiansChangeWait(security({ guardians: people(2) }))).toBe(3_600);
    expect(guardiansChangeWait(security({ guard, guardians: people(2) }))).toBe(86_400);
    expect(guardiansChangeWait(security({ guard }))).toBe(86_400);
    expect(guardiansChangeWait(security({ guard, changesWait: false }))).toBe(0);
  });
});

describe("security actions in one line", () => {
  it("say what the signature does", async () => {
    const { describeAction } = await import("./describe");
    expect(describeAction({ type: "setGuard", account: VAULT, limits: [], delay: 0 })).toBe("Turn off the waiting period");
    expect(describeAction({ type: "scheduleTransfer", account: VAULT, token: "XLM", to: VAULT, amount: "50000000" })).toMatch(
      /^Schedule sending 5 XLM to /,
    );
    expect(describeAction({ type: "approveRecovery", account: VAULT, vault: VAULT, keyHash: HASH })).toMatch(/^Approve the recovery of /);
    expect(describeAction({ type: "withdrawApproval", account: VAULT, vault: VAULT })).toMatch(/^Take back your approval for /);
    expect(describeAction({ type: "cancelGuardiansChange", account: VAULT })).toBe("Cancel the change of trusted people");
    expect(describeAction({ type: "upgradeVault", account: VAULT, wasmHash: "ab".repeat(32) })).toBe("Update your vault's code to version abababab");
  });
});
