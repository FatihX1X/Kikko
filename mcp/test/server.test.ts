import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Keypair } from "@stellar/stellar-sdk";
import { decodeAgentKey, encodeAgentKey, generateAgentSeed, type Action, type AgentsResponse } from "@kikko/sdk";
import { createServer, everyText, leftToSpend, orderMinOut, resolveRecipient, type KikkoApi } from "../src/server.js";

const VAULT = "CDACKFKYCDY22E534XP5ECW7ZR3QBX74RLZMKPZJKNMCZX5ZGGKDEL3T";
const key = decodeAgentKey(encodeAgentKey(VAULT, generateAgentSeed()));
const MOM = Keypair.random().publicKey();
const STRANGER = Keypair.random().publicKey();
const X = (n: number) => BigInt(Math.round(n * 1e7)).toString();
const POOL = "CCD5WRXTCU3EIZG42ST65LCA6BHAECQO7V7F5M77G6VLF2CVYWHWUEME";

function fakeApi(over: Partial<AgentsResponse["agents"][number]> = {}) {
  const sent: Action[] = [];
  const agents: AgentsResponse = {
    vault: VAULT,
    latestLedger: 1000,
    agents: [
      {
        id: key.id,
        limits: [
          { token: "USDC", tokenContract: "C1", amount: X(50), spent: X(20) },
          { token: "XLM", tokenContract: "C2", amount: X(60), spent: "0" },
        ],
        recipients: [],
        periodLedgers: 17280,
        expiresLedger: 100000,
        periodStart: 900,
        expired: false,
        ...over,
      },
    ],
  };
  const api: KikkoApi = {
    info: async () =>
      ({
        network: "testnet",
        networkPassphrase: "Test SDF Network ; September 2015",
        explorer: "https://explorer",
        tokens: { XLM: "CX", USDC: "CU", EURC: "CE" },
        swap: POOL,
        features: { swap: true, plans: true },
      }) as never,
    account: async () => ({ address: VAULT, isKikko: true, balances: { XLM: X(100), USDC: X(40), EURC: "0" } }),
    activity: async () => ({ items: [], oldestLedger: 0 }),
    agents: async () => agents,
    plans: async () => ({ vault: VAULT, now: 0, supported: true, recurring: [], orders: [] }),
    swapQuote: async () => ({ tokenIn: "XLM", tokenOut: "USDC", amountIn: X(10), amountOut: X(4), feePerMille: 3 }) as never,
    swapPool: async () =>
      ({
        reserves: { XLM: X(1000), USDC: X(100) },
        totalShares: "1000",
        account: { address: VAULT, shares: "200", withdraw: { XLM: X(20), USDC: X(2) } },
      }) as never,
    depositQuote: async () => ({ shares: "100" }),
    prices: async () => ({ prices: { XLM: "120000000000000000", USDC: "1000000000000000000" }, updated: { XLM: 1, USDC: 1 } }),
    executeAsAgent: async (action) => {
      sent.push(action);
      return { hash: "abc", pending: false } as never;
    },
  };
  return { api, sent };
}

async function connect(api: KikkoApi) {
  const server = createServer({ api, key, appUrl: "https://app.example/", contacts: { Mom: MOM } });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { text: r.content.map((c) => c.text).join("\n"), isError: !!r.isError };
  };
  return { client, call };
}

describe("Kikko MCP server", () => {
  it("lists its tools", async () => {
    const { client } = await connect(fakeApi().api);
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "kikko_add_liquidity",
      "kikko_add_recurring",
      "kikko_balances",
      "kikko_cancel_order",
      "kikko_cancel_recurring",
      "kikko_overview",
      "kikko_payment_link",
      "kikko_place_order",
      "kikko_plans",
      "kikko_pool",
      "kikko_prices",
      "kikko_recent_activity",
      "kikko_remove_liquidity",
      "kikko_send",
      "kikko_swap",
      "kikko_swap_price",
    ]);
  });

  it("shows balances and what is left to spend", async () => {
    const { call } = await connect(fakeApi().api);
    const r = await call("kikko_overview");
    expect(r.isError).toBe(false);
    expect(r.text).toContain("100 XLM");
    expect(r.text).toContain("30 USDC left of 50 USDC");
  });

  it("pays a contact by name within the limit", async () => {
    const f = fakeApi();
    const { call } = await connect(f.api);
    const r = await call("kikko_send", { to: "mom", amount: "12.5", token: "USDC" });
    expect(r.isError).toBe(false);
    expect(r.text).toContain("Paid: 12.5 USDC");
    expect(f.sent).toEqual([{ type: "transfer", token: "USDC", from: VAULT, to: MOM, amount: X(12.5) }]);
  });

  it("refuses over the limit, other tokens, unknown names and disallowed recipients", async () => {
    const f = fakeApi();
    const { call } = await connect(f.api);
    expect((await call("kikko_send", { to: MOM, amount: "31", token: "USDC" })).text).toMatch(/Over the limit/);
    expect((await call("kikko_send", { to: MOM, amount: "1", token: "EURC" })).text).toMatch(/may not spend EURC/);
    expect((await call("kikko_send", { to: "Bob", amount: "1", token: "USDC" })).isError).toBe(true);
    expect(f.sent).toHaveLength(0);

    const g = fakeApi({ recipients: [MOM] });
    const c2 = await connect(g.api);
    expect((await c2.call("kikko_send", { to: STRANGER, amount: "1", token: "USDC" })).text).toMatch(/did not allow/);
    expect(g.sent).toHaveLength(0);
  });

  it("makes a payment link", async () => {
    const { call } = await connect(fakeApi().api);
    const r = await call("kikko_payment_link", { token: "EURC", amount: "5.50", note: "lunch" });
    expect(r.text).toBe(`https://app.example/#/pay/${VAULT}?token=EURC&amount=5.5&note=lunch`);
  });

  it("values the vault at Chainlink prices", async () => {
    const r = await (await connect(fakeApi().api)).call("kikko_prices");
    expect(r.text).toContain("XLM: $0.1200");
    // 100 XLM × 0.12 + 40 USDC × 1
    expect(r.text).toContain("Vault value: about $52.00");
  });

  it("swaps within the limit with a floor on what comes back", async () => {
    const f = fakeApi();
    const { call } = await connect(f.api);
    const r = await call("kikko_swap", { tokenIn: "XLM", amount: "10" });
    expect(r.isError).toBe(false);
    expect(f.sent).toEqual([{ type: "swap", account: VAULT, tokenIn: "XLM", amountIn: X(10), minOut: X(3.96) }]);
    expect((await call("kikko_swap", { tokenIn: "XLM", amount: "61" })).text).toMatch(/Over the limit/);
    // With a recipient list, the pool must be on it.
    const g = fakeApi({ recipients: [MOM] });
    expect((await (await connect(g.api)).call("kikko_swap", { tokenIn: "XLM", amount: "1" })).text).toMatch(/swap pool is not one of them/);
    expect(g.sent).toHaveLength(0);
  });

  it("adds and takes out liquidity", async () => {
    const f = fakeApi();
    const { call } = await connect(f.api);
    expect((await call("kikko_add_liquidity", { xlm: "5", usdc: "1" })).isError).toBe(false);
    expect((await call("kikko_remove_liquidity", { percent: 50 })).isError).toBe(false);
    expect(f.sent).toEqual([
      { type: "addLiquidity", account: VAULT, amountXlm: X(5), amountUsdc: X(1), minShares: "99" },
      { type: "removeLiquidity", account: VAULT, shares: "100", minXlm: X(9.9), minUsdc: X(0.99) },
    ]);
  });

  it("sets up repeating payments and price orders within the limit, and stops them", async () => {
    const f = fakeApi();
    const { call } = await connect(f.api);
    const r = await call("kikko_add_recurring", { to: "Mom", token: "USDC", amount: "10", every: "week", times: 4 });
    expect(r.isError).toBe(false);
    expect(f.sent[0]).toMatchObject({ type: "addRecurring", account: VAULT, token: "USDC", to: MOM, amount: X(10), interval: 604800, count: 4 });
    // One payment may not be bigger than the whole limit.
    expect((await call("kikko_add_recurring", { to: "Mom", token: "USDC", amount: "51", every: "day" })).text).toMatch(/at most 50 USDC/);
    expect((await call("kikko_place_order", { side: "sell XLM", amount: "20", price: "0.15" })).isError).toBe(false);
    expect(f.sent[1]).toMatchObject({ type: "placeOrder", account: VAULT, tokenIn: "XLM", amountIn: X(20), minOut: X(3) });
    await call("kikko_cancel_recurring", { id: "3" });
    await call("kikko_cancel_order", { id: "4" });
    expect(f.sent.slice(2)).toEqual([
      { type: "cancelRecurring", account: VAULT, id: "3" },
      { type: "cancelOrder", account: VAULT, id: "4" },
    ]);
  });

  it("computes order floors and intervals", () => {
    // Buying XLM with 15 USDC at most 0.15 USDC each: at least 100 XLM.
    expect(orderMinOut("USDC", BigInt(X(15)), BigInt(X(0.15)))).toBe(BigInt(X(100)));
    expect(everyText(86_400)).toBe("day");
    expect(everyText(7 * 86_400)).toBe("7 days");
    expect(everyText(3_600)).toBe("hour");
  });

  it("counts a new period as unspent and resolves names", () => {
    const f = { id: "x", limits: [{ token: "USDC" as const, tokenContract: "C", amount: "10", spent: "10" }], recipients: [], periodLedgers: 10, expiresLedger: 99, periodStart: 0, expired: false };
    expect(leftToSpend(f, 5).get("USDC")).toBe(0n);
    expect(leftToSpend(f, 10).get("USDC")).toBe(10n);
    expect(resolveRecipient(` ${MOM} `)).toBe(MOM);
    expect(() => resolveRecipient("nobody")).toThrow();
  });
});
