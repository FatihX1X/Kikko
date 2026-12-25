import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import {
  chooseX402,
  createX402Payment,
  encodeX402,
  fromStroops,
  LostReplyError,
  readPaymentRequired,
  readSettlement,
  toStroops,
  TOKEN_SYMBOLS,
  SWAP_PAIRS,
  pairOf,
  isLowOnLiquidity,
  mostSwappable,
  pairTokens,
  X402_HEADERS,
  X402_VERSION,
  x402Problem,
  x402Token,
  type PaymentRequired,
  type PrepareResponse,
  type AccountResponse,
  type ActivityResponse,
  type AgentInfo,
  type AgentKey,
  type AgentsResponse,
  type DepositQuoteResponse,
  type PlansResponse,
  type PricesResponse,
  type SwapPair,
  type SwapPoolResponse,
  type RelayerInfo,
  type SubmitResponse,
  type SwapQuoteResponse,
  type TokenSymbol,
  type Action,
  type PqKeypair,
} from "@kikko/sdk";

/** What the server needs from the Kikko service; a RelayerClient fits. */
export interface KikkoApi {
  info(): Promise<RelayerInfo>;
  account(address: string): Promise<AccountResponse>;
  activity(address: string, limit?: number): Promise<ActivityResponse>;
  agents(vault: string): Promise<AgentsResponse>;
  plans(vault: string): Promise<PlansResponse>;
  swapQuote(tokenIn: TokenSymbol, tokenOut: TokenSymbol, amountIn: string): Promise<SwapQuoteResponse>;
  swapPool(pair: SwapPair, account?: string): Promise<SwapPoolResponse>;
  depositQuote(pair: SwapPair, amountA: string, amountB: string): Promise<DepositQuoteResponse>;
  prices(): Promise<PricesResponse>;
  executeAsAgent(action: Action, vault: string, agent: PqKeypair, networkPassphrase: string): Promise<SubmitResponse>;
  /** Simulates an action and returns the entries to sign (for x402 payments). */
  prepare(action: Action): Promise<PrepareResponse>;
}

/** Fetches a web resource for the x402 tools; throws for addresses it will not reach. */
export type ResourceFetch = (url: URL, init: RequestInit) => Promise<Response>;

export interface ServerOptions {
  api: KikkoApi;
  key: AgentKey;
  /** The Kikko web app, for payment links. */
  appUrl: string;
  /** Optional saved names for addresses, so Claude can "pay Mom". */
  contacts?: Record<string, string>;
  /**
   * How the x402 tools fetch paid resources. The default takes https links
   * (and http on this computer); the hosted server passes one that also
   * refuses private network addresses and redirects.
   */
  fetch?: ResourceFetch;
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The default fetch for the x402 tools: https, or http to this computer only, 20 seconds at most. */
export const defaultResourceFetch: ResourceFetch = async (url, init) => {
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))) {
    throw new Error("Only https:// links can be paid");
  }
  return fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
};

/** Reads at most `max` bytes of a response body as text. */
export async function readBody(res: Response, max = 64_000): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < max) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  if (size >= max) void reader.cancel().catch(() => undefined);
  const all = new Uint8Array(Math.min(size, max));
  let at = 0;
  for (const c of chunks) {
    const part = c.subarray(0, all.length - at);
    all.set(part, at);
    at += part.length;
    if (at >= all.length) break;
  }
  return new TextDecoder().decode(all);
}

/** Text of a paid resource for Claude, cut to a sensible length. */
const shown = (body: string, max = 4_000) => (body.length > max ? `${body.slice(0, max)}\n… (${body.length - max} more characters not shown)` : body);

const LEDGER_SECONDS = 5;
const money = (stroops: string | bigint, token: string) => `${fromStroops(stroops.toString())} ${token}`;
const isAddress = (a: string) => StrKey.isValidEd25519PublicKey(a) || StrKey.isValidContract(a);

function text(value: string) {
  return { content: [{ type: "text" as const, text: value }] };
}
function fail(value: string) {
  return { content: [{ type: "text" as const, text: value }], isError: true };
}
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** Says why something did not happen, or that nobody knows whether it did. */
const notDone = (what: string, e: unknown) => fail(e instanceof LostReplyError ? message(e) : `${what}: ${message(e)}`);

/** How long, in words, for a number of ledgers. */
export function ledgersText(ledgers: number): string {
  const s = Math.max(0, ledgers) * LEDGER_SECONDS;
  if (s < 3_600) return `${Math.round(s / 60)} minutes`;
  if (s < 2 * 86_400) return `${Math.round(s / 3_600)} hours`;
  return `${Math.round(s / 86_400)} days`;
}

/** The agent's own entry, or a clear error when the owner removed it. */
export function findAgent(res: AgentsResponse, id: string): AgentInfo {
  const a = res.agents.find((x) => x.id === id);
  if (!a) throw new Error("This agent key was removed from the vault. Ask the owner for a new one in the Kikko app.");
  return a;
}

/** What the agent may still spend per token in the current period, in stroops. */
export function leftToSpend(agent: AgentInfo, latestLedger: number): Map<TokenSymbol, bigint> {
  const out = new Map<TokenSymbol, bigint>();
  const fresh = latestLedger >= agent.periodStart + agent.periodLedgers;
  for (const l of agent.limits) {
    if (!l.token) continue;
    const left = BigInt(l.amount) - (fresh ? 0n : BigInt(l.spent));
    out.set(l.token, left > 0n ? left : 0n);
  }
  return out;
}

/** Turns a name from the contact list or an address into an address. */
export function resolveRecipient(to: string, contacts: Record<string, string> = {}): string {
  const t = to.trim();
  if (isAddress(t)) return t;
  const hit = Object.entries(contacts).find(([name]) => name.toLowerCase() === t.toLowerCase());
  if (hit && isAddress(hit[1])) return hit[1];
  throw new Error(`"${to}" is neither a Stellar address nor a saved contact`);
}

const ONE = 10_000_000n;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** Parses a decimal amount into stroops; throws a readable error. */
export function parseAmount(amount: string): bigint {
  let stroops: bigint;
  try {
    stroops = BigInt(toStroops(amount.trim()));
  } catch {
    throw new Error(`"${amount}" is not an amount`);
  }
  if (stroops <= 0n) throw new Error("The amount must be greater than zero.");
  return stroops;
}

/**
 * The least a price order must get back, from the price of the pair's first
 * token in the second: selling the first gets amount × price, buying it gets
 * amount ÷ price. Rounded up so it never fills below the price.
 */
export function orderMinOut(side: "sell" | "buy", amountIn: bigint, price: bigint): bigint {
  return side === "sell" ? ceilDiv(amountIn * price, ONE) : ceilDiv(amountIn * ONE, price);
}

/** A USD price from the feed (USD × 10^18) as a number. */
export const usd = (raw: string) => Number(BigInt(raw) / 10n ** 10n) / 1e8;

export const REPEAT_SECONDS = { minute: 60, hour: 3_600, day: 86_400, week: 7 * 86_400, month: 30 * 86_400 } as const;

export function limitsText(agent: AgentInfo, latestLedger: number, contacts: Record<string, string> = {}): string {
  const left = leftToSpend(agent, latestLedger);
  const lines = agent.limits.map((l) => {
    const sym = l.token ?? l.tokenContract;
    return `- ${sym}: ${money(left.get(l.token as TokenSymbol) ?? 0n, sym)} left of ${money(l.amount, sym)} per ${ledgersText(agent.periodLedgers)}`;
  });
  const names = Object.fromEntries(Object.entries(contacts).map(([n, a]) => [a, n]));
  const who =
    agent.recipients.length === 0
      ? "Any recipient."
      : `Only these recipients: ${agent.recipients.map((r) => (names[r] ? `${names[r]} (${r})` : r)).join(", ")}.`;
  const until = agent.expired ? "This key has EXPIRED and cannot pay any more." : `The key works for about ${ledgersText(agent.expiresLedger - latestLedger)} more.`;
  return [`Spending limits:`, ...lines, who, until].join("\n");
}

/** "day", "3 hours", "30 days" for an interval in seconds. */
export function everyText(seconds: number): string {
  const units: [number, string][] = [
    [86_400, "day"],
    [3_600, "hour"],
    [60, "minute"],
  ];
  for (const [n, name] of units) {
    if (seconds % n === 0) {
      const k = seconds / n;
      return k === 1 ? name : `${k} ${name}s`;
    }
  }
  return `${seconds} seconds`;
}

/**
 * The Kikko MCP server. It holds one agent key: Claude can read the vault and
 * use it within the limits the owner set: send, swap, move pool liquidity and
 * run its own repeating payments and price orders. The vault contract enforces
 * those limits itself, so nothing here can spend more, pay someone else, or
 * touch the owner key or the vault's security settings.
 */
export function createServer(o: ServerOptions): McpServer {
  const { api, key } = o;
  const contacts = o.contacts ?? {};
  let infoCache: RelayerInfo | null = null;
  const info = async () => (infoCache ??= await api.info());

  const server = new McpServer(
    { name: "kikko", version: "0.1.0" },
    {
      instructions:
        "Kikko is a post-quantum Stellar wallet. These tools act through an agent key with spending limits set by the vault owner: " +
        "it can send, swap, add or take out pool liquidity, and set up or stop its own repeating payments and price orders. " +
        "Security settings, keys and recovery stay with the owner. Before anything that moves funds, check the limits and confirm " +
        "the details with the user. Amounts are decimal strings like \"12.5\". " +
        "It can also pay for web resources that ask for payment with x402 (HTTP 402), within the same limits: " +
        "check the price with kikko_x402_quote and confirm it with the user before kikko_x402_pay.",
    },
  );

  const tokenEnum = z.enum(TOKEN_SYMBOLS as unknown as [TokenSymbol, ...TokenSymbol[]]);
  const pairEnum = z.enum(SWAP_PAIRS as unknown as [SwapPair, ...SwapPair[]]);

  /** The pool that swaps these tokens, or a clear error. */
  async function poolFor(pair: SwapPair | null): Promise<{ pair: SwapPair; pool: string }> {
    const i = await info();
    const pool = pair && i.pools?.[pair];
    if (!i.features?.swap || !pool) throw new Error("This Kikko service has no swap pool for that pair.");
    return { pair, pool };
  }

  server.registerTool(
    "kikko_overview",
    {
      title: "Vault overview",
      description: "The vault address, its balances and what this agent key may still spend.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const [acc, ag, i] = await Promise.all([api.account(key.vault), api.agents(key.vault), info()]);
        const me = findAgent(ag, key.id);
        const bal = TOKEN_SYMBOLS.filter((t) => i.tokens[t] && acc.balances[t] !== undefined).map((t) => `- ${money(acc.balances[t], t)}`);
        return text([`Vault: ${key.vault}`, `Network: ${i.network}`, "Balances:", ...bal, limitsText(me, ag.latestLedger, contacts)].join("\n"));
      } catch (e) {
        return fail(message(e));
      }
    },
  );

  server.registerTool(
    "kikko_balances",
    { title: "Balances", description: "Token balances of the vault.", annotations: { readOnlyHint: true } },
    async () => {
      try {
        const [acc, i] = await Promise.all([api.account(key.vault), info()]);
        return text(TOKEN_SYMBOLS.filter((t) => i.tokens[t] && acc.balances[t] !== undefined).map((t) => money(acc.balances[t], t)).join("\n"));
      } catch (e) {
        return fail(message(e));
      }
    },
  );

  server.registerTool(
    "kikko_send",
    {
      title: "Send a payment",
      description:
        "Pays from the vault with the agent key. Only works within the owner's limits and allowed recipients; the vault refuses anything else. " +
        "`to` is a Stellar address (G… or C…) or the name of a saved contact.",
      inputSchema: {
        to: z.string().min(1).describe("Recipient address or contact name"),
        amount: z.string().min(1).describe('Decimal amount, e.g. "12.5"'),
        token: tokenEnum.describe("Which token to send"),
      },
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ to, amount, token }) => {
      try {
        const recipient = resolveRecipient(to, contacts);
        if (recipient === key.vault) return fail("That is the vault itself.");
        let stroops: bigint;
        try {
          stroops = BigInt(toStroops(amount.trim()));
        } catch {
          return fail(`"${amount}" is not an amount`);
        }
        if (stroops <= 0n) return fail("The amount must be greater than zero.");
        const [ag, acc, i] = await Promise.all([api.agents(key.vault), api.account(key.vault), info()]);
        if (!i.tokens[token]) return fail(`This Kikko service has no ${token}.`);
        const me = findAgent(ag, key.id);
        if (me.expired) return fail("This agent key has expired. Ask the owner for a new one.");
        if (me.recipients.length > 0 && !me.recipients.includes(recipient)) {
          return fail("The owner did not allow this recipient for this agent key.");
        }
        const left = leftToSpend(me, ag.latestLedger).get(token);
        if (left === undefined) return fail(`This agent key may not spend ${token}.`);
        if (stroops > left) return fail(`Over the limit: only ${money(left, token)} left in this period.`);
        if (stroops > BigInt(acc.balances[token] ?? "0")) return fail(`The vault holds only ${money(acc.balances[token] ?? "0", token)}.`);
        const res = await api.executeAsAgent(
          { type: "transfer", token, from: key.vault, to: recipient, amount: stroops.toString() },
          key.vault,
          key.keypair,
          i.networkPassphrase,
        );
        return text(
          `${res.pending ? "Sent, waiting for confirmation" : "Paid"}: ${money(stroops, token)} to ${recipient}.\n${i.explorer}/tx/${res.hash}`,
        );
      } catch (e) {
        return notDone("The payment did not go through", e);
      }
    },
  );

  server.registerTool(
    "kikko_recent_activity",
    {
      title: "Recent activity",
      description: "The vault's latest transfers and changes, newest first.",
      inputSchema: { limit: z.number().int().min(1).max(50).optional().describe("How many items, default 10") },
      annotations: { readOnlyHint: true },
    },
    async ({ limit }) => {
      try {
        const { items } = await api.activity(key.vault, limit ?? 10);
        if (items.length === 0) return text("No activity yet.");
        return text(
          items
            .slice(0, limit ?? 10)
            .map((a) => {
              const amt = a.amount && a.token ? ` ${money(a.amount, a.token)}` : "";
              const other = a.counterparty ? ` ${a.kind === "in" ? "from" : "to"} ${a.counterparty}` : "";
              return `${a.time} ${a.kind}${amt}${other} (${a.hash})`;
            })
            .join("\n"),
        );
      } catch (e) {
        return fail(message(e));
      }
    },
  );

  /**
   * Checks what the agent key itself would refuse, so Claude gets a clear
   * answer before anything is signed: an expired key, a token it may not
   * spend, an amount over what is left, a recipient it may not pay. The vault
   * checks all of this again on-chain.
   */
  async function checkSpend(spends: [TokenSymbol, bigint][], to: string | null, opts: { perPayment?: boolean } = {}) {
    const [ag, acc, i] = await Promise.all([api.agents(key.vault), api.account(key.vault), info()]);
    const me = findAgent(ag, key.id);
    if (me.expired) throw new Error("This agent key has expired. Ask the owner for a new one.");
    if (to !== null && me.recipients.length > 0 && !me.recipients.includes(to)) {
      throw new Error(
        Object.values(i.pools ?? {}).includes(to)
          ? "The owner limited this key to certain recipients and this swap pool is not one of them, so it cannot swap or add liquidity there."
          : "The owner did not allow this recipient for this agent key.",
      );
    }
    const left = leftToSpend(me, ag.latestLedger);
    for (const [token, amount] of spends) {
      if (amount <= 0n) continue;
      if (!i.tokens[token]) throw new Error(`This Kikko service has no ${token}.`);
      const limit = me.limits.find((l) => l.token === token);
      if (!limit) throw new Error(`This agent key may not spend ${token}.`);
      if (opts.perPayment) {
        if (amount > BigInt(limit.amount)) throw new Error(`Over the limit: this key may spend at most ${money(limit.amount, token)} per ${ledgersText(me.periodLedgers)}.`);
      } else {
        const l = left.get(token) ?? 0n;
        if (amount > l) throw new Error(`Over the limit: only ${money(l, token)} left in this period.`);
        if (amount > BigInt(acc.balances[token] ?? "0")) throw new Error(`The vault holds only ${money(acc.balances[token] ?? "0", token)}.`);
      }
    }
    return { me, acc, i };
  }

  async function run(action: Action, done: string) {
    const i = await info();
    const res = await api.executeAsAgent(action, key.vault, key.keypair, i.networkPassphrase);
    return text(`${res.pending ? "Sent, waiting for confirmation" : "Done"}: ${done}\n${i.explorer}/tx/${res.hash}`);
  }

  server.registerTool(
    "kikko_prices",
    {
      title: "Prices and vault value",
      description: "Market USD prices of the vault's tokens from the Chainlink price feed, and what the vault's balances are worth.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const [p, acc, i] = await Promise.all([api.prices(), api.account(key.vault), info()]);
        let total = 0;
        const lines = TOKEN_SYMBOLS.filter((t) => i.tokens[t]).map((t) => {
          const raw = p.prices[t];
          const bal = Number(acc.balances[t] ?? "0") / 1e7;
          if (!raw) return `- ${t}: no price · ${money(acc.balances[t] ?? "0", t)}`;
          const price = usd(raw);
          total += bal * price;
          const when = p.updated[t] ? ` (updated ${new Date(p.updated[t]! * 1000).toISOString()})` : "";
          return `- ${t}: $${price.toFixed(4)}${when} · ${money(acc.balances[t] ?? "0", t)} = $${(bal * price).toFixed(2)}`;
        });
        return text(["Prices from Chainlink:", ...lines, `Vault value: about $${total.toFixed(2)}`].join("\n"));
      } catch (e) {
        return fail(message(e));
      }
    },
  );

  server.registerTool(
    "kikko_swap_price",
    {
      title: "Swap price",
      description: "What a Kikko pool pays right now for an amount. XLM, USDC and EURC can each be swapped for the others. Read only.",
      inputSchema: { tokenIn: tokenEnum, tokenOut: tokenEnum, amount: z.string().min(1) },
      annotations: { readOnlyHint: true },
    },
    async ({ tokenIn, tokenOut, amount }) => {
      try {
        const q = await api.swapQuote(tokenIn, tokenOut, toStroops(amount.trim()));
        return text(`${money(q.amountIn, q.tokenIn)} gets ${money(q.amountOut, q.tokenOut)} (pool fee ${q.feePerMille / 10}%).`);
      } catch (e) {
        return fail(message(e));
      }
    },
  );

  server.registerTool(
    "kikko_swap",
    {
      title: "Swap XLM, USDC and EURC",
      description:
        "Swaps one token for another in a Kikko pool at the Chainlink market price minus 0.3%. What goes in counts against this key's limit. " +
        "Confirm the amount with the user first.",
      inputSchema: {
        tokenIn: tokenEnum.describe("The token to pay with"),
        tokenOut: tokenEnum.describe("The token to get"),
        amount: z.string().min(1).describe('Decimal amount of tokenIn, e.g. "100"'),
        maxSlippagePercent: z.number().min(0).max(5).optional().describe("Fail if the price moves more than this, default 1"),
      },
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ tokenIn, tokenOut, amount, maxSlippagePercent }) => {
      try {
        const stroops = parseAmount(amount);
        const { pool } = await poolFor(pairOf(tokenIn, tokenOut));
        await checkSpend([[tokenIn, stroops]], pool);
        const q = await api.swapQuote(tokenIn, tokenOut, stroops.toString());
        const slip = BigInt(Math.round((maxSlippagePercent ?? 1) * 100));
        const minOut = (BigInt(q.amountOut) * (10_000n - slip)) / 10_000n;
        if (minOut <= 0n) return fail("That amount is too small to swap.");
        return await run(
          { type: "swap", account: key.vault, tokenIn, tokenOut, amountIn: stroops.toString(), minOut: minOut.toString() },
          `swapped ${money(stroops, tokenIn)} for about ${money(q.amountOut, q.tokenOut)} (at least ${money(minOut, q.tokenOut)}).`,
        );
      } catch (e) {
        return notDone("The swap did not go through", e);
      }
    },
  );

  server.registerTool(
    "kikko_pool",
    {
      title: "Pools and the vault's share",
      description: "What each swap pool (XLM/USDC, EURC/USDC, EURC/XLM) holds and the vault's liquidity in it. Read only.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const i = await info();
        const pairs = SWAP_PAIRS.filter((p) => i.features?.swap && i.pools?.[p]);
        if (pairs.length === 0) return text("This Kikko service has no swap pool.");
        const pools = await Promise.all(pairs.map((p) => api.swapPool(p, key.vault)));
        return text(
          pools
            .map((p) => {
              const [a, b] = pairTokens(p.pair);
              const mine = p.account;
              const low = isLowOnLiquidity(p)
                ? ` Low liquidity: it can swap at most about ${money(mostSwappable(p, a), a)} or ${money(mostSwappable(p, b), b)} at a time.`
                : "";
              const holds = `${p.pair}: holds ${money(p.reserves[0], a)} and ${money(p.reserves[1], b)}.`;
              return mine && BigInt(mine.shares) > 0n
                ? `${holds} The vault has ${mine.shares} of ${p.totalShares} shares, worth ${money(mine.withdraw[0], a)} and ${money(mine.withdraw[1], b)} if taken out now.${low}`
                : `${holds} The vault has no liquidity in it.${low}`;
            })
            .join("\n"),
        );
      } catch (e) {
        return fail(message(e));
      }
    },
  );

  server.registerTool(
    "kikko_add_liquidity",
    {
      title: "Add liquidity",
      description:
        "Puts one or both of a pair's tokens from the vault into its swap pool for pool shares; they earn the pool's fees and can be taken out later. " +
        "What goes in counts against this key's limit.",
      inputSchema: {
        pair: pairEnum.describe("Which pool"),
        first: z.string().optional().describe('How much of the pair\'s first token to add, e.g. "50"; leave out for none'),
        second: z.string().optional().describe("How much of the pair's second token to add; leave out for none"),
      },
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ pair, first, second }) => {
      try {
        const [ta, tb] = pairTokens(pair);
        const a = first?.trim() ? parseAmount(first) : 0n;
        const b = second?.trim() ? parseAmount(second) : 0n;
        if (a === 0n && b === 0n) return fail(`Give an amount of ${ta}, ${tb} or both.`);
        const { pool } = await poolFor(pair);
        await checkSpend([[ta, a], [tb, b]], pool);
        const q = await api.depositQuote(pair, a.toString(), b.toString());
        const minShares = (BigInt(q.shares) * 99n) / 100n;
        return await run(
          { type: "addLiquidity", account: key.vault, pair, amountA: a.toString(), amountB: b.toString(), minShares: minShares.toString() },
          `added ${[a > 0n ? money(a, ta) : "", b > 0n ? money(b, tb) : ""].filter(Boolean).join(" and ")} to the ${pair} pool for about ${q.shares} shares.`,
        );
      } catch (e) {
        return notDone("Adding liquidity did not go through", e);
      }
    },
  );

  server.registerTool(
    "kikko_remove_liquidity",
    {
      title: "Take liquidity out",
      description: "Takes part or all of the vault's shares of a pool out, back to the vault as the pair's two tokens.",
      inputSchema: { pair: pairEnum.describe("Which pool"), percent: z.number().min(1).max(100).describe("How much of the vault's shares, 1 to 100") },
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ pair, percent }) => {
      try {
        await poolFor(pair);
        await checkSpend([], null);
        const [ta, tb] = pairTokens(pair);
        const p = await api.swapPool(pair, key.vault);
        const held = BigInt(p.account?.shares ?? "0");
        if (held <= 0n) return fail("The vault has no liquidity in the pool.");
        const pc = BigInt(Math.round(percent * 100));
        const shares = percent >= 100 ? held : (held * pc) / 10_000n;
        if (shares <= 0n) return fail("That is too small a part to take out.");
        const outA = (BigInt(p.account!.withdraw[0]) * shares) / held;
        const outB = (BigInt(p.account!.withdraw[1]) * shares) / held;
        return await run(
          {
            type: "removeLiquidity",
            account: key.vault,
            pair,
            shares: shares.toString(),
            minA: ((outA * 99n) / 100n).toString(),
            minB: ((outB * 99n) / 100n).toString(),
          },
          `took out ${shares} shares for about ${money(outA, ta)} and ${money(outB, tb)}.`,
        );
      } catch (e) {
        return notDone("Taking liquidity out did not go through", e);
      }
    },
  );

  server.registerTool(
    "kikko_plans",
    {
      title: "Repeating payments and price orders",
      description: "The vault's repeating payments and open price orders, with their ids.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const p = await api.plans(key.vault);
        if (!p.supported) return text("This vault runs older code without plans. The owner can update it in the Kikko app.");
        const lines = [
          `Repeating payments: ${p.recurring.length === 0 ? "none" : ""}`,
          ...p.recurring.map(
            (r) =>
              `- #${r.id}: ${money(r.amount, r.token ?? "?")} to ${r.to} every ${everyText(r.interval)}, next at ${new Date(r.nextAt * 1000).toISOString()}${r.remaining ? `, ${r.remaining} left` : ""}`,
          ),
          `Price orders: ${p.orders.length === 0 ? "none" : ""}`,
          ...p.orders.map(
            (x) =>
              `- #${x.id}: swap ${money(x.amountIn, x.tokenIn ?? "?")} for at least ${money(x.minOut, x.tokenOut ?? "?")} until ${new Date(x.expiresAt * 1000).toISOString()}${x.quote ? ` (pool now gives ${money(x.quote, x.tokenOut ?? "?")})` : ""}`,
          ),
          "This key can stop only the plans it set up itself.",
        ];
        return text(lines.join("\n"));
      } catch (e) {
        return fail(message(e));
      }
    },
  );

  server.registerTool(
    "kikko_add_recurring",
    {
      title: "Set up a repeating payment",
      description:
        "Pays someone the same amount on a schedule, e.g. 20 USDC every week. Each payment counts against this key's limit when it is made, " +
        "and the plan ends if the key expires or is removed. Confirm recipient, amount and schedule with the user first.",
      inputSchema: {
        to: z.string().min(1).describe("Recipient address or contact name"),
        token: tokenEnum,
        amount: z.string().min(1).describe("Amount of each payment"),
        every: z.enum(["minute", "hour", "day", "week", "month"]).describe("How often; a month is 30 days"),
        times: z.number().int().min(0).max(10_000).optional().describe("How many payments; 0 or left out means until stopped"),
        startAt: z.string().optional().describe("ISO date and time of the first payment; left out means now"),
      },
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ to, token, amount, every, times, startAt }) => {
      try {
        const recipient = resolveRecipient(to, contacts);
        if (recipient === key.vault) return fail("That is the vault itself.");
        const stroops = parseAmount(amount);
        let firstAt = Math.floor(Date.now() / 1000);
        if (startAt?.trim()) {
          const t = Date.parse(startAt);
          if (Number.isNaN(t)) return fail(`"${startAt}" is not a date`);
          firstAt = Math.max(firstAt, Math.floor(t / 1000));
        }
        await checkSpend([[token, stroops]], recipient, { perPayment: true });
        const interval = REPEAT_SECONDS[every];
        return await run(
          { type: "addRecurring", account: key.vault, token, to: recipient, amount: stroops.toString(), interval, firstAt, count: times ?? 0 },
          `${money(stroops, token)} to ${recipient} every ${everyText(interval)}${times ? `, ${times} times` : " until stopped"}, starting ${new Date(firstAt * 1000).toISOString()}.`,
        );
      } catch (e) {
        return notDone("The repeating payment was not set up", e);
      }
    },
  );

  server.registerTool(
    "kikko_cancel_recurring",
    {
      title: "Stop a repeating payment",
      description: "Stops a repeating payment this key set up, by its id from kikko_plans.",
      inputSchema: { id: z.string().regex(/^\d+$/).describe("The payment's id") },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ id }) => {
      try {
        return await run({ type: "cancelRecurring", account: key.vault, id }, `repeating payment #${id} stopped.`);
      } catch (e) {
        return notDone("It was not stopped", e);
      }
    },
  );

  server.registerTool(
    "kikko_place_order",
    {
      title: "Place a price order",
      description:
        "Swaps automatically once the pool reaches a price, e.g. sell 100 XLM when 1 XLM is worth at least 0.15 USDC. " +
        "The funds stay in the vault until then; the swap counts against this key's limit when it happens.",
      inputSchema: {
        pair: pairEnum.describe("Which pool, e.g. XLM/USDC"),
        side: z.enum(["sell", "buy"]).describe("Sell the pair's first token for the second, or buy the first with the second"),
        amount: z.string().min(1).describe("How much to pay in: of the first token when selling, of the second when buying"),
        price: z.string().min(1).describe("Price of 1 of the first token in the second: the least to sell at, or the most to buy at"),
        days: z.number().int().min(1).max(366).optional().describe("How long the order stays open, default 7"),
      },
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ pair, side, amount, price, days }) => {
      try {
        const [base, quote] = pairTokens(pair);
        const [tokenIn, tokenOut] = side === "sell" ? [base, quote] : [quote, base];
        const stroops = parseAmount(amount);
        const p = parseAmount(price);
        const minOut = orderMinOut(side, stroops, p);
        const { pool } = await poolFor(pair);
        await checkSpend([[tokenIn, stroops]], pool, { perPayment: true });
        const expiresAt = Math.floor(Date.now() / 1000) + (days ?? 7) * 86_400;
        return await run(
          { type: "placeOrder", account: key.vault, tokenIn, tokenOut, amountIn: stroops.toString(), minOut: minOut.toString(), expiresAt },
          `order to ${side === "sell" ? `sell ${money(stroops, base)}` : `spend ${money(stroops, quote)} on ${base}`} at ${fromStroops(p.toString())} ${quote} per ${base}, open for ${days ?? 7} days.`,
        );
      } catch (e) {
        return notDone("The order was not placed", e);
      }
    },
  );

  server.registerTool(
    "kikko_cancel_order",
    {
      title: "Cancel a price order",
      description: "Cancels a price order this key placed, by its id from kikko_plans.",
      inputSchema: { id: z.string().regex(/^\d+$/).describe("The order's id") },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ id }) => {
      try {
        return await run({ type: "cancelOrder", account: key.vault, id }, `price order #${id} cancelled.`);
      } catch (e) {
        return notDone("It was not cancelled", e);
      }
    },
  );

  /** Parses a URL the x402 tools may fetch. */
  const resourceUrl = (raw: string) => {
    let u: URL;
    try {
      u = new URL(raw.trim());
    } catch {
      throw new Error(`"${raw}" is not a link`);
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("Only web links can be paid");
    return u;
  };
  const fetchResource = o.fetch ?? defaultResourceFetch;

  /** The 402 answer of a resource, or null when it does not ask for payment. */
  async function paymentRequired(u: URL): Promise<{ res: Response; required: PaymentRequired | null }> {
    const res = await fetchResource(u, { method: "GET", headers: { accept: "application/json, text/*;q=0.9, */*;q=0.5" } });
    if (res.status !== 402) return { res, required: null };
    return { res, required: await readPaymentRequired(res) };
  }

  server.registerTool(
    "kikko_x402_quote",
    {
      title: "Price of a paid web resource",
      description:
        "Checks what a web link asks to be paid with x402 (HTTP 402), without paying: each price, token and recipient, " +
        "and whether this agent key can pay it. Use it before kikko_x402_pay and tell the user the price.",
      inputSchema: { url: z.string().min(1).describe("The https link") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ url }) => {
      try {
        const u = resourceUrl(url);
        const { res, required } = await paymentRequired(u);
        if (res.status !== 402) return text(`This link does not ask for payment (HTTP ${res.status}).`);
        if (!required || required.x402Version !== X402_VERSION) {
          return fail("This link asks for payment, but not in a form Kikko can pay (x402 version 2 on Stellar).");
        }
        const [i, ag] = await Promise.all([info(), api.agents(key.vault)]);
        const me = findAgent(ag, key.id);
        const left = leftToSpend(me, ag.latestLedger);
        const lines = required.accepts.map((r) => {
          const token = x402Token(r, i.tokens);
          const price = token ? money(r.amount, token) : `${r.amount} of ${r.asset}`;
          const problem =
            x402Problem(r, i.networkPassphrase, i.tokens) ??
            (me.expired
              ? "this agent key has expired"
              : me.recipients.length > 0 && !me.recipients.includes(r.payTo)
                ? "the owner did not allow this recipient"
                : !left.has(token!)
                  ? `this key may not spend ${token}`
                  : BigInt(r.amount) > left.get(token!)!
                    ? `over the limit (${money(left.get(token!)!, token!)} left)`
                    : null);
          return `- ${price} to ${r.payTo} (${r.network}): ${problem ? `cannot pay: ${problem}` : "can pay"}`;
        });
        const about = required.resource?.description ? `${required.resource.description}\n` : "";
        return text(`${about}This link asks for one of:\n${lines.join("\n")}`);
      } catch (e) {
        return fail(`Could not check the price: ${message(e)}`);
      }
    },
  );

  server.registerTool(
    "kikko_x402_pay",
    {
      title: "Pay for a web resource",
      description:
        "Opens a web link that asks for payment with x402 (HTTP 402), pays it from the vault with the agent key and returns what the link gives back. " +
        "It pays at most `maxAmount` (in `token`, if given), only within this key's limits; the payment is a token transfer the vault approves with a post-quantum signature, and the network fee is sponsored. " +
        "Confirm the price with the user first.",
      inputSchema: {
        url: z.string().min(1).describe("The https link"),
        maxAmount: z.string().min(1).describe('Most to pay, as a decimal amount, e.g. "0.05"'),
        token: tokenEnum.optional().describe("Pay only in this token"),
      },
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ url, maxAmount, token }) => {
      try {
        const u = resourceUrl(url);
        const cap = parseAmount(maxAmount);
        const { res, required } = await paymentRequired(u);
        if (res.status !== 402) {
          return text(`Nothing was paid: this link does not ask for payment (HTTP ${res.status}).\n\n${shown(await readBody(res))}`);
        }
        if (!required || required.x402Version !== X402_VERSION) {
          return fail("Nothing was paid: this link asks for payment, but not in a form Kikko can pay (x402 version 2 on Stellar).");
        }
        const [i, ag, acc] = await Promise.all([info(), api.agents(key.vault), api.account(key.vault)]);
        const me = findAgent(ag, key.id);
        if (me.expired) return fail("This agent key has expired. Ask the owner for a new one.");
        const left = leftToSpend(me, ag.latestLedger);
        const choice = chooseX402(required, i.networkPassphrase, i.tokens, ({ token: t, requirement: r }) => {
          const amount = BigInt(r.amount);
          return (
            (!token || t === token) &&
            amount <= cap &&
            amount <= (left.get(t) ?? 0n) &&
            amount <= BigInt(acc.balances[t] ?? "0") &&
            r.payTo !== key.vault &&
            (me.recipients.length === 0 || me.recipients.includes(r.payTo))
          );
        });
        if (!choice) {
          return fail(
            `Nothing was paid: no price this link asks for fits ${token ? `${token}, ` : ""}at most ${fromStroops(cap.toString())}, this key's limits and the vault's balance. Use kikko_x402_quote to see the prices.`,
          );
        }
        const payment = await createX402Payment(required, choice, {
          vault: key.vault,
          signer: { agent: key.keypair },
          networkPassphrase: i.networkPassphrase,
          tokens: i.tokens,
          prepare: (a) => api.prepare(a),
        });
        const price = money(choice.requirement.amount, choice.token);
        const before = "Use kikko_recent_activity to see whether it was paid before trying again.";
        let paid: Response;
        try {
          paid = await fetchResource(u, {
            method: "GET",
            headers: { accept: "application/json, text/*;q=0.9, */*;q=0.5", [X402_HEADERS.payment]: encodeX402(payment) },
          });
        } catch (e) {
          // The signed payment has left: the link may have settled it.
          return fail(`The payment of ${price} was sent, but the link did not answer (${message(e)}), so it may have been paid. ${before}`);
        }
        const settlement = readSettlement(paid);
        const tx = settlement?.transaction ? `\n${i.explorer}/tx/${settlement.transaction}` : "";
        const body = await readBody(paid).then(shown, () => "(The link's answer broke off.)");
        if (paid.ok) return text(`Paid ${price} to ${choice.requirement.payTo}.${tx}\n\n${body}`);
        if (settlement?.success) {
          return fail(`Paid ${price}, but the link then failed (HTTP ${paid.status}). Do not pay again; contact the site.${tx}`);
        }
        if (settlement?.errorReason === "settlement_pending") {
          return fail(`The payment of ${price} was sent but is not confirmed yet; check it before trying again.${tx}`);
        }
        const reason = settlement?.errorMessage ?? settlement?.errorReason ?? `HTTP ${paid.status}`;
        return fail(`The link did not take the payment of ${price}: ${reason}. ${before}`);
      } catch (e) {
        return fail(`Nothing was paid: ${message(e)}`);
      }
    },
  );

  server.registerTool(
    "kikko_payment_link",
    {
      title: "Payment request link",
      description: "A link anyone can open to pay this vault, with an optional fixed amount and note.",
      inputSchema: {
        token: tokenEnum,
        amount: z.string().optional().describe("Leave out to let the payer choose"),
        note: z.string().max(80).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ token, amount, note }) => {
      const q = new URLSearchParams({ token });
      if (amount?.trim()) {
        try {
          if (BigInt(toStroops(amount.trim())) <= 0n) return fail("The amount must be greater than zero.");
        } catch {
          return fail(`"${amount}" is not an amount`);
        }
        q.set("amount", fromStroops(toStroops(amount.trim())));
      }
      if (note?.trim()) q.set("note", note.trim());
      return text(`${o.appUrl.replace(/\/$/, "")}/#/pay/${key.vault}?${q.toString()}`);
    },
  );

  return server;
}
