import { pairTokens, TOKEN_SYMBOLS, type Action, type LegacyVaultsResponse, type TokenSymbol } from "@kikko/sdk";
import { SLIPPAGE_BPS } from "./swap";
import { SentUnsure } from "./signing";

export type LegacyVault = LegacyVaultsResponse["vaults"][number];
type Balances = Partial<Record<TokenSymbol, string>>;

const LIMIT_ERROR = /daily limit/i;
/** The only pool vaults from before an update could use. */
const PAIR = "XLM/USDC";
const POOL_TOKENS = pairTokens(PAIR);
const amount = (b: Balances, t: TokenSymbol) => BigInt(b[t] ?? "0");
/** The least accepted after a price move of at most 1%. */
const floor = (v: bigint) => ((v * BigInt(10_000 - SLIPPAGE_BPS)) / 10_000n).toString();

/** Whether the vault has something in the swap pool. */
export const earns = (v: LegacyVault) => BigInt(v.earn?.shares ?? "0") > 0n;

/** Whether there is anything to move: coins, or a part of the swap pool. */
export const holdsAnything = (v: LegacyVault) => earns(v) || TOKEN_SYMBOLS.some((t) => amount(v.balances, t) > 0n);

/** A vault's daily limit; `changing` when a looser one is waiting. */
export interface VaultLimit {
  limits: { token: TokenSymbol; amount: string }[];
  delay: number;
  changing: boolean;
}

/** Whether `now` holds back at least as much as `old` does. */
export function asStrict(now: VaultLimit, old: VaultLimit): boolean {
  return (
    now.delay >= old.delay &&
    old.limits.every((o) => now.limits.some((n) => n.token === o.token && BigInt(n.amount) <= BigInt(o.amount)))
  );
}

/** Both limits at once: the lower amount per token and the longer wait. */
export function strictest(a: VaultLimit, b: VaultLimit): VaultLimit["limits"] {
  return TOKEN_SYMBOLS.flatMap((token) => {
    const amounts = [...a.limits, ...b.limits].filter((l) => l.token === token).map((l) => BigInt(l.amount));
    if (amounts.length === 0) return [];
    return [{ token, amount: amounts.reduce((x, y) => (x < y ? x : y)).toString() }];
  });
}

/** How a move ended; in the last two the pool share arrived as coins. */
export type MoveResult = "done" | "notPooled" | "overLimit";

export interface MoveSteps {
  /** Signs with the owner key for `signer` and sends. */
  run(action: Action, signer: string): Promise<{ hash: string }>;
  /** What an address holds now. */
  balances(address: string): Promise<Balances>;
  /** Shares of the XLM/USDC pool for a deposit of these stroops. */
  shares(xlm: string, usdc: string): Promise<string>;
  wait(ms: number): Promise<void>;
  /** A vault's daily limit. */
  limit(address: string): Promise<VaultLimit>;
  /** Whether the old vault's code lets it move to `to` past its limit. */
  movesFreely(vault: string, to: string): Promise<boolean>;
  /** Throws unless the code the old vault would take is the known one. */
  checkCode(vault: string): Promise<void>;
}

/**
 * Moves everything a vault from before an update holds into `to`. Its part of
 * the swap pool is taken out first, travels with the other coins, and goes
 * back into the pool from the new vault.
 *
 * A daily limit does not hold the move back. It comes along: the old vault
 * lets everything go only to its owner's new vault, once that one has a limit
 * at least as strict.
 */
export async function moveLegacyVault(v: LegacyVault, to: string, s: MoveSteps): Promise<MoveResult> {
  const limit = await s.limit(v.address);
  const limited = limit.limits.length > 0;
  if (limited) await liftLimit(v.address, limit, to, s);

  let held: Balances = v.balances;
  const pooled: [bigint, bigint] = [0n, 0n];

  if (v.earn && earns(v)) {
    await s.run(
      {
        type: "removeLiquidity",
        account: v.address,
        pair: PAIR,
        shares: v.earn.shares,
        minA: floor(BigInt(v.earn.withdraw[0])),
        minB: floor(BigInt(v.earn.withdraw[1])),
      },
      v.address,
    );
    // The node asked next may be a ledger behind: wait until the payout shows.
    for (let i = 0; ; i++) {
      const now = await s.balances(v.address);
      POOL_TOKENS.forEach((t, k) => {
        const gained = amount(now, t) - amount(v.balances, t);
        pooled[k] = gained > 0n ? gained : 0n;
      });
      if (pooled.some((p) => p > 0n)) {
        held = now;
        break;
      }
      if (i >= 7) {
        throw new Error("Your pool share came back to your earlier vault but does not show yet. Try again in a moment to bring it here.");
      }
      await s.wait(1_500);
    }
  }

  for (const token of TOKEN_SYMBOLS) {
    const value = amount(held, token);
    if (value === 0n) continue;
    const send = () => s.run({ type: "transfer", token, from: v.address, to, amount: value.toString() }, v.address);
    for (let i = 0; ; i++) {
      try {
        await send();
        break;
      } catch (e) {
        // The node may not have seen the new limit or code yet: only then try again.
        if (!limited || i >= 3 || !(e instanceof Error) || !LIMIT_ERROR.test(e.message)) throw e;
        await s.wait(2_500);
      }
    }
  }

  if (pooled.every((p) => p === 0n)) return "done";
  // The new vault's own limit counts what it puts in the pool.
  const now = limited ? limit : await s.limit(to);
  if (now.limits.some((l) => POOL_TOKENS.includes(l.token) && pooled[POOL_TOKENS.indexOf(l.token)] > BigInt(l.amount))) return "overLimit";
  for (let i = 0; i < 3; i++) {
    try {
      const shares = BigInt(await s.shares(pooled[0].toString(), pooled[1].toString()));
      await s.run(
        {
          type: "addLiquidity",
          account: to,
          pair: PAIR,
          amountA: pooled[0].toString(),
          amountB: pooled[1].toString(),
          minShares: floor(shares),
        },
        to,
      );
      return "done";
    } catch (e) {
      // It may have gone through: never sign the same deposit twice.
      if (e instanceof SentUnsure) return "notPooled";
      await s.wait(2_000);
    }
  }
  return "notPooled";
}

/** Gives the new vault a limit as strict as the old one's, then has the old vault let the move through. */
async function liftLimit(from: string, limit: VaultLimit, to: string, s: MoveSteps) {
  const settle = async (ok: () => Promise<boolean>) => {
    for (let i = 0; !(await ok()); i++) {
      if (i >= 7) throw new Error("Stellar has not caught up yet. Try again in a moment to go on.");
      await s.wait(1_500);
    }
  };
  if (!(await s.movesFreely(from, to))) await s.checkCode(from);
  const theirs = await s.limit(to);
  if (theirs.changing) {
    throw new Error("Your new vault has a change of its daily limit waiting. Cancel it in Security first, then move.");
  }
  if (!asStrict(theirs, limit)) {
    await s.run(
      {
        type: "setGuard",
        account: to,
        limits: strictest(theirs, limit),
        delay: Math.max(theirs.delay, limit.delay),
      },
      to,
    );
    await settle(async () => asStrict(await s.limit(to), limit));
  }
  if (!(await s.movesFreely(from, to))) {
    await s.checkCode(from);
    await s.run({ type: "upgradeLegacyVault", account: from }, from);
    await settle(() => s.movesFreely(from, to));
  }
}
