import { describe, expect, it } from "vitest";
import type { Action } from "@kikko/sdk";
import { holdsAnything, moveLegacyVault, type LegacyVault, type MoveSteps } from "./legacy";
import { SentUnsure } from "./signing";

const OLD = "COLD";
const NEW = "CNEW";
const vault = (over: Partial<LegacyVault> = {}): LegacyVault => ({
  address: OLD,
  balances: { XLM: "100", USDC: "0", EURC: "7" },
  earn: { shares: "500", XLM: "1000", USDC: "2000" },
  ...over,
});

function steps(after: LegacyVault["balances"][], fail?: (a: Action) => Error | null) {
  const ran: [string, Action][] = [];
  const s: MoveSteps = {
    run: async (a, signer) => {
      ran.push([signer, a]);
      const e = fail?.(a);
      if (e) throw e;
      return { hash: "ab" };
    },
    balances: async () => (after.length > 1 ? after.shift()! : after[0]),
    shares: async () => "400",
    wait: async () => undefined,
  };
  return { s, ran };
}

describe("moving a vault from before an update", () => {
  it("counts a vault whose funds are all in the pool", () => {
    const empty = { XLM: "0", USDC: "0", EURC: "0" };
    expect(holdsAnything(vault({ balances: empty }))).toBe(true);
    expect(holdsAnything(vault({ balances: empty, earn: { shares: "0", XLM: "0", USDC: "0" } }))).toBe(false);
    expect(holdsAnything(vault({ balances: empty, earn: undefined }))).toBe(false);
  });

  it("takes the pool share out, moves every coin, and puts the share back in", async () => {
    // The first read is still from before the payout.
    const { s, ran } = steps([vault().balances, { XLM: "1090", USDC: "1995", EURC: "7" }]);
    expect(await moveLegacyVault(vault(), NEW, s)).toBe(true);
    expect(ran).toEqual([
      [OLD, { type: "removeLiquidity", account: OLD, shares: "500", minXlm: "990", minUsdc: "1980" }],
      [OLD, { type: "transfer", token: "XLM", from: OLD, to: NEW, amount: "1090" }],
      [OLD, { type: "transfer", token: "USDC", from: OLD, to: NEW, amount: "1995" }],
      [OLD, { type: "transfer", token: "EURC", from: OLD, to: NEW, amount: "7" }],
      // Only what came out of the pool goes back, not the coins that were beside it.
      [NEW, { type: "addLiquidity", account: NEW, amountXlm: "990", amountUsdc: "1995", minShares: "396" }],
    ]);
  });

  it("only moves coins when nothing is in the pool", async () => {
    const { s, ran } = steps([]);
    expect(await moveLegacyVault(vault({ earn: undefined }), NEW, s)).toBe(true);
    expect(ran.map(([, a]) => a.type)).toEqual(["transfer", "transfer"]);
  });

  it("stops before moving when the payout never shows", async () => {
    const { s, ran } = steps([vault().balances]);
    await expect(moveLegacyVault(vault(), NEW, s)).rejects.toThrow(/Try again/);
    expect(ran).toHaveLength(1);
  });

  it("leaves the coins in the new vault when the pool refuses them, and never repeats an unsure deposit", async () => {
    const after = { XLM: "1100", USDC: "2000", EURC: "7" };
    const refused = steps([after], (a) => (a.type === "addLiquidity" ? new Error("old price") : null));
    expect(await moveLegacyVault(vault(), NEW, refused.s)).toBe(false);
    expect(refused.ran.filter(([, a]) => a.type === "addLiquidity")).toHaveLength(3);
    const unsure = steps([after], (a) => (a.type === "addLiquidity" ? new SentUnsure() : null));
    expect(await moveLegacyVault(vault(), NEW, unsure.s)).toBe(false);
    expect(unsure.ran.filter(([, a]) => a.type === "addLiquidity")).toHaveLength(1);
  });
});
