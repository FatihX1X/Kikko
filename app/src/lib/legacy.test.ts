import { describe, expect, it } from "vitest";
import type { Action } from "@kikko/sdk";
import { holdsAnything, moveLegacyVault, type LegacyVault, type MoveSteps, type VaultLimit } from "./legacy";
import { SentUnsure } from "./signing";

const OLD = "COLD";
const NEW = "CNEW";
const NONE: VaultLimit = { limits: [], delay: 0, changing: false };
const vault = (over: Partial<LegacyVault> = {}): LegacyVault => ({
  address: OLD,
  balances: { XLM: "100", USDC: "0", EURC: "7" },
  earn: { pair: "XLM/USDC", shares: "500", withdraw: ["1000", "2000"] },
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
    limit: async () => NONE,
    movesFreely: async () => false,
    checkCode: async () => {
      throw new Error("not expected without a limit");
    },
  };
  return { s, ran };
}

describe("moving a vault from before an update", () => {
  it("counts a vault whose funds are all in the pool", () => {
    const empty = { XLM: "0", USDC: "0", EURC: "0" };
    expect(holdsAnything(vault({ balances: empty }))).toBe(true);
    expect(holdsAnything(vault({ balances: empty, earn: { pair: "XLM/USDC", shares: "0", withdraw: ["0", "0"] } }))).toBe(false);
    expect(holdsAnything(vault({ balances: empty, earn: undefined }))).toBe(false);
  });

  it("takes the pool share out, moves every coin, and puts the share back in", async () => {
    // The first read is still from before the payout.
    const { s, ran } = steps([vault().balances, { XLM: "1090", USDC: "1995", EURC: "7" }]);
    expect(await moveLegacyVault(vault(), NEW, s)).toBe("done");
    expect(ran).toEqual([
      [OLD, { type: "removeLiquidity", account: OLD, pair: "XLM/USDC", shares: "500", minA: "990", minB: "1980" }],
      [OLD, { type: "transfer", token: "XLM", from: OLD, to: NEW, amount: "1090" }],
      [OLD, { type: "transfer", token: "USDC", from: OLD, to: NEW, amount: "1995" }],
      [OLD, { type: "transfer", token: "EURC", from: OLD, to: NEW, amount: "7" }],
      // Only what came out of the pool goes back, not the coins that were beside it.
      [NEW, { type: "addLiquidity", account: NEW, pair: "XLM/USDC", amountA: "990", amountB: "1995", minShares: "396" }],
    ]);
  });

  it("only moves coins when nothing is in the pool", async () => {
    const { s, ran } = steps([]);
    expect(await moveLegacyVault(vault({ earn: undefined }), NEW, s)).toBe("done");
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
    expect(await moveLegacyVault(vault(), NEW, refused.s)).toBe("notPooled");
    expect(refused.ran.filter(([, a]) => a.type === "addLiquidity")).toHaveLength(3);
    const unsure = steps([after], (a) => (a.type === "addLiquidity" ? new SentUnsure() : null));
    expect(await moveLegacyVault(vault(), NEW, unsure.s)).toBe("notPooled");
    expect(unsure.ran.filter(([, a]) => a.type === "addLiquidity")).toHaveLength(1);
  });
});

describe("moving a vault with a daily limit", () => {
  const limit = (xlm: string, delay = 3600): VaultLimit => ({ limits: [{ token: "XLM", amount: xlm }], delay, changing: false });

  /** A small stand-in for both vaults: only what the move depends on. */
  function chain(theirs: VaultLimit = NONE, opts: { code?: boolean; lag?: number } = {}) {
    const st = { theirs, moved: false, lag: opts.lag ?? 0 };
    const { s, ran } = steps([{ XLM: "1100", USDC: "2000", EURC: "7" }], (a) => {
      if (a.type === "setGuard") st.theirs = { limits: a.limits, delay: a.delay, changing: false };
      if (a.type === "upgradeLegacyVault") st.moved = true;
      if (a.type === "transfer" && st.lag-- > 0) return new Error("This would go over the vault's daily limit.");
      return null;
    });
    s.limit = async (a) => (a === OLD ? limit("50") : st.theirs);
    s.movesFreely = async () => st.moved;
    s.checkCode = async () => {
      if (opts.code === false) throw new Error("unknown code");
    };
    return { s, ran, types: () => ran.map(([, a]) => a.type) };
  }

  it("brings the limit along first, then moves everything", async () => {
    const c = chain();
    expect(await moveLegacyVault(vault(), NEW, c.s)).toBe("overLimit");
    expect(c.types()).toEqual(["setGuard", "upgradeLegacyVault", "removeLiquidity", "transfer", "transfer", "transfer"]);
    expect(c.ran[0]).toEqual([NEW, { type: "setGuard", account: NEW, limits: [{ token: "XLM", amount: "50" }], delay: 3600 }]);
    expect(c.ran[1][0]).toBe(OLD);
  });

  it("never loosens what the new vault already has", async () => {
    const strict = chain(limit("10", 7200));
    await moveLegacyVault(vault({ earn: undefined }), NEW, strict.s);
    expect(strict.types()).toEqual(["upgradeLegacyVault", "transfer", "transfer"]);
    const mixed = chain({ ...limit("900", 7200), limits: [...limit("900").limits, { token: "USDC", amount: "3" }] });
    await moveLegacyVault(vault({ earn: undefined }), NEW, mixed.s);
    expect(mixed.ran[0][1]).toMatchObject({ limits: [{ token: "XLM", amount: "50" }, { token: "USDC", amount: "3" }], delay: 7200 });
  });

  it("signs nothing for code it does not know, or while a looser limit is waiting", async () => {
    const unknown = chain(NONE, { code: false });
    await expect(moveLegacyVault(vault(), NEW, unknown.s)).rejects.toThrow("unknown code");
    expect(unknown.ran).toEqual([]);
    const waiting = chain({ ...limit("10"), changing: true });
    await expect(moveLegacyVault(vault(), NEW, waiting.s)).rejects.toThrow(/Security/);
    expect(waiting.ran).toEqual([]);
  });

  it("tries again while the node has not seen the new limit yet", async () => {
    const c = chain(NONE, { lag: 2 });
    await moveLegacyVault(vault({ earn: undefined }), NEW, c.s);
    expect(c.types().filter((t) => t === "transfer")).toHaveLength(4);
  });
});
