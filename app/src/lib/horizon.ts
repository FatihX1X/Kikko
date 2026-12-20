import { toStroops } from "@kikko/sdk";
import { FRIENDBOT_URL, HORIZON_URL } from "./config";

interface HorizonBalance {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  balance: string;
  selling_liabilities?: string;
}

interface HorizonAccount {
  subentry_count: number;
  num_sponsoring: number;
  num_sponsored: number;
  balances: HorizonBalance[];
}

/** A classic Stellar account, reduced to what moving funds needs (all in stroops). */
export interface ClassicAccount {
  address: string;
  xlm: bigint;
  xlmSellingLiabilities: bigint;
  subentryCount: number;
  numSponsoring: number;
  numSponsored: number;
  /** null when the account has no trustline for the Kikko USDC. */
  usdc: bigint | null;
  usdcSellingLiabilities: bigint;
  /** null when the account has no trustline for EURC (or the service has no EURC). */
  eurc: bigint | null;
  eurcSellingLiabilities: bigint;
}

const STROOPS_PER_XLM = 10_000_000n;
const RESERVE_UNIT = STROOPS_PER_XLM / 2n; // 0.5 XLM
const FEE_BUFFER = STROOPS_PER_XLM; // keep 1 XLM aside for the network fee

const big = (v: string | undefined) => BigInt(toStroops(v ?? "0"));

/** Returns null when the account does not exist on the network yet. */
export async function loadClassicAccount(
  address: string,
  usdcIssuer: string,
  eurcIssuer?: string,
): Promise<ClassicAccount | null> {
  const res = await fetch(`${HORIZON_URL}/accounts/${address}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Could not read the account from Horizon (${res.status})`);
  const acc = (await res.json()) as HorizonAccount;

  const native = acc.balances.find((b) => b.asset_type === "native");
  const credit = (code: string, issuer: string | undefined) =>
    issuer
      ? acc.balances.find(
          (b) =>
            (b.asset_type === "credit_alphanum4" || b.asset_type === "credit_alphanum12") &&
            b.asset_code === code &&
            b.asset_issuer === issuer,
        )
      : undefined;
  const usdc = credit("USDC", usdcIssuer);
  const eurc = credit("EURC", eurcIssuer);
  return {
    address,
    xlm: big(native?.balance),
    xlmSellingLiabilities: big(native?.selling_liabilities),
    subentryCount: acc.subentry_count,
    numSponsoring: acc.num_sponsoring,
    numSponsored: acc.num_sponsored,
    usdc: usdc ? big(usdc.balance) : null,
    usdcSellingLiabilities: big(usdc?.selling_liabilities),
    eurc: eurc ? big(eurc.balance) : null,
    eurcSellingLiabilities: big(eurc?.selling_liabilities),
  };
}

export interface Spendable {
  xlm: bigint;
  usdc: bigint;
  eurc: bigint;
  /** The minimum balance Stellar keeps locked on the account. */
  reserve: bigint;
}

const floor0 = (v: bigint) => (v < 0n ? 0n : v);

/**
 * What can leave the account: XLM minus the base reserve, open-offer
 * liabilities and a 1 XLM buffer for the transaction fee; USDC minus liabilities.
 */
export function spendable(acc: ClassicAccount): Spendable {
  const reserve =
    (2n + BigInt(acc.subentryCount) + BigInt(acc.numSponsoring) - BigInt(acc.numSponsored)) *
    RESERVE_UNIT;
  return {
    reserve,
    xlm: floor0(acc.xlm - reserve - acc.xlmSellingLiabilities - FEE_BUFFER),
    usdc: acc.usdc === null ? 0n : floor0(acc.usdc - acc.usdcSellingLiabilities),
    eurc: acc.eurc === null ? 0n : floor0(acc.eurc - acc.eurcSellingLiabilities),
  };
}

/** How much of one token can leave the account. */
export function spendableOf(s: Spendable, token: "XLM" | "USDC" | "EURC"): bigint {
  return token === "XLM" ? s.xlm : token === "USDC" ? s.usdc : s.eurc;
}

/** Testnet only: creates and funds the account. */
export async function fundWithFriendbot(address: string): Promise<void> {
  const res = await fetch(`${FRIENDBOT_URL}/?addr=${encodeURIComponent(address)}`);
  if (!res.ok) {
    let detail = "";
    try {
      const body = (await res.json()) as { detail?: string; title?: string };
      detail = body.detail ?? body.title ?? "";
    } catch {
      /* not json */
    }
    throw new Error(`Friendbot could not fund this account${detail ? `: ${detail}` : ""}`);
  }
}
