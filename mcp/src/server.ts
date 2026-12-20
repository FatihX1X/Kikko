import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import {
  fromStroops,
  toStroops,
  TOKEN_SYMBOLS,
  type AccountResponse,
  type ActivityResponse,
  type AgentInfo,
  type AgentKey,
  type AgentsResponse,
  type PlansResponse,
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
  swapQuote(tokenIn: "XLM" | "USDC", amountIn: string): Promise<SwapQuoteResponse>;
  executeAsAgent(action: Action, vault: string, agent: PqKeypair, networkPassphrase: string): Promise<SubmitResponse>;
}

export interface ServerOptions {
  api: KikkoApi;
  key: AgentKey;
  /** The Kikko web app, for payment links. */
  appUrl: string;
  /** Optional saved names for addresses, so Claude can "pay Mom". */
  contacts?: Record<string, string>;
}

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

/**
 * The Kikko MCP server. It holds one agent key: Claude can read the vault and
 * pay within the limits the owner set. The vault contract enforces those
 * limits itself, so nothing here can spend more, pay someone else, or touch
 * the owner key.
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
        "Kikko is a post-quantum Stellar wallet. These tools act through an agent key with spending limits set by the vault owner. " +
        "Before paying, check the limits and confirm the recipient and amount with the user. Amounts are decimal strings like \"12.5\".",
    },
  );

  const tokenEnum = z.enum(TOKEN_SYMBOLS as unknown as [TokenSymbol, ...TokenSymbol[]]);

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
        return fail(`The payment did not go through: ${message(e)}`);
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

  server.registerTool(
    "kikko_swap_price",
    {
      title: "Swap price",
      description: "What the XLM/USDC pool pays right now for an amount. Read only; agent keys cannot swap.",
      inputSchema: { tokenIn: z.enum(["XLM", "USDC"]), amount: z.string().min(1) },
      annotations: { readOnlyHint: true },
    },
    async ({ tokenIn, amount }) => {
      try {
        const q = await api.swapQuote(tokenIn, toStroops(amount.trim()));
        return text(`${money(q.amountIn, q.tokenIn)} gets ${money(q.amountOut, q.tokenOut)} (pool fee ${q.feePerMille / 10}%).`);
      } catch (e) {
        return fail(message(e));
      }
    },
  );

  server.registerTool(
    "kikko_plans",
    {
      title: "Repeating payments and price orders",
      description: "The vault's repeating payments and open price orders. Read only; only the owner can change them.",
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
              `- ${money(r.amount, r.token ?? "?")} to ${r.to} every ${Math.round(r.interval / 3600)} h, next at ${new Date(r.nextAt * 1000).toISOString()}${r.remaining ? `, ${r.remaining} left` : ""}`,
          ),
          `Price orders: ${p.orders.length === 0 ? "none" : ""}`,
          ...p.orders.map(
            (x) =>
              `- swap ${money(x.amountIn, x.tokenIn ?? "?")} for at least ${money(x.minOut, x.tokenOut ?? "?")} until ${new Date(x.expiresAt * 1000).toISOString()}${x.quote ? ` (pool now gives ${money(x.quote, x.tokenOut ?? "?")})` : ""}`,
          ),
        ];
        return text(lines.join("\n"));
      } catch (e) {
        return fail(message(e));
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
