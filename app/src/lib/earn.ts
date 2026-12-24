import { nativeToScVal } from "@stellar/stellar-sdk";
import type { PoolShare, RelayerInfo, SwapPair } from "@kikko/sdk";
import { readContract } from "./chainRead";
import { relayer } from "./config";
import { pairsOf } from "./swap";

/** Reads a vault's part of a swap pool straight from the network. */
async function readDirect(info: RelayerInfo, pair: SwapPair, address: string): Promise<PoolShare> {
  const pool = info.pools![pair]!;
  const shares = BigInt((await readContract(info, pool, "shares_of", nativeToScVal(address, { type: "address" }))) as bigint);
  if (shares <= 0n) return { pair, shares: "0", withdraw: ["0", "0"] };
  const out = (await readContract(info, pool, "preview_withdraw", nativeToScVal(shares, { type: "i128" }))) as [bigint, bigint];
  return { pair, shares: shares.toString(), withdraw: [BigInt(out[0]).toString(), BigInt(out[1]).toString()] };
}

/**
 * What a vault has in the swap pools, and what it would take out right now.
 * From the relayer, or straight from Stellar when that cannot be reached.
 */
export async function readEarn(info: RelayerInfo, address: string): Promise<PoolShare[]> {
  const pairs = pairsOf(info);
  if (pairs.length === 0) return [];
  try {
    return (await relayer.poolShares(address)).shares;
  } catch {
    const all = await Promise.all(pairs.map((p) => readDirect(info, p, address)));
    return all.filter((s) => s.shares !== "0");
  }
}
