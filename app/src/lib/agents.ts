import { toStroops, type Action, type AgentLimitInput, type AgentInfo, type TokenSymbol, TOKEN_SYMBOLS } from "@kikko/sdk";
import { normalizeAmount } from "./format";
import { isStellarAddress } from "./signing";
import { formatDate, ledgerToDate } from "./describe";

export const LEDGERS_PER_DAY = 17_280;
/** The longest an agent key may stay valid: 180 days. */
export const MAX_VALIDITY_LEDGERS = 3_110_400;
export const MAX_RECIPIENTS = 10;

export const PERIODS = [
  { label: "1 day", ledgers: LEDGERS_PER_DAY },
  { label: "1 week", ledgers: 7 * LEDGERS_PER_DAY },
  { label: "30 days", ledgers: 30 * LEDGERS_PER_DAY },
] as const;

export const VALIDITY_DAYS = [1, 7, 30, 90] as const;

/** "day" / "week" / "month" for the preset lengths, otherwise a day count. */
export function periodName(ledgers: number): string {
  if (ledgers === LEDGERS_PER_DAY) return "day";
  if (ledgers === 7 * LEDGERS_PER_DAY) return "week";
  if (ledgers === 30 * LEDGERS_PER_DAY) return "month";
  const days = Math.round(ledgers / LEDGERS_PER_DAY);
  return days >= 1 ? `${days} days` : "period";
}

/** Parses the limit fields. Blank means no access to that token; at least one is needed. */
export function parseLimits(input: Partial<Record<TokenSymbol, string>>): { limits: AgentLimitInput[]; error: string | null } {
  const limits: AgentLimitInput[] = [];
  for (const token of TOKEN_SYMBOLS) {
    const raw = (input[token] ?? "").trim();
    if (!raw) continue;
    let stroops: string;
    try {
      stroops = toStroops(normalizeAmount(raw));
    } catch (e) {
      return { limits: [], error: `${token}: ${e instanceof Error ? e.message : "invalid amount"}` };
    }
    if (BigInt(stroops) <= 0n) return { limits: [], error: `${token}: amount must be greater than zero` };
    limits.push({ token, amount: stroops });
  }
  if (limits.length === 0) return { limits: [], error: "Set a limit for at least one token" };
  return { limits, error: null };
}

/** One address per line, space or comma. Empty means anyone. */
export function parseRecipients(text: string): { recipients: string[]; error: string | null } {
  const items = text.split(/[\s,;]+/).filter(Boolean);
  const seen = new Set<string>();
  for (const a of items) {
    if (!isStellarAddress(a)) return { recipients: [], error: `Not a valid Stellar address: ${a.slice(0, 12)}…` };
    seen.add(a);
  }
  if (seen.size > MAX_RECIPIENTS) return { recipients: [], error: `At most ${MAX_RECIPIENTS} recipients` };
  return { recipients: [...seen], error: null };
}

export interface NewAgentInput {
  account: string;
  /** Base64 agent public key. */
  publicKey: string;
  limits: AgentLimitInput[];
  recipients: string[];
  periodLedgers: number;
  validityDays: number;
  latestLedger: number;
}

export function buildAddAgentAction(i: NewAgentInput): Extract<Action, { type: "addAgent" }> {
  if (!PERIODS.some((p) => p.ledgers === i.periodLedgers)) throw new Error("Pick a period");
  const validity = i.validityDays * LEDGERS_PER_DAY;
  if (!Number.isInteger(i.validityDays) || validity < LEDGERS_PER_DAY || validity > MAX_VALIDITY_LEDGERS) {
    throw new Error("Validity must be between 1 and 180 days");
  }
  if (i.limits.length === 0) throw new Error("Set at least one limit");
  if (i.recipients.length > MAX_RECIPIENTS) throw new Error(`At most ${MAX_RECIPIENTS} recipients`);
  return {
    type: "addAgent",
    account: i.account,
    publicKey: i.publicKey,
    limits: i.limits,
    recipients: i.recipients,
    periodLedgers: i.periodLedgers,
    expiresLedger: i.latestLedger + validity,
  };
}

/** "Expired" or "Until Mar 3, 2027". */
export function expiryText(a: Pick<AgentInfo, "expired" | "expiresLedger">, latestLedger: number, now = Date.now()): string {
  if (a.expired || a.expiresLedger <= latestLedger) return "Expired";
  return `Until ${formatDate(ledgerToDate(a.expiresLedger, latestLedger, now))}`;
}
