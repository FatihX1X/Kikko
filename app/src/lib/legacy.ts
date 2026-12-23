import { TOKEN_SYMBOLS, type Action, type LegacyVaultsResponse, type SwapToken, type TokenSymbol } from "@kikko/sdk";
import { SLIPPAGE_BPS } from "./swap";
import { SentUnsure } from "./signing";

export type LegacyVault = LegacyVaultsResponse["vaults"][number];
type Balances = Partial<Record<TokenSymbol, string>>;

const POOL_TOKENS: readonly SwapToken[] = ["XLM", "USDC"];
const amount = (b: Balances, t: TokenSymbol) => BigInt(b[t] ?? "0");
/** The least accepted after a price move of at most 1%. */
const floor = (v: bigint) => ((v * BigInt(10_000 - SLIPPAGE_BPS)) / 10_000n).toString();

/** Whether the vault has something in the swap pool. */
export const earns = (v: LegacyVault) => BigInt(v.earn?.shares ?? "0") > 0n;

/** Whether there is anything to move: coins, or a part of the swap pool. */
export const holdsAnything = (v: LegacyVault) => earns(v) || TOKEN_SYMBOLS.some((t) => amount(v.balances, t) > 0n);

export interface MoveSteps {
  /** Signs with the owner key for `signer` and sends. */
  run(action: Action, signer: string): Promise<{ hash: string }>;
  /** What an address holds now. */
  balances(address: string): Promise<Balances>;
  /** Pool shares for a deposit of these stroops. */
  shares(xlm: string, usdc: string): Promise<string>;
  wait(ms: number): Promise<void>;
}

/**
 * Moves everything a vault from before an update holds into `to`. Its part of
 * the swap pool is taken out first, travels with the other coins, and goes
 * back into the pool from the new vault. Resolves to false when everything
 * arrived but that last step did not work: the coins are then simply in `to`.
 */
export async function moveLegacyVault(v: LegacyVault, to: string, s: MoveSteps): Promise<boolean> {
  let held: Balances = v.balances;
  const pooled: Record<SwapToken, bigint> = { XLM: 0n, USDC: 0n };

  if (v.earn && earns(v)) {
    await s.run(
      {
        type: "removeLiquidity",
        account: v.address,
        shares: v.earn.shares,
        minXlm: floor(BigInt(v.earn.XLM)),
        minUsdc: floor(BigInt(v.earn.USDC)),
      },
      v.address,
    );
    // The node asked next may be a ledger behind: wait until the payout shows.
    for (let i = 0; ; i++) {
      const now = await s.balances(v.address);
      for (const t of POOL_TOKENS) {
        const gained = amount(now, t) - amount(v.balances, t);
        pooled[t] = gained > 0n ? gained : 0n;
      }
      if (POOL_TOKENS.some((t) => pooled[t] > 0n)) {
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
    if (value > 0n) await s.run({ type: "transfer", token, from: v.address, to, amount: value.toString() }, v.address);
  }

  if (pooled.XLM === 0n && pooled.USDC === 0n) return true;
  for (let i = 0; i < 3; i++) {
    try {
      const shares = BigInt(await s.shares(pooled.XLM.toString(), pooled.USDC.toString()));
      await s.run(
        {
          type: "addLiquidity",
          account: to,
          amountXlm: pooled.XLM.toString(),
          amountUsdc: pooled.USDC.toString(),
          minShares: floor(shares),
        },
        to,
      );
      return true;
    } catch (e) {
      // It may have gone through: never sign the same deposit twice.
      if (e instanceof SentUnsure) return false;
      await s.wait(2_000);
    }
  }
  return false;
}
