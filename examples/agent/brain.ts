// The agent's decision logic, kept free of network calls so it can be tested.
// A real AI agent would put a model behind `decide`; the vault enforces its
// limits on-chain either way.
import { fromStroops, toStroops, type AgentInfo, type TokenSymbol } from "@kikko/sdk";

/** Average ledger close time on Stellar. */
export const LEDGER_SECONDS = 5;
export const DAY_LEDGERS = 17_280;
/** One whole XLM or USDC in stroops (both use 7 decimals). */
export const ONE = 10_000_000n;

const TOKENS: TokenSymbol[] = ["XLM", "USDC"];

/** Something the agent wants to buy. */
export interface Task {
  service: string;
  /** Price in whole units, e.g. "4" or "2.5". */
  price: string;
  token: TokenSymbol;
  /** Who to pay. Defaults to the agent's merchant. */
  to?: string;
}

/** A shopping list that runs past a 20 XLM daily limit, so the limit shows. */
export const DEFAULT_TASKS: Task[] = [
  { service: "Market data feed, 1 hour", price: "4", token: "XLM" },
  { service: "Translation API, 2,000 words", price: "3", token: "XLM" },
  { service: "GPU time for a model run", price: "6", token: "XLM" },
  { service: "Satellite imagery tile", price: "12", token: "XLM" },
  { service: "News summary feed", price: "2", token: "XLM" },
];

/** Reads a task list from parsed JSON. Throws a readable error on bad input. */
export function parseTasks(value: unknown): Task[] {
  if (!Array.isArray(value) || value.length === 0) throw new Error("The task file must be a non-empty JSON array");
  return value.map((t, i) => {
    const where = `Task ${i + 1}`;
    if (!t || typeof t !== "object") throw new Error(`${where}: expected an object`);
    const { service, price, token = "XLM", to } = t as Record<string, unknown>;
    if (typeof service !== "string" || !service.trim()) throw new Error(`${where}: "service" is missing`);
    if (typeof price !== "string" && typeof price !== "number") throw new Error(`${where}: "price" is missing`);
    if (!TOKENS.includes(token as TokenSymbol)) throw new Error(`${where}: "token" must be XLM or USDC`);
    if (to !== undefined && typeof to !== "string") throw new Error(`${where}: "to" must be an address`);
    const amount = BigInt(toStroops(String(price)));
    if (amount <= 0n) throw new Error(`${where}: the price must be above zero`);
    return { service: service.trim(), price: String(price), token: token as TokenSymbol, ...(to ? { to } : {}) };
  });
}

/** What an agent may still spend of one token in the current period. */
export interface Allowance {
  token: TokenSymbol;
  limit: bigint;
  spent: bigint;
  remaining: bigint;
}

export function allowances(agent: AgentInfo): Allowance[] {
  const out: Allowance[] = [];
  for (const l of agent.limits) {
    if (!l.token) continue;
    const limit = BigInt(l.amount);
    const spent = BigInt(l.spent);
    out.push({ token: l.token, limit, spent, remaining: limit > spent ? limit - spent : 0n });
  }
  return out;
}

export type Decision =
  | { kind: "pay"; task: Task; to: string; amount: bigint }
  | { kind: "skip"; task: Task; reason: string };

/**
 * Decides one task: pay if the vault's rules allow it, otherwise skip with a
 * reason. The agent follows the rules it can see; the vault checks them again.
 */
export function decide(task: Task, left: Allowance[], recipients: string[], merchant: string): Decision {
  const amount = BigInt(toStroops(task.price));
  const to = task.to ?? merchant;
  const allowance = left.find((a) => a.token === task.token);
  if (!allowance) return { kind: "skip", task, reason: `this key may not spend ${task.token}` };
  if (recipients.length > 0 && !recipients.includes(to)) {
    return { kind: "skip", task, reason: "the vault does not allow this recipient" };
  }
  if (amount > allowance.remaining) {
    return {
      kind: "skip",
      task,
      reason: `costs ${money(amount, task.token)}, only ${money(allowance.remaining, task.token)} left in this period`,
    };
  }
  return { kind: "pay", task, to, amount };
}

/** Decides a whole list in order, as if every payment went through. */
export function plan(tasks: Task[], start: Allowance[], recipients: string[], merchant: string): Decision[] {
  const left = start.map((a) => ({ ...a }));
  return tasks.map((task) => {
    const d = decide(task, left, recipients, merchant);
    if (d.kind === "pay") {
      const a = left.find((x) => x.token === task.token)!;
      a.spent += d.amount;
      a.remaining -= d.amount;
    }
    return d;
  });
}

/**
 * An amount just over what is left, that the vault still holds: the payment
 * would succeed if the vault did not enforce the agent's limit. Null when the
 * balance itself is too low to show the limit.
 */
export function overspendAmount(remaining: bigint, balance: bigint): bigint | null {
  const wanted = remaining + ONE;
  if (wanted <= balance) return wanted;
  return balance > remaining ? balance : null;
}

export function money(stroops: bigint | string, token: TokenSymbol | string): string {
  return `${fromStroops(BigInt(stroops))} ${token}`;
}

/** "45 min", "6 h", "1 day", "7 days". */
export function duration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min`;
  if (s < 2 * 86_400) {
    const hours = Math.round(s / 3600);
    return hours === 24 ? "1 day" : `${hours} h`;
  }
  return `${Math.round(s / 86_400)} days`;
}

export function periodText(periodLedgers: number): string {
  return periodLedgers === DAY_LEDGERS ? "per day" : `every ${duration(periodLedgers * LEDGER_SECONDS)}`;
}

/** A text bar of how much of the limit is spent. */
export function bar(spent: bigint, limit: bigint, width = 20): string {
  const filled = limit > 0n ? Number((spent * BigInt(width)) / limit) : 0;
  const n = Math.min(width, Math.max(0, filled));
  return "█".repeat(n) + "░".repeat(width - n);
}

export interface Args {
  tasksFile?: string;
  to?: string;
  keyFile?: string;
  delaySeconds: number;
  dryRun: boolean;
  guardrails: boolean;
  help: boolean;
}

export function parseArgs(argv: string[]): Args {
  const args: Args = { delaySeconds: 1.5, dryRun: false, guardrails: true, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`);
      return v;
    };
    switch (a) {
      case "--tasks":
        args.tasksFile = value();
        break;
      case "--to":
        args.to = value();
        break;
      case "--key-file":
        args.keyFile = value();
        break;
      case "--delay": {
        const d = Number(value());
        if (!Number.isFinite(d) || d < 0) throw new Error("--delay must be a number of seconds");
        args.delaySeconds = d;
        break;
      }
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--no-guardrails":
        args.guardrails = false;
        break;
      case "-h":
      case "--help":
        args.help = true;
        break;
      default:
        throw new Error(`Unknown option ${a} (see --help)`);
    }
  }
  return args;
}
