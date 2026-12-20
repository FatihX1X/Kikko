import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Keypair } from "@stellar/stellar-sdk";
import { decodeAgentKey, encodeAgentKey, generateAgentSeed, type Action, type AgentsResponse } from "@kikko/sdk";
import { createServer, leftToSpend, resolveRecipient, type KikkoApi } from "../src/server.js";

const VAULT = "CDACKFKYCDY22E534XP5ECW7ZR3QBX74RLZMKPZJKNMCZX5ZGGKDEL3T";
const key = decodeAgentKey(encodeAgentKey(VAULT, generateAgentSeed()));
const MOM = Keypair.random().publicKey();
const STRANGER = Keypair.random().publicKey();
const X = (n: number) => BigInt(Math.round(n * 1e7)).toString();

function fakeApi(over: Partial<AgentsResponse["agents"][number]> = {}) {
  const sent: Action[] = [];
  const agents: AgentsResponse = {
    vault: VAULT,
    latestLedger: 1000,
    agents: [
      {
        id: key.id,
        limits: [{ token: "USDC", tokenContract: "C1", amount: X(50), spent: X(20) }],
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
      }) as never,
    account: async () => ({ address: VAULT, isKikko: true, balances: { XLM: X(100), USDC: X(40), EURC: "0" } }),
    activity: async () => ({ items: [], oldestLedger: 0 }),
    agents: async () => agents,
    plans: async () => ({ vault: VAULT, now: 0, supported: true, recurring: [], orders: [] }),
    swapQuote: async () => ({ tokenIn: "XLM", tokenOut: "USDC", amountIn: X(10), amountOut: X(4), feePerMille: 3 }) as never,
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
      "kikko_balances",
      "kikko_overview",
      "kikko_payment_link",
      "kikko_plans",
      "kikko_recent_activity",
      "kikko_send",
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
    expect((await call("kikko_send", { to: MOM, amount: "1", token: "XLM" })).text).toMatch(/may not spend XLM/);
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

  it("counts a new period as unspent and resolves names", () => {
    const f = { id: "x", limits: [{ token: "USDC" as const, tokenContract: "C", amount: "10", spent: "10" }], recipients: [], periodLedgers: 10, expiresLedger: 99, periodStart: 0, expired: false };
    expect(leftToSpend(f, 5).get("USDC")).toBe(0n);
    expect(leftToSpend(f, 10).get("USDC")).toBe(10n);
    expect(resolveRecipient(` ${MOM} `)).toBe(MOM);
    expect(() => resolveRecipient("nobody")).toThrow();
  });
});
