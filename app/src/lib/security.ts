import { StrKey } from "@stellar/stellar-sdk";
import type { SecurityResponse, TokenSymbol } from "@kikko/sdk";

/**
 * A recovery approval request travels as a link the person recovering sends
 * to their trusted people: `<app>#/recover/<vault>/<new key hash>`. It holds
 * nothing secret: approving it only ever hands the vault to that key.
 */
export const RECOVER_PREFIX = "#/recover/";

export interface RecoverRoute {
  vault: string;
  keyHash: string;
}

export function recoverHashFor(r: RecoverRoute): string {
  return `${RECOVER_PREFIX}${r.vault}/${r.keyHash}`;
}

export function recoverLinkFor(r: RecoverRoute, base: string): string {
  return `${base.replace(/#.*$/, "")}${recoverHashFor(r)}`;
}

/** Reads a recovery link; null for any other hash or a broken one. */
export function parseRecoverHash(hash: string): RecoverRoute | null {
  const h = hash.startsWith("#") ? hash : `#${hash}`;
  if (!h.startsWith(RECOVER_PREFIX)) return null;
  const [vault = "", keyHash = ""] = h.slice(RECOVER_PREFIX.length).replace(/\/$/, "").split("/");
  if (!StrKey.isValidContract(vault) || !/^[0-9a-f]{64}$/.test(keyHash.toLowerCase())) return null;
  return { vault, keyHash: keyHash.toLowerCase() };
}

/** Waiting times offered in the app, in seconds. The contract accepts a minute to 30 days. */
export const DELAY_CHOICES: { seconds: number; label: string }[] = [
  { seconds: 60 * 60, label: "1 hour" },
  { seconds: 24 * 60 * 60, label: "24 hours" },
  { seconds: 3 * 24 * 60 * 60, label: "3 days" },
  { seconds: 7 * 24 * 60 * 60, label: "7 days" },
];

/** "3 days", "24 hours", "45 minutes" — the shape people say waiting times in. */
export function durationText(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  if (s >= 2 * 24 * 3600 && s % (24 * 3600) === 0) return plural(s / (24 * 3600), "day");
  if (s < 60) return plural(s, "second");
  const minutes = Math.round(s / 60);
  if (minutes < 60) return plural(minutes, "minute");
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${plural(h, "hour")} ${plural(m, "minute")}` : plural(h, "hour");
}

/** How long until `readyAt`, or null once it has passed. */
export function timeLeft(readyAt: number, now: number): string | null {
  return readyAt > now ? durationText(readyAt - now) : null;
}

/**
 * What the guard still lets out of the vault today, in stroops, for `token`;
 * null when the token is not guarded (anything can go).
 */
export function allowanceLeft(security: SecurityResponse | null, token: TokenSymbol): bigint | null {
  const limit = security?.guard?.limits.find((l) => l.token === token);
  if (!limit) return null;
  const left = BigInt(limit.amount) - BigInt(limit.spent);
  return left > 0n ? left : 0n;
}

/** How many guardians back `keyHash`, out of how many are needed. */
export function approvalsFor(security: SecurityResponse, keyHash: string): { have: number; need: number } {
  const g = security.guardians;
  if (!g) return { have: 0, need: 0 };
  const have = security.votes.filter((v) => v.keyHash === keyHash && g.guardians.includes(v.guardian)).length;
  return { have, need: g.threshold };
}
