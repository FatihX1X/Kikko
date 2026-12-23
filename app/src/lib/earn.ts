import { nativeToScVal } from "@stellar/stellar-sdk";
import type { PoolShare, RelayerInfo } from "@kikko/sdk";
import { readContract } from "./chainRead";
import { relayer } from "./config";

/** Reads a vault's part of the swap pool straight from the network. */
async function readDirect(info: RelayerInfo, pool: string, address: string): Promise<PoolShare> {
  const shares = BigInt((await readContract(info, pool, "shares_of", nativeToScVal(address, { type: "address" }))) as bigint);
  if (shares <= 0n) return { shares: "0", XLM: "0", USDC: "0" };
  const out = (await readContract(info, pool, "preview_withdraw", nativeToScVal(shares, { type: "i128" }))) as [bigint, bigint];
  return { shares: shares.toString(), XLM: BigInt(out[0]).toString(), USDC: BigInt(out[1]).toString() };
}

/**
 * What a vault has in the swap pool, and what it would take out right now.
 * From the relayer, or straight from Stellar when that cannot be reached.
 */
export async function readEarn(info: RelayerInfo, address: string): Promise<PoolShare> {
  if (!info.features?.swap || !info.swap) return { shares: "0", XLM: "0", USDC: "0" };
  try {
    const mine = (await relayer.swapPool(address)).account;
    if (mine) return { shares: mine.shares, ...mine.withdraw };
  } catch {
    /* read it directly instead */
  }
  return readDirect(info, info.swap, address);
}
